// SPDX-License-Identifier: MPL-2.0

/**
 * What a build changes about the live site, page by page
 * (docs/dev/search-engine-feed.md).
 *
 * `live_page_versions` records what production serves: per page its URL,
 * the fingerprint of what it shows and the date that last changed. A build
 * compares every indexable page it renders with that record:
 *
 *  - same URL and fingerprint — unchanged, it keeps its date. Fingerprints
 *    compare under the formula the live row was made with
 *    (`FINGERPRINT_VERSION`): the same content under an older one is
 *    `rehashed`, keeps its date and is not announced (#1900);
 *  - otherwise `changed` / `moved` / `added`, dated with its last content
 *    change, never later than the run's start (#1954, `notLiveDate`). A
 *    page never live takes `pages.updated_at`, the instant Publish live
 *    stamps as its `first_published_at`, as every other place that dates
 *    it does. A page live before takes its content time (review of #1972,
 *    `contentUpdatedAt`: the latest `updated_at` of its row and the rows
 *    its render read, content-times.ts), so a change made in a content
 *    instance, a module, its SEO or an image is dated when it was made.
 *    When that time is not after the date the page has live, no dated row
 *    explains the change (a linked page's address, a plugin's data:
 *    docs/dev/build-record.md lists the sources), and the page takes the
 *    run's start: Caelo cannot tell when it changed, so it is a clock page
 *    until Publish live;
 *  - a page live before but not among them (unpublished, deleted, noindex)
 *    is `removed`: a build renders every page of its target (#1812);
 *  - while the record is still empty (the first builds after the feed
 *    shipped), a page that was live already is the `baseline`: it keeps
 *    `pages.updated_at` as its date and is not announced.
 *
 * The build reports these changes; the run that ships the build to
 * production records them (admin-core `search-feed/live-versions.ts`).
 * Nothing here writes.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import {
  FEED_ENTRY_LIMIT,
  FINGERPRINT_VERSION,
  notLiveDate,
  type PageChange,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import type { FeedCandidate } from "./build-record/segments.js";

/** A page's live state: `url` null when it is no longer live. */
export interface LiveState {
  readonly url: string | null;
  readonly fingerprint: string | null;
  /** The formula that made `fingerprint` (`FINGERPRINT_VERSION` when current). */
  readonly fingerprintVersion: number;
  readonly pluginFingerprint: string | null;
  readonly changedAt: string;
  /**
   * Review of #1972 — when the version the record holds went live: when
   * the run that made it live (its `added`, `changed`, `moved` or
   * `restored` row) began recording, the same for every page of that run.
   * A `rehashed` or `redated` row shows the same version and keeps the time
   * before. A baseline takes its date: the record does not know when a page
   * live before it began went live. The feed selects and orders by it.
   */
  readonly liveAt: string;
}

/** An indexable page the build rendered, as the SEO pass records it. */
export interface RecordedPage {
  readonly pageId: string;
  /** Its public URL (the canonical). */
  readonly url: string;
  /** Its fingerprint under the current formula (`FINGERPRINT_VERSION`). */
  readonly fingerprint: string;
  /**
   * Its fingerprint under each older formula a live row may still carry
   * (`pageContentFingerprintV1` for version 1), by version.
   */
  readonly legacyFingerprints: Readonly<Record<number, string>>;
  /** What the plugins baked into the page show (`pluginRegionsDigest`); null: none. */
  readonly pluginFingerprint: string | null;
  /** The `<title>` it is published with: what its feed entry shows. */
  readonly title: string;
  /** The meta description ("" when none). */
  readonly summary: string;
  readonly firstPublishedAt: string | null;
  /** `pages.updated_at`: the baseline date of a page live before the record began. */
  readonly updatedAt: string;
  /**
   * Review of #1972 — its content time: the latest `updated_at` of its
   * row and of the rows its render read (content-times.ts); never before
   * `updatedAt`.
   */
  readonly contentUpdatedAt: string;
}

/** One entry of the feed. */
export interface FeedEntry {
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly summary: string;
  /** When its content last changed: the entry's `<updated>`. */
  readonly changedAt: string;
  readonly publishedAt: string;
}

/** A feed entry with the time its version went live, which ranks it. */
export interface RankedFeedEntry extends FeedEntry {
  readonly liveAt: string;
}

