// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — which live pages a change of plugin data makes stale
 * (docs/plugin-page-data.md "Regions").
 *
 * A format-2 plugin declares the data its pages show (`listSources[].from`)
 * instead of operations that change a bake (`bakedData`). So no operation
 * hook announces a change: the change journal does. The `page-data`
 * consumer reads every change of a plugin table that a region-capable
 * source reads, maps the changed rows to the live pages whose regions show
 * them, and marks those pages in `plugin_data_stale_pages` (source
 * `page-data`); the plugin-data build re-renders them.
 *
 * The mapping, per key of the source: a page key marks the page the row
 * names, a group key the pages of the row's group, a site key every page
 * with a region of the source. Only pages with a region in a live build
 * (`deploy_source_regions` of the live runs' template runs) are marked.
 * A row that no longer exists (deleted for good) names no key and marks
 * nothing; a soft delete still does.
 *
 * Rebuild (a new consumer, or a cursor below the journal's horizon): every
 * page with a region in a live build is marked once. Re-rendering a region
 * whose rows did not change publishes nothing.
 */

import {
  type DeclaredSourceBinding,
  pluginTableSchema,
  regionSourcesByTable,
} from "@caelo-cms/plugin-host";
import {
  beginConsumerRebuild,
  commitChanges,
  consumerRebuildPending,
  defineOperation,
  finishConsumerRebuild,
  pollChanges,
  registerConsumer,
  type TransactionRunner,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { markStalePages } from "../ops/plugin-data.js";

/** The journal consumer of page-data regions (one for every plugin). */
export const PAGE_DATA_CONSUMER = "page-data";

/** Journal rows one call reads at most. */
const BATCH = 1000;

/** The template runs of the builds live on each production target. */
async function liveTemplateRuns(tx: TransactionRunner): Promise<string[]> {
  const rows = (await tx.execute(sql`
    SELECT DISTINCT r.source_template_run_id::text AS run
    FROM deploy_targets t
    CROSS JOIN LATERAL (
      SELECT d.source_template_run_id FROM deploy_runs d
      WHERE d.target_id = t.id AND d.status = 'succeeded' AND d.build_id IS NOT NULL
      ORDER BY d.finished_at DESC NULLS LAST, d.started_at DESC
      LIMIT 1
    ) r
    WHERE t.env = 'production' AND r.source_template_run_id IS NOT NULL
  `)) as unknown as { run: string }[];
  return rows.map((r) => r.run);
}

/** The key column a source's rows are matched to pages by; null for a site key. */
function keyColumn(b: DeclaredSourceBinding): string | null {
  const from = b.source.from;
  if (!("table" in from) || from.key === "site") return null;
  return "group" in from.key ? from.key.group : from.key.page;
}

/** The pages with a live region of `b` showing one of `keys` (null: every key). */
async function regionPages(
  tx: TransactionRunner,
  runs: readonly string[],
  b: DeclaredSourceBinding,
  keys: readonly string[] | null,
): Promise<string[]> {
  const rows = (await tx.execute(sql`
    SELECT DISTINCT page_id::text AS page_id
    FROM deploy_source_regions
    WHERE run_id = ANY(${uuidArray(runs)}) AND plugin_id = ${b.pluginId}::uuid
      AND source = ${b.source.name}
      ${keys === null ? sql`` : sql`AND key_value = ANY(${textArray(keys)})`}
  `)) as unknown as { page_id: string }[];
  return rows.map((r) => r.page_id);
}

/** The key values the rows `rowIds` of `b`'s table hold now. */
async function rowKeys(
  tx: TransactionRunner,
  b: DeclaredSourceBinding,
  column: string,
  rowIds: readonly string[],
): Promise<string[]> {
  if (!("table" in b.source.from)) return [];
  const table = sql.raw(`"${pluginTableSchema(b.pluginSlug)}"."${b.source.from.table}"`);
  const prev = (await tx.execute(
    sql`SELECT current_setting('caelo.plugin_id', true) AS v`,
  )) as unknown as { v: string | null }[];
  await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${b.pluginId}, true)`);
  try {
    const rows = (await tx.execute(sql`
      SELECT DISTINCT src.${sql.raw(`"${column}"`)}::text AS k
      FROM ${table} src
      WHERE src.id = ANY(${uuidArray(rowIds)}) AND src.${sql.raw(`"${column}"`)} IS NOT NULL
    `)) as unknown as { k: string }[];
    return rows.map((r) => r.k);
  } finally {
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${prev[0]?.v ?? ""}, true)`);
  }
}

