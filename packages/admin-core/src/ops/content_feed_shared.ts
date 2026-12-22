// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — what the content feed's operations share (content_feed.ts,
 * content_feed_pass.ts): the input shapes, a subscriber's state row, and
 * the placement counts a plugin last received.
 */

import { createHash } from "node:crypto";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { jsonbParam } from "../sql-helpers.js";

/** A uuid input. */
export const uuid = z.string().uuid();

/**
 * S3 (#1876), review of #1952 — whether a Stage of this release filled the
 * staged page store (`stage_page_store`'s row, as `s`): its last commit
 * names itself in both columns. Before the first Stage after the upgrade
 * `parts_filled_run_id` is null; after a rollback v0.12.28's commits move
 * only `filled_run_id`, so a mismatch means this release's store
 * (`stage_pages`) is older than the last committed Stage and is not read
 * until a Stage of this release commits again. A filling Stage whose
 * record is gone (its foreign key clears `filled_run_id`) counts the same:
 * the store is never read on a guess, the next Stage fills it.
 */
export const storeFilledSql = sql`(s.parts_filled_run_id IS NOT NULL AND s.parts_filled_run_id = s.filled_run_id)`;
/** A SHA-256 hex input. */
export const hash = z.string().regex(/^[0-9a-f]{64}$/);
/**
 * Why a full pass runs. `stage`: it delivers only what a Stage changed
 * while the plugin caught up (its pass ended during that Stage's build).
 */
export const passReason = z.enum(["new", "version", "settings", "request", "stage"]);

/** Statement fragments of a delivery row, shared by the pending and the committed table. */
export const deliveryRow = z
  .object({
    pluginId: uuid,
    pageId: uuid,
    sourceHash: hash,
    itemHash: hash,
    /**
     * What the plugin received: the hash of the page's own facts, then
     * (S3, #1876), when it reads them, a dot and its chrome's key.
     */
    receivedHash: z.string().regex(/^[0-9a-f]{64}(\.[0-9a-f]{64})?$/),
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
  passesAskedInRow: z.number().int(),
});
type ContentFeedStateRow = z.infer<typeof stateRow>;

/**
 * #1845's flow budget — one text for everything a state row says, so a
 * tick can tell that a plugin's state is as an earlier tick left it.
 */
export function stateFingerprint(row: ContentFeedStateRow): string {
  return createHash("sha256").update(JSON.stringify(row)).digest("hex");
}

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
           pass_started_at::text AS "passStartedAt", passed_at::text AS "passedAt",
           passes_asked_in_row AS "passesAskedInRow"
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
    sql`SELECT page_id::text AS page_id FROM stage_pages`,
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

/**
 * #1843 — the active plugins whose full pass runs or is asked for now (the
 * next Stage's quality check waits for them), from the state rows alone:
 * for a read surface that has no plugin host (`check_stage_audit`). Every
 * row is read and filtered here: the table holds a row per subscriber.
 */
export async function catchingUpPlugins(tx: TransactionRunner): Promise<
  {
    slug: string;
    reason: z.infer<typeof passReason> | null;
    done: number;
    total: number;
  }[]
> {
  const rows = (await tx.execute(sql`
    SELECT p.slug, p.status, s.digest, s.pass_digest, s.pass_reason, s.pass_done, s.pass_total,
           s.pass_error, s.pass_requested_at::text AS pass_requested_at
    FROM plugin_feed_states s JOIN plugins p ON p.id = s.plugin_id
  `)) as unknown as {
    slug: string;
    status: string;
    digest: string | null;
    pass_digest: string | null;
    pass_reason: z.infer<typeof passReason> | null;
    pass_done: number;
    pass_total: number;
    pass_error: string | null;
    pass_requested_at: string | null;
  }[];
  const [store] = (await tx.execute(
    sql`SELECT page_count FROM stage_page_store WHERE id = true`,
  )) as unknown as { page_count: number }[];
  const pages = Number(store?.page_count ?? 0);
  return rows
    .filter(
      (r) =>
        r.status === "active" &&
        r.pass_error === null &&
        (r.pass_digest !== null || r.pass_requested_at !== null || r.digest === null),
    )
    .map((r) => ({
      slug: r.slug,
      reason: r.pass_reason ?? (r.pass_requested_at !== null ? "request" : "new"),
      // A pass asked for and not started yet will walk the store as it is.
      done: r.pass_digest === null ? 0 : Number(r.pass_done),
      total: r.pass_digest === null ? pages : Number(r.pass_total),
    }))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}
