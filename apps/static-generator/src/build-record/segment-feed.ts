// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline, step 4) — the feed of a Stage that read
 * only some segments of the site (`segments.ts`).
 *
 * The feed holds the {@link FEED_ENTRY_LIMIT} pages whose version went live
 * last (`content-states.ts`, `feedEntryOrder`): ranking needs every page.
 * So each segment keeps the head of its candidates, in an order that a
 * later Stage agrees with for every page it does not render (the kept
 * order, below):
 *
 * - its candidates in the feed of the Stage that wrote it;
 * - every candidate whose entry can still move (never published, and
 *   changed after that Stage began: its publication date follows the run's
 *   start, `notLiveDate`);
 * - the first other candidate, the sentinel: every candidate left out
 *   ranks below it, then and at every later Stage.
 *
 * A Stage ranks the full candidate lists of the segments it read with the
 * heads of the others. Should a segment's sentinel make the feed while the
 * segment has more, the Stage reads that segment too and ranks again.
 *
 * The kept order is the feed's order with one difference: a page whose
 * change goes live with the Stage that ships it ranks above every page that
 * went live already. In the feed's own order the two tie only when the
 * other page's date is the very start of the Stage that ranks them, which
 * a page this Stage does not render never has: its date is no later than
 * the start of the Stage that rendered it.
 */

import { notLiveDate } from "@caelo-cms/shared";
import { feedEntryOrder, type RankedFeedEntry, sameGoLiveOrder } from "../content-states.js";
import type { FeedCandidate } from "./segments.js";

/** A segment's feed head: the candidates it keeps, its sentinel, and whether it has more. */
export interface SegmentFeed {
  readonly feed: readonly FeedCandidate[];
  /**
   * The page of the head every candidate left out ranks below; null when
   * every settled candidate is in the feed.
   */
  readonly sentinel: string | null;
  readonly more: boolean;
}

/** The entry a candidate shows in a Stage that began at `publishAt` and ships at `shipsAt`. */
export function rankedEntryOf(
  c: FeedCandidate,
  publishAt: string,
  shipsAt: string,
): RankedFeedEntry {
  return {
    pageId: c.pageId,
    url: c.url,
    title: c.title,
    summary: c.summary,
    changedAt: c.changedAt,
    publishedAt: c.firstPublishedAt ?? notLiveDate(c.updatedAt, publishAt),
    liveAt: c.liveAt ?? shipsAt,
  };
}

/** Whether a candidate's entry can still move in a later Stage (see the file comment). */
function unsettled(c: FeedCandidate, publishAt: string): boolean {
  return c.firstPublishedAt === null && Date.parse(c.updatedAt) > Date.parse(publishAt);
}

/** The kept order (see the file comment), for a Stage that began at `publishAt`. */
function keptOrder(publishAt: string): (a: FeedCandidate, b: FeedCandidate) => number {
  return (a, b) => {
    if ((a.liveAt === null) !== (b.liveAt === null)) return a.liveAt === null ? -1 : 1;
    if (a.liveAt !== null && b.liveAt !== null && a.liveAt !== b.liveAt) {
      return a.liveAt < b.liveAt ? 1 : -1;
    }
    // Same go-live: the feed's own tie-break.
    return sameGoLiveOrder(rankedEntryOf(a, publishAt, ""), rankedEntryOf(b, publishAt, ""));
  };
}

/**
 * The head a segment keeps of `candidates` (any order) once the feed holds
 * `inFeed`: see the file comment.
 */
function headOf(
  candidates: readonly FeedCandidate[],
  inFeed: ReadonlySet<string>,
  publishAt: string,
  moreBefore: boolean,
): SegmentFeed {
  const sorted = [...candidates].sort(keptOrder(publishAt));
  const feed: FeedCandidate[] = [];
  let sentinel: string | null = null;
  let more = moreBefore;
  for (const c of sorted) {
    if (inFeed.has(c.pageId) || unsettled(c, publishAt)) feed.push(c);
    else if (sentinel === null) {
      sentinel = c.pageId;
      feed.push(c);
    } else more = true;
  }
  return { feed, sentinel, more };
}

/**
 * Rank a Stage's feed from the full candidate lists of the segments it read
 * (`full`) and the kept heads of the others (`heads`).
 *
 * @returns `need`: segments whose head ran out; read them, move them to
 *   `full` and call again. Otherwise the feed's entries in order and every
 *   segment's new head.
 */
export function mergeSegmentFeeds(args: {
  readonly full: ReadonlyMap<string, readonly FeedCandidate[]>;
  readonly heads: ReadonlyMap<string, SegmentFeed>;
  readonly publishAt: string;
  readonly shipsAt: string;
  readonly limit: number;
}):
  | { readonly need: readonly string[] }
  | { readonly entries: readonly RankedFeedEntry[]; readonly heads: Map<string, SegmentFeed> } {
  const { publishAt, shipsAt, limit } = args;
  const ranked: RankedFeedEntry[] = [];
  for (const list of args.full.values()) {
    for (const c of list) ranked.push(rankedEntryOf(c, publishAt, shipsAt));
  }
  for (const head of args.heads.values()) {
    for (const c of head.feed) ranked.push(rankedEntryOf(c, publishAt, shipsAt));
  }
  ranked.sort(feedEntryOrder);
  const top = ranked.slice(0, limit);
  const inFeed = new Set(top.map((e) => e.pageId));
  const need: string[] = [];
  for (const [segment, head] of args.heads) {
    // What the head left out ranks below its sentinel: only a sentinel
    // that makes the feed leaves the feed short of those.
    if (head.more && (head.sentinel === null || inFeed.has(head.sentinel))) need.push(segment);
  }
  if (need.length > 0) return { need: need.sort() };
  const heads = new Map<string, SegmentFeed>();
  for (const [segment, list] of args.full)
    heads.set(segment, headOf(list, inFeed, publishAt, false));
  for (const [segment, head] of args.heads) {
    heads.set(segment, headOf(head.feed, inFeed, publishAt, head.more));
  }
  return { entries: top, heads };
}