/** Mark `pages` stale for `pluginId`, in chunks the mark op takes. */
async function mark(
  tx: TransactionRunner,
  pluginId: string,
  pages: readonly string[],
): Promise<number> {
  let marked = 0;
  for (let at = 0; at < pages.length; at += 1000) {
    marked += await markStalePages(tx, pluginId, pages.slice(at, at + 1000), "page-data");
  }
  return marked;
}

/** Every live region page of every region-capable source (the consumer's rebuild). */
async function markEveryRegion(
  tx: TransactionRunner,
  runs: readonly string[],
  byTable: ReadonlyMap<string, readonly DeclaredSourceBinding[]>,
): Promise<number> {
  let marked = 0;
  for (const bindings of byTable.values()) {
    for (const b of bindings)
      marked += await mark(tx, b.pluginId, await regionPages(tx, runs, b, null));
  }
  return marked;
}

export const drainPageDataOp = defineOperation({
  name: "plugin_data.drain_page_data",
  // Why site-wide: the consumer's rebuild marks every page with a live
  // region; a batch reads at most BATCH journal rows.
  readScope: "site",
  // Why human-only: a step of the plugin-data tick (system actor). It only
  // schedules re-renders of what is already published.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({
    /** Pages marked stale by this batch. */
    marked: z.number().int(),
    /** More journal rows wait: call again. */
    more: z.boolean(),
  }),
  handler: async (_ctx, _input, tx) => {
    await registerConsumer(tx, PAGE_DATA_CONSUMER);
    const byTable = regionSourcesByTable();
    const runs = await liveTemplateRuns(tx);
    if (await consumerRebuildPending(tx, PAGE_DATA_CONSUMER)) {
      const marked = runs.length === 0 ? 0 : await markEveryRegion(tx, runs, byTable);
      await finishConsumerRebuild(tx, PAGE_DATA_CONSUMER);
      return ok({ marked, more: false });
    }
    const batch = await pollChanges(tx, PAGE_DATA_CONSUMER, {
      filter: { kinds: ["plugin_storage"] },
      limit: BATCH,
    });
    if (batch.needsRebuild) {
      await beginConsumerRebuild(tx, PAGE_DATA_CONSUMER);
      const marked = runs.length === 0 ? 0 : await markEveryRegion(tx, runs, byTable);
      await finishConsumerRebuild(tx, PAGE_DATA_CONSUMER);
      return ok({ marked, more: false });
    }
    let marked = 0;
    if (runs.length > 0) {
      // Rows of main only: a chat's pending row is no live data.
      const rowsByTable = new Map<string, string[]>();
      for (const c of batch.changes) {
        if (c.chatBranchId !== null || !byTable.has(c.table)) continue;
        rowsByTable.set(c.table, [...(rowsByTable.get(c.table) ?? []), c.rowId]);
      }
      for (const [table, rowIds] of rowsByTable) {
        for (const b of byTable.get(table) ?? []) {
          const column = keyColumn(b);
          const keys = column === null ? null : await rowKeys(tx, b, column, rowIds);
          if (keys !== null && keys.length === 0) continue;
          marked += await mark(tx, b.pluginId, await regionPages(tx, runs, b, keys));
        }
      }
    }
    await commitChanges(tx, PAGE_DATA_CONSUMER, batch.token);
    return ok({ marked, more: batch.more });
  },
});
