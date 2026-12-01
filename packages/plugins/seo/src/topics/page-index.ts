// SPDX-License-Identifier: MPL-2.0

/**
 * The seo plugin's index of the published site (#1759): per page its path,
 * title, page type, terms and the pages its content links to, kept from
 * core's page output (the content feed, #1843).
 *
 * It is what the topic and link tools read: how many published articles
 * carry a term, which pages link to a page, how many clicks a page is from
 * the home page. It describes what the site publishes, not drafts, which
 * is what those numbers are about. Derived state, rebuilt from the source:
 * a new plugin version or settings digest makes core's full pass deliver
 * every page again, and the feed handler answers only rows that changed.
 *
 * Links in the layout (menus, footers) are left out: they link every page
 * from every page and would drown what the content says about a page.
 */

import type {
  ContentFeedAnswer,
  ContentFeedArgs,
  PageOutputFacts,
  PluginContextTier1,
} from "@caelo-cms/plugin-sdk";

type Ctx = PluginContextTier1;

/** The plugin's table of published pages (its `adminSchema`). */
export const PAGE_INDEX_TABLE = "page_index";

/** Content links kept per page: enough for every page an article links to. */
export const MAX_LINKS_PER_PAGE = 200;

/** Rows read or written per store call. */
const STORE_CHUNK = 1000;

/** One row of {@link PAGE_INDEX_TABLE}. */
export interface PageIndexRow {
  readonly id: string;
  readonly page_id: string;
  readonly path: string;
  readonly title: string;
  readonly page_type: string;
  /** Vocabulary slug → term item ids. */
  readonly terms: Readonly<Record<string, readonly string[]>>;
  /** Page ids the page's content links to, each once. */
  readonly links: readonly string[];
  /** Listed by search engines: not noindex, not the 404 page. */
  readonly indexable: boolean;
}

/** What a row holds of a page, before it has an id. */
export type PageIndexValues = Omit<PageIndexRow, "id">;

function adminQueryOf(ctx: Ctx) {
  if (!ctx.adminQuery)
    throw new Error("seo: its private storage grant (cms_admin_schema) is missing");
  return ctx.adminQuery;
}

/** A page's row values from its facts. */
export function rowOfFacts(f: PageOutputFacts): PageIndexValues {
  const links: string[] = [];
  for (const l of f.links) {
    if (l.zone === "layout" || l.targetPageId === null || l.targetPageId === f.pageId) continue;
    if (!links.includes(l.targetPageId)) links.push(l.targetPageId);
    if (links.length >= MAX_LINKS_PER_PAGE) break;
  }
  return {
    page_id: f.pageId,
    path: f.path,
    title: f.title,
    page_type: f.pageType ?? "",
    terms: f.terms,
    links,
    indexable: !f.noindex && !f.notFoundPage,
  };
}

/** Whether a stored row already says what `values` says. */
function same(row: Readonly<Record<string, unknown>>, values: PageIndexValues): boolean {
  return (
    row.path === values.path &&
    row.title === values.title &&
    row.page_type === values.page_type &&
    row.indexable === values.indexable &&
    JSON.stringify(row.terms) === JSON.stringify(values.terms) &&
    JSON.stringify(row.links) === JSON.stringify(values.links)
  );
}

/** The stored rows of these pages (pages the last Stage did not publish are absent). */
export async function rowsOf(ctx: Ctx, pageIds: readonly string[]): Promise<PageIndexRow[]> {
  const q = adminQueryOf(ctx);
  const out: PageIndexRow[] = [];
  for (let at = 0; at < pageIds.length; at += STORE_CHUNK) {
    out.push(
      ...(await q.list<typeof PAGE_INDEX_TABLE, PageIndexRow>(PAGE_INDEX_TABLE, {
        anyOf: { page_id: pageIds.slice(at, at + STORE_CHUNK) },
        limit: STORE_CHUNK,
      })),
    );
  }
  return out;
}

