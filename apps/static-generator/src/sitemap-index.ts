// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1879) — the sitemap as an index with parts.
 *
 * One `<urlset>` holds at most 50,000 URLs and 50 MB, so a large site with
 * paginated overviews outgrows a single sitemap. `sitemap.xml` is a
 * `<sitemapindex>`, and the pages' entries live in parts by page-id bucket.
 * The number of parts follows the site's size: one part up to
 * {@link SITEMAP_PART_URLS} URLs, then 16 (a page's part is its id's first
 * hex digit), then 256 (its first two), so a part holds about 2,000 URLs at
 * most and stays far below the protocol's limit until millions of pages.
 * Within one size a page stays in its part, and a Stage that changes one
 * page writes that part and the index, nothing else of the sitemap. A Stage
 * that crosses a size writes every part anew under its new name (the old
 * parts leave the build with it); that is a few files, once.
 *
 * The news and video sitemaps (#1761) are split the same way under their
 * own stems (`sitemap-news-<b>.xml`), each part kept when its bytes are the
 * last Stage's, and robots.txt lists their parts.
 *
 * robots.txt names the index, as it named the sitemap before. Every reader
 * of the sitemap (the plugin-data build, the quality checks) reads the
 * index and its parts through {@link readWholeSitemap} or
 * {@link sitemapPartIn}.
 */

/** The file robots.txt names: the index. */
export const SITEMAP_INDEX_FILE = "sitemap.xml";

/** About how many URLs a part holds before the sitemap is split further. */
export const SITEMAP_PART_URLS = 2_000;

/** How many hex digits of a page id name its part: one part, 16 or 256. */
export type SitemapSplit = 0 | 1 | 2;

const PART_FILE = /^sitemap-pages(?:-([0-9a-f]{1,2}))?\.xml$/;

/** The split for a sitemap of `urlCount` URLs. */
export function sitemapSplitFor(urlCount: number, partUrls = SITEMAP_PART_URLS): SitemapSplit {
  if (urlCount <= partUrls) return 0;
  if (urlCount <= 16 * partUrls) return 1;
  return 2;
}

/**
 * About how many URLs a part holds in this run: {@link SITEMAP_PART_URLS},
 * or the count `CAELO_SITEMAP_PART_URLS` sets (tests split small sites).
 */
export function sitemapPartUrlsOf(env: Readonly<Record<string, string | undefined>>): number {
  const set = env.CAELO_SITEMAP_PART_URLS;
  if (set === undefined) return SITEMAP_PART_URLS;
  const n = Number(set);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(
      `static-generator: CAELO_SITEMAP_PART_URLS must be a whole number of URLs, not "${set}"`,
    );
  return n;
}

/** The part that holds a page's entries under a split. */
export function sitemapPartOf(
  pageId: string,
  split: SitemapSplit,
  stem: string = "sitemap-pages",
): string {
  if (split === 0) return `${stem}.xml`;
  const bucket = pageId.slice(0, split).toLowerCase();
  if (!/^[0-9a-f]+$/.test(bucket))
    throw new Error(`sitemap-index: page id "${pageId}" does not start with hex digits`);
  return `${stem}-${bucket}.xml`;
}

/**
 * Every file a sitemap of `stem` can be written as, at any split: the
 * whole one, its 16 parts and its 256 parts (a reader that lists the
 * files a build carries asks for each).
 */
export function sitemapPartNames(stem: string): string[] {
  const hex = [..."0123456789abcdef"];
  return [
    `${stem}.xml`,
    ...hex.map((a) => `${stem}-${a}.xml`),
    ...hex.flatMap((a) => hex.map((b) => `${stem}-${a}${b}.xml`)),
  ];
}

/** True for a sitemap part's file name. */
export function isSitemapPart(relPath: string): boolean {
  return PART_FILE.test(relPath);
}

function xmlText(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** One part as the index lists it. */
export interface SitemapPartRef {
  readonly file: string;
  /** The latest `<lastmod>` of its entries; null when none has one. */
  readonly lastmod: string | null;
}

/** The index over `parts`, in file order. */
export function sitemapIndexXml(siteBaseUrl: string, parts: readonly SitemapPartRef[]): string {
  const base = siteBaseUrl.replace(/\/$/, "");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...[...parts]
      .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
      .flatMap((p) => [
        "  <sitemap>",
        `    <loc>${xmlText(`${base}/${p.file}`)}</loc>`,
        ...(p.lastmod !== null ? [`    <lastmod>${xmlText(p.lastmod)}</lastmod>`] : []),
        "  </sitemap>",
      ]),
    "</sitemapindex>",
    "",
  ].join("\n");
}

/** The latest `<lastmod>` among sitemap entry lines (ISO dates compare as text). */
export function latestLastmod(lines: readonly string[]): string | null {
  let latest: string | null = null;
  for (const line of lines) {
    const m = /<lastmod>([^<]+)<\/lastmod>/.exec(line);
    if (m?.[1] !== undefined && (latest === null || m[1] > latest)) latest = m[1];
  }
  return latest;
}

/** The part files an index lists, by their file names. */
export function sitemapPartFiles(indexXml: string): string[] {
  const out: string[] = [];
  for (const m of indexXml.matchAll(/<sitemap>\s*<loc>([^<]+)<\/loc>/g)) {
    const loc = (m[1] ?? "").replace(/&amp;/g, "&");
    const file = loc.slice(loc.lastIndexOf("/") + 1);
    if (isSitemapPart(file)) out.push(file);
  }
  return out;
}

/**
 * The part of an index that holds a page's entries, by the split its parts'
 * names show; null when the index lists no part.
 */
export function sitemapPartIn(indexXml: string, pageId: string): string | null {
  const [first] = sitemapPartFiles(indexXml);
  if (first === undefined) return null;
  const split = (PART_FILE.exec(first)?.[1]?.length ?? 0) as SitemapSplit;
  return sitemapPartOf(pageId, split);
}

/**
 * The whole sitemap's text: every part of the index, one after the other
 * (each a `<urlset>` document), or null when the build has no sitemap.
 * `read` answers a file of the build by its path relative to the root.
 */
export async function readWholeSitemap(
  read: (relPath: string) => Promise<string | null>,
): Promise<string | null> {
  const index = await read(SITEMAP_INDEX_FILE);
  if (index === null) return null;
  if (!index.includes("<sitemapindex")) return index;
  const parts: string[] = [];
  for (const file of sitemapPartFiles(index)) {
    const part = await read(file);
    if (part === null)
      throw new Error(`sitemap-index: the index lists ${file}, which the build does not have`);
    parts.push(part);
  }
  return parts.join("\n");
}

/**
 * The index with the `<lastmod>` of these parts moved to the given date
 * where it is later than the one listed; every other byte stays.
 */
export function patchIndexLastmod(
  indexXml: string,
  lastmodByFile: ReadonlyMap<string, string>,
): string {
  return indexXml.replace(
    /<sitemap>\s*<loc>([^<]+)<\/loc>\s*(?:<lastmod>([^<]*)<\/lastmod>\s*)?<\/sitemap>/g,
    (block, loc: string, lastmod: string | undefined) => {
      const file = loc.slice(loc.lastIndexOf("/") + 1);
      const at = lastmodByFile.get(file);
      if (at === undefined || (lastmod !== undefined && lastmod >= at)) return block;
      // As sitemapIndexXml writes a part's block.
      return `<sitemap>\n    <loc>${loc}</loc>\n    <lastmod>${xmlText(at)}</lastmod>\n  </sitemap>`;
    },
  );
}
