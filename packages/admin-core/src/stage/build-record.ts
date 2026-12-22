// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B and E (#1878, #1881) — the admin's side of a Stage's
 * build record (`docs/dev/build-record.md`).
 *
 * - **The change consumer.** `core:stage-build/<target>` reads the main line
 *   of the change journal and keeps what each row means to the next Stage
 *   (`changeKeys`, `@caelo-cms/shared` build-record; for the rows of a
 *   plugin's declared sources, the keys they hold, `declaredSourceChangeKeys`)
 *   in `stage_changed_keys`.
 *   It is drained on every scheduler tick, so the journal's horizon never
 *   waits on a site that stages once a month, and once more by every Stage
 *   with the staging publication held, right before its generator plans.
 *   Its rebuild is "everything changed": a consumer whose journal rows were
 *   lost (or that is new) starts over from now and notes a `full:` key, so
 *   the next Stage builds every page. That key is cleared, like every key,
 *   only by a Stage that planned after it was noted.
 * - **The record.** #1883 — the generator writes the rows of the pages it
 *   built chunk by chunk, under its run, after the build's progress and the
 *   run's own row (`stage_build_progress`, `stage_build_runs`, its face
 *   changes). `deploy.finish_trigger` ends the build in the transaction that
 *   records the Stage as succeeded ({@link applyBuildRecord}): a build of
 *   every page drops the rows of no run of it, the rows its stopped runs
 *   wrote become this run's, and the progress goes. A run that stops leaves
 *   them; the next Stage continues it.
 */

import { randomUUID } from "node:crypto";
import {
  declaredSourceChangeKeys,
  renderReadChangeKeys,
  renderUnseenChanges,
  withoutRenderReadMappingOff,
} from "@caelo-cms/plugin-host";
import {
  beginConsumerRebuild,
  claimConsumer,
  commitChangesIfCurrent,
  consumerRebuildState,
  type DatabaseAdapter,
  defineOperation,
  execute,
  finishConsumerRebuild,
  type JournalFilter,
  type OperationRegistry,
  pollChanges,
  readChanges,
  registerConsumer,
  releaseConsumer,
  type TransactionRunner,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import {
  changeKeys,
  type ExecutionContext,
  err,
  JOURNAL_KINDS,
  ok,
  STAGE_CLASSES,
} from "@caelo-cms/shared";
import {
  dropKeyRowsOf,
  loadRunPluginReads,
  mergeReads,
  rebuildKeyRows,
  runsKeptKeyRows,
  stageConsumerName,
} from "@caelo-cms/static-generator";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { lockLeaseRow } from "../deploy/deploy-lease.js";
import { referenceRecordsMark } from "../links/reference-records.js";
import { jsonbParam } from "../sql-helpers.js";

/** What the generator reports of a Stage's record (GenerateResult.record), checked at the boundary. */
export const buildRecordSummarySchema = z
  .object({
    targetId: z.string().uuid(),
    plan: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("full"), cause: z.string() }),
      z.object({
        kind: z.literal("incremental"),
        rendered: z.number().int().nonnegative(),
        sampled: z.number().int().nonnegative(),
        kept: z.number().int().nonnegative(),
        removed: z.number().int().nonnegative(),
        reasons: z.record(z.string(), z.number().int().nonnegative()),
      }),
    ]),
    baseRunId: z.string().uuid().nullable(),
    siteKey: z.object({ key: z.string().min(1).max(200), parts: z.record(z.string(), z.string()) }),
    keyFacts: z.record(z.string(), z.string()),
    siteFiles: z.record(z.string(), z.string()),
    throughSeq: z.string().regex(/^\d+$/).nullable(),
    /** #1883 — the runs of the build and whether it built every page. */
    progress: z
      .object({ runIds: z.array(z.string().uuid()).min(1).max(100), fullBuild: z.boolean() })
      .strict(),
  })
  .strict();

