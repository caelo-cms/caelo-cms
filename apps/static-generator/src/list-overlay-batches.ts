// SPDX-License-Identifier: MPL-2.0

/**
 * #1307 — the build's `list-resolve` overlays, asked per page batch
 * instead of once for the whole site.
 *
 * The whole-site call made international-site read every content
 * instance with its values, every module and every page in one answer: it
 * timed out under contention and grew with the site. A batch asks with
 * the union of its pages' scopes (`pageListOverlayScope`, the same scope
 * the editor preview sends for one page), per output variant of its
 * pages, so the answer costs what the batch costs.
 *
 * Two parts of a scope do not grow with the batch: every shared list
 * (each scope names them all) and, when a page generates page entries (a
 * query, children, breadcrumbs), every page of its variant with
 * properties. Those are asked once per variant and kept for the rest of
 * the build — their overlay values do not depend on which batch asks (the
 * overlay of a source depends only on that source, its stored rows and
 * the variants of the pages its links point at, list-resolve.ts in
 * international-site). Everything else — the batch's content instances
 * and the batch's own pages — is asked per batch and dropped with it, so
 * the build's memory does not grow with the site (#1271, #1301).
 *
 * All calls of one build share one pass id (`RenderScope.buildPassId`): a
 * plugin reads what no scope changes (its list types, every list, the
 * page types) once per build, not once per batch.
 */

import { createHash } from "node:crypto";
import type {
  BuildPluginServices,
  PluginListOverlays,
  ResolvedListOverlays,
} from "@caelo-cms/plugin-host";
import { overlayIssueOwner } from "@caelo-cms/plugin-host";
import {
  type ListOverlayIssue,
  type ListOverlayScope,
  type ListRenderData,
  type PluginMediaFacts,
  pageListOverlayScope,
  readKey,
  type ScopedModule,
} from "@caelo-cms/shared";
import { stableJson } from "./build-record/faces.js";

/** One page of a batch, as far as its overlay scope goes. */
export interface OverlayBatchPage {
  readonly pageId: string;
  /** Every module the page renders: placed, chrome, nested, content variants. */
  readonly modules: readonly ScopedModule[];
  /** The template's and the layout's HTML. */
  readonly markup: readonly string[];
  /** The stored content instances the page renders (variant content excluded). */
  readonly contentInstanceIds: readonly string[];
}

/**
 * Pages outside the batch one call asks for, at most: the generated-page
 * set of a large site goes in slices, so no single call carries the site.
 */
export const KEPT_PAGES_PER_CALL = 1_000;

/** One batch's overlays, and where its render notes the entries it refused. */
export interface BatchListOverlays {
  /** The answers the batch renders with; undefined when its pages need none. */
  readonly overlays: ResolvedListOverlays | undefined;
  /** Note entries this batch's render refused, attributed against this batch's own answers. */
  noteIssues(issues: readonly ListOverlayIssue[]): void;
}

/** One variant's overlay as plain JSON (the shape `PluginListOverlays` carries). */
interface VariantOverlay {
  values: Record<string, unknown>;
  hidden: string[];
}

/** What one variant asks in this batch. */
interface VariantAsk {
  listIds: Set<string>;
  contentInstanceIds: Set<string>;
  /** The batch's own pages of this variant. */
  ownPageIds: Set<string>;
  /** Other pages whose props the batch's pages can show (generated entries). */
  otherPageIds: Set<string>;
}

const PAGE_PROPS_RE = /^page\/([^/]+)\/props\//;
/** The list a shared list's overlay address names (`list/<id>/…`). */
const LIST_ADDRESS_RE = /^list\/([^/]+)\//;

