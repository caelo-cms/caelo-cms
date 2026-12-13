// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — what a Stage's end does to the content feed's bookkeeping:
 * {@link commitContentFeedRun} inside `collections.finish_stage` (in Stage
 * order), {@link discardContentFeedRun} when the Stage failed or was
 * superseded. Apart from the ops (content_feed.ts), so the collections'
 * planning and the full pass's end can both reach it.
 */

import { loadedPlugins } from "@caelo-cms/plugin-host";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { jsonbParam } from "../sql-helpers.js";

/** What a Stage's commit did (see {@link commitContentFeedRun}). */
export interface ContentFeedCommit {
  /** Pages whose delivery changed. */
  readonly pages: number;
  /** Plugins whose full pass the Stage still waits for (its index and audit). */
  readonly waiting: string[];
  /**
   * Plugins that record nothing of the run: the handler failures the
   * build reported, and those whose rows could not be stored at the
   * commit. Their collection releases of the run fail.
   */
  readonly failed: { readonly pluginId: string; readonly error: string }[];
  /**
   * Plugins whose deliveries the run voided (#1843 review, X1): their
   * digest moved, or a full pass ran, started or was asked for while the
   * Stage built. Their pass delivers the pages; their collection writes
   * of the run are discarded and their releases wait for it.
   */
  readonly voided: string[];
}

/**
 * Applies part of a plugin's pending own rows inside the commit's
 * transaction (plugin-host `applyStageRows`); null when applied, else why
 * not. The commit calls it part by part and undoes the earlier parts when
 * one fails.
 */
export type StageRowsApplier = (
  pluginId: string,
  writes: readonly { readonly table: string; readonly writes: Record<string, unknown> }[],
) => Promise<string | null>;

/**
 * Commits what a Stage delivered: the store's end (the pages it no longer
 * builds, its counts, the facts it read), its feed answers' own rows,
 * deliveries, removals, findings, placement counts and the full passes its
 * answers asked for. Runs inside `collections.finish_stage`, in Stage
 * order, in one transaction: an audit, a full pass or another Stage sees
 * all of it or none (docs/content-feed.md "A Stage counts only what it
 * committed").
 *
 * A plugin records nothing of the run when its handler failed (`failed`),
 * when its rows cannot be stored now, or when the run is void for it: its
 * digest is not the one the Stage opened with, or a full pass ran, started
 * or was asked for since (`plugin_feed_run_plugins`). A voided plugin's
 * pages are owed: its running or asked-for pass delivers them, and when
 * none runs a pass of what is owed starts here (reason `stage`).
 *
 * A plugin in `waiting` was catching up when the Stage began, so the Stage
 * delivered nothing to it: its index and audit wait for its full pass. When
 * that pass ended during the build, a pass of the pages the Stage changed
 * meanwhile starts here (reason `stage`), unless the plugin has them all.
 *
 * @param applyRows - stores a plugin's pending rows (the admin passes the
 *   plugin host's `applyStageRows`).
 */
