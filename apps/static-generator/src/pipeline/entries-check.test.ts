// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { FINGERPRINT_VERSION } from "@caelo-cms/shared";
import type { PageEntries } from "../build-record/entries.js";
import { parseSitemapUrlBlock, sitemapUrlBlock } from "../sitemap-entry.js";
import { type EntriesRules, type PlannedEntriesPage, pageEntriesIssues } from "./entries-check.js";
import type { PackPage } from "./formats.js";

const ID = "1b2c3d4e-0000-4000-8000-000000000001";
const RULES: EntriesRules = { siteBaseUrl: "https://www.example.com", pageUrlStyle: "directory" };
const PLAN: PlannedEntriesPage = {
  pageId: ID,
  slug: "news",
  currentPath: "/news",
  canonicalOverride: null,
  live: null,
};
const URL1 = "https://www.example.com/news/";
const WHEN = "2026-12-01T10:00:00.000Z";
const IMAGE = "https://www.example.com/_assets/cat.0123456789abcdef.webp";

const block = (loc: string, images: string[] = []): string =>
  sitemapUrlBlock({
    loc,
    alternates: [],
    images,
    lastmod: WHEN,
    changefreq: "weekly",
    priority: 0.5,
  });

/** A page with two follow-up pages, as a render gives it. */
function page(change: Partial<PageEntries> = {}): PackPage {
  const state = {
    page: {
      pageId: ID,
      url: URL1,
      fingerprint: "f",
      legacyFingerprints: {},
      pluginFingerprint: null,
      title: "News",
      summary: "All news",
      firstPublishedAt: null,
      updatedAt: WHEN,
      contentUpdatedAt: WHEN,
    },
    changedAt: WHEN,
    change: {
      pageId: ID,
      kind: "added" as const,
      url: URL1,
      fingerprint: "f",
      fingerprintVersion: FINGERPRINT_VERSION,
      pluginFingerprint: null,
      title: "News",
      summary: "All news",
      prevUrl: null,
      changedAt: WHEN,
    },
  };
  const entries: PageEntries = {
    slug: "news",
    path: "/news",
    url: URL1,
    outputPath: "news/index.html",
    followUps: ["news/page/2/index.html", "news/page/3/index.html"],
    state,
    sitemap: [
      block(URL1, [IMAGE]),
      block("https://www.example.com/news/page/2/"),
      block("https://www.example.com/news/page/3/"),
    ],
    sitemapImages: true,
    llms: { url: URL1, title: "News", metaDescription: "All news" },
    media: [],
    scripts: ["_assets/page-script.0123456789abcdef.js"],
    csp: ["news/index.html", "news/page/2/index.html", "news/page/3/index.html"].map((p) => ({
      path: `/${p}`,
      facts: { o: {}, obj: [], h: [], ob: [], b: [] },
    })),
    ...change,
  };
  return {
    pageId: ID,
    files: [
      { path: "news/index.html", start: 0, length: 1 },
      { path: "news/page/2/index.html", start: 1, length: 1 },
      { path: "news/page/3/index.html", start: 2, length: 1 },
    ],
    entries: entries as PackPage["entries"],
    reads: { keys: [], held: [], pageSets: null, clock: false },
    references: { pages: [], media: [] },
    findings: [],
  };
}

const SCRIPTS = new Set(["_assets/page-script.0123456789abcdef.js"]);
const issuesOf = (p: PackPage, plan: PlannedEntriesPage = PLAN): string[] =>
  pageEntriesIssues(p, plan, SCRIPTS, RULES);

describe("#1872 — a sitemap entry read back", () => {
  it("reads back exactly what the SEO pass writes", () => {
    const text = sitemapUrlBlock({
      loc: "https://www.example.com/a?b=1&c=<2>",
      alternates: [{ hreflang: "de", href: 'https://www.example.com/de/"a"' }],
      images: [IMAGE, "https://www.example.com/x?a=1&b=2"],
      lastmod: WHEN,
      changefreq: "daily",
      priority: 1,
    });
    const parsed = parseSitemapUrlBlock(text);
    expect(parsed?.loc).toBe("https://www.example.com/a?b=1&c=<2>");
    expect(parsed?.images).toHaveLength(2);
    expect(sitemapUrlBlock(parsed as NonNullable<typeof parsed>)).toBe(text);
  });

  it("refuses anything else: markup, a bare ampersand, a closed set, extra lines", () => {
    const good = block(URL1);
    for (const bad of [
      good.replace("<loc>", "<loc>https://evil.example/</loc></url></urlset><url><loc>"),
      good.replace("/news/", "/news/?a&b"),
      `${good}\n</urlset>`,
      good.replace("weekly", "sometimes"),
      good.replace("0.5", "7.5"),
      good.replace(WHEN, "yesterday"),
      good.replace("  <url>\n", "  <url>\n    <foo/>\n"),
      good.replace("</priority>", "</priority>\n    <priority>0.1</priority>"),
    ]) {
      expect(parseSitemapUrlBlock(bad)).toBeNull();
    }
  });
});

