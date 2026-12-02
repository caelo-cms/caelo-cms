// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { FEED_ENTRY_LIMIT } from "@caelo-cms/shared";
import { ContentStates, type LiveState, type RecordedPage } from "./content-states.js";

const PUBLISH_AT = "2026-11-20T12:00:00.000Z";
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);

function page(id: string, over: Partial<RecordedPage> = {}): RecordedPage {
  return {
    pageId: id,
    url: `https://example.com/${id}/`,
    fingerprint: FP_A,
    pluginFingerprint: null,
    title: `Page ${id}`,
    summary: "",
    firstPublishedAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-05T00:00:00.000Z",
    ...over,
  };
}

function states(live: Record<string, LiveState>, base: number | null = 7) {
  return ContentStates.fromRecord({
    base,
    live: new Map(Object.entries(live)),
    publishAt: PUBLISH_AT,
  });
}

describe("ContentStates", () => {
  it("keeps the date of an unchanged page and records no change", () => {
    const s = states({
      p1: {
        url: "https://example.com/p1/",
        fingerprint: FP_A,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    });
    s.record(page("p1"));
    expect(s.changedAt("p1")).toBe("2026-11-01T00:00:00.000Z");
    expect(s.finish().changes).toEqual([]);
  });

  it("dates a changed page with the build and records the change", () => {
    const s = states({
      p1: {
        url: "https://example.com/p1/",
        fingerprint: FP_A,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    });
    s.record(page("p1", { fingerprint: FP_B }));
    expect(s.changedAt("p1")).toBe(PUBLISH_AT);
    expect(s.finish().changes).toEqual([
      {
        pageId: "p1",
        kind: "changed",
        url: "https://example.com/p1/",
        fingerprint: FP_B,
        pluginFingerprint: null,
        title: "Page p1",
        summary: "",
        prevUrl: "https://example.com/p1/",
        changedAt: PUBLISH_AT,
      },
    ]);
  });

  it("dates a page whose baked plugin content changed, like any other change", () => {
    const s = states({
      p1: {
        url: "https://example.com/p1/",
        fingerprint: FP_A,
        pluginFingerprint: FP_A,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    });
    s.record(page("p1", { pluginFingerprint: FP_B }));
    expect(s.changedAt("p1")).toBe(PUBLISH_AT);
    const [c] = s.finish().changes;
    expect(c).toMatchObject({ kind: "changed", fingerprint: FP_A, pluginFingerprint: FP_B });
  });

  it("records a new URL as moved, with the URL it had", () => {
    const s = states({
      p1: {
        url: "https://example.com/old/",
        fingerprint: FP_A,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    });
    s.record(page("p1"));
    const [c] = s.finish().changes;
    expect(c?.kind).toBe("moved");
    expect(c?.prevUrl).toBe("https://example.com/old/");
  });

  it("records a page the record never had as added once the record exists", () => {
    const s = states({});
    s.record(page("p1"));
    expect(s.finish().changes[0]?.kind).toBe("added");
    expect(s.changedAt("p1")).toBe(PUBLISH_AT);
  });

  it("records a page that was removed and is back as added", () => {
    const s = states({
      p1: {
        url: null,
        fingerprint: null,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    });
    s.record(page("p1"));
    expect(s.finish().changes[0]?.kind).toBe("added");
  });

  it("before the record began, a page live already is the baseline, dated by its last edit", () => {
    const s = states({}, null);
    s.record(page("p1"));
    s.record(page("p2", { firstPublishedAt: null }));
    const { changes } = s.finish();
    expect(changes.map((c) => [c.pageId, c.kind, c.changedAt])).toEqual([
      ["p1", "baseline", "2026-10-05T00:00:00.000Z"],
      ["p2", "added", PUBLISH_AT],
    ]);
  });

  it("never dates a baseline before the page went live or after the build", () => {
    const s = states({}, null);
    s.record(page("early", { updatedAt: "2026-01-01T00:00:00.000Z" }));
    s.record(page("late", { updatedAt: "2027-01-01T00:00:00.000Z" }));
    expect(s.changedAt("early")).toBe("2026-10-01T00:00:00.000Z");
    expect(s.changedAt("late")).toBe(PUBLISH_AT);
  });

  it("a full build records the live pages it no longer ships as removed", () => {
    const s = states({
      p1: {
        url: "https://example.com/p1/",
        fingerprint: FP_A,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
      gone: {
        url: "https://example.com/gone/",
        fingerprint: FP_A,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
      wasGone: {
        url: null,
        fingerprint: null,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    });
    s.record(page("p1"));
    expect(s.finish().changes).toEqual([
      {
        pageId: "gone",
        kind: "removed",
        url: null,
        fingerprint: null,
        pluginFingerprint: null,
        title: null,
        summary: null,
        prevUrl: "https://example.com/gone/",
        changedAt: PUBLISH_AT,
      },
    ]);
  });

  it("feeds the pages changed last, newest first, at most the limit", () => {
    const s = states({}, 1);
    for (let i = 0; i < FEED_ENTRY_LIMIT + 5; i += 1) {
      s.record(page(`p${String(i).padStart(3, "0")}`));
    }
    const { feed } = s.finish();
    expect(feed).toHaveLength(FEED_ENTRY_LIMIT);
    // All carry the build's date: the URL orders the tie.
    expect(feed[0]?.url).toBe("https://example.com/p000/");
  });

  it("refuses a page recorded twice", () => {
    const s = states({});
    s.record(page("p1"));
    expect(() => s.record(page("p1"))).toThrow("recorded twice");
  });
});