/** The build's per-batch `list-resolve` overlays (see the file header). */
export class BuildListOverlays {
  readonly #plugins: BuildPluginServices;
  readonly #data: ListRenderData;
  readonly #passId: string;
  /** Per variant: whether the shared lists were answered. */
  readonly #listsAsked = new Set<string>();
  /** Per variant: the pages outside a batch whose props were answered (kept). */
  readonly #keptPages = new Map<string, Set<string>>();
  /** Per plugin, per variant: the kept part of its answers. */
  readonly #kept = new Map<string, Map<string, VariantOverlay>>();
  /** #1729 — what the media table says of the media the answers name (§4.5). */
  readonly #media = new Map<string, PluginMediaFacts>();
  readonly #issues: ListOverlayIssue[] = [];
  /** Per plugin, per variant: the refused addresses (what `reportListOverlayIssues` attributes by). */
  readonly #issueOwners = new Map<string, Map<string, VariantOverlay>>();

  /**
   * @param data the build's list render data without overlays.
   * @param passId one id for every call of this build.
   */
  constructor(plugins: BuildPluginServices, data: ListRenderData, passId: string) {
    this.#plugins = plugins;
    this.#data = data;
    this.#passId = passId;
  }

  /**
   * The overlays the batch's pages need (`overlays` undefined when none of
   * them shows anything an overlay can change: no plugin is asked then),
   * with the batch's own handle for the entries its render refuses.
   *
   * #1876 S3 — the next batch is asked while this one still renders
   * (read ahead in generate.ts), so the answers of "the current batch" are
   * not one slot of the build: each batch notes its refused entries
   * against its own answers, through the handle this returns.
   */
  async forBatch(pages: readonly OverlayBatchPage[]): Promise<BatchListOverlays> {
    const asks = this.#asksOf(pages);
    if (asks.size === 0) return this.#batchOf(undefined);
    const batch = new Map<string, Map<string, VariantOverlay>>();
    // In variant order, so a build asks the same calls every time.
    for (const [variant, ask] of [...asks].sort(([a], [b]) => a.localeCompare(b))) {
      for (const call of this.#callsOf(variant, ask)) {
        const answer = await this.#plugins.resolveListOverlays([variant], call.scope, this.#passId);
        this.#take(variant, answer, call.keep, batch);
      }
      this.#listsAsked.add(variant);
    }
    return this.#batchOf(this.#merge(new Set(asks.keys()), batch));
  }

