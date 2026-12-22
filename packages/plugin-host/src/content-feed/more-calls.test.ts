// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 review — a Stage chunk's answer to `needs` comes in calls a call
 * can carry: up to 200 pages with their facts, and every own row named by
 * value, went in one call, which a runtime-installed plugin's sandbox
 * refuses past 1 MB, so the chunk failed and came again, every time.
 */

import { describe, expect, it } from "bun:test";
import { type ContentFeedPage, FEED_CALL_BYTES, FEED_CALL_PAGES } from "@caelo-cms/plugin-sdk";
import { stageMoreCalls } from "./deliver.js";

const page = (i: number, chars: number): ContentFeedPage =>
  ({
    pageId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    output: { texts: [{ text: "x".repeat(chars) }] },
    ownRows: {},
  }) as unknown as ContentFeedPage;

describe("the answer to a Stage chunk's needs (#1845 review)", () => {
  it("splits the pages and the own rows by bytes, own rows first", () => {
    const pages = Array.from({ length: FEED_CALL_PAGES }, (_, i) => page(i, 20_000));
    const rows = Array.from({ length: 1000 }, (_, i) => ({ id: `r${i}`, text: "y".repeat(2_000) }));
    const runBytes = 100 * 1024;
    const calls = stageMoreCalls(pages, { notes: rows }, runBytes);
    expect(calls.length).toBeGreaterThan(4);
    // The call's envelope (its keys and brackets) aside, well inside the
    // sandbox's 1 MB line.
    for (const c of calls)
      expect(Buffer.byteLength(JSON.stringify(c)) + runBytes).toBeLessThanOrEqual(
        FEED_CALL_BYTES + 1024,
      );
    expect(calls.flatMap((c) => c.pages.map((p) => p.pageId))).toEqual(pages.map((p) => p.pageId));
    expect(calls.flatMap((c) => (c.ownRows.notes ?? []).map((r) => r.id))).toEqual(
      rows.map((r) => r.id),
    );
    // Own rows before pages: no call mixes them.
    const firstPages = calls.findIndex((c) => c.pages.length > 0);
    for (const c of calls.slice(firstPages)) expect(c.ownRows).toEqual({});
  });

  it("is one call when the answer is small, and one empty call when nothing was found", () => {
    const pages = [page(1, 10)];
    expect(stageMoreCalls(pages, { notes: [{ id: "a" }] }, 0)).toEqual([
      { pages: [], ownRows: { notes: [{ id: "a" }] } },
      { pages, ownRows: {} },
    ]);
    expect(stageMoreCalls([], {}, 0)).toEqual([{ pages: [], ownRows: {} }]);
  });
});
