// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — what a Stage's end does to the content feed's bookkeeping:
 * {@link commitContentFeedRun} inside `collections.finish_stage` (in Stage
 * order), {@link discardContentFeedRun} when the Stage failed or was
 * superseded. Apart from the ops (content_feed.ts), so the collections'
 * planning and the full pass's end can both reach it.
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { jsonbParam } from "../sql-helpers.js";

/**
 * Commits what a Stage delivered: the store's end (the pages it no longer
 * builds, its counts, the hashes it built), deliveries, removals, findings
 * and placement counts. A plugin in `failed` (its handler failed, or its
 * index cannot be built) records nothing of the run, so the next Stage
 * delivers those pages again. Runs inside `collections.finish_stage`, in
 * Stage order.
 *
 * A plugin in `waiting` was catching up when the Stage began, so the Stage
 * delivered nothing to it: its index and audit wait for its full pass. When
 * that pass ended during the build, a pass of the pages the Stage changed
 * meanwhile starts here (reason `stage`), unless the plugin has them all.
 *
 * @returns the pages whose delivery changed, and the plugins whose pass
 *   the Stage still waits for (a subset of `waiting`).
 */
export async function commitContentFeedRun(
  tx: TransactionRunner,
  input: {
    readonly runId: string;
    readonly failed: readonly { readonly pluginId: string; readonly error: string }[];
    readonly waiting?: readonly string[];
  },
): Promise<{ pages: number; waiting: string[] }> {
  await commitStore(tx, input.runId);
  if (input.failed.length > 0) {
    const failed = uuidArray(input.failed.map((f) => f.pluginId));
    // The audit of this Stage names why the plugin's pages never reached it.
    await tx.execute(sql`
      UPDATE plugin_feed_states s SET stage_error = x.error, stage_error_run_id = ${input.runId}::uuid
      FROM jsonb_to_recordset(${jsonbParam(input.failed.map((f) => ({ plugin_id: f.pluginId, error: f.error.slice(0, 2000) })))})
        AS x(plugin_id uuid, error text)
      WHERE s.plugin_id = x.plugin_id
    `);
    await tx.execute(sql`
      DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${failed})
    `);
    await tx.execute(sql`
      DELETE FROM plugin_feed_findings_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${failed})
    `);
    await tx.execute(sql`
      DELETE FROM plugin_module_count_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${failed})
    `);
  }
  // One statement per step: data-modifying CTEs of one statement share a
  // snapshot, so a delete and an insert of the same key would collide.
  const gone = (await tx.execute(sql`
    DELETE FROM plugin_feed_deliveries d USING plugin_feed_delivery_pending p
    WHERE p.run_id = ${input.runId}::uuid AND p.removed AND d.plugin_id = p.plugin_id
      AND d.item_kind = p.item_kind AND d.item_id = p.item_id
    RETURNING d.item_id
  `)) as unknown as unknown[];
  // A page the Stage no longer builds loses its findings with its delivery.
  await tx.execute(sql`
    DELETE FROM plugin_feed_findings f USING plugin_feed_delivery_pending p
    WHERE p.run_id = ${input.runId}::uuid AND p.removed AND p.item_kind = 'page'
      AND f.plugin_id = p.plugin_id AND f.page_id = p.item_id
  `);
  const kept = (await tx.execute(sql`
    INSERT INTO plugin_feed_deliveries (plugin_id, item_kind, item_id, source_hash, item_hash, received_hash, digest)
    SELECT plugin_id, item_kind, item_id, source_hash, item_hash, received_hash, digest
    FROM plugin_feed_delivery_pending WHERE run_id = ${input.runId}::uuid AND NOT removed
    ON CONFLICT (plugin_id, item_kind, item_id) DO UPDATE SET source_hash = EXCLUDED.source_hash,
      item_hash = EXCLUDED.item_hash, received_hash = EXCLUDED.received_hash, digest = EXCLUDED.digest
    RETURNING item_id
  `)) as unknown as unknown[];
  await tx.execute(
    sql`DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${input.runId}::uuid`,
  );
  // The findings of the pages the plugins were given replace what they had.
  await tx.execute(sql`
    DELETE FROM plugin_feed_findings f USING plugin_feed_findings_pending p
    WHERE p.run_id = ${input.runId}::uuid AND f.plugin_id = p.plugin_id AND f.page_id = p.page_id
  `);
  await tx.execute(sql`
    INSERT INTO plugin_feed_findings (plugin_id, page_id, findings, updated_at)
    SELECT plugin_id, page_id, findings, now() FROM plugin_feed_findings_pending
    WHERE run_id = ${input.runId}::uuid AND jsonb_array_length(findings) > 0
  `);
  await tx.execute(
    sql`DELETE FROM plugin_feed_findings_pending WHERE run_id = ${input.runId}::uuid`,
  );
  await tx.execute(sql`
    DELETE FROM plugin_module_counts c
    USING (SELECT DISTINCT plugin_id FROM plugin_module_count_pending WHERE run_id = ${input.runId}::uuid) d
    WHERE c.plugin_id = d.plugin_id
  `);
  await tx.execute(sql`
    INSERT INTO plugin_module_counts (plugin_id, module_id, placement_count)
    SELECT plugin_id, module_id, placement_count FROM plugin_module_count_pending WHERE run_id = ${input.runId}::uuid
  `);
  await tx.execute(
    sql`DELETE FROM plugin_module_count_pending WHERE run_id = ${input.runId}::uuid`,
  );
  const waiting: string[] = [];
  for (const pluginId of input.waiting ?? [])
    if (await stillCatchingUp(tx, pluginId)) waiting.push(pluginId);
  return { pages: gone.length + kept.length, waiting };
}