export async function commitContentFeedRun(
  tx: TransactionRunner,
  input: {
    readonly runId: string;
    readonly failed: readonly { readonly pluginId: string; readonly error: string }[];
    readonly waiting?: readonly string[];
    readonly applyRows: StageRowsApplier;
  },
): Promise<ContentFeedCommit> {
  await commitStore(tx, input.runId);
  const failed = new Map(input.failed.map((f) => [f.pluginId, f.error] as const));
  const voided = await voidedPlugins(tx, input.runId);
  for (const id of failed.keys()) voided.delete(id);
  // The answers' own rows, plugin by plugin, in answer order.
  await applyPendingRows(tx, input.runId, input.applyRows, failed, voided);
  await tx.execute(sql`DELETE FROM plugin_feed_rows_pending WHERE run_id = ${input.runId}::uuid`);
  if (failed.size > 0) {
    // The audit of this Stage names why the plugin's pages never reached it.
    await tx.execute(sql`
      UPDATE plugin_feed_states s SET stage_error = x.error, stage_error_run_id = ${input.runId}::uuid
      FROM jsonb_to_recordset(${jsonbParam([...failed].map(([plugin_id, error]) => ({ plugin_id, error: error.slice(0, 2000) })))})
        AS x(plugin_id uuid, error text)
      WHERE s.plugin_id = x.plugin_id
    `);
  }
  const dropped = [...failed.keys(), ...voided];
  if (dropped.length > 0) {
    const ids = uuidArray(dropped);
    await tx.execute(sql`
      DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${ids})
    `);
    await tx.execute(sql`
      DELETE FROM plugin_feed_findings_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${ids})
    `);
    await tx.execute(sql`
      DELETE FROM plugin_module_count_pending WHERE run_id = ${input.runId}::uuid AND plugin_id = ANY(${ids})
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
  // The full passes the run's answers asked for count now, as the plugin's
  // own ask would (content_feed.request_pass): the stage pass and the
  // draft feed's. A plugin that records nothing of the run asks nothing:
  // the next Stage that gives it the page asks again.
  await tx.execute(sql`
    WITH asked AS (
      SELECT plugin_id FROM plugin_feed_run_plugins
      WHERE run_id = ${input.runId}::uuid AND pass_wanted AND NOT (plugin_id = ANY(${uuidArray(dropped)}))
    ), stage AS (
      UPDATE plugin_feed_states s SET pass_requested_at = now() FROM asked a WHERE s.plugin_id = a.plugin_id
    )
    UPDATE plugin_draft_feed_states d SET pass_requested_at = now() FROM asked a WHERE d.plugin_id = a.plugin_id
  `);
  await tx.execute(sql`DELETE FROM plugin_feed_run_plugins WHERE run_id = ${input.runId}::uuid`);
  const waiting: string[] = [];
  for (const pluginId of new Set([...(input.waiting ?? []), ...voided]))
    if (!failed.has(pluginId) && (await stillCatchingUp(tx, pluginId))) waiting.push(pluginId);
  return {
    pages: gone.length + kept.length,
    waiting,
    failed: [...failed].map(([pluginId, error]) => ({ pluginId, error })),
    voided: [...voided],
  };
}

/**
 * The plugins this run delivered to whose state moved since it opened
 * (#1843 review, X1): another digest (new settings, a new version), or a
 * full pass that runs, was asked for or ended since. What the run
 * delivered them was judged under what they knew then; a pass of the new
 * state may already have delivered the same pages, and the run's older
 * verdicts must not replace its newer ones.
 */
async function voidedPlugins(tx: TransactionRunner, runId: string): Promise<Set<string>> {
  const rows = (await tx.execute(sql`
    SELECT r.plugin_id::text AS plugin_id
    FROM plugin_feed_run_plugins r
    LEFT JOIN plugin_feed_states s ON s.plugin_id = r.plugin_id
    WHERE r.run_id = ${runId}::uuid
      AND (s.plugin_id IS NULL OR s.digest IS DISTINCT FROM r.digest OR s.pass_digest IS NOT NULL
           OR s.pass_requested_at IS NOT NULL OR s.passed_at IS DISTINCT FROM r.passed_at)
  `)) as unknown as { plugin_id: string }[];
  return new Set(rows.map((r) => r.plugin_id));
}

/**
 * The Stage's end of the staged page store: the pages it no longer builds
 * leave, the pages it read get its facts sets as theirs (the facts stay
 * where the Stage wrote them; the sets they replace go), the placement
 * counts it saw move in, and its counts become the store's.
 *
 * #1845's flow budget: the commit used to copy every read page's facts
 * from the run's rows into the store and delete the run's rows. Both
 * values were stored out of line, so a Stage after a change to a module on
 * every page wrote them twice and deleted them once: 29,500 of its 52,000
 * buffers at 362 pages. Now it writes them once and updates a small row.
 *
 * S3 (#1876): a row of the run without facts names the own facts the store
 * holds for its page: the store keeps them where they are and takes the
 * row's source, chrome and placements. The chrome parts the run's pages
 * name are counted first ({@link commitChromeParts}).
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
  if (!end) {
    await discardFactSets(tx, runId);
    await discardPartSets(tx, runId);
    return;
  }
  // Before the store rows change: the references they hold are counted.
  await commitChromeParts(tx, runId, end.leaving);
  if (end.leaving.length > 0) {
    await tx.execute(sql`
      DELETE FROM stage_page_sets s USING stage_pages f
      WHERE f.page_id = ANY(${uuidArray(end.leaving)}) AND s.run_id = f.run_id AND s.page_id = f.page_id
    `);
    await tx.execute(sql`DELETE FROM stage_pages WHERE page_id = ANY(${uuidArray(end.leaving)})`);
  }
  // The store rows name the Stage's sets; the sets they named before go.
  // One statement, so the run's sets are read once, and the delete reads
  // the store rows as they were before the insert changes them.
  await tx.execute(sql`
    WITH n AS (
      SELECT page_id, run_id, source_hash, facts_hash, audit_hash, chrome_before, chrome_after, placements
      FROM stage_page_sets WHERE run_id = ${runId}::uuid AND facts IS NOT NULL
    ), replaced AS (
      DELETE FROM stage_page_sets s USING n, stage_pages f
      WHERE f.page_id = n.page_id AND f.run_id <> n.run_id
        AND s.run_id = f.run_id AND s.page_id = f.page_id
    )
    INSERT INTO stage_pages
      (page_id, run_id, source_hash, facts_hash, audit_hash, chrome_before, chrome_after, placements, updated_at)
    SELECT page_id, run_id, source_hash, facts_hash, audit_hash, chrome_before, chrome_after, placements, now()
    FROM n
    ON CONFLICT (page_id) DO UPDATE SET run_id = EXCLUDED.run_id, source_hash = EXCLUDED.source_hash,
      facts_hash = EXCLUDED.facts_hash, audit_hash = EXCLUDED.audit_hash,
      chrome_before = EXCLUDED.chrome_before, chrome_after = EXCLUDED.chrome_after,
      placements = EXCLUDED.placements, updated_at = now()
  `);
  // The page's own facts read as the store holds them: they stay where they
  // are; its source (its chrome, say), chrome and counts are this build's.
  const [kept] = (await tx.execute(sql`
    WITH k AS (
      SELECT page_id, source_hash, facts_hash, audit_hash, chrome_before, chrome_after, placements
      FROM stage_page_sets WHERE run_id = ${runId}::uuid AND facts IS NULL
    ), updated AS (
      UPDATE stage_pages f SET source_hash = k.source_hash, chrome_before = k.chrome_before,
        chrome_after = k.chrome_after, placements = k.placements, updated_at = now()
      FROM k
      WHERE f.page_id = k.page_id AND f.facts_hash = k.facts_hash AND f.audit_hash = k.audit_hash
      RETURNING f.page_id
    )
    SELECT (SELECT count(*) FROM k)::int AS rows, (SELECT count(*) FROM updated)::int AS applied
  `)) as unknown as { rows: number; applied: number }[];
  if (kept && kept.applied !== kept.rows)
    throw new Error(
      `content feed: ${kept.rows - kept.applied} of the Stage's pages name own facts the staged page store does not hold — the store changed under a running Stage, a bug (report it with bug_report)`,
    );
  // The rows that named held facts are applied; the run's parts no page of
  // the store names (written, then not kept) go in the same statement.
  await tx.execute(sql`
    WITH unnamed AS (
      DELETE FROM stage_chrome_part_sets s WHERE s.run_id = ${runId}::uuid
        AND (SELECT 1 FROM stage_chrome_parts p WHERE p.hash = s.hash AND p.run_id = s.run_id LIMIT 1) IS NULL
    )
    DELETE FROM stage_page_sets WHERE run_id = ${runId}::uuid AND facts IS NULL
  `);
  await tx.execute(sql`
    INSERT INTO stage_page_store (id, filled_run_id, parts_filled_run_id, page_count, module_counts, updated_at)
    VALUES (true, ${runId}::uuid, ${runId}::uuid, ${end.page_count}, ${jsonbParam(end.module_counts)}, now())
    ON CONFLICT (id) DO UPDATE SET filled_run_id = EXCLUDED.filled_run_id,
      parts_filled_run_id = EXCLUDED.parts_filled_run_id, page_count = EXCLUDED.page_count,
      module_counts = EXCLUDED.module_counts, updated_at = now()
  `);
}

/**
 * S3 (#1876) — counts the store's references to chrome parts as the
 * Stage's commit changes them: + each part the run's rows name, − each part
 * the store rows they replace named and each part a leaving page named. A
 * part that gains its first reference becomes the store's (in the run's
 * set); one that loses its last goes, with its set. One statement over the
 * run's rows; every key it touches is a primary key.
 *
 * A part the run's rows name that the run did not write and the store does
 * not hold, a reference count below zero, or a part the store must drop but
 * does not hold, is a fault of the bookkeeping: the commit fails loudly.
 */
async function commitChromeParts(
  tx: TransactionRunner,
  runId: string,
  leaving: readonly string[],
): Promise<void> {
  const [check] = (await tx.execute(sql`
    WITH n AS (
      SELECT page_id, chrome_before || chrome_after AS chrome
      FROM stage_page_sets WHERE run_id = ${runId}::uuid
    ), o AS (
      SELECT f.chrome_before || f.chrome_after AS chrome
      FROM stage_pages f JOIN n ON n.page_id = f.page_id
      UNION ALL
      SELECT f.chrome_before || f.chrome_after
      FROM stage_pages f WHERE f.page_id = ANY(${uuidArray(leaving)})
    ), d AS (
      SELECT h, sum(k)::int AS k FROM (
        SELECT unnest(n.chrome) AS h, 1 AS k FROM n
        UNION ALL
        SELECT unnest(o.chrome), -1 FROM o
      ) x GROUP BY h HAVING sum(k) <> 0
    ), held AS (
      SELECT d.h, d.k, p.refs, p.run_id FROM d LEFT JOIN stage_chrome_parts p ON p.hash = d.h
    ), up AS (
      -- Data-modifying CTEs run whether read or not (as gone_sets and added).
      UPDATE stage_chrome_parts p SET refs = p.refs + held.k FROM held
      WHERE p.hash = held.h AND held.refs + held.k > 0
    ), gone AS (
      DELETE FROM stage_chrome_parts p USING held
      WHERE p.hash = held.h AND held.refs + held.k = 0
      RETURNING p.hash, p.run_id
    ), gone_sets AS (
      DELETE FROM stage_chrome_part_sets s USING gone
      WHERE s.run_id = gone.run_id AND s.hash = gone.hash
    ), added AS (
      INSERT INTO stage_chrome_parts (hash, run_id, refs)
      SELECT held.h, ${runId}::uuid, held.k FROM held WHERE held.refs IS NULL AND held.k > 0
      RETURNING hash
    )
    SELECT
      (SELECT count(*) FROM held WHERE held.refs IS NULL AND held.k < 0)::int AS unheld,
      (SELECT count(*) FROM held WHERE held.refs + held.k < 0)::int AS negative,
      (SELECT count(*) FROM added a
       WHERE (SELECT 1 FROM stage_chrome_part_sets s
              WHERE s.run_id = ${runId}::uuid AND s.hash = a.hash LIMIT 1) IS NULL)::int AS unwritten
  `)) as unknown as { unheld: number; negative: number; unwritten: number }[];
  if (check && (check.unheld > 0 || check.negative > 0 || check.unwritten > 0))
    throw new Error(
      `content feed: the staged page store's chrome parts do not add up at the commit of Stage ${runId} (${check.unwritten} named but never written, ${check.unheld} dropped but not held, ${check.negative} below zero) — a bug in the store's bookkeeping (report it with bug_report)`,
    );
}

/** Drops a Stage's chrome part sets the store does not name: all of them for a Stage that never committed. */
async function discardPartSets(tx: TransactionRunner, runId: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM stage_chrome_part_sets s WHERE s.run_id = ${runId}::uuid
      AND (SELECT 1 FROM stage_chrome_parts p WHERE p.hash = s.hash AND p.run_id = s.run_id LIMIT 1) IS NULL
  `);
}

/** Pending row records (one answer's writes to one table each) the commit reads at a time. */
const PENDING_ROWS_PART = 50;

/**
 * Applies the run's pending rows, plugin by plugin in answer order, each
 * plugin's whole or not at all; a plugin whose rows fail goes into
 * `failed` (its rows record nothing of the run).
 *
 * #1845 review: the commit read every row of the run into memory at once;
 * at 50,000 pages that is every page's rows of every plugin. It reads them
 * in parts of {@link PENDING_ROWS_PART} records, by plugin and id. A
 * plugin's rows inside one part are applied in one call, whose savepoint
 * takes them back on a failure; a plugin whose rows may go on into the
 * next part (they reach a full part's end) gets a savepoint of its own
 * around all of its calls, so a later part's failure takes the earlier
 * parts back. A Stage whose rows fit one part sends what it sent before:
 * one read, no savepoint.
 */
async function applyPendingRows(
  tx: TransactionRunner,
  runId: string,
  applyRows: StageRowsApplier,
  failed: Map<string, string>,
  voided: ReadonlySet<string>,
): Promise<void> {
  /** The plugin whose rows run across parts, under the savepoint. */
  let open: string | null = null;
  const release = async (rollBack: boolean) => {
    if (rollBack) await tx.execute(sql`ROLLBACK TO SAVEPOINT caelo_feed_rows`);
    await tx.execute(sql`RELEASE SAVEPOINT caelo_feed_rows`);
    open = null;
  };
  let after: { pluginId: string; recordId: string } | null = null;
  for (;;) {
    const part = (await tx.execute(sql`
      SELECT p.id::text AS record_id, p.plugin_id::text AS plugin_id, p.table_name, p.writes
      FROM plugin_feed_rows_pending p
      WHERE p.run_id = ${runId}::uuid
        ${after === null ? sql`` : sql`AND (p.plugin_id, p.id) > (${after.pluginId}::uuid, ${after.recordId}::bigint)`}
      ORDER BY p.plugin_id, p.id LIMIT ${PENDING_ROWS_PART}
    `)) as unknown as {
      record_id: string;
      plugin_id: string;
      table_name: string;
      writes: Record<string, unknown>;
    }[];
    const full = part.length === PENDING_ROWS_PART;
    // The part's rows, one run of rows per plugin.
    const runs: {
      pluginId: string;
      writes: { table: string; writes: Record<string, unknown> }[];
    }[] = [];
    for (const r of part) {
      const last = runs.at(-1);
      const write = { table: r.table_name, writes: r.writes };
      if (last?.pluginId === r.plugin_id) last.writes.push(write);
      else runs.push({ pluginId: r.plugin_id, writes: [write] });
    }
    for (const [i, { pluginId, writes }] of runs.entries()) {
      // The plugin under the savepoint ended in the part before.
      if (open !== null && open !== pluginId) await release(false);
      if (failed.has(pluginId) || voided.has(pluginId)) continue;
      const mayGoOn = full && i === runs.length - 1;
      if (open === null && mayGoOn) {
        await tx.execute(sql`SAVEPOINT caelo_feed_rows`);
        open = pluginId;
      }
      const error = await applyRows(pluginId, writes);
      if (error !== null) {
        failed.set(pluginId, error);
        if (open === pluginId) await release(true);
      } else if (open === pluginId && !mayGoOn) await release(false);
    }
    const last = part.at(-1);
    if (!full || !last) break;
    after = { pluginId: last.plugin_id, recordId: last.record_id };
  }
  if (open !== null) await release(false);
}

/**
 * Drops a Stage's facts sets that no store row names: all of them for a
 * Stage that never committed. A Stage recorded as failed after its commit
 * (a later step of its build failed) keeps the sets the store names.
 */
async function discardFactSets(tx: TransactionRunner, runId: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM stage_page_sets s WHERE s.run_id = ${runId}::uuid
      AND NOT EXISTS (SELECT 1 FROM stage_pages f WHERE f.page_id = s.page_id AND f.run_id = s.run_id)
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
    sql`SELECT page_id::text AS page_id, source_hash FROM stage_pages`,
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
  // A page's own settings may have changed after the pass walked it: the
  // hashes here cannot see that, the pass's sweep offers those pages again
  // (Codex on #1845). So a plugin that keeps page settings sweeps once.
  const pageSettings = loadedPlugins.byId(pluginId)?.definition.entityConfig?.page !== undefined;
  if (owed === 0 && removed === 0 && !pageSettings) return false;
  await tx.execute(sql`
    UPDATE plugin_feed_states SET pass_digest = digest, pass_version = version, pass_reason = 'stage',
      pass_phase = 'sweep', pass_cursor = NULL, pass_done = 0, pass_total = ${owed},
      pass_started_at = now(), pass_updated_at = now(), pass_error = NULL
    WHERE plugin_id = ${pluginId}::uuid
  `);
  return true;
}

/** The runs a table's rows name, one probe of its key per run (a loose index scan). */
function runsOf(table: string) {
  const t = sql.raw(table);
  return sql`(
    WITH RECURSIVE runs(run_id) AS (
      (SELECT run_id FROM ${t} ORDER BY run_id LIMIT 1)
      UNION ALL
      SELECT (SELECT x.run_id FROM ${t} x WHERE x.run_id > runs.run_id ORDER BY x.run_id LIMIT 1)
      FROM runs WHERE runs.run_id IS NOT NULL
    )
    SELECT run_id FROM runs WHERE run_id IS NOT NULL
  )`;
}

/**
 * #1845 review — the backstop's read ({@link discardOrphanedFeedState}): the
 * runs that failed before their commit, or whose record is gone, and still
 * have feed state in any table {@link discardContentFeedRun} empties (a
 * build that dies after its last delivery may hold only its pending store
 * end). Exported so a test can read its plan.
 *
 * Its cost must not depend on the planner's mood. Every check of a
 * candidate is a correlated scalar subquery with `LIMIT 1`, which Postgres
 * runs per candidate and never flattens into a join: a key lookup each. The
 * first version wrote them as `NOT EXISTS` and `LEFT JOIN`, which the planner
 * turned into hash and merge joins over every named set, every commit and
 * every run once the tables had statistics (12,086 buffers for 2,000 named
 * sets with `enable_seqscan = off`, 1,355 with it on; main's query index
 * gate, #1845 follow-up). A committed run (`stage_output_commits`) is never
 * dead. A run whose record is gone is dead unless its first set (by key) is
 * one the store names: a commit leaves only named sets of its run behind,
 * so the first one says it for all of them. Its chrome part sets (S3,
 * #1876) are read the same way.
 */
export function orphanedRunsStatement() {
  return sql`
    WITH candidates AS (
      SELECT run_id FROM ${runsOf("stage_page_sets")} s
      UNION SELECT run_id FROM ${runsOf("stage_chrome_part_sets")} c
      UNION SELECT run_id FROM ${runsOf("plugin_feed_rows_pending")} r
      UNION SELECT run_id FROM ${runsOf("plugin_feed_delivery_pending")} d
      UNION SELECT run_id FROM ${runsOf("plugin_feed_findings_pending")} f
      UNION SELECT run_id FROM ${runsOf("plugin_module_count_pending")} m
      UNION SELECT run_id FROM ${runsOf("plugin_feed_run_plugins")} p
      UNION SELECT run_id FROM ${runsOf("stage_page_store_pending")} e
    )
    SELECT c.run_id::text AS run_id FROM candidates c
    WHERE coalesce((SELECT d.status FROM deploy_runs d WHERE d.id = c.run_id LIMIT 1), 'gone')
            IN ('failed', 'gone')
      AND (SELECT 1 FROM stage_output_commits o WHERE o.run_id = c.run_id LIMIT 1) IS NULL
      AND (SELECT 1 FROM stage_pages f
           WHERE f.run_id = c.run_id
             AND f.page_id = (SELECT s.page_id FROM stage_page_sets s
                              WHERE s.run_id = c.run_id ORDER BY s.page_id LIMIT 1)
           LIMIT 1) IS NULL
      AND (SELECT 1 FROM stage_chrome_parts p
           WHERE p.run_id = c.run_id
             AND p.hash = (SELECT s.hash FROM stage_chrome_part_sets s
                           WHERE s.run_id = c.run_id ORDER BY s.hash LIMIT 1)
           LIMIT 1) IS NULL
      AND (SELECT 1 FROM stage_build_progress p
           WHERE p.target_id = (SELECT d.target_id FROM deploy_runs d WHERE d.id = c.run_id LIMIT 1)
             AND c.run_id = ANY(p.run_ids)
           LIMIT 1) IS NULL
  `;
}

/**
 * #1845 review — the backstop for feed state nothing will commit or
 * discard any more: what a run that failed before it committed (or whose
 * record is gone) wrote for the content feed, its facts sets above all,
 * which have no foreign key. A failed run's state goes with its discard
 * ({@link discardContentFeedRun}: its failure path, and the orphan sweep
 * for a build whose process died); this catches a build that wrote on
 * after the sweep marked it failed and then died before its commit, and a
 * failure path that died before its discard.
 *
 * Never read: a running run (it is still writing), a succeeded one, and
 * one that committed, whose sets the store names (a read of them at every
 * build's start would be about 400 MB at 50,000 pages, review round 3).
 * Second review of #1883 — never dropped: a run of a build that has not
 * ended (`stage_build_progress`), which stopped between two chunks; the
 * Stage that continues it takes its state over (`content_feed.adopt_runs`).
 * Once the build ends or another one replaces it, the run is dead like any
 * other, and its state goes at the next site build's start, whether or not
 * a plugin subscribes to the feed then.
 *
 * Run at the start of each site build: one read ({@link orphanedRunsStatement}),
 * whose cost does not grow with the sets; nothing else unless a run is
 * dead, whose state then goes run by run, by key.
 */
export async function discardOrphanedFeedState(tx: TransactionRunner): Promise<void> {
  const dead = (await tx.execute(orphanedRunsStatement())) as unknown as { run_id: string }[];
  for (const { run_id } of dead) {
    await discardContentFeedRun(tx, run_id);
    // Second review of #1883 — and the collection changes its handlers
    // wrote, as a failed Stage's own failure path drops them
    // (`collections.discard_run_changes`).
    await tx.execute(sql`
      UPDATE collection_changes c SET discarded_at = now()
      WHERE c.run_id = ${run_id}::uuid AND c.applied_run_id IS NULL AND c.discarded_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM collection_release_changes m WHERE m.change_id = c.id)
    `);
  }
}

/** Drops what a Stage delivered and wrote for the feed: it never counts (a failed or superseded Stage). */
export async function discardContentFeedRun(tx: TransactionRunner, runId: string): Promise<void> {
  await discardFactSets(tx, runId);
  await discardPartSets(tx, runId);
  await tx.execute(sql`DELETE FROM plugin_feed_rows_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM plugin_feed_run_plugins WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM plugin_feed_delivery_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM plugin_module_count_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM plugin_feed_findings_pending WHERE run_id = ${runId}::uuid`);
  await tx.execute(sql`DELETE FROM stage_page_store_pending WHERE run_id = ${runId}::uuid`);
}