describe("#1872 — a page's entries held to the plan", () => {
  it("takes a page whose entries are the plan's", () => {
    expect(issuesOf(page())).toEqual([]);
  });

  it("refuses an entry that names another page, or closes the part", () => {
    expect(
      issuesOf(page({ sitemap: [block("https://www.example.com/other/", [IMAGE])] })).join(),
    ).toContain("names https://www.example.com/other/");
    expect(issuesOf(page({ sitemap: [`${block(URL1, [IMAGE])}\n</urlset>`] })).join()).toContain(
      "not one the SEO pass writes",
    );
    // A follow-up page's entry may name only its own follow-ups, in order.
    expect(
      issuesOf(
        page({
          sitemap: [
            block(URL1, [IMAGE]),
            block("https://www.example.com/news/page/3/"),
            block("https://www.example.com/news/page/2/"),
          ],
        }),
      ).join(),
    ).toContain("not one of its follow-up pages");
    expect(
      issuesOf(
        page({
          sitemap: [block(URL1, [IMAGE]), block("https://www.example.com/news/page/4/")],
        }),
      ).join(),
    ).toContain("not one of its follow-up pages");
  });

  it("refuses images that are not the site's published files", () => {
    expect(
      issuesOf(
        page({ sitemap: [block(URL1, ["https://evil.example/_assets/x.0123456789abcdef.png"])] }),
      ).join(),
    ).toContain("no published file of the site");
  });

  it("refuses another URL, slug, llms entry or a news entry", () => {
    expect(issuesOf(page({ url: "https://www.example.com/x/" })).join()).toContain("URL");
    expect(issuesOf(page({ slug: "x" })).join()).toContain("slug");
    expect(
      issuesOf(
        page({ llms: { url: "https://evil.example/", title: "", metaDescription: "" } }),
      ).join(),
    ).toContain("llms.txt");
    expect(
      issuesOf(
        page({
          news: {
            loc: URL1,
            title: "t",
            publicationName: "p",
            language: "en",
            publicationDate: WHEN,
          },
        }),
      ).join(),
    ).toContain("only a plugin makes");
  });

  it("takes a canonical override as the page's URL, and its follow-ups by its own", () => {
    const plan = { ...PLAN, canonicalOverride: "https://www.example.com/all-news/" };
    const over = "https://www.example.com/all-news/";
    const p = page({
      url: over,
      llms: undefined,
      sitemap: [block(over, [IMAGE]), block("https://www.example.com/news/page/2/")],
    });
    const e = p.entries as unknown as { state: { page: { url: string }; change: { url: string } } };
    e.state.page.url = over;
    e.state.change.url = over;
    expect(issuesOf(p, plan)).toEqual([]);
  });

  it("refuses a change live does not allow, and a state of another page", () => {
    // Live shows it at another URL: it moved, and says where live has it.
    const live = {
      url: "https://www.example.com/old/",
      fingerprint: "f",
      fingerprintVersion: FINGERPRINT_VERSION,
      pluginFingerprint: null,
      changedAt: WHEN,
      liveAt: WHEN,
    };
    expect(issuesOf(page(), { ...PLAN, live }).join()).toContain("than live shows it at");
    const moved = page();
    const m = moved.entries as unknown as { state: { change: { kind: string; prevUrl: string } } };
    m.state.change.kind = "moved";
    m.state.change.prevUrl = "https://www.example.com/old/";
    expect(issuesOf(moved, { ...PLAN, live })).toEqual([]);
    m.state.change.prevUrl = "https://www.example.com/elsewhere/";
    expect(issuesOf(moved, { ...PLAN, live }).join()).toContain("another URL than live");
    const other = page();
    (other.entries as unknown as { state: { page: { pageId: string } } }).state.page.pageId = "x";
    expect(issuesOf(other).join()).toContain("another page");
  });

  it("refuses CSP facts of other files and a script its chunk does not carry", () => {
    const p = page();
    expect(
      issuesOf({
        ...p,
        entries: {
          ...p.entries,
          csp: [{ path: "/robots.txt", facts: p.entries.csp[0]?.facts ?? {} }],
        },
      }).join(),
    ).toContain("CSP facts");
    expect(pageEntriesIssues(p, PLAN, new Set(), RULES).join()).toContain("does not carry");
    // An origin that would end the header's string or add a directive.
    const facts = {
      o: { script: ["https://cdn.example; script-src *"] },
      obj: [],
      h: [],
      ob: [],
      b: [],
    };
    expect(
      issuesOf({
        ...p,
        entries: { ...p.entries, csp: p.entries.csp.map((c) => ({ ...c, facts })) },
      }).join(),
    ).toContain("not what a scan");
  });
});
