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

import { z } from "zod";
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
  /** Library images its structured data and video entries name, published with it. */
  readonly assets?: readonly string[];
  /** The page-script files it references (`_assets/page-script.<hash>.js`). */
  readonly scripts: readonly string[];
  /** What it adds to the CSP, per file it ships (page 1 and follow-ups), by path. */
  readonly csp: readonly { readonly path: string; readonly facts: CspPageFacts }[];
  /**
   * What the page-output observers were offered of it, in a row written
   * before #1883 (now `stage_page_records.observed`, read without the entries).
   */
  readonly observed?: ObservedOffer;
  /**
   * Review of #1927 — the digest of each baked-data region's signature it
   * carries, by plugin id: a Stage compares it with the plugin's signature
   * now and builds the page when it moved (generate.ts, bake-keys.ts).
   */
  readonly bakes?: Readonly<Record<string, string>>;
  /** The Stage's reports about it. */
  readonly failures?: readonly RenderFailure[];
  readonly unpublishedLinks?: readonly UnpublishedLinkTarget[];
  readonly crossVariantLinks?: readonly CrossVariantLink[];
  readonly truncatedLists?: readonly TruncatedListReport[];
}

const anyObject = z.record(z.string(), z.unknown());
const objects = z.array(anyObject);

/**
 * Review of #1927 — the shape a kept page's entries must have before the
 * build takes them over unread. A record written by another Caelo (a field
 * it no longer has, or one it does not know yet) fails here, and the Stage
 * builds every page instead of shipping site files from entries it cannot
 * read.
 */
export const pageEntriesSchema = z
  .object({
    slug: z.string(),
    path: z.string(),
    url: z.string(),
    outputPath: z.string(),
    followUps: z.array(z.string()).optional(),
    state: anyObject.optional(),
    sitemap: z.array(z.string()).optional(),
    sitemapImages: z.boolean().optional(),
    news: anyObject.optional(),
    video: anyObject.optional(),
    llms: z
      .object({ url: z.string(), title: z.string(), metaDescription: z.string() })
      .strict()
      .optional(),
    media: z.array(
      z.object({ ref: z.string(), isSlug: z.boolean(), variant: z.string() }).strict(),
    ),
    ogImage: z.string().optional(),
    assets: z.array(z.string()).optional(),
    scripts: z.array(z.string()),
    csp: z.array(z.object({ path: z.string(), facts: anyObject }).strict()),
    observed: z
      .object({
        hash: z.string(),
        modules: z.array(z.tuple([z.string(), z.number()])),
      })
      .strict()
      .optional(),
    bakes: z.record(z.string(), z.string()).optional(),
    failures: objects.optional(),
    unpublishedLinks: objects.optional(),
    crossVariantLinks: objects.optional(),
    truncatedLists: objects.optional(),
  })
  .strict();

/** A kept page's entries, read through {@link pageEntriesSchema}; null when they do not parse. */
export function readPageEntries(value: unknown): PageEntries | null {
  const parsed = pageEntriesSchema.safeParse(value);
  return parsed.success ? (parsed.data as unknown as PageEntries) : null;
}
