// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1879) — the sitemap index and its parts: every page in
 * exactly one part, by a fixed function of its id; each part far under the
 * protocol's limits; the index lists every part with its latest date; the
 * readers find every entry through the index.
 */

import { describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { SiteFiles } from "./build-record/site-files.js";
import { extraSitemapFiles } from "./seo-pass.js";
import {
  isSitemapPart,
  patchIndexLastmod,
  readWholeSitemap,
  SITEMAP_INDEX_FILE,
  sitemapPartFiles,
  sitemapPartIn,
  sitemapPartOf,
  sitemapSplitFor,
} from "./sitemap-index.js";
import { ExtraSitemaps } from "./structured-data-pass.js";

const BASE = "https://example.com";

/** A page's entry as the SEO pass writes it: one `<url>` block. */
function entry(n: number, lastmod: string): string[] {
  return [
    [
      "  <url>",
      `    <loc>${BASE}/p-${n}/</loc>`,
      `    <lastmod>${lastmod}</lastmod>`,
      "  </url>",
    ].join("\n"),
  ];
}

function siteOf(pages: readonly { id: string; n: number; lastmod: string }[]): SiteFiles {
  const files = new SiteFiles(new ExtraSitemaps(null));
  for (const p of pages)
    files.add(
      p.id,
      {
        slug: `p-${p.n}`,
        path: `/p-${p.n}`,
        url: `${BASE}/p-${p.n}/`,
        outputPath: `p-${p.n}/index.html`,
        sitemap: entry(p.n, p.lastmod),
        media: [],
        scripts: [],
        csp: [],
      },
      false,
    );
  return files;
}

describe("the sitemap index (#1879)", () => {
  const pages = Array.from({ length: 600 }, (_, n) => ({
    id: randomUUID(),
    n,
    lastmod: `2026-11-${String((n % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
  }));
  // About 100 URLs a part: 600 pages are split in 16 parts.
  const { index, parts } = siteOf(pages).sitemapFiles(BASE, 100);

  it("puts every page in exactly one part, the one its id names", () => {
    for (const p of pages) {
      const holding = [...parts].filter(([, xml]) => xml.includes(`<loc>${BASE}/p-${p.n}/</loc>`));
      expect(holding.map(([file]) => file)).toEqual([sitemapPartOf(p.id, 1)]);
      expect(sitemapPartIn(index, p.id)).toBe(sitemapPartOf(p.id, 1));
    }
  });

  it("keeps every part under 50,000 URLs and 50 MB", () => {
    for (const xml of parts.values()) {
      expect(xml.split("<url>").length - 1).toBeLessThanOrEqual(50_000);
      expect(Buffer.byteLength(xml)).toBeLessThanOrEqual(50 * 1024 * 1024);
      expect(xml).toStartWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset ');
    }
  });

  it("lists every part, with the latest date of its entries", () => {
    expect(index).toContain("<sitemapindex");
    expect(sitemapPartFiles(index).sort()).toEqual([...parts.keys()].sort());
    for (const [file, xml] of parts) {
      const dates = [...xml.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1] ?? "");
      const latest = dates.sort().at(-1);
      expect(index).toContain(`<loc>${BASE}/${file}</loc>\n    <lastmod>${latest}</lastmod>`);
    }
  });

  it("is the same whatever order the pages came in", () => {
    const again = siteOf([...pages].reverse()).sitemapFiles(BASE, 100);
    expect(again.index).toBe(index);
    expect([...again.parts]).toEqual([...parts]);
  });

  it("reads as one text through the index", async () => {
    const files = new Map<string, string>([[SITEMAP_INDEX_FILE, index], ...parts]);
    const whole = await readWholeSitemap(async (rel) => files.get(rel) ?? null);
    for (const p of pages) expect(whole).toContain(`<loc>${BASE}/p-${p.n}/</loc>`);
    expect(await readWholeSitemap(async () => null)).toBeNull();
    // A sitemap from before the index reads as it is.
    expect(await readWholeSitemap(async () => "<urlset></urlset>")).toBe("<urlset></urlset>");
  });

  it("moves a part's date in the index only forward, every other byte as written", () => {
    const [file] = [...parts.keys()];
    const later = patchIndexLastmod(index, new Map([[file as string, "2027-01-01T00:00:00.000Z"]]));
    expect(later).toContain(`${file}</loc>\n    <lastmod>2027-01-01T00:00:00.000Z</lastmod>`);
    expect(later.replace(/<lastmod>[^<]*<\/lastmod>/g, "")).toBe(
      index.replace(/<lastmod>[^<]*<\/lastmod>/g, ""),
    );
    expect(patchIndexLastmod(index, new Map([[file as string, "2000-01-01T00:00:00.000Z"]]))).toBe(
      index,
    );
  });

  it("names parts by as many hex digits of a page id as the split takes", () => {
    const id = "ab12cd34-0000-4000-8000-000000000000";
    expect(sitemapPartOf(id, 0)).toBe("sitemap-pages.xml");
    expect(sitemapPartOf(id, 1)).toBe("sitemap-pages-a.xml");
    expect(sitemapPartOf(id, 2)).toBe("sitemap-pages-ab.xml");
    for (const f of ["sitemap-pages.xml", "sitemap-pages-a.xml", "sitemap-pages-ab.xml"])
      expect(isSitemapPart(f)).toBe(true);
    expect(isSitemapPart("sitemap-news.xml")).toBe(false);
    expect(() => sitemapPartOf("not-an-id", 2)).toThrow();
  });

  it("sizes the parts to the site: one up to 2,000 URLs, then 16, then 256", () => {
    expect([2_000, 2_001, 32_000, 32_001].map((n) => sitemapSplitFor(n))).toEqual([0, 1, 1, 2]);
    for (const [count, partCount] of [
      [600, 1],
      [5_000, 16],
      [32_000, 16],
      [40_000, 256],
    ] as const) {
      const many = Array.from({ length: count }, (_, n) => ({
        id: randomUUID(),
        n,
        lastmod: "2026-11-01T10:00:00.000Z",
      }));
      const split = siteOf(many).sitemapFiles(BASE);
      expect({ count, parts: split.parts.size }).toEqual({ count, parts: partCount });
      // About 2,000 URLs a part at most, far below the protocol's 50,000.
      for (const xml of split.parts.values())
        expect(xml.split("<url>").length - 1).toBeLessThanOrEqual(2_500);
    }
  });
});

describe("the news and video sitemaps in parts (#1872 bundle Q)", () => {
  /** Write `pages` news entries and one video each, parts of `partUrls`; the files written. */
  async function written(ids: readonly string[], partUrls: number) {
    const extra = new ExtraSitemaps("The Paper");
    for (const pageId of ids) {
      extra.add(pageId, {
        news: {
          loc: `${BASE}/${pageId}/`,
          title: `News ${pageId}`,
          publicationName: "The Paper",
          language: "en",
          publicationDate: "2026-12-01T00:00:00Z",
        },
        video: {
          loc: `${BASE}/${pageId}/`,
          videos: [
            {
              thumbnailLoc: `${BASE}/t.jpg`,
              title: "A film",
              description: "About it.",
              publicationDate: "2026-12-01T00:00:00Z",
            },
          ],
        },
      });
    }
    const files = new Map<string, string>();
    const out = await extra.write(async (file, xml) => void files.set(file, xml), {
      partUrls,
      hash: (xml) => String(xml.length),
    });
    return { files, out };
  }

  it("keeps one file of each kind while the site is small", async () => {
    const { files, out } = await written([randomUUID(), randomUUID()], 2_000);
    expect([...files.keys()].sort()).toEqual(["sitemap-news.xml", "sitemap-video.xml"]);
    expect(Object.keys(out.hashes).sort()).toEqual(["sitemap-news.xml", "sitemap-video.xml"]);
  });

  it("splits a kind into parts by page-id bucket, each page in the part its id names", async () => {
    const ids = ["0a", "0b", "1c", "f0", "f1"].map((p) => `${p}${randomUUID().slice(2)}`);
    const { files, out } = await written(ids, 2);
    expect([...files.keys()].sort()).toEqual([
      "sitemap-news-0.xml",
      "sitemap-news-1.xml",
      "sitemap-news-f.xml",
      "sitemap-video-0.xml",
      "sitemap-video-1.xml",
      "sitemap-video-f.xml",
    ]);
    for (const id of ids) {
      expect(files.get(`sitemap-news-${id[0]}.xml`)).toContain(`${BASE}/${id}/`);
    }
    expect(out.files).toEqual([...files.keys()]);
  });

  it("names every part robots.txt can list", () => {
    const has = new Set(["sitemap-news-a.xml", "sitemap-video.xml", "sitemap-news-0f.xml"]);
    expect(extraSitemapFiles((f) => has.has(f)).sort()).toEqual([...has].sort());
  });
});
