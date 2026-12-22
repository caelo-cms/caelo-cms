// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — the declared page data of one batch of pages
 * (docs/plugin-page-data.md). The batch's markup says which declared
 * sources its pages show (`{{#name}}` or a window of it, `{{#name.after_N}}`,
 * a list field over the source, a shared list type whose node generates
 * from it); those are read with
 * `readDeclaredSources`, one statement per source for the whole batch,
 * in the build's own transaction. No plugin code runs.
 *
 * Batch-size agnostic on purpose: Fast Stage (#1876) moves the call into
 * its read-ahead with batches of its own.
 */

import {
  type DeclaredSourcesRead,
  type DeclaredSourceUse,
  type PageDataView,
  pageDataReadKeys,
  readDeclaredSources,
} from "@caelo-cms/plugin-host";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  LIST_WINDOW_SUFFIX,
  type ListTypeDef,
  type PageUrlStyle,
  pageHrefForStyle,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { PUBLISHED_PAGES_FILTER } from "./page-output.js";

/** What a build reads page data with, the same for every batch. */
export interface BuildPageData {
  /** Every running declared source with its configuration answers. */
  readonly uses: readonly DeclaredSourceUse[];
  readonly view: PageDataView;
  /** URLs of the pages this build ships (a page link to any other drops its entry). */
  readonly pageUrls: (pageIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /**
   * Each shipped page's absolute public URL (its host included): a page
   * link to a page on another host is absolute (read.ts `publicUrls`).
   */
  readonly publicUrls: (pageIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /**
   * #1880 — what composing each page's address reads of the URL plugins'
   * own rows: a page whose declared source links another page shows that
   * page's URL, its host included, which no face of it holds.
   */
  readonly addressKeysOf: (
    pageIds: Iterable<string>,
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  /** Sources a shared list type generates entries from: shown wherever its lists are. */
  readonly everywhere: ReadonlySet<string>;
}

/** What a batch's pages read of declared sources. */
export interface BatchPageData extends DeclaredSourcesRead {
  /**
   * #1878 — per page, the read keys of the declared sources it shows (its
   * build record: plugin-host `pageDataReadKeys`). Every page of the read
   * is here, an empty list for a page that shows none.
   */
  readonly reads: ReadonlyMap<string, readonly string[]>;
}

/** The markup and fields one page of a batch renders. */
export interface PageDataPage {
  readonly pageId: string;
  readonly modules: ReadonlyArray<{
    readonly html: string;
    /** Parsed module fields; a list field bound to a source carries `source`. */
    readonly fields?: ReadonlyArray<object>;
  }>;
}

/** A section's open tag and the list it reads: `{{#name}}`, or a window of it (`{{#name.after_10}}`). */
const SECTION_OPEN_RE = new RegExp(
  `\\{\\{\\s*[#^]\\s*([a-z][a-z0-9_]*)(?:${LIST_WINDOW_SUFFIX})?\\s*\\}\\}`,
  "g",
);

/** The declared source names `html` opens a section (or a window) over. */
export function sectionNamesIn(html: string, names: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  SECTION_OPEN_RE.lastIndex = 0;
  for (let m = SECTION_OPEN_RE.exec(html); m !== null; m = SECTION_OPEN_RE.exec(html)) {
    const name = m[1] as string;
    if (names.has(name)) out.add(name);
  }
  return [...out];
}

/** The plugin source a field binds (`source: { kind: "plugin", name }`), if any. */
function fieldSourceName(field: object): string | null {
  const s = (field as { readonly source?: unknown }).source;
  if (typeof s !== "object" || s === null) return null;
  const { kind, name } = s as { kind?: unknown; name?: unknown };
  return kind === "plugin" && typeof name === "string" ? name : null;
}

/** The plugin sources shared list types generate entries from (`source: { kind: "plugin" }` nodes). */
export function listTypeSourceNames(types: Iterable<{ readonly def: ListTypeDef }>): Set<string> {
  const out = new Set<string>();
  for (const t of types) {
    for (const node of Object.values(t.def.nodes)) {
      const name = node.source ? fieldSourceName({ source: node.source }) : null;
      if (name !== null) out.add(name);
    }
  }
  return out;
}

/**
 * Read the declared sources the batch's pages show. `shared` is markup
 * every page of the batch may render (nested modules, loaded for the
 * batch as a whole).
 */
export async function readBatchPageData(
  tx: TransactionRunner,
  data: BuildPageData,
  pages: readonly PageDataPage[],
  shared: ReadonlyArray<{ readonly html: string }>,
): Promise<BatchPageData> {
  const names = new Set(data.uses.map((u) => u.source.name));
  const forAll = new Set([...data.everywhere].filter((n) => names.has(n)));
  for (const m of shared) for (const n of sectionNamesIn(m.html, names)) forAll.add(n);
  const shown = new Map<string, Set<string>>();
  for (const page of pages) {
    const own = new Set(forAll);
    for (const m of page.modules) {
      for (const n of sectionNamesIn(m.html, names)) own.add(n);
      for (const f of m.fields ?? []) {
        const n = fieldSourceName(f);
        if (n !== null && names.has(n)) own.add(n);
      }
    }
    if (own.size > 0) shown.set(page.pageId, own);
  }
  const used = new Set([...shown.values()].flatMap((s) => [...s]));
  const read = await readDeclaredSources(tx, {
    pageIds: [...shown.keys()],
    uses: data.uses.filter((u) => used.has(u.source.name)),
    view: data.view,
    pageUrls: data.pageUrls,
    publicUrls: data.publicUrls,
  });
  // A page keeps only what it shows: another page's source is none of its data.
  for (const [pageId, bySource] of read.entries) {
    const own = shown.get(pageId);
    for (const name of Object.keys(bySource)) if (!own?.has(name)) delete bySource[name];
  }
  const byName = new Map(data.uses.map((u) => [u.source.name, u]));
  // The pages the shown sources link: their URLs carry their hosts.
  const linkedOf = (pageId: string) =>
    [...(shown.get(pageId) ?? [])].flatMap((n) => [...(read.linked.get(pageId)?.get(n) ?? [])]);
  const addresses = await data.addressKeysOf(new Set(pages.flatMap((p) => linkedOf(p.pageId))));
  const reads = new Map<string, readonly string[]>();
  for (const page of pages) {
    reads.set(page.pageId, [
      ...pageDataReadKeys(page.pageId, shown.get(page.pageId) ?? [], byName, read),
      ...linkedOf(page.pageId).flatMap((id) => addresses.get(id) ?? []),
    ]);
  }
  return {
    entries: read.entries,
    keys: read.keys,
    linked: read.linked,
    reads,
    cut: read.cut.flatMap((c) => {
      if (!c.siteWide) return shown.get(c.pageId)?.has(c.source) === true ? [c] : [];
      // A site source's cut names the first page that shows it.
      const first = [...shown].find(([, own]) => own.has(c.source))?.[0];
      return first === undefined ? [] : [{ ...c, pageId: first }];
    }),
  };
}

/**
 * The URLs of the pages a build of `env` ships, for page links in declared
 * sources: a link to a page the build does not ship (a draft, a deleted
 * page) drops its entry instead of linking a 404. So does a link to the
 * site's 404 page (`notFoundPageId`): it ships as /404.html, never at its
 * own path (#802, #1305).
 */
export function buildPageUrls(
  tx: TransactionRunner,
  env: "dev" | "staging" | "production",
  style: PageUrlStyle,
  notFoundPageId: string | null,
): (pageIds: readonly string[]) => Promise<ReadonlyMap<string, string>> {
  const statusFilter = env === "dev" ? sql.raw("") : PUBLISHED_PAGES_FILTER;
  return async (pageIds) => {
    const ids = pageIds.filter((id) => id !== notFoundPageId);
    if (ids.length === 0) return new Map();
    const rows = (await tx.execute(sql`
      SELECT p.id::text AS id, p.current_path
      FROM pages p
      WHERE p.id = ANY(${uuidArray(ids)}) AND p.deleted_at IS NULL
        AND p.chat_branch_id IS NULL${statusFilter}
    `)) as unknown as { id: string; current_path: string }[];
    return new Map(rows.map((r) => [r.id, pageHrefForStyle(r.current_path, style)]));
  };
}

/**
 * The absolute public URLs of the pages a build of `env` ships, from core's
 * one URL builder (`resolve`: the build services' `resolvePublicPageUrls`,
 * the URL composition's host slot included), each page's own address: a
 * canonical override names another page and is no link target.
 */
export function buildPublicUrls(
  tx: TransactionRunner,
  env: "dev" | "staging" | "production",
  urlContext: { readonly siteBaseUrl: string; readonly pageUrlStyle: PageUrlStyle },
  resolve: (
    pages: Array<{
      id: string;
      slug: string;
      currentPath: string;
      canonicalOverride: string | null;
    }>,
    urlContext: { readonly siteBaseUrl: string; readonly pageUrlStyle: PageUrlStyle },
  ) => Promise<ReadonlyMap<string, string>>,
): (pageIds: readonly string[]) => Promise<ReadonlyMap<string, string>> {
  const statusFilter = env === "dev" ? sql.raw("") : PUBLISHED_PAGES_FILTER;
  return async (pageIds) => {
    if (pageIds.length === 0) return new Map();
    const rows = (await tx.execute(sql`
      SELECT p.id::text AS id, p.slug, p.current_path
      FROM pages p
      WHERE p.id = ANY(${uuidArray(pageIds)}) AND p.deleted_at IS NULL
        AND p.chat_branch_id IS NULL${statusFilter}
    `)) as unknown as { id: string; slug: string; current_path: string }[];
    return resolve(
      rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        currentPath: r.current_path,
        canonicalOverride: null,
      })),
      urlContext,
    );
  };
}
