// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step C (#1879) — what one built page contributes to the
 * build's site-wide files and reports, as the build record keeps it.
 *
 * Every site file is assembled from these entries, never from "the pages
 * this build rendered": the sitemap parts, the news and video sitemaps,
 * the feed and the changes for the live record, llms.txt, the routing
 * manifest, the CSP headers file, the media and script files the pages
 * reference, and the Stage's reports (content it could not render, links
 * to pages it does not ship). A build that renders every page takes the
 * entries it just made; a Stage that keeps a page takes the page's entries
 * from the record. Both run the same assembly (`site-files.ts`), so the
 * site files of an incremental Stage are those of a full build by
 * construction, and a page that is no longer built simply has no entry.
 */

import type { RecordedState } from "../content-states.js";
import type { CrossVariantLink, UnpublishedLinkTarget } from "../generate.js";
import type { RenderFailure } from "../nested-modules-pass.js";
import type { ObservedOffer } from "../page-output.js";
import type { TruncatedListReport } from "../pagination-pass.js";
import type { CspPageFacts } from "../security-headers-pass.js";
import type { NewsEntryFacts, VideoEntryFacts } from "../structured-data-pass.js";

/** One media reference of a page as its HTML wrote it (`/_caelo/media/<ref>[/<variant>]`). */
export interface PageMediaRef {
  readonly ref: string;
  readonly isSlug: boolean;
  readonly variant: string;
}

/** What one built page contributes beyond its own files (see the file header). */
export interface PageEntries {
  readonly slug: string;
  /** `pages.current_path`. */
  readonly path: string;
  /** Its public URL (the canonical). */
  readonly url: string;
  /** Its own file (page 1). */
  readonly outputPath: string;
  /** #1257 — pages 2… of a paginated overview. */
  readonly followUps?: readonly string[];
  /** The live-record state the build recorded (indexable page 1 only). */
  readonly state?: RecordedState;
  /** The page's `<url>` entries of the sitemap (page 1 and its indexable follow-ups). */
  readonly sitemap?: readonly string[];
  /** Whether one of those entries lists an image (the image namespace). */
  readonly sitemapImages?: boolean;
  readonly news?: NewsEntryFacts;
  readonly video?: VideoEntryFacts;
  /** llms.txt: an indexable page whose canonical is its own URL. */
  readonly llms?: {
    readonly url: string;
    readonly title: string;
    readonly metaDescription: string;
  };
  /** The media its HTML references and its share image's asset. */
  readonly media: readonly PageMediaRef[];
  readonly ogImage?: string;
  /** The page-script files it references (`_assets/page-script.<hash>.js`). */
  readonly scripts: readonly string[];
  /** What it adds to the CSP, per file it ships (page 1 and follow-ups), by path. */
  readonly csp: readonly { readonly path: string; readonly facts: CspPageFacts }[];
  /** What the page-output observers were offered of it (a Stage with observers). */
  readonly observed?: ObservedOffer;
  /** The Stage's reports about it. */
  readonly failures?: readonly RenderFailure[];
  readonly unpublishedLinks?: readonly UnpublishedLinkTarget[];
  readonly crossVariantLinks?: readonly CrossVariantLink[];
  readonly truncatedLists?: readonly TruncatedListReport[];
}
