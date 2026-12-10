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
 *    instance or a module is dated when it was made. A date never goes
 *    back: when that time is not after the date the page has live (a
 *    change no dated row made: a linked page's address, an image's alt
 *    text, a plugin's data), it is the live date and one millisecond, the
 *    same at every Stage until Publish live moves the live date;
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

/** A page's live state: `url` null when it is no longer live. */
export interface LiveState {
  readonly url: string | null;
  readonly fingerprint: string | null;
  /** The formula that made `fingerprint` (`FINGERPRINT_VERSION` when current). */
  readonly fingerprintVersion: number;
  readonly pluginFingerprint: string | null;
  readonly changedAt: string;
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
  readonly changedAt: string;
  readonly publishedAt: string;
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
   * At most {@link FEED_ENTRY_LIMIT} pages: those this build adds first,
   * then the pages changed last; each part newest first.
   */
  readonly feed: FeedEntry[];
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
  ) {}

  /**
   * Read the live record as it stands now (one statement over the log, its
   * newest row per page).
   */
  static async load(
    tx: TransactionRunner,
    args: { readonly publishAt: string },
  ): Promise<ContentStates> {
    const head = (
      (await tx.execute(sql`SELECT max(id)::text AS head FROM live_page_versions`)) as unknown as {
        head: string | null;
      }[]
    )[0]?.head;
    const base = head === null || head === undefined ? null : Number(head);
    const live = new Map<string, LiveState>();
    if (base !== null) {
      const rows = (await tx.execute(sql`
        SELECT DISTINCT ON (page_id) page_id::text AS page_id, url, fingerprint,
               fingerprint_version, plugin_fingerprint, changed_at
        FROM live_page_versions
        WHERE id <= ${base}
        ORDER BY page_id, id DESC
      `)) as unknown as {
        page_id: string;
        url: string | null;
        fingerprint: string | null;
        fingerprint_version: number | string;
        plugin_fingerprint: string | null;
        changed_at: string | Date;
      }[];
      for (const r of rows) {
        live.set(r.page_id, {
          url: r.url,
          fingerprint: r.fingerprint,
          fingerprintVersion: Number(r.fingerprint_version),
          pluginFingerprint: r.plugin_fingerprint,
          changedAt: iso(r.changed_at),
        });
      }
    }
    return ContentStates.fromRecord({ base, live, publishAt: args.publishAt });
  }

  /**
   * The states of a build over a record already read: `base` is its head
   * (null while empty), `live` its newest state per page.
   */
  static fromRecord(args: {
    readonly base: number | null;
    readonly live: ReadonlyMap<string, LiveState>;
    readonly publishAt: string;
  }): ContentStates {
    return new ContentStates(args.base, args.live, iso(args.publishAt));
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
   * run's start; when that is not after `recorded` (no dated row moved
   * since: the change came from a row that dates nothing), `recorded` and
   * one millisecond. Both are the same at every Stage until Publish live
   * moves `recorded`, so such a page is no clock page.
   */
  private liveChangeAt(page: RecordedPage, recorded: string): string {
    const content = notLiveDate(page.contentUpdatedAt, this.publishAt);
    const live = Date.parse(recorded);
    return Date.parse(content) > live ? content : new Date(live + 1).toISOString();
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
      changes.push({
        pageId,
        kind: "removed",
        url: null,
        fingerprint: null,
        fingerprintVersion: FINGERPRINT_VERSION,
        pluginFingerprint: null,
        title: null,
        summary: null,
        prevUrl: live.url,
        changedAt: this.publishAt,
      });
    }
    const added: FeedEntry[] = [];
    const others: FeedEntry[] = [];
    for (const { page, changedAt, change } of this.recorded.values()) {
      const entry: FeedEntry = {
        pageId: page.pageId,
        url: page.url,
        title: page.title,
        summary: page.summary,
        changedAt,
        // #1954 — a page first published by this build is dated as its change,
        // so the feed's new-first tie rule (#1900) still finds it.
        publishedAt:
          page.firstPublishedAt === null
            ? notLiveDate(page.updatedAt, this.publishAt)
            : iso(page.firstPublishedAt),
      };
      (change?.kind === "added" ? added : others).push(entry);
    }
    // Review of #1972 — every page this build adds goes into the feed, up
    // to its size, ahead of the changed pages whatever their dates (#1900:
    // a run that changes more pages than the feed holds must not leave its
    // new pages out); the changed and unchanged pages fill the rest by date.
    added.sort(feedEntryOrder);
    others.sort(feedEntryOrder);
    return {
      base: this.base,
      changes,
      feed: [...added, ...others].slice(0, FEED_ENTRY_LIMIT),
    };
  }
}

/** A recorded page's fingerprint under the formula `version` (a live row's). */
function fingerprintUnder(page: RecordedPage, version: number): string | undefined {
  return version === FINGERPRINT_VERSION ? page.fingerprint : page.legacyFingerprints[version];
}

/**
 * The feed's order: newest change first. On the same date a page first
 * published then (a new URL) comes before a changed one, because a run
 * that changes more pages than the feed holds must not leave its new pages
 * out (#1900); then the URL, so the feed is deterministic.
 */
export function feedEntryOrder(a: FeedEntry, b: FeedEntry): number {
  if (a.changedAt !== b.changedAt) return a.changedAt < b.changedAt ? 1 : -1;
  const aNew = a.publishedAt === a.changedAt;
  const bNew = b.publishedAt === b.changedAt;
  if (aNew !== bNew) return aNew ? -1 : 1;
  return a.url < b.url ? -1 : a.url > b.url ? 1 : 0;
}
