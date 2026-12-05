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
 * #1875 D3 — the holes. A render that read the page only through an entry's
 * `is_current` or `is_ancestor` (a menu marking where the page is), on a
 * list whose entries do not depend on the page (a shared or local list,
 * not a query, a system source or a paginated one), is kept as a variant
 * of its key together with those questions and their answers: which
 * field resolution, which entry (by index and id, key by key) and which
 * flag. A later page with the same key asks the same questions of its own
 * list view, in the same order; when every answer is the one recorded, the
 * variant is that page's render. A menu therefore renders once per entry
 * that is current or above the page, and once for every page it does not
 * lead to, per layout module, content and variant. The breadcrumb trail
 * and a plugin's language switcher read the page itself: they render per
 * page, as before.
 *
 * Why a variant whose answers match is the page's render: the render is
 * deterministic, and its control flow depends on the page only through
 * what it asked of the page. It asked the recorded questions in order and
 * nothing else of the page (any other page read keeps the key from having
 * variants). The answers to the list resolutions themselves are the
 * variant's, not the page's: the field resolves an entry list that does
 * not depend on the page (the argument of the kept renders above), and the
 * ids along every path are compared besides. So up to its first question
 * the render runs alike; when the first answer is the same it runs alike
 * up to the second, and so on to the end: the same path, the same
 * questions, the same bytes.
 *
 * What a render leaves beside its bytes is the page's: the questions are
 * asked of a fresh view of the page (`answersView`) with a resolver and a
 * read sink of its own, so asking records nothing on the page's record.
 * A flag's check resolves links (the page's own URL, the entry's) and
 * reads the page's ancestors, which depends on the page: the variant keeps
 * its other resolutions and reads only (a check's reads skip its capture,
 * `RenderReads.untee`), and the page takes what its own matching attempt
 * resolved and read. The build record's reads are then exactly the full
 * render's, and the link record holds the same resolutions its readers
 * take from it (the unpublished and cross-variant reports, per target);
 * where in the page's renders the list view resolves its own URL can move,
 * as a list view keeps that answer once it has it.
 *
 * The cache lives as long as its owner keeps it: the static generator keeps
 * one per batch of pages, whose list context, nested modules and plugin
 * answers are fixed for the batch. The editor preview renders one page and
 * keeps none.
 */

import { RenderReads, type SwitchedReads } from "./build-record/reads.js";
import type {
  LinkRef,
  LinkResolver,
  ObservedLinkResolution,
  RecordingLinkResolver,
} from "./link-refs.js";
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
  /**
   * #1875 D3 — a fresh list view of the page, each call, as a variant's
   * questions are asked of it: the same page, but with its own link
   * resolver and read sink, so asking leaves nothing on the page's record;
   * what the matching attempt resolved and read is then taken as the
   * page's own. Absent: no variants (each render that read the page
   * renders anew).
   */
  readonly answersView?: () => AnswersView;
}

/**
 * #1875 D3 — the page's list view a variant's questions are asked of, the
 * resolver it resolves with and the sink both record reads into (each
 * created with it), so an answer's resolutions and reads become the page's.
 */
export interface AnswersView {
  readonly lists: ListPageContext;
  readonly resolver: RecordingLinkResolver;
  readonly reads: SwitchedReads;
}

/** A render kept for the pages that render it alike. */
interface Kept {
  readonly render: ChromeRender;
  /** Every reference the render resolved, in order (replayed per page). */
  readonly links: readonly LinkRef[];
  /**
   * #1875 D3 — the positions in `links` the list view resolved while it
   * answered a flag (whether an entry is current or above the page). Those
   * depend on the page (an entry that names the page is answered without
   * resolving): a page handed the render resolves its own instead.
   */
  readonly checkAt?: ReadonlySet<number>;
  /** What the render read besides the references (lists, nested modules, …). */
  readonly reads: RenderReads;
}

/** One step from a field resolution to an entry: an entry by index and id, or a key. */
type Step = { readonly index: number; readonly id: string } | { readonly key: string };

/** A list field the render resolved (asked again, alike, of the next page). */
interface Resolution {
  readonly field: ListFieldSpec;
  readonly value: unknown;
  readonly holder: ListHolder;
}