/**
 * Epic #1872 (#1881) — one recorded page's state as the build record keeps
 * it: a Stage that keeps the page's files hands it back with
 * {@link ContentStates.keep}, so the feed and the changes it reports are
 * the ones a build of every page would report.
 */
export interface RecordedState {
  readonly page: RecordedPage;
  readonly changedAt: string;
  readonly change: PageChange | null;
}

/** What {@link ContentStates.finish} reports. */
export interface ContentStatesResult {
  readonly base: number | null;
  readonly changes: PageChange[];
  /**
   * At most {@link FEED_ENTRY_LIMIT} pages: those whose version went live
   * last ({@link feedEntryOrder}). The pages this build changes go live
   * with it, after every version the record holds.
   */
  readonly feed: FeedEntry[];
  /**
   * The feed's `<updated>`: the latest go-live it reflects, this build's
   * when it changes anything (a removal too), else the record's newest
   * run; the run's start while the record is empty and nothing changes.
   * It never goes back between the builds and releases that ship a feed.
   */
  readonly feedUpdated: string;
}

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

/** The page states of one build: loaded once, recorded batch by batch. */
export class ContentStates {
  private readonly recorded = new Map<
    string,
    { readonly page: RecordedPage; readonly changedAt: string; readonly change: PageChange | null }
  >();

  private constructor(
    private readonly base: number | null,
    private readonly live: ReadonlyMap<string, LiveState>,
    /**
     * The run's start: the latest date a page this build changes (or first
     * publishes) can show (#1954, `notLiveDate`).
     */
    readonly publishAt: string,
    /** When the record's newest run began recording; null while it is empty. */
    private readonly latestLiveAt: string | null,
  ) {}

  /**
   * Read the live record as it stands now (one statement over the log, its
   * newest row per page).
   */
  static async load(
    tx: TransactionRunner,
    args: { readonly publishAt: string },
  ): Promise<ContentStates> {
    // The head, and when its run began recording: the runs append one at a
    // time under the record's lock, so the newest row's run is the newest.
    const [head] = (await tx.execute(sql`
      SELECT v.id::text AS head,
             (SELECT min(w.recorded_at) FROM live_page_versions w WHERE w.run_id = v.run_id)
               AS live_at
      FROM live_page_versions v
      ORDER BY v.id DESC
      LIMIT 1
    `)) as unknown as { head: string; live_at: string | Date }[];
    const base = head === undefined ? null : Number(head.head);
    const live = new Map<string, LiveState>();
    if (base !== null) {
      // Review of #1972 — each page's newest state, and when its version
      // went live (`LiveState.liveAt`): one run's rows share its time.
      const rows = (await tx.execute(sql`
        WITH runs AS (
          SELECT run_id, min(recorded_at) AS live_at
          FROM live_page_versions
          WHERE id <= ${base}
          GROUP BY run_id
        )
        SELECT DISTINCT ON (v.page_id) v.page_id::text AS page_id, v.url, v.fingerprint,
               v.fingerprint_version, v.plugin_fingerprint, v.changed_at,
               max(CASE WHEN v.kind = 'baseline' THEN v.changed_at
                        WHEN v.kind IN ('added', 'changed', 'moved', 'restored') THEN r.live_at
                   END) OVER (PARTITION BY v.page_id) AS live_at
        FROM live_page_versions v
        JOIN runs r ON r.run_id = v.run_id
        WHERE v.id <= ${base}
        ORDER BY v.page_id, v.id DESC
      `)) as unknown as {
        page_id: string;
        url: string | null;
        fingerprint: string | null;
        fingerprint_version: number | string;
        plugin_fingerprint: string | null;
        changed_at: string | Date;
        live_at: string | Date | null;
      }[];
      for (const r of rows) {
        if (r.live_at === null) {
          throw new Error(
            `content-states: the live record holds no row that made page ${r.page_id} live (only rehashed, redated or removed rows); it cannot be ranked in the feed`,
          );
        }
        live.set(r.page_id, {
          url: r.url,
          fingerprint: r.fingerprint,
          fingerprintVersion: Number(r.fingerprint_version),
          pluginFingerprint: r.plugin_fingerprint,
          changedAt: iso(r.changed_at),
          liveAt: iso(r.live_at),
        });
      }
    }
    return ContentStates.fromRecord({
      base,
      live,
      publishAt: args.publishAt,
      latestLiveAt: head === undefined ? null : iso(head.live_at),
    });
  }

