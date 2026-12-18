// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline, step 4) — the parts of the site assembly
 * that work by segment (`build-record/segments.ts`): which segments a
 * Stage must fold again for its sitemap parts, the routing manifest patched
 * from the served build's copy, and the merge of the kept summaries.
 */

import { z } from "zod";
import type { RoutingPage } from "../build-record/site-files.js";
import { type SitemapSplit, sitemapPartOf } from "../sitemap-index.js";

/** The sitemap part a segment's pages are in at `split` (a segment is a page id's first two hex digits). */
export function partOfSegment(segment: string, split: SitemapSplit): string {
  return sitemapPartOf(segment, split);
}

const routingPageSchema = z
  .object({
    pageId: z.string(),
    slug: z.string(),
    path: z.string(),
    url: z.string(),
    outputPath: z.string(),
    followUpOutputPaths: z.array(z.string()).optional(),
  })
  .strict();

/** The routing manifest's pages as a build writes them, read back; throws on anything else. */
export function routingPagesOf(text: string): RoutingPage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("the served build's routing-manifest.json is not JSON");
  }
  const pages = z
    .object({ pages: z.array(routingPageSchema) })
    .passthrough()
    .safeParse(parsed);
  if (!pages.success) {
    throw new Error(
      `the served build's routing-manifest.json is not one a build writes: ${pages.error.message}`,
    );
  }
  return pages.data.pages;
}

/** The routing manifest's order of pages: by slug, path and page id. */
export function sortRoutingPages(pages: RoutingPage[]): RoutingPage[] {
  const key = (p: RoutingPage): string => `${p.slug}\u0000${p.path}\u0000${p.pageId}`;
  return pages.sort((a, b) => {
    const x = key(a);
    const y = key(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/** Every file of the pages of a routing manifest: page 1 and its follow-up pages. */
export function routingFilesOf(pages: readonly RoutingPage[]): string[] {
  return pages.flatMap((p) => [p.outputPath, ...(p.followUpOutputPaths ?? [])]);
}