/** A page answer the render read: a flag of the entry at `path` of resolution `call`. */
interface Question {
  readonly call: number;
  readonly path: readonly Step[];
  readonly key: string;
  /** The answer: `t`, `f` or `u` (undefined). */
  readonly answer: string;
}

/** A render kept with the page answers it read (#1875 D3, the file header). */
interface Variant extends Kept {
  readonly resolutions: readonly Resolution[];
  readonly questions: readonly Question[];
}

/** What a watched render read of the page (#1875 D3). */
class PageAnswers {
  /** It read something of the page no variant can ask again. */
  bound = false;
  /** Positions (from the render's first resolution) the list view resolved while answering a flag. */
  readonly checkAt = new Set<number>();
  readonly resolutions: Resolution[] = [];
  readonly questions: Question[] = [];
}

/** Entry flags a variant asks again; the other page keys bind the render to the page. */
const ASKED_AGAIN: ReadonlySet<string> = new Set(["is_current", "is_ancestor"]);

/** Variants kept per key at most; a key that needs more renders per page. */
const MAX_VARIANTS = 64;

/** A flag's answer as a variant compares it, or null when it is no flag. */
function answerOf(v: ScopeValue | undefined): string | null {
  if (v === undefined) return "u";
  if (v.kind === "bool" && v.plugin === undefined) return v.value ? "t" : "f";
  return null;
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
  /** #1875 D3 — renders kept with the page answers they read. */
  readonly #variants = new Map<string, Variant[]>();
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
      replayLinks(kept, inputs);
      inputs.reads?.absorb(kept.reads);
      return kept.render;
    }
    const match = inputs.answersView ? this.#matching(full, inputs.answersView) : undefined;
    if (match !== undefined) {
      const variant = match.variant;
      this.#reused += 1;
      replayLinks(variant, inputs);
      // What the flags' checks resolve and read on this page: an entry that
      // names the rendering page is answered without resolving, and whether
      // an entry is above the page reads the page's ancestors, so this
      // page's checks resolve and read other things than the variant's did.
      for (const ref of match.checked) inputs.linkResolver?.resolve(ref);
      inputs.reads?.absorb(match.reads);
      inputs.reads?.absorb(variant.reads);
      return variant.render;
    }
    this.#renders += 1;
    if (this.#pageBound.has(full)) return renderWith(inputs);
    const answers = new PageAnswers();
    const links: LinkRef[] = [];
    // #1875 D3 — what the render resolved on the page's record, the list
    // view's resolutions (a menu entry's link) included, in order: the page
    // a kept render is handed to gets the same record. A resolver that
    // keeps no record has only the template's resolutions noted.
    const observed = recordOf(inputs.linkResolver);
    const observedBefore = observed?.length ?? 0;
    const issuesBefore = inputs.lists?.overlayIssues().length ?? 0;
    const captured = new RenderReads();
    const run = (): ChromeRender =>
      renderWith({
        ...(inputs.lists
          ? {
              lists: watchPageReads(inputs.lists, answers, {
                observed,
                from: observedBefore,
                reads: inputs.reads,
              }),
            }
          : {}),
        ...(inputs.linkResolver ? { linkResolver: recordLinks(inputs.linkResolver, links) } : {}),
      });
    const render = inputs.reads ? inputs.reads.teeInto(captured, run) : run();
    if (observed !== null) {
      links.length = 0;
      for (const o of observed.slice(observedBefore)) links.push(o.ref);
    }
    // An overlay the page's list view refused is recorded on that view.
    if ((inputs.lists?.overlayIssues().length ?? 0) !== issuesBefore) answers.bound = true;
    if (answers.bound || (answers.questions.length > 0 && inputs.answersView === undefined)) {
      this.#pageBound.add(full);
    } else if (answers.questions.length === 0) {
      this.#kept.set(full, { render, links, reads: captured, checkAt: answers.checkAt });
    } else {
      const variants = this.#variants.get(full) ?? [];
      if (variants.length >= MAX_VARIANTS) {
        this.#pageBound.add(full);
      } else {
        variants.push({
          render,
          links,
          reads: captured,
          checkAt: answers.checkAt,
          resolutions: answers.resolutions,
          questions: answers.questions,
        });
        this.#variants.set(full, variants);
      }
    }
    return render;
  }

  /**
   * #1875 D3 — the variant of `full` whose questions `lists` answers alike,
   * asked in order (the file header says why that is the page's render).
   */
  #matching(
    full: string,
    view: () => AnswersView,
  ):
    | {
        readonly variant: Variant;
        readonly checked: readonly LinkRef[];
        readonly reads: RenderReads;
      }
    | undefined {
    const variants = this.#variants.get(full);
    if (variants === undefined) return undefined;
    for (const [at, v] of variants.entries()) {
      // A fresh view per attempt: a list view keeps what it resolved (the
      // page's own URL, an entry's flag), so an earlier attempt's answers
      // would hide this one's resolutions and reads.
      const { lists, resolver, reads } = view();
      const resolved = new Map<Resolution, ListFieldResolution>();
      const resolve = (r: Resolution): ListFieldResolution => {
        let hit = resolved.get(r);
        if (hit === undefined) {
          hit = lists.resolveField(r.field, r.value, r.holder);
          resolved.set(r, hit);
        }
        return hit;
      };
      const attempt = new RenderReads();
      reads.into = attempt;
      try {
        if (v.questions.every((q) => answerAgain(resolve, v.resolutions, q))) {
          // The variant most pages take is asked first next time.
          if (at > 0) variants.unshift(...variants.splice(at, 1));
          return {
            variant: v,
            checked: resolver.observed.map((o) => o.ref),
            reads: attempt,
          };
        }
      } finally {
        reads.into = null;
      }
    }
    return undefined;
  }

  /** How many renders ran and how many pages reused a kept one (tests, timings). */
  stats(): { readonly renders: number; readonly reused: number } {
    return { renders: this.#renders, reused: this.#reused };
  }
}

