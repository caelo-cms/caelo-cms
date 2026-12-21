// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline, step 4) — the built pages of one segment
 * folded into what the site files need of them, so a Stage reads the
 * entries of the segments it changes and nothing of the others.
 *
 * A segment is the pages whose id starts with the same two hex digits: the
 * sitemap's buckets at its largest split (`sitemap-index.ts`), 256 of them,
 * about 200 pages each at 50,000 pages. The pipeline keeps every built
 * page's entries by segment, and beside them one summary per segment
 * ({@link SegmentSummary}): its counts, the latest `<lastmod>` of its
 * sitemap entries, what its pages add to the CSP (a scanner's partial,
 * `security-headers-pass.ts`), the media, share images and scripts they
 * reference, the Stage's reports about them, and the head of its feed
 * candidates (`segment-feed.ts`). A Stage folds the segments it read again
 * ({@link SegmentFold}) and merges their summaries with the kept ones.
 *
 * Every part of a summary merges in any order and gives what folding every
 * page at once would give: sets, sums, the latest date, the smallest
 * entries past a cap, and reports ordered by path. That is what makes the
 * site files of a Stage that read one segment the files of a build of
 * every page (the pipeline's parity and Stage tests hold it).
 */

import { z } from "zod";
import { type CspPartial, CspScanner } from "../security-headers-pass.js";
import { latestLastmod } from "../sitemap-index.js";
import type { PageEntries, PageMediaRef } from "./entries.js";

/** The segment of a page: its id's first two hex digits. */
export function pageSegmentOf(pageId: string): string {
  return pageId.slice(0, 2).toLowerCase();
}

/** Every segment's name, in order. */
export const PAGE_SEGMENTS: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

/** One page's candidacy for the feed, as `content-states.ts` ranks it. */
export interface FeedCandidate {
  readonly pageId: string;
  readonly url: string;
  readonly title: string;
  readonly summary: string;
  /** The date its entry shows (`<updated>`). */
  readonly changedAt: string;
  /** Its first publication; null: never published (its entry's date follows the run's start). */
  readonly firstPublishedAt: string | null;
  readonly updatedAt: string;
  /** When its version went live; null: it goes live with the Stage that ships it. */
  readonly liveAt: string | null;
}

/** A report about one page, with the page's path it is ordered by. */
export interface PathReport {
  readonly path: string;
  readonly v: unknown;
}

/** The reports of a segment's pages, each ordered by path. */
export interface SegmentReports {
  readonly failures: readonly PathReport[];
  readonly unpublishedLinks: readonly PathReport[];
  readonly crossVariantLinks: readonly PathReport[];
  readonly truncatedLists: readonly PathReport[];
}

/** What the site files need of one segment's built pages (see the file comment). */
export interface SegmentSummary {
  /** Built pages. */
  readonly pages: number;
  /** Their files: page 1 and every follow-up page. */
  readonly files: number;
  /** Their sitemap `<url>` entries. */
  readonly urls: number;
  /** The latest `<lastmod>` of those entries. */
  readonly lastmod: string | null;
  /** Whether one of those entries lists an image. */
  readonly images: boolean;
  /** Pages whose state is a change against live. */
  readonly changed: number;
  /**
   * Built pages without a state (noindex, the 404 page): live may show one,
   * and then the build reports it removed. By id, sorted.
   */
  readonly stateless: readonly string[];
  readonly csp: CspPartial;
  /** The media their HTML references, ordered by reference and variant. */
  readonly media: readonly PageMediaRef[];
  /** Their share images and the library images their structured data names. */
  readonly og: readonly string[];
  readonly scripts: readonly string[];
  readonly reports: SegmentReports;
  /** The head of the segment's feed candidates (`segment-feed.ts`). */
  readonly feed: readonly FeedCandidate[];
  /** The head's sentinel: every candidate left out of it ranks below that page. */
  readonly feedSentinel: string | null;
  /** The segment has candidates beyond {@link feed}. */
  readonly feedMore: boolean;
}

/** The build's shared assets by served path (the site assembly's `BuildAssets`). */
export interface SummaryAssets {
  readonly scripts: readonly string[];
  readonly delivered: readonly string[];
}

/** One Stage's summaries of every segment that has a built page, and the build's assets. */
export interface SiteSummary {
  readonly v: 1;
  readonly segments: Readonly<Record<string, SegmentSummary>>;
  readonly assets: SummaryAssets;
}

const pathReports = z.array(z.object({ path: z.string(), v: z.unknown() }).strict());
const feedCandidateSchema = z
  .object({
    pageId: z.string(),
    url: z.string(),
    title: z.string(),
    summary: z.string(),
    changedAt: z.string(),
    firstPublishedAt: z.string().nullable(),
    updatedAt: z.string(),
    liveAt: z.string().nullable(),
  })
  .strict();
const count = z.number().int().nonnegative();

/** {@link SegmentSummary} as the store holds it. */
export const segmentSummarySchema = z
  .object({
    pages: count,
    files: count,
    urls: count,
    lastmod: z.string().nullable(),
    images: z.boolean(),
    changed: count,
    stateless: z.array(z.string()),
    csp: z
      .object({
        o: z.record(z.string(), z.array(z.string())),
        obj: z.array(z.string()),
        h: z.array(z.string()),
        ob: z.array(z.string()),
        b: z.array(
          z
            .object({
              k: z.enum(["inline-handler", "javascript-url", "data-script", "foreign-base"]),
              d: z.string(),
              n: count,
              p: z.array(z.string()),
            })
            .strict(),
        ),
      })
      .strict(),
    media: z.array(
      z.object({ ref: z.string(), isSlug: z.boolean(), variant: z.string() }).strict(),
    ),
    og: z.array(z.string()),
    scripts: z.array(z.string()),
    reports: z
      .object({
        failures: pathReports,
        unpublishedLinks: pathReports,
        crossVariantLinks: pathReports,
        truncatedLists: pathReports,
      })
      .strict(),
    feed: z.array(feedCandidateSchema),
    feedSentinel: z.string().nullable(),
    feedMore: z.boolean(),
  })
  .strict();

/** {@link SiteSummary} as the store holds it. */
export const siteSummarySchema = z
  .object({
    v: z.literal(1),
    segments: z.record(z.string().regex(/^[0-9a-f]{2}$/), segmentSummarySchema),
    assets: z.object({ scripts: z.array(z.string()), delivered: z.array(z.string()) }).strict(),
  })
  .strict();

/** A sitemap page of a segment, as a part orders it. */
export interface SitemapPage {
  readonly pageId: string;
  /** The part's sort key: slug, path and page id. */
  readonly key: string;
  readonly xml: readonly string[];
  readonly images: boolean;
}

/** A media reference's key: its kind, reference and variant. */
export function mediaKeyOf(m: PageMediaRef): string {
  return `${m.isSlug ? "s" : "i"}:${m.ref}:${m.variant}`;
}

const byPath = (a: PathReport, b: PathReport): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/**
 * The built pages of one segment, folded as they come in, in any order
 * (see the file comment). Holds per page only what a sitemap part and the
 * feed need of it; everything else is folded into sets and counts.
 */
export class SegmentFold {
  readonly sitemap: SitemapPage[] = [];
  /**
   * The pages that have a recorded state: the feed's candidates. Their
   * states are the build's content states' (#2053: a second map of them
   * cost about 100 bytes a page).
   */
  readonly stated: string[] = [];
  /** How many of them are a change against live. */
  #changed = 0;
  readonly #stateless: string[] = [];
  readonly #csp: CspScanner;
  readonly #media = new Map<string, PageMediaRef>();
  readonly #og = new Set<string>();
  readonly #scripts = new Set<string>();
  readonly #reports = {
    failures: [] as PathReport[],
    unpublishedLinks: [] as PathReport[],
    crossVariantLinks: [] as PathReport[],
    truncatedLists: [] as PathReport[],
  };
  #pages = 0;
  #files = 0;
  #urls = 0;
  #lastmod: string | null = null;
  #images = false;

  /** @param siteBaseUrl the origin the build renders for (the CSP's `'self'`). */
  constructor(siteBaseUrl: string) {
    this.#csp = new CspScanner(siteBaseUrl);
  }

  /** Its built pages so far. */
  get pages(): number {
    return this.#pages;
  }

  /** Its sitemap `<url>` entries so far. */
  get urls(): number {
    return this.#urls;
  }

  /** Fold one built page. Each page at most once. */
  add(pageId: string, e: PageEntries): void {
    this.#pages += 1;
    this.#files += 1 + (e.followUps?.length ?? 0);
    if (e.sitemap && e.sitemap.length > 0) {
      this.sitemap.push({
        pageId,
        // The page id breaks a tie, so the order never depends on which pages a Stage built.
        key: `${e.slug}\u0000${e.path}\u0000${pageId}`,
        xml: e.sitemap,
        images: e.sitemapImages === true,
      });
      for (const block of e.sitemap) this.#urls += block.match(/<url>/g)?.length ?? 0;
      const lastmod = latestLastmod(e.sitemap);
      if (lastmod !== null && (this.#lastmod === null || lastmod > this.#lastmod)) {
        this.#lastmod = lastmod;
      }
      if (e.sitemapImages === true) this.#images = true;
    }
    // Only a plugin contributes news and video entries, and none runs on
    // the pipeline: the coordinator refuses a page that has one.
    if (e.news || e.video) {
      throw new Error(`segments: page ${pageId} has a news or video sitemap entry (a Caelo bug)`);
    }
    if (e.state) {
      this.stated.push(pageId);
      if (e.state.change !== null) this.#changed += 1;
    } else this.#stateless.push(pageId);
    for (const c of e.csp) this.#csp.mergePage(c.facts, c.path);
    for (const m of e.media) this.#media.set(mediaKeyOf(m), m);
    if (e.ogImage) this.#og.add(e.ogImage);
    for (const a of e.assets ?? []) this.#og.add(a);
    for (const s of e.scripts) this.#scripts.add(s);
    for (const v of e.failures ?? []) this.#reports.failures.push({ path: e.path, v });
    for (const v of e.unpublishedLinks ?? []) {
      this.#reports.unpublishedLinks.push({ path: e.path, v });
    }
    for (const v of e.crossVariantLinks ?? []) {
      this.#reports.crossVariantLinks.push({ path: e.path, v });
    }
    for (const v of e.truncatedLists ?? []) this.#reports.truncatedLists.push({ path: e.path, v });
  }

  /** The segment's summary, with the head of its feed candidates. */
  summary(feed: {
    readonly feed: readonly FeedCandidate[];
    readonly sentinel: string | null;
    readonly more: boolean;
  }): SegmentSummary {
    const changed = this.#changed;
    return {
      pages: this.#pages,
      files: this.#files,
      urls: this.#urls,
      lastmod: this.#lastmod,
      images: this.#images,
      changed,
      stateless: [...this.#stateless].sort(),
      csp: this.#csp.partial(),
      media: [...this.#media]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, m]) => ({ ref: m.ref, isSlug: m.isSlug, variant: m.variant })),
      og: [...this.#og].sort(),
      scripts: [...this.#scripts].sort(),
      // Stable: a page's reports keep the order its render gave them.
      reports: {
        failures: [...this.#reports.failures].sort(byPath),
        unpublishedLinks: [...this.#reports.unpublishedLinks].sort(byPath),
        crossVariantLinks: [...this.#reports.crossVariantLinks].sort(byPath),
        truncatedLists: [...this.#reports.truncatedLists].sort(byPath),
      },
      feed: feed.feed,
      feedSentinel: feed.sentinel,
      feedMore: feed.more,
    };
  }
}

/** Merge lists that are each ordered by path into one ordered by path (stable across lists in the given order). */
export function mergeByPath(lists: readonly (readonly PathReport[])[]): PathReport[] {
  return lists.flat().sort(byPath);
}
