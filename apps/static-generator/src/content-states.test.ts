// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { FEED_ENTRY_LIMIT, FINGERPRINT_VERSION } from "@caelo-cms/shared";
import { ContentStates, type LiveState, type RecordedPage } from "./content-states.js";

const PUBLISH_AT = "2026-11-20T12:00:00.000Z";
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);

function page(id: string, over: Partial<RecordedPage> = {}): RecordedPage {
  return {
    pageId: id,
    url: `https://example.com/${id}/`,
    fingerprint: FP_A,
    legacyFingerprints: {},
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
        fingerprintVersion: FINGERPRINT_VERSION,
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
        fingerprintVersion: FINGERPRINT_VERSION,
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
        fingerprintVersion: FINGERPRINT_VERSION,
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
        fingerprintVersion: FINGERPRINT_VERSION,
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
        fingerprintVersion: FINGERPRINT_VERSION,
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
        fingerprintVersion: FINGERPRINT_VERSION,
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
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
      gone: {
        url: "https://example.com/gone/",
        fingerprint: FP_A,
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
      wasGone: {
        url: null,
        fingerprint: null,
        fingerprintVersion: FINGERPRINT_VERSION,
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
        fingerprintVersion: FINGERPRINT_VERSION,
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

  it("a new page comes before a changed one of the same date, so a big run keeps it in the feed", () => {
    const live: Record<string, LiveState> = {};
    for (let i = 0; i < FEED_ENTRY_LIMIT; i += 1) {
      live[`a${String(i).padStart(3, "0")}`] = {
        url: `https://example.com/a${String(i).padStart(3, "0")}/`,
        fingerprint: FP_A,
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      };
    }
    const s = states(live);
    for (const id of Object.keys(live)) s.record(page(id, { fingerprint: FP_B }));
    // First published with this build: its first publication is the build's date.
    s.record(page("zz-new", { firstPublishedAt: null }));
    const { feed } = s.finish();
    expect(feed).toHaveLength(FEED_ENTRY_LIMIT);
    expect(feed[0]?.pageId).toBe("zz-new");
    expect(feed[1]?.pageId).toBe("a000");
  });

  describe("a live row of an older fingerprint formula (#1900)", () => {
    const v1Live = (fingerprint: string): Record<string, LiveState> => ({
      p1: {
        url: "https://example.com/p1/",
        fingerprint,
        fingerprintVersion: 1,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    });

    it("compares under that formula: the same content keeps its date and is rehashed", () => {
      const s = states(v1Live(FP_A));
      s.record(page("p1", { fingerprint: FP_B, legacyFingerprints: { 1: FP_A } }));
      expect(s.changedAt("p1")).toBe("2026-11-01T00:00:00.000Z");
      expect(s.finish().changes).toEqual([
        {
          pageId: "p1",
          kind: "rehashed",
          url: "https://example.com/p1/",
          fingerprint: FP_B,
          fingerprintVersion: FINGERPRINT_VERSION,
          pluginFingerprint: null,
          title: "Page p1",
          summary: "",
          prevUrl: "https://example.com/p1/",
          changedAt: "2026-11-01T00:00:00.000Z",
        },
      ]);
    });

    it("dates content that changed under that formula with the build", () => {
      const s = states(v1Live(FP_A));
      s.record(page("p1", { fingerprint: FP_A, legacyFingerprints: { 1: FP_B } }));
      expect(s.changedAt("p1")).toBe(PUBLISH_AT);
      expect(s.finish().changes[0]).toMatchObject({ kind: "changed", fingerprint: FP_A });
    });

    it("counts a formula the build cannot compute as a change, never as the same", () => {
      const s = states(v1Live(FP_A));
      s.record(page("p1", { fingerprint: FP_A }));
      expect(s.finish().changes[0]?.kind).toBe("changed");
    });
  });

  it("refuses a page recorded twice", () => {
    const s = states({});
    s.record(page("p1"));
    expect(() => s.record(page("p1"))).toThrow("recorded twice");
  });
});