/** How a Stage was planned, as its run keeps it (`deploy_runs.build_plan`). */
export const buildPlanSummarySchema = buildRecordSummarySchema.shape.plan;

/** A Stage's record summary (see {@link buildRecordSummarySchema}). */
export type BuildRecordSummary = z.infer<typeof buildRecordSummarySchema>;

/** How a Stage was built (deploy.trigger's `buildPlan`). */
export type BuildPlanSummary = BuildRecordSummary["plan"];

/**
 * #1881 — the plan in one sentence for a person and the AI: how many pages
 * the changes reached, or why every page was built.
 */
export function describeBuildPlan(plan: BuildPlanSummary | null): string | null {
  if (plan === null) return null;
  if (plan.kind === "full") return `Every page was built: ${plan.cause}.`;
  const total = plan.rendered + plan.sampled + plan.kept;
  return `${plan.rendered} of ${total} page(s) were built — the ones the changes reach${plan.removed > 0 ? `, ${plan.removed} removed` : ""}; the others kept their files from the last Stage${plan.sampled > 0 ? `, ${plan.sampled} of them built again and found unchanged (the sample check)` : ""}.`;
}

/** The main line of the journal, every kind a Stage reads (classified in STAGE_CLASSES). */
const STAGE_FILTER: JournalFilter = {
  kinds: JOURNAL_KINDS.filter((k) => {
    const c = STAGE_CLASSES[k].class;
    return c === "page" || c === "plugin" || c === "fullBuild";
  }),
  branchId: null,
};

/** Journal rows per poll. */
const DRAIN_BATCH = 2000;
/** Polls per drain: the rest waits for the next drain (a tick, or the Stage). */
const DRAIN_MAX_BATCHES = 50;
/** How long a drain holds the consumer. */
const DRAIN_CLAIM_MS = 60_000;

/**
 * Drain the target's Stage consumer into `stage_changed_keys` (see the
 * file header), in one transaction. Answers `busy` when another instance
 * holds the consumer: it is draining the same rows.
 */
export async function drainStageChanges(
  tx: TransactionRunner,
  targetId: string,
): Promise<{
  readonly status: "drained" | "busy" | "more";
  readonly rows: number;
  /** The highest changed-key number after this drain: what a Stage may plan from. */
  readonly mark: string | null;
}> {
  const name = stageConsumerName(targetId);
  const holder = `stage-${randomUUID()}`;
  await registerConsumer(tx, name, null);
  if (!(await claimConsumer(tx, name, holder, DRAIN_CLAIM_MS)))
    return { status: "busy", rows: 0, mark: null };
  /** The consumer knows nothing before now: the next Stage builds every page. */
  const startOver = async (cause: string): Promise<void> => {
    await finishConsumerRebuild(tx, name, { holder });
    await noteKeys(tx, targetId, [`full:${cause}`]);
  };
  let rows = 0;
  try {
    if ((await consumerRebuildState(tx, name))?.rebuildPending) {
      await startOver("there was no record of what changed since the last Stage yet");
    }
    for (let i = 0; i < DRAIN_MAX_BATCHES; i += 1) {
      const batch = await pollChanges(tx, name, { filter: STAGE_FILTER, limit: DRAIN_BATCH });
      if (batch.needsRebuild) {
        // Rows were lost behind the journal's horizon: read on from now.
        await beginConsumerRebuild(tx, name);
        await startOver(
          "the record of what changed since the last Stage was lost (it was not read before the change journal was trimmed)",
        );
        continue;
      }
      rows += batch.changes.length;
      const keys = new Set<string>();
      const pluginChanges = batch.changes.filter((c) => c.kind === "plugin_storage");
      // #1880 — an update of plugin table columns no render point sees names
      // not even its table key (a translation's status reaches no page).
      const unseen = renderUnseenChanges(pluginChanges);
      for (const change of batch.changes) {
        if (unseen.has(change)) continue;
        const meaning = changeKeys(change);
        if ("fullBuild" in meaning) keys.add(`full:${meaning.fullBuild}`);
        else for (const k of meaning.keys) keys.add(k);
      }
      // Epic #1893 — a changed row of a plugin's declared source reaches the
      // pages that show it, by the key it holds (plugin-host stage-keys.ts).
      for (const k of await declaredSourceChangeKeys(tx, pluginChanges)) keys.add(k);
      // #1880 — and a changed row of a table a render point declares it
      // reads reaches the pages that read it, by the key it holds.
      for (const k of await renderReadChangeKeys(tx, pluginChanges)) keys.add(k);
      withoutRenderReadMappingOff(keys);
      await noteKeys(tx, targetId, [...keys]);
      if (!(await commitChangesIfCurrent(tx, name, batch.token, { holder }))) {
        throw new Error(
          `the Stage's change consumer ${name} was taken over while it drained; nothing of this drain is kept`,
        );
      }
      if (!batch.more) return { status: "drained", rows, mark: await keysMark(tx, targetId) };
    }
    return { status: "more", rows, mark: await keysMark(tx, targetId) };
  } finally {
    await releaseConsumer(tx, name, holder);
  }
}

