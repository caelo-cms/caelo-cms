// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — what the content feed's operations share (content_feed.ts,
 * content_feed_pass.ts): the input shapes, a subscriber's state row, and
 * the placement counts a plugin last received.
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { jsonbParam } from "../sql-helpers.js";

/** A uuid input. */
export const uuid = z.string().uuid();
/** A SHA-256 hex input. */
export const hash = z.string().regex(/^[0-9a-f]{64}$/);
/** Why a full pass runs. */
export const passReason = z.enum(["new", "version", "settings", "request"]);

/** Statement fragments of a delivery row, shared by the pending and the committed table. */
export const deliveryRow = z
  .object({
    pluginId: uuid,
    pageId: uuid,
    sourceHash: hash,
    itemHash: hash,
    receivedHash: hash,
    digest: hash,
  })
  .strict();

/** One plugin's state row, as the host reads it. */
export const stateRow = z.object({
  pluginId: z.string(),
  digest: z.string().nullable(),
  version: z.string().nullable(),
  passDigest: z.string().nullable(),
  passVersion: z.string().nullable(),
  passReason: passReason.nullable(),
  passPhase: z.enum(["walk", "sweep"]).nullable(),
  passCursor: z.string().nullable(),
  passDone: z.number().int(),
  passTotal: z.number().int(),
  passError: z.string().nullable(),
  passRequestedAt: z.string().nullable(),
  passStartedAt: z.string().nullable(),
  passedAt: z.string().nullable(),
});
type ContentFeedStateRow = z.infer<typeof stateRow>;

/** The state rows of these plugins (absent: none yet). */
export async function readStates(
  tx: TransactionRunner,
  pluginIds: readonly string[],
): Promise<ContentFeedStateRow[]> {
  if (pluginIds.length === 0) return [];
  return (await tx.execute(sql`
    SELECT plugin_id::text AS "pluginId", digest, version, pass_digest AS "passDigest",
           pass_version AS "passVersion", pass_reason AS "passReason", pass_phase AS "passPhase",
           pass_cursor::text AS "passCursor", pass_done AS "passDone", pass_total AS "passTotal",
           pass_error AS "passError", pass_requested_at::text AS "passRequestedAt",
           pass_started_at::text AS "passStartedAt", passed_at::text AS "passedAt"
    FROM plugin_feed_states WHERE plugin_id = ANY(${uuidArray([...pluginIds])})
  `)) as unknown as ContentFeedStateRow[];
}

/** Module id → placement count, as the build counts them. */
export const moduleCounts = z.array(z.tuple([uuid, z.number().int().min(0)])).max(500_000);

/** The placement counts a plugin last received. */
export async function storedModuleCounts(
  tx: TransactionRunner,
  pluginId: string,
): Promise<Map<string, number>> {
  const stored = (await tx.execute(sql`
    SELECT module_id::text AS module_id, placement_count FROM plugin_module_counts WHERE plugin_id = ${pluginId}::uuid
  `)) as unknown as { module_id: string; placement_count: number }[];
  return new Map(stored.map((r) => [r.module_id, r.placement_count] as const));
}

/** The counts that differ between what a plugin received and what the site has now. */
export function moduleCountChanges(
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
): { moduleId: string; before: number; after: number }[] {
  const changes: { moduleId: string; before: number; after: number }[] = [];
  for (const [moduleId, count] of after)
    if ((before.get(moduleId) ?? 0) !== count)
      changes.push({ moduleId, before: before.get(moduleId) ?? 0, after: count });
  for (const [moduleId, count] of before)
    if (!after.has(moduleId) && count !== 0) changes.push({ moduleId, before: count, after: 0 });
  return changes;
}

/** Every page id in the staged page store (its keys only). */
export async function storedPageIds(tx: TransactionRunner): Promise<string[]> {
  const rows = (await tx.execute(
    sql`SELECT page_id::text AS page_id FROM stage_page_facts`,
  )) as unknown as { page_id: string }[];
  return rows.map((r) => r.page_id);
}

/** Every page a plugin has received. */
export async function deliveredPageIds(tx: TransactionRunner, pluginId: string): Promise<string[]> {
  const rows = (await tx.execute(sql`
    SELECT item_id::text AS item_id FROM plugin_feed_deliveries
    WHERE plugin_id = ${pluginId}::uuid AND item_kind = 'page'
  `)) as unknown as { item_id: string }[];
  return rows.map((r) => r.item_id);
}

/**
 * The placement counts that changed for one plugin since it last received
 * the site, with the new counts pending for the run (`runId`) or written at
 * once (null, a full pass's end).
 */
export async function planModuleCounts(
  tx: TransactionRunner,
  runId: string | null,
  pluginId: string,
  after: ReadonlyMap<string, number>,
): Promise<{ moduleId: string; before: number; after: number }[]> {
  const changes = moduleCountChanges(await storedModuleCounts(tx, pluginId), after);
  const rows = jsonbParam([...after].map(([m, n]) => ({ module_id: m, n })));
  if (runId !== null) {
    await tx.execute(
      sql`DELETE FROM plugin_module_count_pending WHERE run_id = ${runId}::uuid AND plugin_id = ${pluginId}::uuid`,
    );
    await tx.execute(sql`
      INSERT INTO plugin_module_count_pending (run_id, plugin_id, module_id, placement_count)
      SELECT ${runId}::uuid, ${pluginId}::uuid, x.module_id, x.n
      FROM jsonb_to_recordset(${rows}) AS x(module_id uuid, n int)
    `);
  } else {
    await tx.execute(sql`DELETE FROM plugin_module_counts WHERE plugin_id = ${pluginId}::uuid`);
    await tx.execute(sql`
      INSERT INTO plugin_module_counts (plugin_id, module_id, placement_count)
      SELECT ${pluginId}::uuid, x.module_id, x.n FROM jsonb_to_recordset(${rows}) AS x(module_id uuid, n int)
    `);
  }
  return changes;
}
