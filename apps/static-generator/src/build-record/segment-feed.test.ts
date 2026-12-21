// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { feedEntryOrder } from "../content-states.js";
import { mergeSegmentFeeds, rankedEntryOf, type SegmentFeed } from "./segment-feed.js";
import type { FeedCandidate } from "./segments.js";

/** A small deterministic generator, so a failure replays. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

const at = (minute: number): string =>
  new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();

/**
 * One page's candidate as a Stage starting at minute `start` would record
 * it: a pending change (no go-live yet), a baseline dated at most the
 * start, or a version live since some earlier minute. Some were never
 * published and changed after the start (their entry still moves).
 */
function candidateAt(id: string, start: number, r: () => number): FeedCandidate {
  const kind = r();
  const updated = r() < 0.1 ? start + 1 + Math.floor(r() * 5) : Math.floor(r() * start);
  const published = r() < 0.5 ? null : at(Math.floor(r() * start));
  const changedAt =
    kind < 0.4 ? at(Math.min(updated, start)) : at(Math.floor(r() * Math.max(1, start - 1)));
  return {
    pageId: id,
    url: `https://www.example.com/${id}/`,
    title: id,
    summary: "",
    changedAt,
    firstPublishedAt: published,
    updatedAt: at(updated),
    liveAt:
      kind < 0.4
        ? null
        : kind < 0.55
          ? // A baseline rendered now may tie with the Stage's go-live.
            r() < 0.3
            ? at(start)
            : changedAt
          : at(Math.floor(r() * Math.max(1, start - 1))),
  };
}

/** The feed a build ranking every page gives. */
function fullFeed(all: readonly FeedCandidate[], start: number, limit: number): string[] {
  return all
    .map((c) => rankedEntryOf(c, at(start), at(start)))
    .sort(feedEntryOrder)
    .slice(0, limit)
    .map((e) => e.pageId);
}

describe("#1872 — the feed ranked by segment", () => {
  for (const seed of [1, 7, 42, 1872, 99_991]) {
    it(`equals the feed of every page, Stage after Stage (seed ${seed})`, () => {
      const r = rng(seed);
      const limit = 12;
      const segments = Array.from({ length: 16 }, (_, i) => i.toString(16));
      const pages = new Map<string, FeedCandidate>();
      let start = 10_000;
      for (let i = 0; i < 400; i += 1) {
        const id = `${segments[i % 16]}${String(i).padStart(5, "0")}`;
        pages.set(id, candidateAt(id, start, r));
      }
      const bySegment = (): Map<string, FeedCandidate[]> => {
        const out = new Map<string, FeedCandidate[]>();
        for (const c of pages.values()) {
          const s = c.pageId.slice(0, 1);
          out.set(s, [...(out.get(s) ?? []), c]);
        }
        return out;
      };
      let heads = new Map<string, SegmentFeed>();
      let touched = new Set(segments);
      let loads = 0;
      for (let stage = 0; stage < 40; stage += 1) {
        const all = bySegment();
        const full = new Map<string, FeedCandidate[]>();
        for (const s of touched) full.set(s, all.get(s) ?? []);
        let merged: ReturnType<typeof mergeSegmentFeeds>;
        for (;;) {
          const kept = new Map([...heads].filter(([s]) => !full.has(s)));
          merged = mergeSegmentFeeds({
            full,
            heads: kept,
            publishAt: at(start),
            shipsAt: at(start),
            limit,
          });
          if (!("need" in merged)) break;
          for (const s of merged.need) full.set(s, all.get(s) ?? []);
          loads += merged.need.length;
        }
        expect(merged.entries.map((e) => e.pageId)).toEqual(
          fullFeed([...pages.values()], start, limit),
        );
        heads = merged.heads;
        // The next Stage: later, and it renders a few pages of a few
        // segments again (each with what that Stage records of it), adds
        // one and drops one.
        start += 1 + Math.floor(r() * 30);
        touched = new Set<string>();
        for (let k = 0; k < 1 + Math.floor(r() * 4); k += 1) {
          const ids = [...pages.keys()];
          const id = ids[Math.floor(r() * ids.length)] as string;
          pages.set(id, candidateAt(id, start, r));
          touched.add(id.slice(0, 1));
        }
        if (r() < 0.3) {
          const ids = [...pages.keys()];
          const gone = ids[Math.floor(r() * ids.length)] as string;
          pages.delete(gone);
          touched.add(gone.slice(0, 1));
        }
        if (r() < 0.3) {
          const id = `${segments[Math.floor(r() * 16)]}n${stage}`;
          pages.set(id, candidateAt(id, start, r));
          touched.add(id.slice(0, 1));
        }
      }
      // Few Stages had to read a segment they did not change.
      expect(loads).toBeLessThan(40 * 4);
    });
  }
});