/**
 * The Stage's end of the staged page store: the pages it no longer builds
 * leave, its counts become the store's, and the facts it read count as
 * committed (`committed_hash`, what an audit compares with).
 */
async function commitStore(tx: TransactionRunner, runId: string): Promise<void> {
  const [end] = (await tx.execute(sql`
    DELETE FROM stage_page_store_pending WHERE run_id = ${runId}::uuid
    RETURNING page_count, module_counts, leaving
  `)) as unknown as {
    page_count: number;
    module_counts: Record<string, number>;
    leaving: string[];
  }[];
  if (!end) return;
  if (end.leaving.length > 0)
    await tx.execute(
      sql`DELETE FROM stage_page_facts WHERE page_id = ANY(${uuidArray(end.leaving)})`,
    );
  await tx.execute(sql`
    UPDATE stage_page_facts SET committed_hash = source_hash
    WHERE run_id = ${runId}::uuid AND committed_hash IS DISTINCT FROM source_hash
  `);
  await tx.execute(sql`
    INSERT INTO stage_page_store (id, filled_run_id, page_count, module_counts, updated_at)
    VALUES (true, ${runId}::uuid, ${end.page_count}, ${jsonbParam(end.module_counts)}, now())
    ON CONFLICT (id) DO UPDATE SET filled_run_id = EXCLUDED.filled_run_id, page_count = EXCLUDED.page_count,
      module_counts = EXCLUDED.module_counts, updated_at = now()
  `);
}

/**
 * Whether a plugin a Stage skipped (it was catching up when the Stage
 * began) still lacks part of what the Stage committed. A pass that runs or
 * was asked for will deliver it. A pass that ended during the build missed
 * the pages the Stage stored after its sweep: they start a pass of their
 * own (reason `stage`), in its sweep phase, so the plugin gets exactly
 * those. Compares the whole store with the plugin's deliveries, once per
 * such plugin and Stage.
 */
async function stillCatchingUp(tx: TransactionRunner, pluginId: string): Promise<boolean> {
  const [s] = (await tx.execute(sql`
    SELECT digest, pass_digest, pass_requested_at FROM plugin_feed_states
    WHERE plugin_id = ${pluginId}::uuid FOR UPDATE
  `)) as unknown as {
    digest: string | null;
    pass_digest: string | null;
    pass_requested_at: string | null;
  }[];
  if (!s || s.digest === null || s.pass_digest !== null || s.pass_requested_at !== null)
    return true;
  const store = (await tx.execute(
    sql`SELECT page_id::text AS page_id, source_hash FROM stage_page_facts`,
  )) as unknown as { page_id: string; source_hash: string }[];
  const received = (await tx.execute(sql`
    SELECT item_id::text AS item_id, source_hash, digest FROM plugin_feed_deliveries
    WHERE plugin_id = ${pluginId}::uuid AND item_kind = 'page'
  `)) as unknown as { item_id: string; source_hash: string; digest: string }[];
  const got = new Map(received.map((r) => [r.item_id, r] as const));
  const owed = store.filter((p) => {
    const d = got.get(p.page_id);
    return !d || d.digest !== s.digest || d.source_hash !== p.source_hash;
  }).length;
  const inStore = new Set(store.map((p) => p.page_id));
  const removed = received.filter((r) => !inStore.has(r.item_id)).length;
  if (owed === 0 && removed === 0) return false;
  await tx.execute(sql`
    UPDATE plugin_feed_states SET pass_digest = digest, pass_version = version, pass_reason = 'stage',
      pass_phase = 'sweep', pass_cursor = NULL, pass_done = 0, pass_total = ${owed},
      pass_started_at = now(), pass_updated_at = now(), pass_error = NULL
    WHERE plugin_id = ${pluginId}::uuid
  `);
  return true;
}

/** Drops what a Stage delivered: it never counts (a failed or superseded Stage). */
export async function discardContentFeedRun(tx: TransactionRunner, runId: string): Promise<void> {
  await tx.execute(sql`DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM plugin_module_count_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM plugin_feed_findings_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM stage_page_store_pending WHERE run_id = ${runId}::uuid`);
}
