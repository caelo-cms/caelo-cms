// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — seo's page index on the content feed: each page comes with its
 * stored row, and the handler answers only the rows that changed, plus the
 * pages the site no longer ships on the last call. Core stores the answer.
 */

import { describe, expect, it } from "bun:test";
import type { ContentFeedArgs, PageOutputFacts } from "@caelo-cms/plugin-sdk";
import { feedPageIndex, PAGE_INDEX_TABLE, rowOfFacts } from "./page-index.js";

const facts = (pageId: string, title: string): PageOutputFacts =>
  ({
    pageId,
    url: `https://example.com/${pageId}/`,
    path: `/${pageId}/`,
    lang: "en",
    title,
    shortTitle: null,
    metaDescription: null,
    pageType: "news",
    properties: {},
    terms: { topics: ["t1"] },
    breadcrumb: [],
    noindex: false,
    notFoundPage: false,
    hasDeferredContent: false,
    truncated: false,
    modules: [],
    texts: [],
    links: [],
    outputHash: "0".repeat(64),
  }) as PageOutputFacts;

const call = (
  pages: { facts: PageOutputFacts; stored?: Record<string, unknown>[] }[],
  final = false,
  removed: string[] = [],
): ContentFeedArgs => ({
  feed: "stage",
  subscription: "pages",
  runId: "11111111-1111-4111-8111-111111111111",
  pass: null,
  pages: pages.map((p) => ({
    pageId: p.facts.pageId,
    output: p.facts,
    ownRows: { [PAGE_INDEX_TABLE]: p.stored ?? [] },
  })),
  removed,
  placementChanges: [],
  final,
  publishedPageCount: pages.length,
  run: { lists: {}, ownTables: {} },
  more: null,
  chrome: {},
  chromeChanges: [],
});

describe("seo's page index on the content feed", () => {
  it("answers a new page's row, and nothing for one whose stored row says the same", () => {
    const a = facts("a", "A");
    const b = facts("b", "B");
    const answer = feedPageIndex(
      call([{ facts: a }, { facts: b, stored: [{ id: "x", ...rowOfFacts(b) }] }]),
    );
    expect(answer.rows?.[PAGE_INDEX_TABLE]?.upsert).toEqual([
      { key: { page_id: "a" }, values: (({ page_id: _, ...v }) => v)(rowOfFacts(a)) },
    ]);
    expect(answer.rows?.[PAGE_INDEX_TABLE]?.delete).toBeUndefined();
  });

  it("answers a changed title, and the removed pages on the last call", () => {
    const b = facts("b", "B, renamed");
    const answer = feedPageIndex(
      call([{ facts: b, stored: [{ id: "x", ...rowOfFacts(facts("b", "B")) }] }], true, ["gone"]),
    );
    expect(answer.rows?.[PAGE_INDEX_TABLE]?.upsert?.[0]?.values.title).toBe("B, renamed");
    expect(answer.rows?.[PAGE_INDEX_TABLE]?.delete).toEqual([{ page_id: "gone" }]);
  });

  it("answers nothing when nothing changed", () => {
    expect(feedPageIndex(call([], true))).toEqual({});
  });
});
