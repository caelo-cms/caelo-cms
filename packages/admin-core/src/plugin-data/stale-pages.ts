// SPDX-License-Identifier: MPL-2.0

/**
 * #1155 — which live pages show plugin data that changed
 * (`plugin_data_stale_pages`), and keeping those marks honest when
 * production changes under them.
 *
 * The page-data consumer (plugin-data/page-data-marks.ts, epic #1893)
 * marks the main-line pages whose live page-data regions show a changed
 * row; the next plugin-data build renders those regions again in the build
 * that is live (plugin-data/build.ts). A mark is only a reason to re-render
 * from authoritative state: it changes nothing in cms_admin a page shows,
 * and a page id counts only when it names a main-line page that exists.
 *
 * A mark is pending while `last_marked_at > baked_through`. A plugin-data
 * build sets `baked_through` to the instant it read the plugin's data. But
 * a Publish live replaces the live files with a Stage that read its data
 * when IT was built, and a rollback puts an older build back — both can
 * take a row a plugin-data build already rendered out of the HTML again.
 * {@link rewindBakesToRun} and {@link forgetAllBakes} make those marks
 * pending again, so the next tick renders them on top of the new live
 * build.
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";

/**
 * Mark main-line pages of an active plugin stale (`last_source`
 * `page-data`). Ids that name no main-line page, and every id of a plugin
 * that is not active, are ignored.
 *
 * @returns how many pages were marked
 */
export async function markStalePages(
  tx: TransactionRunner,
  pluginId: string,
  pageIds: readonly string[],
): Promise<number> {
  const ids = [...new Set(pageIds.map((id) => id.toLowerCase()))];
  if (ids.length === 0) return 0;
  const active = (await tx.execute(sql`
    SELECT 1 AS ok FROM plugins WHERE id = ${pluginId}::uuid AND status = 'active'
  `)) as unknown as unknown[];
  if (active.length === 0) return 0;
  // clock_timestamp(), not now(): the mark must be later than the commit
  // of the data it announces, which happened before this transaction.
  const rows = (await tx.execute(sql`
    INSERT INTO plugin_data_stale_pages (plugin_id, page_id, first_marked_at, last_marked_at,
                                         last_source)
    SELECT ${pluginId}::uuid, p.id, clock_timestamp(), clock_timestamp(), 'page-data'
    FROM pages p
    WHERE p.id = ANY(${uuidArray(ids)})
      AND p.deleted_at IS NULL
      AND p.chat_branch_id IS NULL
    ON CONFLICT (plugin_id, page_id) DO UPDATE
      SET last_marked_at = clock_timestamp(), last_source = EXCLUDED.last_source
    RETURNING page_id
  `)) as unknown as unknown[];
  return rows.length;
}

/**
 * Publish live of `sourceRunId`'s build: its regions carry the data of
 * that run's start, so every render recorded as newer is pending again.
 */
export async function rewindBakesToRun(tx: TransactionRunner, sourceRunId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE plugin_data_stale_pages s
       SET baked_through = r.started_at
      FROM deploy_runs r
     WHERE r.id = ${sourceRunId}::uuid
       AND s.baked_through > r.started_at
  `);
}

/**
 * A rollback: the build put back may predate any render, and which data it
 * carries is not recorded per page, so every recorded render is pending
 * again. Rendering a region whose rows did not change publishes nothing.
 */
export async function forgetAllBakes(tx: TransactionRunner): Promise<void> {
  await tx.execute(sql`
    UPDATE plugin_data_stale_pages SET baked_through = NULL WHERE baked_through IS NOT NULL
  `);
}