/**
 * #1926 — the keys of the main-line changes the target's Stage consumer has
 * not drained yet, read without draining (a check an operator or the AI
 * runs may read the consumer, not move it). Null when they cannot be told
 * exactly: no consumer yet, one that starts over, rows lost behind the
 * journal's horizon, or more than one read of them.
 */
export async function undrainedStageKeys(
  tx: TransactionRunner,
  targetId: string,
): Promise<string[] | null> {
  const rows = (await tx.execute(sql`
    SELECT cursor_snapshot::text AS cursor, rebuild_pending FROM change_consumers
    WHERE name = ${stageConsumerName(targetId)}
  `)) as unknown as { cursor: string; rebuild_pending: boolean }[];
  const consumer = rows[0];
  if (!consumer || consumer.rebuild_pending) return null;
  const read = await readChanges(tx, {
    cursor: consumer.cursor,
    target: null,
    after: null,
    filter: STAGE_FILTER,
    limit: DRAIN_BATCH,
  });
  if (read.needsRebuild || read.more) return null;
  const keys = new Set<string>();
  for (const change of read.changes) {
    const meaning = changeKeys(change);
    if ("fullBuild" in meaning) keys.add(`full:${meaning.fullBuild}`);
    else for (const k of meaning.keys) keys.add(k);
  }
  return [...keys];
}

/**
 * Review of #1927 — the highest changed-key number of the target. A Stage
 * plans only from keys up to the mark of its own drain: a key the tick
 * drains later names a change the Stage may have read the data from before
 * it, so it waits for the next Stage instead of being cleared with this one.
 */
async function keysMark(tx: TransactionRunner, targetId: string): Promise<string> {
  const rows = (await tx.execute(sql`
    SELECT coalesce(max(last_seq), 0)::text AS mark FROM stage_changed_keys
    WHERE target_id = ${targetId}::uuid
  `)) as unknown as { mark: string }[];
  return rows[0]?.mark ?? "0";
}

/**
 * Note changed keys for the next Stage. A key noted again keeps when it was
 * first noted and moves when it was last (review of #1927): a Stage whose
 * mark lies between the two plans from its earlier change and leaves the
 * key for the next Stage, which plans from the later one.
 */
async function noteKeys(
  tx: TransactionRunner,
  targetId: string,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  await tx.execute(sql`
    INSERT INTO stage_changed_keys (target_id, key, first_seq, last_seq)
    SELECT ${targetId}::uuid, n.k, n.s, n.s
      FROM (SELECT k, nextval('stage_changed_keys_seq') AS s
              FROM unnest(${textArray(keys)}) AS k) n
    ON CONFLICT (target_id, key) DO UPDATE SET last_seq = EXCLUDED.last_seq
  `);
}

