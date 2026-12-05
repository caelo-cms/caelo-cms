// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the plugin table constants and the `caelo-src` region
 * grammar: markers are built only from well-formed parts, text from outside
 * the template engine can never open or close a region, and replacing
 * regions keeps every byte around them.
 */

import { describe, expect, it } from "bun:test";
import {
  EMAIL_COLUMN_SQL_PATTERN,
  findSourceRegions,
  HASH_COLUMN_RE,
  HASH_COLUMN_SQL_PATTERN,
  isPluginColumnName,
  neutraliseSourceMarkers,
  PLUGIN_TABLE_HOST_COLUMNS,
  replaceSourceRegions,
  sourceRegionEnd,
  sourceRegionLookup,
  sourceRegionStart,
  wrapSourceRegion,
} from "./plugin-tables.js";

const PAGE = "0b9d6a3e-6f1c-4e21-9a55-3c1f2a7b8d90";
const OTHER_PAGE = "1c8e7b4f-7a2d-4f32-8b66-4d2a3b8c9e01";
const KEY = { slug: "comments", source: "approved_comments", pageId: PAGE };
const HASH = "0123456789abcdef";

describe("plugin column names", () => {
  it("keeps the host's columns and prefix for the host", () => {
    for (const name of ["id", "created_at", "environment", "caelo_pending", "caelo_x"]) {
      expect(isPluginColumnName(name)).toBe(false);
    }
    for (const name of ["page_id", "status", "author_caelo"]) {
      expect(isPluginColumnName(name)).toBe(true);
    }
  });

  it("names every host column with the caelo_ prefix except the three plain ones", () => {
    const plain = ["id", "created_at", "environment"];
    for (const name of Object.values(PLUGIN_TABLE_HOST_COLUMNS)) {
      expect(plain.includes(name) || name.startsWith("caelo_")).toBe(true);
    }
  });

  it("keeps the hash pattern and its SQL twin in step", () => {
    expect(HASH_COLUMN_SQL_PATTERN).toBe(HASH_COLUMN_RE.source);
    expect(HASH_COLUMN_RE.test("$argon2id$v=19$m=65536,t=3,p=4$abc")).toBe(true);
    expect(HASH_COLUMN_RE.test("short")).toBe(false);
    expect(HASH_COLUMN_RE.test("has a space in it, so no")).toBe(false);
  });

  it("states the email pattern as a POSIX class Postgres reads", () => {
    expect(EMAIL_COLUMN_SQL_PATTERN.startsWith("^[^][[:space:]@")).toBe(true);
  });
});

describe("region markers", () => {
  it("builds the start and end markers of the grammar", () => {
    expect(sourceRegionStart({ ...KEY, tplHash: HASH })).toBe(
      `<!--caelo-src:comments:approved_comments:${PAGE}:${HASH}-->`,
    );
    expect(sourceRegionEnd(KEY)).toBe(`<!--/caelo-src:comments:approved_comments:${PAGE}-->`);
  });

  it("refuses a part that does not have its shape", () => {
    expect(() => sourceRegionEnd({ ...KEY, slug: "Comments" })).toThrow("is not a plugin slug");
    expect(() => sourceRegionEnd({ ...KEY, source: "a-b" })).toThrow("is not a list source name");
    expect(() => sourceRegionEnd({ ...KEY, pageId: PAGE.toUpperCase() })).toThrow(
      "is not a lower-case page id",
    );
    expect(() => sourceRegionStart({ ...KEY, tplHash: "0123" })).toThrow("is not a template hash");
    expect(() => sourceRegionStart({ ...KEY, tplHash: "-->x<!--0123456" })).toThrow(
      "is not a template hash",
    );
  });

  it("makes marker-shaped comments in content inert", () => {
    const hostile = `a<!--caelo-src:comments:x:${PAGE}:${HASH}-->b<!--/caelo-src:comments:x:${PAGE}-->c`;
    const safe = neutraliseSourceMarkers(hostile);
    expect(safe).toBe(
      `a<!-- caelo-src:comments:x:${PAGE}:${HASH}-->b<!-- /caelo-src:comments:x:${PAGE}-->c`,
    );
    expect(findSourceRegions(safe)).toEqual([]);
  });
});

