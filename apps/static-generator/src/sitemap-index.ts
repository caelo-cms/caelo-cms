// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1879) — the sitemap as an index with parts.
 *
 * One `<urlset>` holds at most 50,000 URLs and 50 MB, so a large site with
 * paginated overviews outgrows a single sitemap. `sitemap.xml` is a
 * `<sitemapindex>`, and the pages' entries live in parts by page-id bucket:
 * a page's part is the first two hex digits of its id, a fixed function, so
 * a page stays in its part and a Stage that changes one page writes that
 * part and the index, nothing else of the sitemap. 256 buckets keep every
 * part far under the protocol's limits at 50,000 pages (about 200 pages a
 * part), and robots.txt names the index, as it named the sitemap before.
 *
 * Every reader of the sitemap (the plugin-data build, the quality checks)
 * reads the index and its parts through {@link readWholeSitemap} or
 * {@link sitemapPartOf}.
 */

/** The file robots.txt names: the index. */
export const SITEMAP_INDEX_FILE = "sitemap.xml";

const PART_FILE = /^sitemap-pages-[0-9a-f]{2}\.xml$/;

/** The part that holds a page's entries (its id's first two hex digits). */
export function sitemapPartOf(pageId: string): string {
  const bucket = pageId.slice(0, 2).toLowerCase();
  if (!/^[0-9a-f]{2}$/.test(bucket))
    throw new Error(`sitemap-index: page id "${pageId}" does not start with two hex digits`);
  return `sitemap-pages-${bucket}.xml`;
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