/**
 * Clear the changed keys a Stage planned from (`throughSeq`: its drain's
 * mark): every key last noted up to it. A key noted again after the mark
 * stays, so the next Stage plans from its later change.
 */
export async function clearPlannedKeys(
  tx: TransactionRunner,
  targetId: string,
  throughSeq: string,
): Promise<void> {
  await tx.execute(sql`
    DELETE FROM stage_changed_keys
    WHERE target_id = ${targetId}::uuid AND last_seq <= ${throughSeq}::bigint
  `);
}

/** Pages per statement when a build's arrays are dropped with their key rows. */
const DROP_DEPS_PAGES = 500;

/**
 * #1964, #2001 — drop the arrays of the target's pages that `which` names
 * (a condition on `stage_page_records r`), with their key rows: a chunk of
 * pages at a time, so no statement deletes or returns the arrays of a
 * whole site (a discarded build of every page holds every page).
 */
async function dropDepsOf(tx: TransactionRunner, target: string, which: SQL): Promise<void> {
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const ids = (
      (await tx.execute(sql`
        SELECT r.page_id::text AS page_id FROM stage_page_records r
        WHERE r.target_id = ${target}::uuid AND ${which} AND r.page_id > ${after}::uuid
        ORDER BY r.page_id LIMIT ${DROP_DEPS_PAGES}
      `)) as unknown as { page_id: string }[]
    ).map((r) => r.page_id);
    if (ids.length === 0) return;
    const gone = (await tx.execute(sql`
      DELETE FROM stage_page_deps d
      WHERE d.target_id = ${target}::uuid AND d.page_id = ANY(${uuidArray(ids)})
      RETURNING d.page_id::text AS page_id, d.key_group
    `)) as unknown as { page_id: string; key_group: string | null }[];
    await dropKeyRowsOf(tx, "deps", target, gone);
    if (ids.length < DROP_DEPS_PAGES) return;
    after = ids[ids.length - 1] as string;
  }
}

/** `stage_build.drain_changes` — drain one staging target's Stage consumer. */
export const drainStageChangesOp = defineOperation({
  name: "stage_build.drain_changes",
  // Why human-only: the scheduler tick and a Stage drain it; nobody decides it.
  actorScope: ["system"],
  // Why site-wide: it reads what changed on the main line since the last
  // drain, whatever the change was.
  readScope: "site",
  database: "cms_admin",
  input: z.object({ targetId: z.string().uuid() }).strict(),
  output: z.object({
    status: z.enum(["drained", "busy", "more"]),
    rows: z.number().int(),
    mark: z.string().nullable(),
  }),
  handler: async (_ctx, input, tx) => ok(await drainStageChanges(tx, input.targetId)),
});

/**
 * `stage_build.rebuild_read_keys` — #1964, #2001: a staging target's key
 * rows (each page's group and own keys, static-generator `key-rows.ts`)
 * written anew from the arrays they are derived from (the build record's
 * `stage_page_deps`, the reference check's `stage_reference_pages`), a chunk
 * of pages at a time: the rebuild-from-source (CLAUDE.md §2). A Stage
 * rebuilds them itself when another Caelo wrote the record; maintained ==
 * rebuilt is tested (incremental and reference oracles). The marks are
 * left alone: what a rebuild writes is what the arrays say, whoever kept
 * them before.
 *
 * Review of #2002 — a Stage writes these rows chunk by chunk while it
 * holds the staging publication lease, each chunk planned from the arrays
 * it replaces. A rebuild between a chunk's commit and its own read of the
 * arrays would write a page's group from the array it read before, and
 * lose a reader. So the rebuild locks the lease's row for its transaction,
 * as the preview keep-alive does: a Stage that starts meanwhile waits for
 * it, and while a Stage holds the lease the rebuild is refused.
 */
