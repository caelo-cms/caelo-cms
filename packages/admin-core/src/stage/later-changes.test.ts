// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { pagesReachedBy } from "./later-changes.js";

const page = (pageId: string, deps: string[], pageSets = false) => ({ pageId, deps, pageSets });

describe("pagesReachedBy (review of #1927: a bug only for a page no later change reached)", () => {
  it("reaches the readers of a changed key, and no other page", () => {
    const pages = [page("a", ["page:a", "module:m"]), page("b", ["page:b", "module:n"])];
    expect([...pagesReachedBy(["module:m"], pages)]).toEqual(["a"]);
    expect([...pagesReachedBy([], pages)]).toEqual([]);
  });

  it("reaches what other pages show of a changed page: its face and its link", () => {
    const pages = [
      page("a", ["page:a", "entry:p"]),
      page("b", ["target:p"]),
      page("c", ["page:c"]),
    ];
    expect([...pagesReachedBy(["page:p"], pages)].sort()).toEqual(["a", "b"]);
  });

  it("reaches a page-set reader on any page's change, and a list lookup by slug on any list's", () => {
    const pages = [
      page("q", ["page:q"], true),
      page("s", ["listSlug:topics"]),
      page("c", ["page:c"]),
    ];
    expect([...pagesReachedBy(["page:p"], pages)]).toEqual(["q"]);
    expect([...pagesReachedBy(["list:l", "lists:*"], pages)]).toEqual(["s"]);
  });

  it("reaches a declared source's readers by the key a changed row holds, and every page on a change the record cannot follow", () => {
    const pages = [
      page("r", ["page:r", "pluginSource:p1/comments", "pluginSourceKey:p1/comments/page:r"]),
      page("c", ["page:c"]),
    ];
    expect([...pagesReachedBy(["module:x"], pages)]).toEqual([]);
    expect([...pagesReachedBy(["pluginSourceKey:p1/comments/page:r"], pages)]).toEqual(["r"]);
    expect([...pagesReachedBy(["pluginSourceKey:p1/comments/page:c"], pages)]).toEqual([]);
    expect([...pagesReachedBy(["pluginSource:p1/comments"], pages)]).toEqual(["r"]);
    expect([...pagesReachedBy(["full:a page type changed"], pages)].sort()).toEqual(["c", "r"]);
  });
});