  /** A batch's overlays and the handle that notes its refused entries against them. */
  #batchOf(overlays: ResolvedListOverlays | undefined): BatchListOverlays {
    return {
      overlays,
      noteIssues: (issues) => this.#note(overlays, issues),
    };
  }

  /**
   * #1880 — the shared lists' overlays of `variants`, asked before the build
   * plans and kept for its batches (they then ask only their own contents
   * and pages), as one digest per list that has overlay entries: the build
   * record's facts (`list:<id>`). A Stage compares them with the last
   * build's, so a list whose translations, hidden entries or linked
   * versions changed builds the pages that show it, whatever of the
   * plugin's or core's data it came from.
   */
  async listFacts(variants: Iterable<string>): Promise<Record<string, string>> {
    const listIds = [...this.#data.lists.keys()].sort();
    for (const variant of [...new Set(variants)].sort()) {
      if (this.#listsAsked.has(variant) || listIds.length === 0) continue;
      const answer = await this.#plugins.resolveListOverlays(
        [variant],
        { listIds, contentInstanceIds: [], pageIds: [] },
        this.#passId,
      );
      this.#take(variant, answer, new Set(), new Map());
      this.#listsAsked.add(variant);
    }
    // Null-prototype records: a plugin slug or a variant token is data,
    // even one named like an object property ("__proto__", "constructor").
    const record = <V>(): Record<string, V> => Object.create(null) as Record<string, V>;
    const perList = new Map<string, Record<string, Record<string, VariantOverlay>>>();
    const of = (address: string, slug: string, variant: string): VariantOverlay | null => {
      const id = LIST_ADDRESS_RE.exec(address)?.[1];
      if (id === undefined) return null;
      const byPlugin = perList.get(id) ?? record<Record<string, VariantOverlay>>();
      perList.set(id, byPlugin);
      const byVariant = byPlugin[slug] ?? record<VariantOverlay>();
      byPlugin[slug] = byVariant;
      const o = byVariant[variant] ?? { values: record<unknown>(), hidden: [] };
      byVariant[variant] = o;
      return o;
    };
    for (const [slug, byVariant] of this.#kept) {
      for (const [variant, o] of byVariant) {
        for (const [address, value] of Object.entries(o.values)) {
          const into = of(address, slug, variant);
          if (into) into.values[address] = value;
        }
        for (const address of o.hidden) of(address, slug, variant)?.hidden.push(address);
      }
    }
    const out: Record<string, string> = {};
    for (const [id, byPlugin] of perList) {
      for (const byVariant of Object.values(byPlugin))
        for (const o of Object.values(byVariant)) o.hidden.sort();
      out[readKey.list(id)] = createHash("sha256")
        .update(stableJson(byPlugin))
        .digest("base64url")
        .slice(0, 32);
    }
    return out;
  }

  /**
   * Note overlay entries a batch's render refused, for {@link issueReport},
   * each attributed to the plugin whose answer to that batch sent it.
   * Repeats (every batch re-prepares the kept list overlays) are folded.
   */
  #note(answers: ResolvedListOverlays | undefined, issues: readonly ListOverlayIssue[]): void {
    for (const issue of issues) {
      if (this.#issues.some((i) => i.address === issue.address && i.variant === issue.variant)) {
        continue;
      }
      this.#issues.push(issue);
      const owner = answers ? overlayIssueOwner(answers, issue) : null;
      if (owner === null) continue;
      const byVariant = this.#issueOwners.get(owner) ?? new Map<string, VariantOverlay>();
      const o = byVariant.get(issue.variant) ?? { values: {}, hidden: [] };
      o.hidden.push(issue.address);
      byVariant.set(issue.variant, o);
      this.#issueOwners.set(owner, byVariant);
    }
  }

  /**
   * Every refused entry of the build, with sources naming the plugin that
   * sent each one (for `reportListOverlayIssues`).
   */
  issueReport(): { issues: ListOverlayIssue[]; sources: ResolvedListOverlays } {
    return {
      issues: [...this.#issues],
      sources: { plugins: toPlugins(this.#issueOwners) },
    };
  }

  /** Per variant, what the batch's pages can show from lists. */
  #asksOf(pages: readonly OverlayBatchPage[]): Map<string, VariantAsk> {
    const asks = new Map<string, VariantAsk>();
    for (const page of pages) {
      const variant = this.#data.pageVariants?.get(page.pageId)?.variant;
      if (variant === undefined) continue;
      const scope: ListOverlayScope | null = pageListOverlayScope({
        pageId: page.pageId,
        data: this.#data,
        modules: page.modules,
        markup: page.markup,
        contentInstanceIds: page.contentInstanceIds,
      });
      if (scope === null) continue;
      const ask = asks.get(variant) ?? {
        listIds: new Set<string>(),
        contentInstanceIds: new Set<string>(),
        ownPageIds: new Set<string>(),
        otherPageIds: new Set<string>(),
      };
      for (const id of scope.listIds) ask.listIds.add(id);
      for (const id of scope.contentInstanceIds) ask.contentInstanceIds.add(id);
      for (const id of scope.pageIds) {
        if (id === page.pageId) ask.ownPageIds.add(id);
        else ask.otherPageIds.add(id);
      }
      asks.set(variant, ask);
    }
    return asks;
  }

  /**
   * The calls one variant makes for a batch: the batch's sources (and,
   * the first time, the shared lists), then the not yet kept pages
   * outside the batch in slices of {@link KEPT_PAGES_PER_CALL}.
   */
  #callsOf(
    variant: string,
    ask: VariantAsk,
  ): { scope: ListOverlayScope; keep: ReadonlySet<string> }[] {
    const kept = this.#keptPages.get(variant) ?? new Set<string>();
    this.#keptPages.set(variant, kept);
    const own = [...ask.ownPageIds].filter((id) => !kept.has(id) && !ask.otherPageIds.has(id));
    const others = [...ask.otherPageIds].filter((id) => !kept.has(id)).sort();
    const listIds = this.#listsAsked.has(variant) ? [] : [...ask.listIds].sort();
    const calls: { scope: ListOverlayScope; keep: ReadonlySet<string> }[] = [];
    const first = others.slice(0, KEPT_PAGES_PER_CALL);
    calls.push({
      scope: {
        listIds,
        contentInstanceIds: [...ask.contentInstanceIds].sort(),
        pageIds: [...own, ...first].sort(),
      },
      keep: new Set(first),
    });
    for (let at = KEPT_PAGES_PER_CALL; at < others.length; at += KEPT_PAGES_PER_CALL) {
      const slice = others.slice(at, at + KEPT_PAGES_PER_CALL);
      calls.push({
        scope: { listIds: [], contentInstanceIds: [], pageIds: slice },
        keep: new Set(slice),
      });
    }
    for (const id of others) kept.add(id);
    return calls.filter(
      (c) =>
        c.scope.listIds.length + c.scope.contentInstanceIds.length + c.scope.pageIds.length > 0,
    );
  }

  /** Split one answer into the part kept for the build and the batch's part. */
  #take(
    variant: string,
    answer: ResolvedListOverlays,
    keepPages: ReadonlySet<string>,
    batch: Map<string, Map<string, VariantOverlay>>,
  ): void {
    for (const [id, facts] of Object.entries(answer.media ?? {})) this.#media.set(id, facts);
    for (const plugin of answer.plugins) {
      const overlay = plugin.overlays[variant];
      if (!overlay) continue;
      const kept = slot(this.#kept, plugin.slug, variant);
      const mine = slot(batch, plugin.slug, variant);
      for (const [address, value] of Object.entries(overlay.values)) {
        const page = PAGE_PROPS_RE.exec(address)?.[1];
        const keep = address.startsWith("list/") || (page !== undefined && keepPages.has(page));
        (keep ? kept : mine).values[address] = value;
      }
      for (const address of overlay.hidden) {
        (address.startsWith("list/") ? kept : mine).hidden.push(address);
      }
    }
  }

  /** The kept and the batch's answers of `variants`, per plugin. */
  #merge(
    variants: ReadonlySet<string>,
    batch: Map<string, Map<string, VariantOverlay>>,
  ): ResolvedListOverlays {
    const merged = new Map<string, Map<string, VariantOverlay>>();
    for (const source of [this.#kept, batch]) {
      for (const [slug, byVariant] of source) {
        for (const [variant, o] of byVariant) {
          if (!variants.has(variant)) continue;
          const into = slot(merged, slug, variant);
          Object.assign(into.values, o.values);
          into.hidden.push(...o.hidden);
        }
      }
    }
    return {
      plugins: toPlugins(merged),
      ...(this.#media.size > 0 ? { media: Object.fromEntries(this.#media) } : {}),
    };
  }
}

function slot(
  m: Map<string, Map<string, VariantOverlay>>,
  slug: string,
  variant: string,
): VariantOverlay {
  const byVariant = m.get(slug) ?? new Map<string, VariantOverlay>();
  m.set(slug, byVariant);
  const o = byVariant.get(variant) ?? { values: {}, hidden: [] };
  byVariant.set(variant, o);
  return o;
}

function toPlugins(m: Map<string, Map<string, VariantOverlay>>): PluginListOverlays[] {
  return [...m.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slug, byVariant]) => ({ slug, overlays: Object.fromEntries(byVariant) }));
}
