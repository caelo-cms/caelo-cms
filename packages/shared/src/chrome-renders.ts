// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 — a layout's chrome (header, footer, menus) rendered once per
 * layout module, language and content, instead of once per page.
 *
 * A layout module renders every page of a build, and most of what it shows
 * is the same on every page of one language: the footer's links, a menu's
 * entries, the logo. What may differ is read from two places only, and the
 * composer hands both to the render (`preview-compose.ts`):
 *
 * - the page's list view (`ListPageContext`): `{{page.*}}`, page queries,
 *   the breadcrumb trail, a plugin's list source (a language switcher), a
 *   menu entry's `is_current` / `is_ancestor`, a node's `items`, pagination;
 * - the page's link resolver, which answers a reference by the page's
 *   variant (its language), and records what it answered for the build's
 *   link report.
 *
 * So a render is kept for the pages that render it alike: the key names
 * the module, its content values, its block, the refusal rule its plugin
 * values render under, and the page's variant (the caller's), and the
 * render runs with both inputs watched. A render that read anything of the
 * page itself, or whose list view recorded an overlay issue, is never kept:
 * that key renders anew on every page. A kept render is handed to the next
 * page with the same key, and every reference it resolved is resolved again
 * through that page's resolver, in the same order, so the page's link
 * record is the one a render would have left. Nothing is skipped: what is
 * reused is the output of the same pure render with the same inputs.
 *
 * Why a render that read nothing of one page reads nothing of the next: the
 * render is deterministic, and the only answers that can differ between two
 * pages with one key are the page's own ones, which it did not ask for. So
 * every answer it got is the same on the next page, it takes the same path,
 * asks the same questions and writes the same bytes.
 *
 * The cache lives as long as its owner keeps it: the static generator keeps
 * one per batch of pages, whose list context, nested modules and plugin
 * answers are fixed for the batch. The editor preview renders one page and
 * keeps none.
 */

import { RenderReads } from "./build-record/reads.js";
import type { LinkRef, LinkResolver } from "./link-refs.js";
import type {
  ListFieldResolution,
  ListFieldSpec,
  ListHolder,
  ListPageContext,
} from "./lists/resolve.js";
import type { ScopeEntry, ScopeValue } from "./lists/scope.js";
import type { NestedRenderFailure } from "./nested-module-render.js";

/** What rendering one placed module produced (the composer's `renderModuleFields`). */
export interface ChromeRender {
  readonly html: string;
  readonly failures: readonly NestedRenderFailure[];
  /** Nested modules rendered inside it, in first-seen order. */
  readonly nestedModuleIds: readonly string[];
  /** #1822 — a plugin's value renders in it (or in a module nested in it). */
  readonly pluginValues: boolean;
  /** #1822 — set when the render verified plugin values: whether its HTML ends in plain content. */
  readonly endsInContent?: boolean;
}

/** The page's inputs a chrome render reads. */
export interface ChromeRenderInputs {
  readonly lists?: ListPageContext;
  readonly linkResolver?: LinkResolver;
  /**
   * Epic #1872 (#1878) — the page's build record: what a render read is
   * captured with the kept render and handed to every page that reuses it,
   * so a reused render leaves the record a fresh one would have. Not
   * passed on to `renderWith`: the render reports through the page's list
   * view and resolvers, which write into it.
   */
  readonly reads?: RenderReads;
}

/** A render kept for the pages that render it alike. */
interface Kept {
  readonly render: ChromeRender;
  /** Every reference the render resolved, in order (replayed per page). */
  readonly links: readonly LinkRef[];
  /** What the render read besides the references (lists, nested modules, …). */
  readonly reads: RenderReads;
}

/**
 * Keys of a list entry that answer for the rendering page: whether the
 * entry is the current page or above it, and a node's source items (a query
 * may depend on the page).
 */
const PAGE_ENTRY_KEYS: ReadonlySet<string> = new Set([
  "is_current",
  "is_ancestor",
  "items",
  "has_items",
  "count_items",
]);

/** Ids of field arrays: unique across caches, so a cache never mistakes one for another. */
let fieldsIds = 0;

/** The chrome renders of one batch of pages (see the file header). */
export class ChromeRenders {
  readonly #kept = new Map<string, Kept>();
  /** Keys whose render read the page: rendered anew every time. */
  readonly #pageBound = new Set<string>();
  /** A short id per distinct module template text (its fingerprint in a key). */
  readonly #texts = new Map<string, number>();
  /** A short id per fields array (a module's fields are one array, shared by its variants). */
  readonly #fields = new WeakMap<object, number>();
  #renders = 0;
  #reused = 0;

  /**
   * The module's template and fields as a key part: the text itself (by a
   * short id, not by its id in the database), so a key never stands for
   * another template.
   */
  moduleKey(html: string, fields: object | undefined): string {
    let text = this.#texts.get(html);
    if (text === undefined) {
      text = this.#texts.size;
      this.#texts.set(html, text);
    }
    if (fields === undefined) return `${text}:-`;
    let f = this.#fields.get(fields);
    if (f === undefined) {
      f = fieldsIds;
      fieldsIds += 1;
      this.#fields.set(fields, f);
    }
    return `${text}:${f}`;
  }

