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
import {
  isSitemapPart,
  patchIndexLastmod,
  readWholeSitemap,
  SITEMAP_INDEX_FILE,
  sitemapPartFiles,
  sitemapPartOf,
} from "./sitemap-index.js";
import { ExtraSitemaps } from "./structured-data-pass.js";

const BASE = "https://example.com";

function entry(n: number, lastmod: string): string[] {
  return [
    "  <url>",
    `    <loc>${BASE}/p-${n}/</loc>`,
    `    <lastmod>${lastmod}</lastmod>`,
    "  </url>",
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
  const { index, parts } = siteOf(pages).sitemapFiles(BASE);

  it("puts every page in exactly one part, the one its id names", () => {
    for (const p of pages) {
      const holding = [...parts].filter(([, xml]) => xml.includes(`<loc>${BASE}/p-${p.n}/</loc>`));
      expect(holding.map(([file]) => file)).toEqual([sitemapPartOf(p.id)]);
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
    const again = siteOf([...pages].reverse()).sitemapFiles(BASE);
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

  it("names parts by the first two hex digits of a page id", () => {
    expect(sitemapPartOf("ab12cd34-0000-4000-8000-000000000000")).toBe("sitemap-pages-ab.xml");
    expect(isSitemapPart("sitemap-pages-ab.xml")).toBe(true);
    expect(isSitemapPart("sitemap-news.xml")).toBe(false);
    expect(() => sitemapPartOf("not-an-id")).toThrow();
  });
});
