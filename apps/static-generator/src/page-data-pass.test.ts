// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — which declared sources a batch's markup shows: a section
 * over the source, and a window of it (`{{#name.after_10}}`, decision 10),
 * which reads the same source.
 */

import { describe, expect, it } from "bun:test";
import { sectionNamesIn } from "./page-data-pass.js";

describe("sectionNamesIn", () => {
  const names = new Set(["approved_comments", "page_rating"]);

  it("names the sources a section or a window of one reads, each once", () => {
    expect(
      sectionNamesIn(
        "{{#approved_comments.first_10}}{{#approved_comments}}x{{/approved_comments}}{{/approved_comments.first_10}}{{^ page_rating.after_2 }}y{{/page_rating.after_2}}",
        names,
      ).sort(),
    ).toEqual(["approved_comments", "page_rating"]);
    expect(
      sectionNamesIn("{{#approved_comments.after_3}}more{{/approved_comments.after_3}}", names),
    ).toEqual(["approved_comments"]);
  });

  it("ignores names no source declares and paths that are no window", () => {
    expect(
      sectionNamesIn(
        "{{#other}}x{{/other}}{{#approved_comments.count}}y{{/approved_comments.count}}{{approved_comments}}",
        names,
      ),
    ).toEqual([]);
  });
});