  /**
   * The render of a layout module for one page: a kept one when a page
   * with the same `key` rendered it without reading anything of its own,
   * else `renderWith(inputs)`.
   *
   * @param key the module, its content values, its block, its refusal rule
   *   and the page's variant: everything the render reads besides `inputs`.
   * @param inputs the page's list view and link resolver.
   */
  render(
    key: string,
    inputs: ChromeRenderInputs,
    renderWith: (inputs: ChromeRenderInputs) => ChromeRender,
  ): ChromeRender {
    const full = `${key}\u0000${inputs.lists ? "l" : "-"}${inputs.linkResolver ? "r" : "-"}`;
    const kept = this.#kept.get(full);
    if (kept !== undefined) {
      this.#reused += 1;
      // The page's link record gets what the render's resolutions left.
      for (const ref of kept.links) inputs.linkResolver?.resolve(ref);
      inputs.reads?.absorb(kept.reads);
      return kept.render;
    }
    this.#renders += 1;
    if (this.#pageBound.has(full)) return renderWith(inputs);
    let readsPage = false;
    const read = (): void => {
      readsPage = true;
    };
    const links: LinkRef[] = [];
    const issuesBefore = inputs.lists?.overlayIssues().length ?? 0;
    const captured = new RenderReads();
    const run = (): ChromeRender =>
      renderWith({
        ...(inputs.lists ? { lists: watchPageReads(inputs.lists, read) } : {}),
        ...(inputs.linkResolver ? { linkResolver: recordLinks(inputs.linkResolver, links) } : {}),
      });
    const render = inputs.reads ? inputs.reads.teeInto(captured, run) : run();
    // An overlay the page's list view refused is recorded on that view.
    if ((inputs.lists?.overlayIssues().length ?? 0) !== issuesBefore) readsPage = true;
    if (readsPage) this.#pageBound.add(full);
    else this.#kept.set(full, { render, links, reads: captured });
    return render;
  }

  /** How many renders ran and how many pages reused a kept one (tests, timings). */
  stats(): { readonly renders: number; readonly reused: number } {
    return { renders: this.#renders, reused: this.#reused };
  }
}

/** `resolver`, noting every reference it resolves in `into`. */
function recordLinks(resolver: LinkResolver, into: LinkRef[]): LinkResolver {
  return {
    resolve(ref) {
      into.push(ref);
      return resolver.resolve(ref);
    },
  };
}

/**
 * `lists` as the render sees it, calling `read` whenever the render reads
 * something that answers for the page rather than its variant: the page
 * itself, a source (query, system, plugin, paginated), or an entry's
 * {@link PAGE_ENTRY_KEYS} at any depth.
 */
function watchPageReads(lists: ListPageContext, read: () => void): ListPageContext {
  const value = (v: ScopeValue | undefined): ScopeValue | undefined => {
    if (v === undefined) return v;
    if (v.kind === "list") return { kind: "list", entries: v.entries.map(entry) };
    if (v.kind === "record") return { ...v, get: (key: string) => value(v.get(key)) };
    return v;
  };
  const entry = (e: ScopeEntry): ScopeEntry => {
    const propertyType = e.propertyType;
    return {
      ...e,
      get(key: string) {
        if (PAGE_ENTRY_KEYS.has(key)) read();
        return value(e.get(key));
      },
      ...(propertyType !== undefined
        ? {
            propertyType: (name: string) => {
              read();
              return propertyType(name);
            },
          }
        : {}),
    };
  };
  return {
    get pageId() {
      read();
      return lists.pageId;
    },
    resolveField(field: ListFieldSpec, v: unknown, holder: ListHolder): ListFieldResolution {
      if (field.bind === "source" || field.paginate !== undefined) read();
      const r = lists.resolveField(field, v, holder);
      return r.ok ? { ok: true, entries: r.entries.map(entry) } : r;
    },
    pageScope() {
      read();
      return lists.pageScope();
    },
    pagePropertyType(name) {
      read();
      return lists.pagePropertyType(name);
    },
    linkScope: (link, plugin) => value(lists.linkScope(link, plugin)) as ScopeValue,
    siteTextScope: () => value(lists.siteTextScope()) as ScopeValue,
    breadcrumbTrail() {
      read();
      return lists.breadcrumbTrail();
    },
    listedPages() {
      read();
      return lists.listedPages();
    },
    pluginSource(name) {
      read();
      return lists.pluginSource(name);
    },
    // Epic #1893 — a page-data region's markers name the page.
    sourceRegion(name) {
      read();
      return lists.sourceRegion(name);
    },
    overlayIssues() {
      read();
      return lists.overlayIssues();
    },
    pagination() {
      read();
      return lists.pagination();
    },
    truncatedLists() {
      read();
      return lists.truncatedLists();
    },
  };
}