export const rebuildReadKeyRowsOp = defineOperation({
  name: "stage_build.rebuild_read_keys",
  // Why human-only: maintenance of the Stage's derived state; nobody decides it.
  actorScope: ["system"],
  // Why site-wide: a rebuild of derived state from its source reads every record by purpose.
  readScope: "site",
  database: "cms_admin",
  input: z.object({ targetId: z.string().uuid() }).strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    const lock = await lockLeaseRow(tx, "staging-publication", { skipLocked: false });
    if (!lock.locked) {
      return err({
        kind: "HandlerError",
        operation: "stage_build.rebuild_read_keys",
        message: `A Stage holds the staging publication${lock.heldBy ? ` (run ${lock.heldBy.runId})` : ""} and writes these rows itself. Run the rebuild again once it has ended.`,
        refusal: true,
      });
    }
    await rebuildKeyRows(tx, "deps", input.targetId);
    await rebuildKeyRows(tx, "references", input.targetId);
    return ok({});
  },
});

/** `stage_build.drain_all` — the tick: drain every staging target's Stage consumer that has a record. */
export const drainAllStageChangesOp = defineOperation({
  name: "stage_build.drain_all",
  // Why human-only: the scheduler tick's task; nobody decides it.
  actorScope: ["system"],
  // Why site-wide: see stage_build.drain_changes.
  readScope: "site",
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ targets: z.number().int(), rows: z.number().int() }),
  handler: async (_ctx, _input, tx) => {
    const targets = (await tx.execute(sql`
      SELECT s.target_id::text AS target_id FROM stage_build_state s
      JOIN deploy_targets t ON t.id = s.target_id
      ORDER BY s.target_id
    `)) as unknown as { target_id: string }[];
    let rows = 0;
    for (const t of targets) rows += (await drainStageChanges(tx, t.target_id)).rows;
    return ok({ targets: targets.length, rows });
  },
});

const SYSTEM_CTX: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000000000",
  actorKind: "system",
  requestId: "stage-build-changes",
};

/** The tick's task: drain every staging target's Stage consumer. */
export async function drainAllStageChanges(deps: {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
}): Promise<{ targets: number; rows: number }> {
  const r = await execute(deps.registry, deps.adapter, SYSTEM_CTX, "stage_build.drain_all", {});
  if (!r.ok) throw new Error(`stage_build.drain_all failed: ${JSON.stringify(r.error)}`);
  return r.value as { targets: number; rows: number };
}

/**
 * Make a succeeded Stage's pending rows the target's record, in the
 * transaction that records the Stage (deploy.finish_trigger). A full build
 * replaces the record; an incremental one updates the rows it wrote and
 * drops the pages it removed. The plugin reads of an incremental build add
 * to the base's: a kept page still shows what its plugins read for it.
 */