  /**
   * The states of a build over a record already read: `base` is its head
   * (null while empty), `live` its newest state per page, `latestLiveAt`
   * when its newest run began recording (null while empty).
   */
  static fromRecord(args: {
    readonly base: number | null;
    readonly live: ReadonlyMap<string, LiveState>;
    readonly publishAt: string;
    readonly latestLiveAt: string | null;
  }): ContentStates {
    return new ContentStates(
      args.base,
      args.live,
      iso(args.publishAt),
      args.latestLiveAt === null ? null : iso(args.latestLiveAt),
    );
  }

  /**
   * Epic #1872 (the Stage pipeline) — the record these states were read
   * from, as {@link fromRecord} takes it: the coordinator reads it once
   * and ships it to the shards with the bundle.
   */
  liveRecord(): {
    readonly base: number | null;
    readonly live: ReadonlyMap<string, LiveState>;
    readonly latestLiveAt: string | null;
  } {
    return { base: this.base, live: this.live, latestLiveAt: this.latestLiveAt };
  }

  /** Record one indexable page (page 1 of a paginated overview). */
  record(page: RecordedPage): void {
    if (this.recorded.has(page.pageId)) {
      throw new Error(`content-states: page ${page.pageId} was recorded twice in one build`);
    }
    const live = this.live.get(page.pageId);
    let changedAt: string;
    let change: Omit<
      PageChange,
      | "pageId"
      | "url"
      | "fingerprint"
      | "fingerprintVersion"
      | "pluginFingerprint"
      | "title"
      | "summary"
    > | null;
    if (live === undefined) {
      // Never recorded. Before the first record (base null), a page that
      // was live already is the baseline: dated as the sitemap dated it
      // until now (never before it went live, never after this build), and
      // never announced.
      if (this.base === null && page.firstPublishedAt !== null) {
        const latest = Math.max(Date.parse(page.updatedAt), Date.parse(page.firstPublishedAt));
        changedAt = new Date(Math.min(latest, Date.parse(this.publishAt))).toISOString();
        change = { kind: "baseline", prevUrl: null, changedAt };
      } else {
        changedAt = notLiveDate(page.updatedAt, this.publishAt);
        change = { kind: "added", prevUrl: null, changedAt };
      }
    } else if (live.url === null) {
      changedAt = this.liveChangeAt(page, live.changedAt);
      change = { kind: "added", prevUrl: null, changedAt };
    } else if (
      live.url === page.url &&
      live.fingerprint === fingerprintUnder(page, live.fingerprintVersion) &&
      live.pluginFingerprint === page.pluginFingerprint
    ) {
      changedAt = live.changedAt;
      // The same content. Under an older formula the record learns the
      // current fingerprint, so the next build compares like with like.
      change =
        live.fingerprintVersion === FINGERPRINT_VERSION
          ? null
          : { kind: "rehashed", prevUrl: live.url, changedAt };
    } else {
      // #1954, review of #1972 — its last content change (see the file header).
      changedAt = this.liveChangeAt(page, live.changedAt);
      change = {
        kind: live.url === page.url ? "changed" : "moved",
        prevUrl: live.url,
        changedAt,
      };
    }
    this.recorded.set(page.pageId, {
      page,
      changedAt,
      change:
        change === null
          ? null
          : {
              pageId: page.pageId,
              url: page.url,
              fingerprint: page.fingerprint,
              fingerprintVersion: FINGERPRINT_VERSION,
              pluginFingerprint: page.pluginFingerprint,
              title: page.title,
              summary: page.summary,
              ...change,
            },
    });
  }

  /**
   * Review of #1972 — the date of a change to a page the live record holds
   * (`recorded`, its date there): its content time, never later than the
   * run's start, the same at every Stage. When that is not after
   * `recorded`, no dated row explains the change (it came from a source
   * that dates nothing, docs/dev/build-record.md), and the change is dated
   * with the run's start, as before #1954: Caelo cannot tell when it
   * happened, so the page moves with every Stage until Publish live.
   */
  private liveChangeAt(page: RecordedPage, recorded: string): string {
    const content = notLiveDate(page.contentUpdatedAt, this.publishAt);
    return Date.parse(content) > Date.parse(recorded) ? content : this.publishAt;
  }

