// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { keyRowsDiff } from "./key-rows.js";

describe("#1964 — the keys as rows follow the arrays", () => {
  it("writes only the keys a page gained or lost", () => {
    const diff = keyRowsDiff(
      new Map([
        ["p1", ["module:a", "list:m", "page:p1"]],
        ["p2", ["module:a", "page:p2"]],
      ]),
      new Map([
        ["p1", ["module:a", "list:n", "page:p1"]],
        ["p2", ["module:a", "page:p2"]],
      ]),
    );
    expect(diff).toEqual({
      adds: [{ pageId: "p1", key: "list:n" }],
      drops: [{ pageId: "p1", key: "list:m" }],
    });
  });

  it("drops every key of a page that holds no array any more, and adds every key of a new one", () => {
    const diff = keyRowsDiff(
      new Map([["gone", ["module:a", "page:gone"]]]),
      new Map<string, readonly string[] | null>([
        ["gone", null],
        ["new", ["page:new"]],
      ]),
    );
    expect(diff).toEqual({
      adds: [{ pageId: "new", key: "page:new" }],
      drops: [
        { pageId: "gone", key: "module:a" },
        { pageId: "gone", key: "page:gone" },
      ],
    });
  });

  it("writes nothing for a page whose keys stayed, in another order", () => {
    expect(keyRowsDiff(new Map([["p", ["b", "a"]]]), new Map([["p", ["a", "b"]]]))).toEqual({
      adds: [],
      drops: [],
    });
  });

  it("leaves a page it is not told about alone", () => {
    expect(keyRowsDiff(new Map([["p", ["a"]]]), new Map())).toEqual({ adds: [], drops: [] });
  });
});
