// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B and E (#1878, #1881) — the admin's side of a Stage's
 * build record (`docs/dev/build-record.md`).
 *
 * - **The change consumer.** `core:stage-build/<target>` reads the main line
 *   of the change journal and keeps what each row means to the next Stage
 *   (`changeKeys`, `@caelo-cms/shared` build-record) in `stage_changed_keys`.
 *   It is drained on every scheduler tick, so the journal's horizon never
 *   waits on a site that stages once a month, and once more by every Stage
 *   with the staging publication held, right before its generator plans.
 *   Its rebuild is "everything changed": a consumer whose journal rows were
 *   lost (or that is new) starts over from now and notes a `full:` key, so
 *   the next Stage builds every page. That key is cleared, like every key,
 *   only by a Stage that planned after it was noted.
 * - **The record.** #1883 — the generator writes the rows of the pages it
 *   built chunk by chunk, under its run, with the build's progress
 *   (`stage_build_progress`). `deploy.finish_trigger` ends the build in the
 *   transaction that records the Stage as succeeded ({@link applyBuildRecord}):
 *   a build of every page drops the rows of no run of it, and the progress
 *   goes. A run that stops leaves both; the next Stage continues it.
 */

import { randomUUID } from "node:crypto";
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
  registerConsumer,
  releaseConsumer,
  type TransactionRunner,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import {
  changeKeys,
  type ExecutionContext,
  JOURNAL_KINDS,
  ok,
  STAGE_CLASSES,
} from "@caelo-cms/shared";
import { stageConsumerName } from "@caelo-cms/static-generator";
import { sql } from "drizzle-orm";
import { z } from "zod";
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
      for (const change of batch.changes) {
        const meaning = changeKeys(change);
        if ("fullBuild" in meaning) keys.add(`full:${meaning.fullBuild}`);
        else for (const k of meaning.keys) keys.add(k);
      }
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
  const full = summary.plan.kind === "full";
  let pluginReads = args.pluginReads;
  if (!full) {
    const base = (await tx.execute(sql`
      SELECT plugin_reads FROM stage_build_state WHERE target_id = ${target}::uuid
    `)) as unknown as { plugin_reads: typeof pluginReads }[];
    pluginReads = mergePluginReads(base[0]?.plugin_reads ?? {}, args.pluginReads);
  }
  // #1883 — the generator wrote the rows and the run's page changes chunk
  // by chunk. A build of every page leaves no other page's row: only the
  // rows of its runs (the stopped ones it continued, and itself) stay.
  if (summary.progress.fullBuild) {
    const runs = uuidArray(summary.progress.runIds);
    await tx.execute(sql`
      DELETE FROM stage_page_deps d USING stage_page_records r
      WHERE r.target_id = ${target}::uuid AND d.target_id = r.target_id AND d.page_id = r.page_id
        AND NOT (r.run_id = ANY(${runs}))
    `);
    await tx.execute(sql`
      DELETE FROM stage_page_records r
      WHERE r.target_id = ${target}::uuid AND NOT (r.run_id = ANY(${runs}))
    `);
  }
  // The build ended: nothing is left to continue.
  await clearBuildProgress(tx, target);
  await tx.execute(sql`
    INSERT INTO stage_build_state
      (target_id, base_run_id, site_key, site_key_parts, plugin_reads, build_facts, updated_at)
    VALUES (${target}::uuid, ${runId}::uuid, ${summary.siteKey.key},
            ${jsonbParam(summary.siteKey.parts)}, ${jsonbParam(pluginReads)},
            ${jsonbParam({ keyFacts: summary.keyFacts, siteFiles: summary.siteFiles })}, clock_timestamp())
    ON CONFLICT (target_id) DO UPDATE SET
      base_run_id = EXCLUDED.base_run_id, site_key = EXCLUDED.site_key,
      site_key_parts = EXCLUDED.site_key_parts, plugin_reads = EXCLUDED.plugin_reads,
      build_facts = EXCLUDED.build_facts, updated_at = EXCLUDED.updated_at
  `);
  // Review of #1927 — the run keeps how it was planned (why every page, or how many).
  await tx.execute(sql`
    UPDATE deploy_runs SET build_plan = ${jsonbParam(summary.plan)} WHERE id = ${runId}::uuid
  `);
  if (summary.throughSeq !== null) await clearPlannedKeys(tx, target, summary.throughSeq);
}

/** True when the staging target has a build record a Stage plans from. */
export async function hasBuildRecord(tx: TransactionRunner, targetId: string): Promise<boolean> {
  const rows = (await tx.execute(sql`
    SELECT 1 AS one FROM stage_build_state WHERE target_id = ${targetId}::uuid
  `)) as unknown as unknown[];
  return rows.length > 0;
}

/** #1883 — a build of the target ended: there is nothing to continue. */
async function clearBuildProgress(tx: TransactionRunner, targetId: string): Promise<void> {
  await tx.execute(sql`DELETE FROM stage_build_progress_pages WHERE target_id = ${targetId}::uuid`);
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
      await tx.execute(sql`
        DELETE FROM stage_page_deps d USING stage_page_records r
        WHERE r.target_id = ${target}::uuid AND r.run_id = ${input.runId}::uuid
          AND d.target_id = r.target_id AND d.page_id = r.page_id
      `);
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

/** The union of two builds' plugin reads (an incremental Stage adds to its base's). */
export function mergePluginReads(
  base: Record<string, { slug: string; tables: string[]; coreOps: string[] }>,
  now: Record<string, { slug: string; tables: string[]; coreOps: string[] }>,
): Record<string, { slug: string; tables: string[]; coreOps: string[] }> {
  const out: Record<string, { slug: string; tables: string[]; coreOps: string[] }> = { ...base };
  for (const [id, r] of Object.entries(now)) {
    const b = out[id];
    out[id] = b
      ? {
          slug: r.slug,
          tables: [...new Set([...b.tables, ...r.tables])].sort(),
          coreOps: [...new Set([...b.coreOps, ...r.coreOps])].sort(),
        }
      : r;
  }
  return out;
}
