// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { FEED_ENTRY_LIMIT, FINGERPRINT_VERSION } from "@caelo-cms/shared";
import { renderAtomFeed } from "./atom-feed.js";
import { ContentStates, type LiveState, type RecordedPage } from "./content-states.js";
import { parseAtomFeed, updateAtomFeed } from "./live-search-files.js";

const PUBLISH_AT = "2026-11-20T12:00:00.000Z";
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);

/** A recorded page; its content time is its row's unless `over` names one. */
function page(id: string, over: Partial<RecordedPage> = {}): RecordedPage {
  const merged = {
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
  return { ...merged, contentUpdatedAt: over.contentUpdatedAt ?? merged.updatedAt };
}

/** A live state; its version went live when it changed unless `liveAt` says otherwise. */
type Live = Omit<LiveState, "liveAt"> & { readonly liveAt?: string };

function liveRecord(live: Record<string, Live>): Map<string, LiveState> {
  return new Map(
    Object.entries(live).map(([id, l]) => [id, { ...l, liveAt: l.liveAt ?? l.changedAt }]),
  );
}

/** A build over `live`; the record's newest run recorded when its newest version went live. */
function states(
  live: Record<string, Live>,
  base: number | null = 7,
  publishAt: string = PUBLISH_AT,
) {
  const record = liveRecord(live);
  const times = [...record.values()].map((l) => l.liveAt).sort();
  return ContentStates.fromRecord({
    base,
    live: record,
    publishAt,
    latestLiveAt: base === null ? null : (times.at(-1) ?? null),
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

  it("dates a change no dated row explains with the run's start, a clock page until Publish live (review of #1972), and records it", () => {
    const live = {
      p1: {
        url: "https://example.com/p1/",
        fingerprint: FP_A,
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    };
    const s = states(live);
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
    // Caelo cannot tell when it changed: the next Stage dates it with its
    // own start, never with the date after the live one (which kept an
    // SEO title edit out of the feed with a year-old <lastmod>).
    const later = states(live, 7, "2026-12-01T08:00:00.000Z");
    later.record(page("p1", { fingerprint: FP_B }));
    expect(later.changedAt("p1")).toBe("2026-12-01T08:00:00.000Z");
  });

  it("review of #1972 — an SEO title edited today on a page live for a year is dated by its SEO row", () => {
    const s = states({
      p1: {
        url: "https://example.com/p1/",
        fingerprint: FP_A,
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        changedAt: "2025-03-01T00:00:00.000Z",
      },
    });
    // The page row is old; its SEO row moved this morning (seo-pass.ts
    // `ownRowsAt` takes the latest of the page, its SEO row and its type).
    s.record(
      page("p1", {
        fingerprint: FP_B,
        updatedAt: "2025-02-01T00:00:00.000Z",
        contentUpdatedAt: "2026-11-20T07:30:00.000Z",
      }),
    );
    expect(s.changedAt("p1")).toBe("2026-11-20T07:30:00.000Z");
    const { feed } = s.finish();
    expect(feed.map((e) => [e.pageId, e.changedAt])).toEqual([["p1", "2026-11-20T07:30:00.000Z"]]);
  });

  it("review of #1972 — a changed live page whose text changed in a content instance or a module shows when that row changed", () => {
    const s = states({
      p1: {
        url: "https://example.com/p1/",
        fingerprint: FP_A,
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    });
    // Its own row is older than the live date; the instance it shows is not.
    s.record(
      page("p1", {
        fingerprint: FP_B,
        updatedAt: "2026-10-05T00:00:00.000Z",
        contentUpdatedAt: "2026-11-12T08:15:00.000Z",
      }),
    );
    expect(s.changedAt("p1")).toBe("2026-11-12T08:15:00.000Z");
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
    // What a plugin renders dates nothing: the run's start.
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

  it("records a page the record never had as added once the record exists, dated with its last edit (#1954)", () => {
    const s = states({});
    s.record(page("p1"));
    expect(s.finish().changes[0]?.kind).toBe("added");
    expect(s.changedAt("p1")).toBe("2026-10-05T00:00:00.000Z");
  });

  it("#1954 — a page never live shows the same date at every run, and goes into the feed as first published then", () => {
    const at = (publishAt: string) => {
      const s = ContentStates.fromRecord({
        base: 7,
        live: new Map(),
        publishAt,
        latestLiveAt: null,
      });
      s.record(page("p1", { firstPublishedAt: null }));
      return { changedAt: s.changedAt("p1"), feed: s.finish().feed[0] };
    };
    const first = at(PUBLISH_AT);
    const later = at("2026-12-01T08:00:00.000Z");
    expect(first.changedAt).toBe("2026-10-05T00:00:00.000Z");
    expect(later).toEqual(first);
    // The new-first tie rule (#1900) reads it as first published at its date.
    expect(first.feed?.publishedAt).toBe(first.changedAt);
  });

  it("#1954 — a page edited while the build runs shows the run's start, never a later date", () => {
    const s = states({});
    s.record(page("p1", { firstPublishedAt: null, updatedAt: "2026-11-20T12:00:05.000Z" }));
    expect(s.changedAt("p1")).toBe(PUBLISH_AT);
    expect(s.finish().feed[0]?.publishedAt).toBe(PUBLISH_AT);
  });

  it("#1954 — a changed live page shows its last content change when its row moved since it went live", () => {
    const s = states({
      p1: {
        url: "https://example.com/p1/",
        fingerprint: FP_A,
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      },
    });
    s.record(page("p1", { fingerprint: FP_B, updatedAt: "2026-11-10T09:30:00.000Z" }));
    expect(s.changedAt("p1")).toBe("2026-11-10T09:30:00.000Z");
    expect(s.finish().changes[0]).toMatchObject({
      kind: "changed",
      changedAt: "2026-11-10T09:30:00.000Z",
    });
  });

  it("records a page that was removed and is back as added, never dated before its removal", () => {
    const removed = (updatedAt: string) => {
      const s = states({
        p1: {
          url: null,
          fingerprint: null,
          fingerprintVersion: FINGERPRINT_VERSION,
          pluginFingerprint: null,
          changedAt: "2026-11-01T00:00:00.000Z",
        },
      });
      s.record(page("p1", { updatedAt }));
      return s;
    };
    const back = removed("2026-11-10T00:00:00.000Z");
    expect(back.finish().changes[0]?.kind).toBe("added");
    expect(back.changedAt("p1")).toBe("2026-11-10T00:00:00.000Z");
    // Its row did not move since it was removed (made indexable again):
    // nothing dated explains it, so it takes the run's start.
    expect(removed("2026-10-05T00:00:00.000Z").changedAt("p1")).toBe(PUBLISH_AT);
  });

  it("before the record began, a page live already is the baseline, dated by its last edit", () => {
    const s = states({}, null);
    s.record(page("p1"));
    s.record(page("p2", { firstPublishedAt: null }));
    const { changes } = s.finish();
    expect(changes.map((c) => [c.pageId, c.kind, c.changedAt])).toEqual([
      ["p1", "baseline", "2026-10-05T00:00:00.000Z"],
      ["p2", "added", "2026-10-05T00:00:00.000Z"],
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
    // All carry the same date (their last edit): the URL orders the tie.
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
    // Every page last edited at the same instant, after the changed ones went
    // live: each is dated with it (#1954).
    const updatedAt = "2026-11-10T00:00:00.000Z";
    for (const id of Object.keys(live)) s.record(page(id, { fingerprint: FP_B, updatedAt }));
    // First published with this build: its first publication is that date too.
    s.record(page("zz-new", { firstPublishedAt: null, updatedAt }));
    const { feed } = s.finish();
    expect(feed).toHaveLength(FEED_ENTRY_LIMIT);
    expect(feed[0]?.pageId).toBe("zz-new");
    expect(feed[1]?.pageId).toBe("a000");
  });

  it("review of #1972 — 150 live pages changed through a module, whose rows did not move, leave the build's new page in the feed", () => {
    const live: Record<string, LiveState> = {};
    const ids = Array.from({ length: 150 }, (_, i) => `a${String(i).padStart(3, "0")}`);
    for (const id of ids) {
      live[id] = {
        url: `https://example.com/${id}/`,
        fingerprint: FP_A,
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        changedAt: "2026-11-01T00:00:00.000Z",
      };
    }
    const run = (contentUpdatedAt: string) => {
      const s = states(live);
      // Their rows are older than the live date; the module they show
      // changed after the new page was last edited.
      for (const id of ids) s.record(page(id, { fingerprint: FP_B, contentUpdatedAt }));
      s.record(page("zz-new", { firstPublishedAt: null, updatedAt: "2026-11-05T00:00:00.000Z" }));
      return s;
    };
    const moduleEdited = run("2026-11-15T10:00:00.000Z");
    const { feed } = moduleEdited.finish();
    expect(feed).toHaveLength(FEED_ENTRY_LIMIT);
    // Every page the build adds comes first, whatever the changed pages' dates.
    expect(feed[0]?.pageId).toBe("zz-new");
    expect(moduleEdited.changedAt("a000")).toBe("2026-11-15T10:00:00.000Z");
    // The changed pages fill the rest, by date and then address.
    expect(feed.slice(1).map((e) => e.pageId)).toEqual(ids.slice(0, FEED_ENTRY_LIMIT - 1));
    // No dated row moved: each takes the run's start.
    const unmoved = run("2026-10-05T00:00:00.000Z");
    expect(unmoved.changedAt("a000")).toBe(PUBLISH_AT);
    expect(unmoved.finish().feed[0]?.pageId).toBe("zz-new");
  });

  describe("a live row of an older fingerprint formula (#1900)", () => {
    const v1Live = (fingerprint: string): Record<string, Live> => ({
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

  describe("review of #1972 — the feed ranks pages by when their version went live", () => {
    const livePage = (id: string, changedAt: string, liveAt: string): [string, Live] => [
      id,
      {
        url: `https://example.com/${id}/`,
        fingerprint: FP_A,
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        changedAt,
        liveAt,
      },
    ];

    it("puts a version that went live later first, whatever its content date", () => {
      const s = states(
        Object.fromEntries([
          // Edited in October, published yesterday.
          livePage("draft", "2026-10-02T00:00:00.000Z", "2026-11-19T10:00:00.000Z"),
          // Edited and published on November 10.
          livePage("fresh", "2026-11-10T00:00:00.000Z", "2026-11-10T00:05:00.000Z"),
        ]),
      );
      for (const id of ["draft", "fresh"]) s.record(page(id));
      const { feed, feedUpdated } = s.finish();
      // Each entry still shows its content date.
      expect(feed.map((e) => [e.pageId, e.changedAt])).toEqual([
        ["draft", "2026-10-02T00:00:00.000Z"],
        ["fresh", "2026-11-10T00:00:00.000Z"],
      ]);
      // Nothing changes with this build: the feed is as new as its newest go-live.
      expect(feedUpdated).toBe("2026-11-19T10:00:00.000Z");
    });

    it("the build's changes and removals go live with it: its start, never before a run the record holds", () => {
      const live = Object.fromEntries([
        livePage("p1", "2026-11-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z"),
        livePage("gone", "2026-11-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z"),
      ]);
      const removing = states(live);
      removing.record(page("p1"));
      // Only a removal: the feed still moves forward.
      expect(removing.finish().feedUpdated).toBe(PUBLISH_AT);
      // A run recorded after this build began (a plugin-data release).
      const record = liveRecord(live);
      const late = ContentStates.fromRecord({
        base: 9,
        live: record,
        publishAt: PUBLISH_AT,
        latestLiveAt: "2026-11-20T12:00:02.000Z",
      });
      late.record(page("p1", { fingerprint: FP_B, contentUpdatedAt: "2026-11-15T00:00:00.000Z" }));
      late.record(page("gone"));
      expect(late.finish().feedUpdated).toBe("2026-11-20T12:00:02.001Z");
    });

    it("the reviewer's case: drafted Monday, 120 pages changed Wednesday, all published Friday, a plugin-data release Saturday; the article stays in the feed", () => {
      const MON = "2026-11-16T09:00:00.000Z";
      const WED = "2026-11-18T09:00:00.000Z";
      const FRI = "2026-11-20T17:00:00.000Z";
      const FRI_LIVE = "2026-11-20T17:03:00.000Z";
      const SAT = "2026-11-21T08:00:00.000Z";
      const SUN = "2026-11-22T08:00:00.000Z";
      const ids = Array.from({ length: 120 }, (_, i) => `c${String(i).padStart(3, "0")}`);
      const before = Object.fromEntries(
        ids.map((id) => livePage(id, "2026-11-01T00:00:00.000Z", "2026-11-01T00:05:00.000Z")),
      );
      // Friday's Stage: the 120 changed on Wednesday, the article new.
      const friday = states(before, 7, FRI);
      for (const id of ids) friday.record(page(id, { fingerprint: FP_B, contentUpdatedAt: WED }));
      friday.record(page("article", { firstPublishedAt: null, updatedAt: MON }));
      const shipped = friday.finish();
      expect(shipped.feed[0]?.pageId).toBe("article");
      const feedXml = renderAtomFeed({
        feedUrl: "https://example.com/feed.xml",
        siteUrl: "https://example.com/",
        title: "example.com",
        language: "en",
        hubUrl: "https://pubsubhubbub.appspot.com/",
        entries: shipped.feed,
        updated: shipped.feedUpdated,
      });
      // Saturday: a plugin-data release changes five other live pages.
      const baked = ids.slice(110).map((id) => ({
        pageId: id,
        url: `https://example.com/${id}/`,
        title: `Page ${id}`,
        summary: "",
        changedAt: SAT,
        publishedAt: "2026-10-01T00:00:00.000Z",
      }));
      const saturday = parseAtomFeed(updateAtomFeed(feedXml, baked, SAT));
      expect(saturday.entries.slice(0, 11).map((e) => e.pageId)).toEqual([
        ...ids.slice(110),
        "article",
      ]);
      expect(saturday.updated).toBe(SAT);
      // Sunday's Stage, from the record those two wrote: the same order.
      const record = {
        ...Object.fromEntries(ids.map((id) => livePage(id, WED, FRI_LIVE))),
        ...Object.fromEntries(
          ids.slice(110).map((id) => livePage(id, SAT, "2026-11-21T08:01:00.000Z")),
        ),
        article: { ...livePage("article", MON, FRI_LIVE)[1] },
      };
      const sunday = states(record, 9, SUN);
      for (const id of ids)
        sunday.record(page(id, { fingerprint: FP_A, contentUpdatedAt: id >= "c110" ? SAT : WED }));
      sunday.record(page("article", { firstPublishedAt: MON, updatedAt: MON }));
      const next = sunday.finish();
      expect(next.feed.map((e) => e.pageId)).toEqual(saturday.entries.map((e) => e.pageId));
      expect(next.feedUpdated >= saturday.updated).toBe(true);
    });
  });

  it("refuses a page recorded twice", () => {
    const s = states({});
    s.record(page("p1"));
    expect(() => s.record(page("p1"))).toThrow("recorded twice");
  });
});
