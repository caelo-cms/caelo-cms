// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4c) — a draft call never splits a group of pages, and a
 * batch's answer may ask for a full pass.
 */

import { describe, expect, it } from "bun:test";
import {
  type ContentFeedDraftItem,
  type ContentFeedDraftItems,
  FEED_CALL_BYTES,
  FEED_DRAFT_CALL_ITEMS,
} from "@caelo-cms/plugin-sdk";
import { draftCalls, draftMoreCalls, draftReadRefusal, parseDraftAnswer } from "./draft.js";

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

  it("leaves room for the run inputs every call carries (Codex on #1845)", () => {
    const big = (id: string): ContentFeedDraftItem<never> => ({
      ...page(id),
      ownRows: { notes: [{ id, text: "x".repeat(3_600) }] },
    });
    const all = Array.from({ length: 200 }, (_, i) => big(`p${i}`));
    const size = (c: ContentFeedDraftItems) => Buffer.byteLength(JSON.stringify(c));
    // Alone the 200 items fit one call; beside 320 KiB of run inputs they do not.
    expect(draftCalls(items(all)).length).toBe(1);
    const runBytes = 320 * 1024;
    const calls = draftCalls(items(all), new Map(), runBytes);
    expect(calls.length).toBeGreaterThan(1);
    for (const c of calls) expect(size(c) + runBytes).toBeLessThanOrEqual(FEED_CALL_BYTES);
  });

  it("splits the answer to needs as a batch, own rows first (Codex on #1845)", () => {
    const big = (id: string): ContentFeedDraftItem<never> => ({
      ...page(id),
      ownRows: { notes: [{ id, text: "x".repeat(6_000) }] },
    });
    const all = Array.from({ length: 200 }, (_, i) => big(`p${i}`));
    const own = { links: [{ id: "l1", target: "p1" }] };
    const runBytes = 64 * 1024;
    const calls = draftMoreCalls(items(all), new Map(), own, runBytes);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.flatMap((c) => c.pages.map((p) => p.id))).toEqual(all.map((p) => p.id));
    expect(calls[0]).toEqual({ ...items([]), ownRows: own });
    for (const c of calls.slice(1)) expect(c.ownRows).toEqual({});
    for (const c of calls)
      expect(Buffer.byteLength(JSON.stringify(c)) + runBytes).toBeLessThanOrEqual(FEED_CALL_BYTES);
    // Only own rows asked for: one call carries them.
    expect(draftMoreCalls(items([]), new Map(), own, runBytes)).toEqual([
      { ...items([]), ownRows: own },
    ]);
  });

  it("splits own rows asked for by value by their bytes (#1845 review)", () => {
    // 1,000 values of a table, each matching a row of 3 KB: 3 MB in one
    // call passed the sandbox's 1 MB line, and the batch came again.
    const many = Array.from({ length: 1000 }, (_, i) => ({ id: `n${i}`, text: "x".repeat(3_000) }));
    const runBytes = 128 * 1024;
    const calls = draftMoreCalls(items([]), new Map(), { notes: many, empty: [] }, runBytes);
    expect(calls.length).toBeGreaterThan(3);
    for (const c of calls)
      expect(Buffer.byteLength(JSON.stringify(c)) + runBytes).toBeLessThanOrEqual(FEED_CALL_BYTES);
    expect(calls.flatMap((c) => (c.ownRows.notes ?? []).map((r) => r.id))).toEqual(
      many.map((r) => r.id),
    );
    // A table that matched nothing still says so, in the first call.
    expect(calls[0]?.ownRows.empty).toEqual([]);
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

/** #1845 review (X5) — the host reads for a plugin only what its own call could read. */
describe("draftReadRefusal and needs", () => {
  const sub = (
    provenance: "release" | "runtime-authored",
    kinds: [string, { details?: string[] }][],
    approval: { capabilities: string[]; cmsOperations?: string[] },
  ) =>
    ({
      plugin: {
        slug: "p",
        provenance,
        definition: { requestedCapabilities: approval.capabilities },
        externalApproval:
          provenance === "runtime-authored"
            ? { capabilities: approval.capabilities, cmsOperations: approval.cmsOperations }
            : undefined,
      },
      kinds: new Map(kinds.map(([k, s]) => [k, { feed: "draft", items: k, ...s }])),
      own: null,
    }) as unknown as Parameters<typeof draftReadRefusal>[0];

  it("refuses a detail whose read the receipt does not approve, for an installed plugin", () => {
    const refused = draftReadRefusal(
      sub("runtime-authored", [["pages", { details: ["content"] }]], {
        capabilities: ["page_output", "change_journal", "cms_admin"],
        cmsOperations: ["pages.list"],
      }),
    );
    expect(refused).toContain("page_module_content.list_for_pages");
    expect(
      draftReadRefusal(
        sub("runtime-authored", [["pages", { details: ["content"] }]], {
          capabilities: ["page_output", "change_journal", "cms_admin"],
          cmsOperations: ["pages.list", "page_module_content.list_for_pages"],
        }),
      ),
    ).toBeNull();
    // The layouts' placements are what pages.list_shared_content reads.
    expect(
      draftReadRefusal(
        sub("runtime-authored", [["modules", { details: ["layoutPlacements"] }]], {
          capabilities: ["page_output", "change_journal", "cms_admin"],
          cmsOperations: ["modules.list"],
        }),
      ),
    ).toContain("pages.list_shared_content");
  });

  it("refuses a shipped plugin without the cms_admin grant too", () => {
    expect(
      draftReadRefusal(
        sub("release", [["modules", {}]], { capabilities: ["page_output", "change_journal"] }),
      ),
    ).toContain("holds no cms_admin grant");
  });

  it("refuses needs of a kind the plugin does not subscribe to", () => {
    expect(
      parseDraftAnswer(
        "p",
        { needs: { pages: ["00000000-0000-4000-8000-000000000001"] } },
        new Set(["modules"]),
      ),
    ).toContain("pages in needs, which it does not subscribe to");
    expect(
      parseDraftAnswer(
        "p",
        { needs: { modules: ["00000000-0000-4000-8000-000000000001"] } },
        new Set(["modules"]),
      ),
    ).toMatchObject({ needs: { items: { modules: ["00000000-0000-4000-8000-000000000001"] } } });
  });
});
