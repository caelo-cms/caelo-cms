// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what the coordinator refuses before a
 * page is rendered, and how it cuts the planned pages into chunks.
 *
 * The refusals are the generator's own (generate.ts, not-found-page.ts):
 * a site with no published page, no page at the root, or a designated 404
 * page that is not published is not a servable site, and each names the
 * way out.
 */

import { BuildRefusal } from "../build-refusal.js";
import { builtPageOutputPath, missingRootPageError, zeroPageBuildError } from "../generate.js";
import { notFoundPageBuildError } from "../not-found-page.js";
import type { PageRow } from "../page-batch.js";
import { CHUNK_PAGES } from "./formats.js";
import type { SiteInputs } from "./site-inputs.js";

/** Refuse a site a build of it could not serve ({@link BuildRefusal}). */
export function assertServableSite(inputs: SiteInputs): void {
  const { site } = inputs;
  const pageRows = inputs.host.pageRows;
  const env = site.target.env;
  const zero = zeroPageBuildError({ pageCount: pageRows.length, env });
  if (zero !== null) throw new BuildRefusal(zero);
  const notFound = notFoundPageBuildError({
    notFoundPageId: site.notFoundPageId,
    builtPageIds: pageRows.map((p) => p.page_id),
    env,
  });
  if (notFound !== null) throw new BuildRefusal(notFound);
  const root = missingRootPageError({
    outputPaths: pageRows.map((p) =>
      builtPageOutputPath(
        { pageId: p.page_id, currentPath: p.current_path },
        site.notFoundPageId,
        site.target.pageUrlStyle,
      ),
    ),
    rootEligibleSlugs: pageRows.map((p) => p.slug),
    env,
  });
  if (root !== null) throw new BuildRefusal(root);
}

/**
 * The planned pages as chunks: in page-id order (the content stream reads
 * them by key), at most `size` pages each.
 */
export function chunksOf(pages: readonly PageRow[], size: number = CHUNK_PAGES): PageRow[][] {
  if (!Number.isInteger(size) || size < 1 || size > CHUNK_PAGES) {
    throw new Error(`a chunk holds 1 to ${CHUNK_PAGES} pages, not ${size}`);
  }
  const ordered = [...pages].sort((a, b) =>
    a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0,
  );
  const out: PageRow[][] = [];
  for (let at = 0; at < ordered.length; at += size) out.push(ordered.slice(at, at + size));
  return out;
}

/**
 * Pages per chunk: {@link CHUNK_PAGES}, or fewer when `CAELO_PIPELINE_CHUNK_PAGES`
 * asks (the tests build a small site in several chunks).
 */
export function chunkPagesOf(env: Readonly<Record<string, string | undefined>>): number {
  const asked = Number(env.CAELO_PIPELINE_CHUNK_PAGES);
  return Number.isInteger(asked) && asked > 0 && asked < CHUNK_PAGES ? asked : CHUNK_PAGES;
}
