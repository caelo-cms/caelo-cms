// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1927 — baked regions a Stage keeps only while their data did
 * not move.
 *
 * A plugin that bakes data (`bakedData`: approved comments, popular search
 * queries) renders its region from rows the change journal does not see:
 * visitor rows copied over and approved, imported rows a Stage stamps. The
 * region's content follows the plugin's signature (`metaSignature`): the
 * bake cache already reuses a region whose signature did not move, in every
 * build. So a page's record keeps the digest of each such signature
 * (entries `bakes`), and a Stage asks the plugin for the signatures now, at
 * its start, for every kept page that carries the region: the pages whose
 * signature moved are built, the others keep their files.
 *
 * Asked at the Stage's start, after the run stamped its imports, a kept
 * region shows the data as it was when the run started, as a region the
 * Stage bakes does: Publish live's rewind of the plugin-data build to the
 * run's start (`rewindBakesToRun`) holds for both.
 */

import { type TransactionRunner, textArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { bakeSignatureDigest } from "../plugin-pass.js";

/** Pages per signature call (one plugin call answers a whole chunk). */
const SIGNATURE_CHUNK = 2000;

/** A plugin whose region bakes data the journal does not see. */
export interface DataBaker {
  readonly id: string;
  readonly slug: string;
}

/**
 * The kept pages whose baked region's signature moved since their record
 * was written (or whose record holds none for a region they carry).
 *
 * @param signatures - the plugin's signatures now, by page id.
 */
export async function movedBakes(args: {
  readonly tx: TransactionRunner;
  readonly targetId: string;
  readonly kept: ReadonlySet<string>;
  readonly bakers: readonly DataBaker[];
  readonly signatures: (
    slug: string,
    pageIds: readonly string[],
  ) => Promise<ReadonlyMap<string, string>>;
}): Promise<string[]> {
  const moved = new Set<string>();
  for (const baker of args.bakers) {
    const rows = (await args.tx.execute(sql`
      SELECT d.page_id::text AS page_id, r.entries -> 'bakes' ->> ${baker.id} AS digest
        FROM stage_page_deps d
        JOIN stage_page_records r ON r.target_id = d.target_id AND r.page_id = d.page_id
       WHERE d.target_id = ${args.targetId}::uuid
         AND d.deps @> ${textArray([`placeholder:${baker.id}`])}
    `)) as unknown as { page_id: string; digest: string | null }[];
    const recorded = new Map(
      rows.filter((r) => args.kept.has(r.page_id)).map((r) => [r.page_id, r.digest]),
    );
    const ids = [...recorded.keys()].sort();
    for (let at = 0; at < ids.length; at += SIGNATURE_CHUNK) {
      const chunk = ids.slice(at, at + SIGNATURE_CHUNK);
      const now = await args.signatures(baker.slug, chunk);
      for (const pageId of chunk) {
        const signature = now.get(pageId);
        if (signature === undefined)
          throw new Error(
            `static-generator: plugin "${baker.slug}" gave no bake signature for page ${pageId}`,
          );
        if (recorded.get(pageId) !== bakeSignatureDigest(signature)) moved.add(pageId);
      }
    }
  }
  return [...moved];
}
