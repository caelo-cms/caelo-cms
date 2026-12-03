// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step B (#1878) — a scan over the site's pages with a filter,
 * as the list resolver runs it and as the build record keeps it.
 *
 * A page query (`{"kind":"query"}`), the `children`, `siblings` and
 * `term_pages` sources and a `refers_to` query all pick pages from every
 * page of the render. Which ones they picked depends on every page, so a
 * reader cannot name them by key. The record keeps the filter instead, and
 * the planner asks, for every page whose face changed, whether the filter
 * held for it before or after the change: if neither, the reader shows the
 * same pages. {@link pageSetMatches} is the resolver's own filter, so the
 * planner evaluates exactly what the render evaluated. Order and limit are
 * not part of it: a page that matches can always move into a cut list,
 * so leaving them out only ever adds a page to a plan.
 */

import { pageRefsOfProperties } from "../lists/page-refs.js";

/** What a page set's filter reads of one page. */
export interface PageSetView {
  /** Published in the build: a query may return it. */
  readonly inBuild: boolean;
  /** Its language (`link-resolve` variant), or null when no plugin partitions it. */
  readonly variant: string | null;
  readonly pageTypeSlug: string;
  readonly parentId: string | null;
  /** `caelo:term/<listId>/<itemId>` */
  readonly terms: readonly string[];
  /** The pages its `page` properties name, by property. */
  refs(): ReadonlyMap<string, readonly string[]>;
}

/**
 * What of a page a query's order reads: enough to tell whether a page sorts
 * before the last one a cut list showed.
 */
export interface PageSortKey {
  readonly id: string;
  readonly f: string | null;
  readonly u: string;
  readonly t: string;
  /** The property a `prop_*` order sorts by. */
  readonly p?: unknown;
}

/**
 * How much of the set the reader showed: `paged` — one page of a paginated
 * list (every matching page can move the window); a cut — the first pages
 * in `order`, up to the page with sort key `last`. Absent: every page of
 * the set (the reader recorded each as an `entry:`).
 */
export type PageSetWindow = "paged" | { readonly order: string; readonly last: PageSortKey };

/** The filter of one scan over the pages (see the file header). */
export interface PageSetPredicate {
  /** The rendering page's variant: only pages of it qualify. Null: any page. */
  readonly variant: string | null;
  readonly pageType?: string;
  /** Present: the page's parent must be this page (null: top level). */
  readonly parent?: string | null;
  readonly terms?: { readonly ids: readonly string[]; readonly mode: "any" | "all" };
  /** The pages whose `property` names one of `targets`. */
  readonly refersTo?: { readonly property: string; readonly targets: readonly string[] };
  /** A page left out (the rendering page itself). */
  readonly exclude?: string;
  /** How much of the set the reader showed (not part of the filter). */
  readonly window?: PageSetWindow;
}

/** Whether `page` (with id `pageId`) is in the set `p`: the resolver's filter. */
export function pageSetMatches(p: PageSetPredicate, pageId: string, page: PageSetView): boolean {
  if (!page.inBuild) return false;
  if (p.variant !== null && page.variant !== p.variant) return false;
  if (p.pageType !== undefined && page.pageTypeSlug !== p.pageType) return false;
  if (p.parent !== undefined && page.parentId !== p.parent) return false;
  if (p.exclude !== undefined && pageId === p.exclude) return false;
  if (p.terms !== undefined && p.terms.ids.length > 0) {
    const has = (t: string) => page.terms.includes(t);
    if (p.terms.mode === "all" ? !p.terms.ids.every(has) : !p.terms.ids.some(has)) return false;
  }
  if (p.refersTo !== undefined) {
    const named = page.refs().get(p.refersTo.property) ?? [];
    if (!p.refersTo.targets.some((t) => named.includes(t))) return false;
  }
  return true;
}

/** A stable spelling of a predicate (dedup in a page's record, equality across builds). */
export function pageSetKey(p: PageSetPredicate): string {
  return JSON.stringify([
    p.variant,
    p.pageType ?? null,
    p.parent === undefined ? 0 : [p.parent],
    p.terms ? [p.terms.mode, [...p.terms.ids].sort()] : null,
    p.refersTo ? [p.refersTo.property, [...p.refersTo.targets].sort()] : null,
    p.exclude ?? null,
    p.window ?? null,
  ]);
}

/**
 * The part of a page's face a page set reads, as the record stores it: the
 * planner evaluates a reader's filters against a changed page's face from
 * the last build (it left the set?) and against its face now (it entered?).
 */
export interface StoredSetFace {
  readonly b: boolean;
  readonly v: string | null;
  readonly t: string;
  readonly p: string | null;
  readonly terms: readonly string[];
  readonly refs: Readonly<Record<string, readonly string[]>>;
  /**
   * Not read by a filter: the page's language group and path, so the
   * planner can name the group a page left (`group:`) and the address it
   * left (`path:`), which only the old face knows.
   */
  readonly g: string | null;
  readonly path: string;
}

/** The stored form of a page's set face. */
export function storedSetFace(page: {
  readonly inBuild: boolean;
  readonly variant: string | null;
  readonly group: string | null;
  readonly path: string;
  readonly pageTypeSlug: string;
  readonly parentId: string | null;
  readonly terms: readonly string[];
  readonly properties: Readonly<Record<string, unknown>>;
}): StoredSetFace {
  return {
    b: page.inBuild,
    v: page.variant,
    t: page.pageTypeSlug,
    p: page.parentId,
    terms: [...page.terms],
    refs: Object.fromEntries(pageRefsOfProperties(page.properties)),
    g: page.group,
    path: page.path,
  };
}

/** A stored face as the filter reads it. */
export function viewOfStoredFace(f: StoredSetFace): PageSetView {
  const refs = new Map(Object.entries(f.refs));
  return {
    inBuild: f.b,
    variant: f.v,
    pageTypeSlug: f.t,
    parentId: f.p,
    terms: f.terms,
    refs: () => refs,
  };
}