  /** The state this build recorded for a page (its build record keeps it); undefined when not recorded. */
  stateOf(pageId: string): RecordedState | undefined {
    return this.recorded.get(pageId);
  }

  /**
   * #1881 — a page whose files the build keeps: its state as the build that
   * rendered it recorded it. Valid as long as the live record is the same,
   * which the page's face carries (a Publish live since changes the face,
   * and the page is built again).
   */
  keep(pageId: string, state: RecordedState): void {
    if (this.recorded.has(pageId)) {
      throw new Error(`content-states: page ${pageId} was recorded twice in one build`);
    }
    this.recorded.set(pageId, state);
  }

  /** What the live record holds for a page, as its face carries it (null: not live). */
  liveState(pageId: string): LiveState | null {
    return this.live.get(pageId) ?? null;
  }

  /** The date this build gives a page it recorded; undefined for any other page. */
  recordedAt(pageId: string): string | undefined {
    return this.recorded.get(pageId)?.changedAt;
  }

  /**
   * The date a page had live when the build started: what the record
   * holds for a page it has live, null for any other.
   */
  liveChangedAt(pageId: string): string | null {
    const live = this.live.get(pageId);
    return live === undefined || live.url === null ? null : live.changedAt;
  }

  /** The date the sitemap shows for a recorded page. */
  changedAt(pageId: string): string {
    const r = this.recorded.get(pageId);
    if (r === undefined) {
      throw new Error(`content-states: page ${pageId} has no recorded state in this build`);
    }
    return r.changedAt;
  }

  /** After the last batch: the removed pages, and the feed. */
  finish(): ContentStatesResult {
    // In page-id order: a build that keeps pages records them in another
    // order than one that renders every page, and the report is the same.
    const changes = [...this.recorded.values()]
      .flatMap((r) => (r.change === null ? [] : [r.change]))
      .sort((a, b) => (a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : 0));
    for (const [pageId, live] of this.live) {
      if (live.url === null || this.recorded.has(pageId)) continue;
      changes.push(removedChange(pageId, live.url, this.publishAt));
    }
    // Review of #1972 — the feed holds the pages whose version went live
    // last, whatever their content dates say: this build's changes go live
    // with it, after every run the record holds; every other page ranks by
    // when its live version went live. The plugin-data build and later
    // Stages keep the same order (live-search-files.ts `updateAtomFeed`).
    const shipsAt = this.shipsAt();
    const ranked: RankedFeedEntry[] = [];
    for (const { page, changedAt, change } of this.recorded.values()) {
      ranked.push({
        pageId: page.pageId,
        url: page.url,
        title: page.title,
        summary: page.summary,
        changedAt,
        // #1954 — a page first published by this build is dated as its change,
        // so the feed's new-first rule (#1900) still finds it.
        publishedAt:
          page.firstPublishedAt === null
            ? notLiveDate(page.updatedAt, this.publishAt)
            : iso(page.firstPublishedAt),
        liveAt: this.entryLiveAt(page.pageId, changedAt, change, shipsAt),
      });
    }
    ranked.sort(feedEntryOrder);
    const latest = changes.length > 0 ? shipsAt : this.latestLiveAt;
    return {
      base: this.base,
      changes,
      feed: ranked.slice(0, FEED_ENTRY_LIMIT).map(({ liveAt: _, ...entry }) => entry),
      feedUpdated: latest ?? this.publishAt,
    };
  }

  /**
   * Epic #1872 — {@link finish} for a Stage that recorded or kept only the
   * pages of some segments (`build-record/segments.ts`): the changes of
   * those pages and of the pages live holds that the build does not show,
   * and the feed the segments ranked (`build-record/segment-feed.ts`).
   *
   * @param args.shown every page that has a state in this build, of every
   *   segment: the build's pages but the ones without one (noindex, the 404
   *   page).
   * @param args.changedElsewhere how many pages of the other segments are a
   *   change against live.
   */
  finishBySegment(args: {
    readonly shown: (pageId: string) => boolean;
    readonly feed: readonly FeedEntry[];
    readonly changedElsewhere: number;
  }): ContentStatesResult {
    const changes = [...this.recorded.values()]
      .flatMap((r) => (r.change === null ? [] : [r.change]))
      .sort((a, b) => (a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : 0));
    for (const [pageId, live] of this.live) {
      if (live.url === null || this.recorded.has(pageId) || args.shown(pageId)) continue;
      changes.push(removedChange(pageId, live.url, this.publishAt));
    }
    const latest = changes.length + args.changedElsewhere > 0 ? this.shipsAt() : this.latestLiveAt;
    return {
      base: this.base,
      changes,
      feed: [...args.feed],
      feedUpdated: latest ?? this.publishAt,
    };
  }