describe("findSourceRegions", () => {
  it("finds each complete region with its parts and offsets", () => {
    const one = wrapSourceRegion({ ...KEY, tplHash: HASH }, "<li>A</li>");
    const two = wrapSourceRegion({ ...KEY, pageId: OTHER_PAGE, tplHash: HASH }, "<li>B</li>");
    const html = `<main>${one}<p>between</p>${two}</main>`;
    const regions = findSourceRegions(html);
    expect(regions.map((r) => [r.pageId, r.inner])).toEqual([
      [PAGE, "<li>A</li>"],
      [OTHER_PAGE, "<li>B</li>"],
    ]);
    const first = regions[0];
    expect(first).toMatchObject({ slug: "comments", source: "approved_comments", tplHash: HASH });
    expect(html.slice(first?.start, first?.end)).toBe(one);
    expect(first?.text).toBe(one);
  });

  it("keeps content that tries to close the region early inside it", () => {
    const inner = `x${sourceRegionEnd(KEY)}<script>alert(1)</script>`;
    const html = wrapSourceRegion({ ...KEY, tplHash: HASH }, inner);
    const regions = findSourceRegions(html);
    expect(regions).toHaveLength(1);
    expect(regions[0]?.end).toBe(html.length);
    expect(regions[0]?.inner).toContain("<script>");
  });

  it("skips a start marker that has no end marker", () => {
    const cut = `${sourceRegionStart({ ...KEY, tplHash: HASH })}<li>A</li>`;
    const whole = wrapSourceRegion({ ...KEY, pageId: OTHER_PAGE, tplHash: HASH }, "B");
    expect(findSourceRegions(cut)).toEqual([]);
    expect(findSourceRegions(cut + whole).map((r) => r.pageId)).toEqual([OTHER_PAGE]);
  });

  it("does not pair a start marker with another page's end marker", () => {
    const html =
      sourceRegionStart({ ...KEY, tplHash: HASH }) +
      "A" +
      sourceRegionEnd({ ...KEY, pageId: OTHER_PAGE });
    expect(findSourceRegions(html)).toEqual([]);
  });
});

describe("sourceRegionLookup", () => {
  const one = wrapSourceRegion({ ...KEY, tplHash: HASH }, "<li>A</li>");
  const two = wrapSourceRegion(
    { slug: "ratings", source: "stars", pageId: OTHER_PAGE, tplHash: HASH },
    "<b>B</b>",
  );
  const html = `<main>${one}<p>between</p>${two}</main>`;

  it("names the region an offset sits in, in any order, and none outside", () => {
    const regionAt = sourceRegionLookup(html);
    const at = (needle: string) => regionAt(html.indexOf(needle))?.slug ?? null;
    expect(at("B</b>")).toBe("ratings");
    expect(at("<li>A")).toBe("comments");
    expect(at("<p>between")).toBeNull();
    expect(at("<main>")).toBeNull();
    expect(regionAt(html.indexOf("</main>"))).toBeNull();
    // The markers belong to their region; the first byte past it does not.
    expect(regionAt(html.indexOf(one))?.source).toBe("approved_comments");
    expect(regionAt(html.indexOf(one) + one.length - 1)?.source).toBe("approved_comments");
    expect(regionAt(html.indexOf(one) + one.length)).toBeNull();
  });

  it("knows no region for a start marker without its end marker", () => {
    const cut = `<ul>${sourceRegionStart({ ...KEY, tplHash: HASH })}<li>A</li></ul>`;
    expect(sourceRegionLookup(cut)(cut.indexOf("<li>"))).toBeNull();
  });
});

describe("replaceSourceRegions", () => {
  const html = `<h1>Hi</h1>${wrapSourceRegion({ ...KEY, tplHash: HASH }, "old")}<footer>f</footer>`;

  it("replaces a region and keeps every byte around it", () => {
    const out = replaceSourceRegions(html, (r) =>
      wrapSourceRegion(
        { slug: r.slug, source: r.source, pageId: r.pageId, tplHash: r.tplHash },
        "new",
      ),
    );
    expect(out).toBe(
      `<h1>Hi</h1>${wrapSourceRegion({ ...KEY, tplHash: HASH }, "new")}<footer>f</footer>`,
    );
  });

  it("keeps a region the callback leaves (null)", () => {
    expect(replaceSourceRegions(html, () => null)).toBe(html);
  });

  it("returns a page without regions unchanged", () => {
    expect(replaceSourceRegions("<p>plain</p>", () => "x")).toBe("<p>plain</p>");
  });
});
