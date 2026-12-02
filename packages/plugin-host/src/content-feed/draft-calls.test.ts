// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4c) — a draft call never splits a group of pages, and a
 * batch's answer may ask for a full pass.
 */

import { describe, expect, it } from "bun:test";
import {
  type ContentFeedDraftItem,
  type ContentFeedDraftItems,
  FEED_DRAFT_CALL_ITEMS,
} from "@caelo-cms/plugin-sdk";
import { draftCalls, parseDraftAnswer } from "./draft.js";

const page = (id: string): ContentFeedDraftItem<never> => ({
  id,
  reason: "changed",
  content: null,
  ownRows: {},
});

const items = (pages: ContentFeedDraftItem<never>[]): ContentFeedDraftItems => ({
  modules: [],
  sharedContent: [],
  lists: [],
  pages,
  ownRowChanges: [],
});

describe("draftCalls", () => {
  it("ends a call before a group that does not fit, and keeps the group together", () => {
    const loners = Array.from({ length: FEED_DRAFT_CALL_ITEMS - 1 }, (_, i) => page(`p${i}`));
    const group = [page("g1"), page("g2"), page("g3")];
    const unitOf = new Map(group.map((p) => [p.id, "family"]));
    const calls = draftCalls(items([...loners, ...group]), unitOf);
    expect(calls.map((c) => c.pages.length)).toEqual([FEED_DRAFT_CALL_ITEMS - 1, 3]);
    expect(calls[1]?.pages.map((p) => p.id)).toEqual(["g1", "g2", "g3"]);
  });

  it("splits by count alone without groups", () => {
    const all = Array.from({ length: FEED_DRAFT_CALL_ITEMS + 2 }, (_, i) => page(`p${i}`));
    expect(draftCalls(items(all)).map((c) => c.pages.length)).toEqual([FEED_DRAFT_CALL_ITEMS, 2]);
  });
});

describe("parseDraftAnswer", () => {
  it("takes a pass request with the rows; findings stay refused", () => {
    expect(parseDraftAnswer("p", { requestFullPass: true })).toEqual({
      rows: undefined,
      needs: null,
      requestFullPass: true,
    });
    expect(
      parseDraftAnswer("p", {
        findings: [
          {
            rule: "r",
            severity: "error",
            message: "m",
            pageId: "00000000-0000-4000-8000-000000000001",
          },
        ],
      }),
    ).toContain("answered findings on a draft call");
  });
});