export async function applyBuildRecord(
  tx: TransactionRunner,
  args: {
    readonly runId: string;
    readonly summary: BuildRecordSummary;
    readonly pluginReads: Record<string, { slug: string; tables: string[]; coreOps: string[] }>;
  },
): Promise<void> {
  const { runId, summary } = args;
  const target = summary.targetId;
  // Review of #1883 — the pages this build kept from the stopped runs it
  // continued read what those runs' plugin calls read.
  const lineage = await loadRunPluginReads(tx, summary.progress.runIds);
  let pluginReads = mergeReads([lineage, args.pluginReads]);
  if (summary.plan.kind !== "full" && !summary.progress.fullBuild) {
    const base = (await tx.execute(sql`
      SELECT plugin_reads FROM stage_build_state WHERE target_id = ${target}::uuid
    `)) as unknown as { plugin_reads: typeof pluginReads }[];
    pluginReads = mergeReads([base[0]?.plugin_reads ?? {}, pluginReads]);
  }
  await tx.execute(sql`
    DELETE FROM stage_run_plugin_reads WHERE run_id = ANY(${uuidArray(summary.progress.runIds)})
  `);
  // #2001 — whether every run of the build kept the key rows chunk by
  // chunk; a build of every page of a target that held none (its first
  // Stage, the first after the update) wrote none, and they are written
  // below, in page order.
  const keyRowsKept = await runsKeptKeyRows(tx, summary.progress.runIds);
  // #1883 — the generator wrote the rows and the run's page changes chunk
  // by chunk. A build of every page leaves no other page's row: only the
  // rows of its runs (the stopped ones it continued, and itself) stay.
  if (summary.progress.fullBuild) {
    const runs = uuidArray(summary.progress.runIds);
    // #1964, #2001 — with their key rows, which follow the arrays.
    await dropDepsOf(tx, target, sql`NOT (r.run_id = ANY(${runs}))`);
    await tx.execute(sql`
      DELETE FROM stage_page_records r
      WHERE r.target_id = ${target}::uuid AND NOT (r.run_id = ANY(${runs}))
    `);
  }
  // #2001 — from the arrays, a chunk of pages per statement in page order,
  // which fills the page-ordered rows in sequence (never one statement over
  // the whole site, as #1964's bulk write at 50,000 pages).
  if (!keyRowsKept) await rebuildKeyRows(tx, "deps", target);
  await foldLineagePageChanges(tx, summary.progress.runIds);
  // Second review of #1883 — the rows the stopped runs wrote are this
  // build's: the next Stage keeps their pages from the build staging serves
  // (this one), so a row's run says which build of the target holds its
  // files. Every row of the record is then a run's that ended, and a row of
  // one that did not is a build no Stage continues (build-plan.ts). Every
  // page the record keeps is current as of this run's mark and facts (a
  // page it kept had nothing newer than its own build's: build-plan.ts),
  // so the next Stage plans every row by this build.
  const earlier = summary.progress.runIds.filter((id) => id !== runId);
  if (earlier.length > 0)
    await tx.execute(sql`
      UPDATE stage_page_records SET run_id = ${runId}::uuid
      WHERE target_id = ${target}::uuid AND run_id = ANY(${uuidArray(earlier)})
    `);
  // The build ended: nothing is left to continue.
  await clearBuildProgress(tx, target);
  await tx.execute(sql`
    INSERT INTO stage_build_state
      (target_id, base_run_id, site_key, site_key_parts, plugin_reads, build_facts, updated_at)
    VALUES (${target}::uuid, ${runId}::uuid, ${summary.siteKey.key},
            ${jsonbParam(summary.siteKey.parts)}, ${jsonbParam(pluginReads)},
            ${jsonbParam({
              keyFacts: summary.keyFacts,
              siteFiles: summary.siteFiles,
              // #2001 — the key rows hold this build's arrays (kept chunk
              // by chunk, or written above; record-io `depKeyRowsInStep`).
              // The rows of 1192 it did not keep: no `keyRows`, so v0.12.33
              // rebuilds them after a rollback.
              keyGroups: true,
            })}, clock_timestamp())
    ON CONFLICT (target_id) DO UPDATE SET
      base_run_id = EXCLUDED.base_run_id, site_key = EXCLUDED.site_key,
      site_key_parts = EXCLUDED.site_key_parts, plugin_reads = EXCLUDED.plugin_reads,
      build_facts = EXCLUDED.build_facts, updated_at = EXCLUDED.updated_at
  `);
  // Review of #1927 — the run keeps how it was planned (why every page, or how many).
  await tx.execute(sql`
    UPDATE deploy_runs SET build_plan = ${jsonbParam(summary.plan)} WHERE id = ${runId}::uuid
  `);
  // Review of #1926 — never past the mark the reference check's records
  // cover: a key they did not see waits for the next Stage's check.
  const references = await referenceRecordsMark(tx, target);
  const through = !references.exists
    ? summary.throughSeq
    : references.through === null || summary.throughSeq === null
      ? null
      : BigInt(references.through) < BigInt(summary.throughSeq)
        ? references.through
        : summary.throughSeq;
  if (through !== null) await clearPlannedKeys(tx, target, through);
}

