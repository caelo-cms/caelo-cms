// SPDX-License-Identifier: MPL-2.0

/**
 * Codex on #1845 — the pages gone of a Stage or a full pass reach a plugin
 * in shares that a call and its answer can hold: an answer's delete list
 * takes 10,000 entries, so a Stage that removed more pages failed every
 * plugin's final call.
 */

import { describe, expect, it } from "bun:test";
import { FEED_CALL_BYTES, FEED_REMOVED_PER_CALL } from "@caelo-cms/plugin-sdk";
import { parseAnswer } from "./answers.js";
import { removedShares } from "./deliver.js";

const ids = (n: number) =>
  Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);

describe("the pages gone, in shares (Codex on #1845)", () => {
  it("hands at most FEED_REMOVED_PER_CALL a call, the rest with the final call", () => {
    expect(removedShares([], 0)).toEqual([[]]);
    expect(removedShares(ids(3), 0)).toEqual([ids(3)]);
    const gone = ids(2 * FEED_REMOVED_PER_CALL + 1);
    const shares = removedShares(gone, 0);
    expect(shares.map((s) => s.length)).toEqual([FEED_REMOVED_PER_CALL, FEED_REMOVED_PER_CALL, 1]);
    expect(shares.flat()).toEqual(gone);
    for (const share of shares) {
      expect(Buffer.byteLength(JSON.stringify(share))).toBeLessThanOrEqual(FEED_CALL_BYTES);
      // What a handler answers for them, a delete per page in each of its
      // tables, is an answer Caelo takes.
      const answer = {
        rows: {
          page_index: { delete: share.map((page_id) => ({ page_id })) },
          author_refs: { delete: share.map((page_id) => ({ page_id })) },
        },
      };
      expect(typeof parseAnswer("p", answer)).toBe("object");
    }
    // The answer of all of them at once is not: why they are split.
    expect(
      typeof parseAnswer("p", {
        rows: { page_index: { delete: gone.map((page_id) => ({ page_id })) } },
      }),
    ).toBe("string");
  });

  it("leaves the run inputs their bytes", () => {
    const runBytes = FEED_CALL_BYTES - 100_000;
    const shares = removedShares(ids(FEED_REMOVED_PER_CALL), runBytes);
    expect(shares.length).toBeGreaterThan(1);
    const room = Math.max(64 * 1024, FEED_CALL_BYTES - runBytes);
    for (const share of shares)
      expect(Buffer.byteLength(JSON.stringify(share))).toBeLessThanOrEqual(room);
  });
});
