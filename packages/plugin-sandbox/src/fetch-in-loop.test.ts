// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the AI's writing hint: a storage or core read inside a loop is
 * named (one read per item; per page when the loop walks pages), a read
 * for every key at once is not. The hint refuses nothing.
 */

import { describe, expect, it } from "bun:test";
import { fetchInLoopHints, validatePlugin } from "./validate.js";

describe("#1843 — the fetch-in-loop writing hint", () => {
  it("names a read inside a for loop and inside a map callback", () => {
    const hints = fetchInLoopHints(`export default { operations: {
      feed: async (ctx, args) => {
        for (const p of args.pages) await ctx.adminQuery.list("page_index", { page_id: p.pageId });
        await Promise.all(args.pages.map((p) => ctx.cms.call("pages.get", { pageId: p.pageId })));
      },
    } };`);
    expect(hints.map((h) => h.kind)).toEqual(["fetch-in-loop", "fetch-in-loop"]);
    expect(hints[0]?.hint).toContain("adminQuery.list runs inside a loop");
    expect(hints[1]?.hint).toContain("cms.call runs inside a loop");
    expect(hints[0]?.hint).toContain("readByKeys with every key");
  });

  it("says nothing about one read for every key", () => {
    expect(
      fetchInLoopHints(`export default { operations: {
        feed: async (ctx, args) => ctx.adminQuery.readByKeys("page_index", "page_id", args.pages.map((p) => p.pageId)),
      } };`),
    ).toEqual([]);
  });

  it("is a warning, never a failure", () => {
    const r = validatePlugin({
      manifest: {
        slug: "loop-hint",
        version: "0.1.0",
        tier: 2,
        manifestFormat: 2,
        tables: {},
        operations: ["feed"],
      },
      source: `export default { slug: "loop-hint", version: "0.1.0", tier: 2, operations: {
        feed: async (ctx, args) => { for (const p of args.pages) await ctx.adminQuery.list("t", {}); },
      } };`,
    });
    expect(r.ok).toBe(true);
    expect(r.warnings).toHaveLength(1);
  });
});