  /** Epic #1872 — the recorded states of this build, by page. */
  recordedStates(): ReadonlyMap<string, RecordedState> {
    return this.recorded;
  }

  /**
   * Epic #1872 — a recorded page's candidacy for the feed
   * (`build-record/segment-feed.ts`): what {@link finish} ranks it by,
   * with the go-live of this build's own changes left open.
   */
  candidateOf(state: RecordedState): FeedCandidate {
    const { page, changedAt, change } = state;
    return {
      pageId: page.pageId,
      url: page.url,
      title: page.title,
      summary: page.summary,
      changedAt,
      firstPublishedAt: page.firstPublishedAt === null ? null : iso(page.firstPublishedAt),
      updatedAt: page.updatedAt,
      liveAt: this.liveAtOf(page.pageId, changedAt, change),
    };
  }

  /**
   * When this build's changes go live, as the feed ranks them: its run's
   * start, but never before a run the record already holds (one that
   * recorded after the run began), since Publish live comes after both.
   */
  shipsAt(): string {
    const start = Date.parse(this.publishAt);
    if (this.latestLiveAt === null) return this.publishAt;
    const after = Date.parse(this.latestLiveAt) + 1;
    return start >= after ? this.publishAt : new Date(after).toISOString();
  }

  /** When a recorded page's version goes (or went) live. */
  private entryLiveAt(
    pageId: string,
    changedAt: string,
    change: PageChange | null,
    shipsAt: string,
  ): string {
    return this.liveAtOf(pageId, changedAt, change) ?? shipsAt;
  }

  /** {@link entryLiveAt}, with null for a change that goes live with this build. */
  private liveAtOf(pageId: string, changedAt: string, change: PageChange | null): string | null {
    if (change?.kind === "added" || change?.kind === "changed" || change?.kind === "moved") {
      return null;
    }
    // A baseline is ranked by its date, as the record will hold it.
    if (change?.kind === "baseline") return changedAt;
    const live = this.live.get(pageId);
    if (live === undefined) {
      throw new Error(
        `content-states: page ${pageId} is unchanged but the record does not hold it`,
      );
    }
    return live.liveAt;
  }
}

/** The change of a page live holds at `url` that the build does not show. */
function removedChange(pageId: string, url: string, publishAt: string): PageChange {
  return {
    pageId,
    kind: "removed",
    url: null,
    fingerprint: null,
    fingerprintVersion: FINGERPRINT_VERSION,
    pluginFingerprint: null,
    title: null,
    summary: null,
    prevUrl: url,
    changedAt: publishAt,
  };
}

/** A recorded page's fingerprint under the formula `version` (a live row's). */
function fingerprintUnder(page: RecordedPage, version: number): string | undefined {
  return version === FINGERPRINT_VERSION ? page.fingerprint : page.legacyFingerprints[version];
}

/**
 * Review of #1972 — the feed's order: the version that went live last
 * first, so a page that goes live today is in the feed today, whatever its
 * content date says; among pages that went live together,
 * {@link sameGoLiveOrder}.
 */
export function feedEntryOrder(a: RankedFeedEntry, b: RankedFeedEntry): number {
  if (a.liveAt !== b.liveAt) return a.liveAt < b.liveAt ? 1 : -1;
  return sameGoLiveOrder(a, b);
}

/**
 * The order of pages that went live together: a page first published then
 * (its publication and change dates are one) before a changed one, because
 * a run that changes more pages than the feed holds must not leave its new
 * pages out (#1900); then the newest content date; then the URL, so the
 * feed is deterministic.
 */
export function sameGoLiveOrder(a: FeedEntry, b: FeedEntry): number {
  const aNew = a.publishedAt === a.changedAt;
  const bNew = b.publishedAt === b.changedAt;
  if (aNew !== bNew) return aNew ? -1 : 1;
  if (a.changedAt !== b.changedAt) return a.changedAt < b.changedAt ? 1 : -1;
  return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
}