/**
 * Review of #1883 — note what a run's plugin calls read so far. The admin
 * calls it before it answers the plugin call that read something new, so
 * every page the run commits has its reads stored: a Stage that continues
 * the run plans with them ({@link applyBuildRecord} merges them at the end).
 * Second review of #1883 — a note adds to what is stored, never replaces
 * it: plugin calls are answered concurrently, so a note of fewer reads can
 * land after one of more. One statement, the union per plugin.
 */
export const noteRunPluginReadsOp = defineOperation({
  name: "stage_build.note_run_plugin_reads",
  readScope: "request",
  // Why system-only: the build's own bookkeeping, written by the admin that serves its plugin calls.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      runId: z.string().uuid(),
      pluginReads: z.record(
        z.string().uuid(),
        z
          .object({
            slug: z.string().min(1).max(100),
            tables: z.array(z.string().min(1).max(200)).max(1000),
            coreOps: z.array(z.string().min(1).max(200)).max(1000),
          })
          .strict(),
      ),
    })
    .strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    await tx.execute(sql`
      INSERT INTO stage_run_plugin_reads (run_id, plugin_reads)
      VALUES (${input.runId}::uuid, ${jsonbParam(input.pluginReads)})
      ON CONFLICT (run_id) DO UPDATE SET plugin_reads = coalesce((
        SELECT jsonb_object_agg(k.id, jsonb_build_object(
          'slug', coalesce(n.v ->> 'slug', o.v ->> 'slug'),
          'tables', (SELECT coalesce(jsonb_agg(DISTINCT t.x ORDER BY t.x), '[]'::jsonb) FROM (
            SELECT jsonb_array_elements_text(coalesce(o.v -> 'tables', '[]'::jsonb))
            UNION SELECT jsonb_array_elements_text(coalesce(n.v -> 'tables', '[]'::jsonb))) AS t(x)),
          'coreOps', (SELECT coalesce(jsonb_agg(DISTINCT c.x ORDER BY c.x), '[]'::jsonb) FROM (
            SELECT jsonb_array_elements_text(coalesce(o.v -> 'coreOps', '[]'::jsonb))
            UNION SELECT jsonb_array_elements_text(coalesce(n.v -> 'coreOps', '[]'::jsonb))) AS c(x))))
        FROM (SELECT jsonb_object_keys(stage_run_plugin_reads.plugin_reads)
              UNION SELECT jsonb_object_keys(EXCLUDED.plugin_reads)) AS k(id)
        LEFT JOIN LATERAL (SELECT stage_run_plugin_reads.plugin_reads -> k.id) AS o(v) ON true
        LEFT JOIN LATERAL (SELECT EXCLUDED.plugin_reads -> k.id) AS n(v) ON true
      ), '{}'::jsonb)
    `);
    return ok({});
  },
});

/**
 * Review of #1883 — the page changes of a build that ran in several Stages
 * (stopped runs and the one that ended it, `runIds` oldest first), as the
 * last run's: each run recorded its changes against the record as it found
 * it, so a page an earlier run built reads "same" in a later one although
 * it changed against the build staging served. Folded per page, oldest
 * first: present before the first run unless that one added it, present
 * now unless the last one removed it; changed when any run changed, added
 * or removed it in between. The earlier runs' rows go: they were Stages
 * that did not end.
 */