/**
 * The content-feed handler: the delivered pages' rows that changed (each
 * page comes with its stored row, `ownRows`), and on the last call of a
 * Stage or a full pass the pages the site no longer ships. Pure: core
 * stores the answer in bulk.
 */
export function feedPageIndex(args: ContentFeedArgs): ContentFeedAnswer {
  const upsert: { key: { page_id: string }; values: Record<string, unknown> }[] = [];
  for (const page of args.pages) {
    if (!page.output) continue;
    const { page_id, ...values } = rowOfFacts(page.output);
    const stored = page.ownRows[PAGE_INDEX_TABLE] ?? [];
    if (
      stored.length === 1 &&
      same(stored[0] as Readonly<Record<string, unknown>>, { page_id, ...values })
    )
      continue;
    upsert.push({ key: { page_id }, values });
  }
  const remove = args.final ? args.removed.map((page_id) => ({ page_id })) : [];
  if (upsert.length === 0 && remove.length === 0) return {};
  return {
    rows: {
      [PAGE_INDEX_TABLE]: {
        ...(upsert.length > 0 ? { upsert } : {}),
        ...(remove.length > 0 ? { delete: remove } : {}),
      },
    },
  };
}

/** Most rows the tools read: past it they say so instead of answering on part of the site. */
export const MAX_INDEXED_PAGES = 50_000;

/** Every indexed page, in pages of {@link STORE_CHUNK}. Loud past {@link MAX_INDEXED_PAGES}. */
export async function allIndexedPages(ctx: Ctx): Promise<PageIndexRow[]> {
  const q = adminQueryOf(ctx);
  const out: PageIndexRow[] = [];
  let afterId: string | undefined;
  for (;;) {
    const page = await q.list<typeof PAGE_INDEX_TABLE, PageIndexRow>(PAGE_INDEX_TABLE, {
      orderBy: "id",
      orderDir: "asc",
      limit: STORE_CHUNK,
      ...(afterId ? { afterId } : {}),
    });
    out.push(...page);
    if (page.length < STORE_CHUNK) return out;
    if (out.length >= MAX_INDEXED_PAGES) {
      throw new Error(
        `seo: the site has more than ${MAX_INDEXED_PAGES} published pages; topic and link suggestions read at most that many`,
      );
    }
    afterId = (page[page.length - 1] as PageIndexRow).id;
  }
}

/**
 * #1843 — the indexed pages search engines are kept from (noindex or the
 * 404 page): the whole-site part of the `pages` audit family reads them
 * once per Stage audit (robots.txt against noindex pages).
 */
export async function noindexPages(ctx: Ctx): Promise<{ pageId: string; path: string }[]> {
  const rows = await adminQueryOf(ctx).readByKeys<typeof PAGE_INDEX_TABLE, PageIndexRow>(
    PAGE_INDEX_TABLE,
    "indexable",
    [false],
  );
  return rows
    .map((r) => ({ pageId: r.page_id, path: r.path }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** A path with and without its trailing slash: the index keeps the page's path as it is. */
function spellings(path: string): string[] {
  return path === "/" ? [path] : [path.replace(/\/+$/, ""), `${path.replace(/\/+$/, "")}/`];
}

/**
 * #1843 — the indexed pages at these paths (path keys, without trailing
 * slash): the whole-site part of the structured-data family reads the
 * author pages articles name.
 */
export async function indexedPagesAt(
  ctx: Ctx,
  paths: readonly string[],
): Promise<{ pageId: string; path: string; indexable: boolean }[]> {
  const q = adminQueryOf(ctx);
  const values = [...new Set(paths.flatMap(spellings))];
  const out: { pageId: string; path: string; indexable: boolean }[] = [];
  for (let at = 0; at < values.length; at += STORE_CHUNK) {
    const rows = await q.readByKeys<typeof PAGE_INDEX_TABLE, PageIndexRow>(
      PAGE_INDEX_TABLE,
      "path",
      values.slice(at, at + STORE_CHUNK),
    );
    out.push(...rows.map((r) => ({ pageId: r.page_id, path: r.path, indexable: r.indexable })));
  }
  return out;
}