/**
 * A kept render's resolutions, resolved again for the page it is handed
 * to, but for those a flag's check made (#1875 D3): the page resolves its
 * own checks' (`ChromeRenders.render`).
 */
function replayLinks(kept: Kept, inputs: ChromeRenderInputs): void {
  const resolver = inputs.linkResolver;
  if (resolver === undefined) return;
  for (const [i, ref] of kept.links.entries()) {
    if (!kept.checkAt?.has(i)) resolver.resolve(ref);
  }
}

/** The record of a recording resolver (the build's and the tests'), or null. */
function recordOf(resolver: LinkResolver | undefined): readonly ObservedLinkResolution[] | null {
  const observed = (resolver as Partial<RecordingLinkResolver> | undefined)?.observed;
  return observed === undefined ? null : observed;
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

/** Where an entry was reached from: a recorded resolution and the steps to it; null when it is not. */
type At = { readonly call: number; readonly path: readonly Step[] } | null;

/**
 * #1875 D3 — ask a recorded question of another page's list view: resolve
 * the field alike (once per page, `resolve`), walk the path, comparing the
 * entry ids, and compare the flag's answer.
 */
function answerAgain(
  resolve: (r: Resolution) => ListFieldResolution,
  resolutions: readonly Resolution[],
  q: Question,
): boolean {
  const r = resolutions[q.call];
  if (r === undefined) return false;
  const resolution = resolve(r);
  if (!resolution.ok) return false;
  let entries: readonly ScopeEntry[] | null = resolution.entries;
  let entry: ScopeEntry | null = null;
  let record: ScopeValue | undefined;
  for (const step of q.path) {
    if ("index" in step) {
      const next: ScopeEntry | undefined = entries?.[step.index];
      if (next === undefined || next.id !== step.id) return false;
      entry = next;
      entries = null;
      record = undefined;
    } else {
      const v: ScopeValue | undefined =
        record !== undefined && record.kind === "record"
          ? record.get(step.key)
          : entry?.get(step.key);
      entry = null;
      entries = v?.kind === "list" ? v.entries : null;
      record = v?.kind === "record" ? v : undefined;
    }
  }
  if (entry === null) return false;
  return answerOf(entry.get(q.key)) === q.answer;
}

/**
 * `lists` as the render sees it. A read of something that answers for the
 * page rather than its variant binds the render to the page (`bound`): the
 * page itself, a source (query, system, plugin, paginated), an entry's
 * {@link PAGE_ENTRY_KEYS} other than the flags a variant asks again, or a
 * flag on an entry no recorded resolution leads to. #1875 D3 — a flag on
 * an entry of a resolution that does not depend on the page is recorded as
 * a question (resolution, path, flag, answer) instead.
 */
function watchPageReads(
  lists: ListPageContext,
  answers: PageAnswers,
  record: {
    readonly observed: readonly ObservedLinkResolution[] | null;
    readonly from: number;
    /** The page's reads: a flag's check reads into them only, never into the kept render's. */
    readonly reads: RenderReads | undefined;
  },
): ListPageContext {
  const bind = (): void => {
    answers.bound = true;
  };
  const value = (v: ScopeValue | undefined, at: At): ScopeValue | undefined => {
    if (v === undefined) return v;
    if (v.kind === "list")
      return {
        kind: "list",
        entries: v.entries.map((e, index) =>
          entry(e, at === null ? null : { call: at.call, path: [...at.path, { index, id: e.id }] }),
        ),
      };
    if (v.kind === "record")
      return {
        ...v,
        get: (key: string) =>
          value(v.get(key), at === null ? null : { call: at.call, path: [...at.path, { key }] }),
      };
    return v;
  };
  const entry = (e: ScopeEntry, at: At): ScopeEntry => {
    const propertyType = e.propertyType;
    return {
      ...e,
      get(key: string) {
        if (PAGE_ENTRY_KEYS.has(key)) {
          const before = record.observed?.length ?? 0;
          const v = record.reads ? record.reads.untee(() => e.get(key)) : e.get(key);
          // What a flag's check resolves depends on the page (#1875 D3).
          const after = record.observed?.length ?? 0;
          for (let i = before; i < after; i += 1) answers.checkAt.add(i - record.from);
          const answer = ASKED_AGAIN.has(key) && at !== null ? answerOf(v) : null;
          if (answer === null || at === null) bind();
          else answers.questions.push({ call: at.call, path: at.path, key, answer });
          return value(v, null);
        }
        return value(
          e.get(key),
          at === null ? null : { call: at.call, path: [...at.path, { key }] },
        );
      },
      ...(propertyType !== undefined
        ? {
            propertyType: (name: string) => {
              bind();
              return propertyType(name);
            },
          }
        : {}),
    };
  };
  return {
    get pageId() {
      bind();
      return lists.pageId;
    },
    resolveField(field: ListFieldSpec, v: unknown, holder: ListHolder): ListFieldResolution {
      const pageBound = field.bind === "source" || field.paginate !== undefined;
      if (pageBound) bind();
      const r = lists.resolveField(field, v, holder);
      if (!r.ok) return r;
      if (pageBound) return { ok: true, entries: r.entries.map((e) => entry(e, null)) };
      const call = answers.resolutions.length;
      answers.resolutions.push({ field, value: v, holder });
      return {
        ok: true,
        entries: r.entries.map((e, index) => entry(e, { call, path: [{ index, id: e.id }] })),
      };
    },
    pageScope() {
      bind();
      return lists.pageScope();
    },
    pagePropertyType(name) {
      bind();
      return lists.pagePropertyType(name);
    },
    linkScope: (link, plugin) => value(lists.linkScope(link, plugin), null) as ScopeValue,
    siteTextScope: () => value(lists.siteTextScope(), null) as ScopeValue,
    breadcrumbTrail() {
      bind();
      return lists.breadcrumbTrail();
    },
    listedPages() {
      bind();
      return lists.listedPages();
    },
    pluginSource(name) {
      bind();
      return lists.pluginSource(name);
    },
    overlayIssues() {
      bind();
      return lists.overlayIssues();
    },
    pagination() {
      bind();
      return lists.pagination();
    },
    truncatedLists() {
      bind();
      return lists.truncatedLists();
    },
  };
}