async function foldLineagePageChanges(
  tx: TransactionRunner,
  runIds: readonly string[],
): Promise<void> {
  if (runIds.length < 2) return;
  const last = runIds[runIds.length - 1] as string;
  const folded = (await tx.execute(sql`
    WITH seq AS (
      SELECT p.page_id, p.change, p.output_hash, o.ord
      FROM stage_run_pages p
      JOIN unnest(${uuidArray(runIds)}::uuid[]) WITH ORDINALITY AS o(run_id, ord) ON o.run_id = p.run_id
    ), agg AS (
      SELECT page_id,
             (array_agg(change ORDER BY ord))[1] <> 'added' AS had,
             (array_agg(change ORDER BY ord DESC))[1] <> 'removed' AS has,
             (array_agg(output_hash ORDER BY ord DESC))[1] AS output_hash,
             bool_or(change IN ('changed', 'added', 'removed')) AS changed,
             bool_or(change = 'moved') AS moved
      FROM seq GROUP BY page_id
    )
    SELECT page_id::text AS page_id,
           CASE WHEN had AND NOT has THEN 'removed'
                WHEN NOT had AND has THEN 'added'
                WHEN changed THEN 'changed'
                WHEN moved THEN 'moved'
                ELSE 'same' END AS change,
           CASE WHEN has THEN output_hash END AS output_hash
    FROM agg WHERE had OR has
  `)) as unknown as { page_id: string; change: string; output_hash: string | null }[];
  await tx.execute(sql`DELETE FROM stage_run_pages WHERE run_id = ANY(${uuidArray(runIds)})`);
  for (let at = 0; at < folded.length; at += 5000) {
    await tx.execute(sql`
      INSERT INTO stage_run_pages (run_id, page_id, change, output_hash)
      SELECT ${last}::uuid, x.page_id, x.change, x.output_hash
      FROM jsonb_to_recordset(${jsonbParam(folded.slice(at, at + 5000))})
        AS x(page_id uuid, change text, output_hash text)
    `);
  }
}

/** True when the staging target has a build record a Stage plans from. */
export async function hasBuildRecord(tx: TransactionRunner, targetId: string): Promise<boolean> {
  const rows = (await tx.execute(sql`
    SELECT 1 AS one FROM stage_build_state WHERE target_id = ${targetId}::uuid
  `)) as unknown as unknown[];
  return rows.length > 0;
}

/**
 * #1883 — a build of the target ended: there is nothing to continue. Its
 * runs' rows go with their face changes (`ON DELETE CASCADE`).
 */
async function clearBuildProgress(tx: TransactionRunner, targetId: string): Promise<void> {
  await tx.execute(sql`DELETE FROM stage_build_runs WHERE target_id = ${targetId}::uuid`);
  await tx.execute(sql`DELETE FROM stage_build_progress WHERE target_id = ${targetId}::uuid`);
}

/**
 * `stage_build.discard_run` — #1881: a Stage whose sample check failed
 * builds every page again under the same run; what its first build wrote
 * of the record goes first (#1883: its rows, its page changes and its
 * progress, which the build of every page writes anew).
 */
export const discardStageRunRecordOp = defineOperation({
  name: "stage_build.discard_run",
  // Why human-only: a Stage's own step; nobody decides it.
  actorScope: ["system"],
  readScope: "request",
  database: "cms_admin",
  input: z.object({ runId: z.string().uuid() }).strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    const run = (await tx.execute(sql`
      SELECT target_id::text AS target_id FROM deploy_runs WHERE id = ${input.runId}::uuid
    `)) as unknown as { target_id: string }[];
    const target = run[0]?.target_id;
    if (target !== undefined) {
      // #1964, #2001 — with their key rows, which follow the arrays.
      await dropDepsOf(tx, target, sql`r.run_id = ${input.runId}::uuid`);
      await tx.execute(sql`
        DELETE FROM stage_page_records
        WHERE target_id = ${target}::uuid AND run_id = ${input.runId}::uuid
      `);
      await clearBuildProgress(tx, target);
    }
    await tx.execute(sql`DELETE FROM stage_run_pages WHERE run_id = ${input.runId}::uuid`);
    return ok({});
  },
});
