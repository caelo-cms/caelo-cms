// SPDX-License-Identifier: MPL-2.0

/**
 * #1003 / #1211 / #1225 — the lifecycle of a deploy run, one short
 * transaction per step.
 *
 *   beginRunInTx                       commit the run's row as `running` with
 *                                      its lease (inside each run's start step)
 *   deploy.renew_run_lease             heartbeat of a run: its own lease and
 *                                      every publish lease it holds
 *   deploy.acquire_staging_publication take the staging-publication lease
 *   deploy.renew_staging_slot          review of #2054 — keep the lease of one
 *                                      staging slot only while held unexpired
 *   deploy.acquire_staging_slot        #1877 — take the lease of one staging
 *                                      slot (staging-slot-pin.ts)
 *   deploy.acquire_live_release        take the live-release lease
 *   deploy.fail_run                    finish a run as failed, release its leases
 *
 * Their `deploy_runs` row used to be inserted in the long transaction that
 * builds and publishes, so nobody saw a run while it ran. A Stage, a
 * Publish live and a plugin-data build now hold no transaction at all while
 * they build (#1211, #1225): their steps commit on their own, their
 * liveness is a lease on their row (deploy-run-lock.ts) and their place in
 * the publish order a lease row (staging-publication-lock.ts,
 * live-release-lock.ts).
 *
 * The start's sweep marks runs that died mid-build as failed — never one
 * still being built, on this instance or any other.
 */

import { defineOperation, OperationAbortError, type TransactionRunner } from "@caelo-cms/query-api";
import { ok, phaseTimingSchema } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { unstampImportsOfFailedRun } from "../data-imports/release.js";
import { deployRunIsOrphaned, lockBuildOrderInTx } from "../deploy/deploy-run-lock.js";
import {
  acquireLiveRelease,
  releaseLiveRelease,
  renewLiveRelease,
} from "../deploy/live-release-lock.js";
import { deployPluginProblem } from "../deploy/plugin-problems.js";
import {
  acquireStagingPublication,
  releaseStagingPublication,
  renewStagingPublication,
} from "../deploy/staging-publication-lock.js";
import {
  acquireStagingSlotPin,
  releaseOneStagingSlotPin,
  releaseStagingSlotPin,
  renewOneStagingSlotPin,
  renewStagingSlotPin,
} from "../deploy/staging-slot-pin.js";
import { jsonbParam } from "../sql-helpers.js";
import { discardContentFeedRun, discardOrphanedFeedState } from "./content_feed_commit.js";
import { holdFeedStoreStartLock } from "./content_feed_store.js";

/** What a run that died mid-build says, and what to do about it. */
export const ORPHANED_RUN_MESSAGE =
  "This build stopped without finishing (the admin restarted or crashed while it ran), so nothing it built was published. Start it again.";

const leaseTtl = z.number().int().min(1_000).max(3_600_000);

/** What a lease acquisition answers. */
const leaseAcquired = z.object({
  acquired: z.boolean(),
  /** The run holding it; null when acquired, or when a transaction (or the previous release) holds it. */
  heldByRunId: z.string().nullable(),
});

/** The row a run starts with (the start steps of deploy.trigger / .promote / the plugin-data build). */
export const beginRunInput = z
  .object({
    runId: z.string().uuid(),
    targetId: z.string().uuid(),
    /**
     * Who started the run (the trigger's actor, not the system actor this
     * op runs as). Not `.uuid()`: the system actor's id is not an RFC 4122
     * UUID; the `::uuid` cast checks the format.
     */
    actorId: z.string().min(1),
    /** The trigger's start on the DB clock, so the run's span covers its preparation. */
    startedAt: z.string().min(1),
    /** #553 — main's render fingerprint at the start of a staging build. */
    renderFingerprint: z.unknown().nullable(),
    /** #834 — the Caelo version rendering the build; null for a copy-promote. */
    caeloVersion: z.string().nullable(),
    /**
     * #1008 — the active plugins that did not run for this build (Publish
     * live refuses a Stage that has any); null for a dev build or a
     * Publish live run, which are not checked.
     */
    pluginProblems: z.array(deployPluginProblem).nullable(),
    /** #1155 — what kind of build the run is (default: a site build). */
    buildKind: z.enum(["site", "plugin_data"]).default("site"),
    /** #1155 — a plugin-data run's base: the live run its files came from. */
    baseRunId: z.string().uuid().nullable().default(null),
    /** #1211 — the run's lease; the run renews it (deploy.renew_run_lease). */
    leaseTtlMs: leaseTtl,
  })
  .strict()
  .refine((i) => (i.buildKind === "plugin_data") === (i.baseRunId !== null), {
    message: "a plugin_data run names its base run, and only it does",
  });

/**
 * Mark `runId` failed with {@link ORPHANED_RUN_MESSAGE} when it is still
 * `running` but nothing builds it any more ({@link deployRunIsOrphaned}),
 * and free the leases it held. The start of the next run sweeps every such
 * run; the reads that report a run's state call this for the runs they
 * return (#1307), so a Stage whose process died reads as failed with the
 * restart hint instead of as running until someone starts another one.
 *
 * @param message - what the run says (#1574: a build whose carrier job
 *   died names that instead of an admin crash).
 * @returns the run's new `finished_at` when this call marked it failed,
 *   else null.
 */
export async function failRunIfOrphanedInTx(
  tx: TransactionRunner,
  runId: string,
  message: string = ORPHANED_RUN_MESSAGE,
): Promise<string | Date | null> {
  if (!(await deployRunIsOrphaned(tx, runId))) return null;
  const marked = (await tx.execute(sql`
    UPDATE deploy_runs
    SET status = 'failed', finished_at = clock_timestamp(), error_message = ${message},
        -- #1319 — a run that never succeeded never writes its planned audit
        -- (#1594: nor needs the link check recorded for it).
        lease_expires_at = NULL, planned_audit = NULL, reference_check = NULL
    WHERE id = ${runId}::uuid AND status = 'running'
      -- A heartbeat that renewed the lease after the check above wins: the
      -- run is alive. A lease-less (legacy) run is held by the advisory
      -- lock the check took for the rest of this transaction.
      AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
    RETURNING finished_at
  `)) as unknown as { finished_at: string | Date }[];
  const finishedAt = marked[0]?.finished_at;
  if (finishedAt === undefined) return null;
  // A lease the dead run held has lapsed too; free it so the row says so.
  await releaseStagingPublication(tx, runId);
  await releaseLiveRelease(tx, runId);
  await releaseStagingSlotPin(tx, runId);
  // #1845 review — what its build wrote for the content feed (its facts
  // sets, pending rows and deliveries) never counts, and no failure path of
  // the dead process will drop it: dropped here, with the run's failure.
  await discardContentFeedRun(tx, runId);
  // #1959 — the imports it stamped wait for the next run's stamp.
  await unstampImportsOfFailedRun(tx, runId);
  console.error("[deploy] marked a run that stopped mid-build as failed", { runId });
  return finishedAt;
}

/** The columns of a `deploy_runs` read that {@link settleOrphanedRuns} corrects. */
interface RunStateRow {
  readonly id: string;
  readonly status: "pending" | "running" | "succeeded" | "failed";
  readonly finished_at: string | Date | null;
  readonly error_message: string | null;
}

/**
 * #1307 — `rows` as they are once every `running` row among them whose
 * build died is marked failed ({@link failRunIfOrphanedInTx}): the
 * database row is corrected and the returned copy says what it now says.
 * For the reads that answer "where is this run?" — without it a dead Stage
 * read as running (with an estimate) until the next Stage swept it. With
 * `correctRows: false` the rows are only projected, nothing is written.
 */
export async function settleOrphanedRuns<R extends RunStateRow>(
  tx: TransactionRunner,
  rows: readonly R[],
  opts: { readonly correctRows: boolean } = { correctRows: true },
): Promise<R[]> {
  const out: R[] = [];
  for (const row of rows) {
    let finishedAt: string | Date | null = null;
    if (row.status === "running") {
      if (opts.correctRows) finishedAt = await failRunIfOrphanedInTx(tx, row.id);
      // A read that must not write (a plugin's) still answers what the row
      // will say once the next correcting read or run start sweeps it.
      else if (await deployRunIsOrphaned(tx, row.id)) finishedAt = new Date();
    }
    out.push(
      finishedAt === null
        ? row
        : // Every run status union has "failed"; R only narrows the other columns.
          ({
            ...row,
            status: "failed",
            finished_at: finishedAt,
            error_message: ORPHANED_RUN_MESSAGE,
          } as R),
    );
  }
  return out;
}

/**
 * Whether `runId` is the id of a build order that ended (given up), read
 * under the order's lock, which this transaction then holds. A run without
 * an order (every run that is not carried) takes no lock: an order is
 * written before its run starts, so none can appear for it later.
 */
async function buildOrderEnded(tx: TransactionRunner, runId: string): Promise<boolean> {
  const ordered = (await tx.execute(sql`
    SELECT 1 AS ordered FROM build_orders WHERE id = ${runId}::uuid
  `)) as unknown as { ordered: number }[];
  if (ordered.length === 0) return false;
  await lockBuildOrderInTx(tx, runId);
  // A statement after the lock: it sees what a give-up committed meanwhile.
  const order = (await tx.execute(sql`
    SELECT state FROM build_orders WHERE id = ${runId}::uuid
  `)) as unknown as { state: string }[];
  return order[0]?.state === "done";
}

/**
 * Sweep runs that died mid-build, then insert `input`'s row as running.
 * Runs in the caller's (start step's) transaction.
 *
 * #1574 — a run whose build order was given up never starts: the order
 * already ended (its waiting request heard the outcome), and a build that
 * began now would go live behind that answer. A carried build's run takes
 * its order's id (build-carrier/run-order.ts). The order's state is read
 * under the lock its give-up takes too, held until this transaction has
 * committed the run (deploy-run-lock.ts `lockBuildOrderInTx`): a give-up
 * either ended the order first, and the run is refused, or waits and then
 * sees the run, and asks it to stop.
 *
 * @returns the ids of the runs marked failed.
 * @throws OperationAbortError when the run's build order was given up.
 */
export async function beginRunInTx(
  tx: TransactionRunner,
  input: z.infer<typeof beginRunInput>,
): Promise<string[]> {
  if (await buildOrderEnded(tx, input.runId)) {
    throw new OperationAbortError({
      kind: "HandlerError",
      operation: "deploy.start_run",
      message:
        "this build's order was given up before its run started (its build carrier stopped), so nothing was built or published. Start it again.",
      refusal: true,
    });
  }
  // Review of #1952 — a site build reads the staged page store: it starts
  // before or after a rebuild of it (content_feed.rebuild_store), never under one.
  if (input.buildKind === "site") await holdFeedStoreStartLock(tx);
  const running = (await tx.execute(sql`
    SELECT id::text AS id FROM deploy_runs WHERE status = 'running' AND id <> ${input.runId}::uuid
  `)) as unknown as { id: string }[];
  const orphanedRunIds: string[] = [];
  for (const { id } of running) {
    if ((await failRunIfOrphanedInTx(tx, id)) !== null) orphanedRunIds.push(id);
  }
  // #1845 review — and the feed state a run that failed before its commit
  // left behind (a site build's start; the tick's plugin-data builds write none).
  if (input.buildKind === "site") await discardOrphanedFeedState(tx);
  await tx.execute(sql`
    INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at, render_fingerprint,
                             caelo_version, plugin_problems, build_kind, base_run_id,
                             lease_expires_at)
    VALUES (${input.runId}::uuid, ${input.targetId}::uuid, ${input.actorId}::uuid, 'running',
            ${input.startedAt}::timestamptz,
            ${input.renderFingerprint === null ? sql`NULL` : jsonbParam(input.renderFingerprint)},
            ${input.caeloVersion},
            ${input.pluginProblems === null ? sql`NULL` : jsonbParam(input.pluginProblems)},
            ${input.buildKind},
            ${input.baseRunId === null ? sql`NULL` : sql`${input.baseRunId}::uuid`},
            clock_timestamp() + ${input.leaseTtlMs}::int * interval '1 millisecond')
  `);
  return orphanedRunIds;
}

export const renewDeployRunLeaseOp = defineOperation({
  name: "deploy.renew_run_lease",
  readScope: "request",
  // Why human-only: the heartbeat of a running build (deploy.trigger,
  // deploy.promote and the plugin-data build run it under the system
  // actor); it decides nothing.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ runId: z.string().uuid(), ttlMs: leaseTtl }).strict(),
  output: z.object({
    /** False when the row is no longer running (it was swept as orphaned). */
    running: z.boolean(),
    publication: z.enum(["renewed", "lost", "not-held"]),
    liveRelease: z.enum(["renewed", "lost", "not-held"]),
    /** #1877 — the lease of the staging slot the run fills or copies. */
    slotPin: z.enum(["renewed", "lost", "not-held"]),
  }),
  // No audit row: a heartbeat only moves an expiry forward.
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      UPDATE deploy_runs
      SET lease_expires_at = clock_timestamp() + ${input.ttlMs}::int * interval '1 millisecond'
      WHERE id = ${input.runId}::uuid AND status = 'running' AND lease_expires_at IS NOT NULL
      RETURNING 1 AS renewed
    `)) as unknown as { renewed: number }[];
    return ok({
      running: rows.length > 0,
      publication: await renewStagingPublication(tx, input),
      liveRelease: await renewLiveRelease(tx, input),
      slotPin: await renewStagingSlotPin(tx, input),
    });
  },
});

export const acquireStagingPublicationOp = defineOperation({
  name: "deploy.acquire_staging_publication",
  readScope: "request",
  // Why human-only: internal step of deploy.trigger (system actor); a Stage
  // takes the lease before its upload fills a staging slot (#1330).
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ runId: z.string().uuid(), ttlMs: leaseTtl }).strict(),
  output: leaseAcquired.extend({
    /**
     * #1330 — where the build staging serves lies in staging storage
     * (`staging_access.served_location`), read with the lease taken: nobody
     * else changes it until the lease is released. The Stage fills the
     * other slot. Null when not acquired or nothing was staged since #1330.
     */
    servedLocation: z.string().nullable(),
  }),
  handler: async (_ctx, input, tx) => {
    const r = await acquireStagingPublication(tx, input);
    if (!r.acquired) {
      return ok({ acquired: false, heldByRunId: r.heldBy?.runId ?? null, servedLocation: null });
    }
    const served = (await tx.execute(sql`
      SELECT served_location FROM staging_access WHERE id = 1
    `)) as unknown as { served_location: string | null }[];
    return ok({
      acquired: true,
      heldByRunId: null,
      servedLocation: served[0]?.served_location ?? null,
    });
  },
});

export const acquireStagingSlotOp = defineOperation({
  name: "deploy.acquire_staging_slot",
  readScope: "request",
  // Why human-only: internal step of deploy.trigger and deploy.promote
  // (system actor); #1877 — a Stage takes the slot it fills, a Publish live
  // on gcp the slot it copies (staging-slot-pin.ts).
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ runId: z.string().uuid(), ttlMs: leaseTtl, slot: z.enum(["a", "b"]) }).strict(),
  output: leaseAcquired,
  handler: async (_ctx, input, tx) => {
    const r = await acquireStagingSlotPin(tx, input);
    return ok(
      r.acquired
        ? { acquired: true, heldByRunId: null }
        : { acquired: false, heldByRunId: r.heldBy?.runId ?? null },
    );
  },
});

export const renewStagingSlotOp = defineOperation({
  name: "deploy.renew_staging_slot",
  readScope: "request",
  // Why human-only: internal step of deploy.trigger (system actor). Review
  // of #2054 — a Stage's levelling of the other staging slot keeps that
  // slot's lease only while it holds it unexpired: "lost" or "not-held"
  // stops the levelling (deploy-trigger.ts levelIdleSlot).
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ runId: z.string().uuid(), ttlMs: leaseTtl, slot: z.enum(["a", "b"]) }).strict(),
  output: z.object({ state: z.enum(["renewed", "lost", "not-held"]) }),
  handler: async (_ctx, input, tx) => ok({ state: await renewOneStagingSlotPin(tx, input) }),
});

export const releaseStagingSlotOp = defineOperation({
  name: "deploy.release_staging_slot",
  readScope: "request",
  // Why human-only: internal step of deploy.trigger (system actor). Epic
  // #1872 — a Stage that levelled the other staging slot after it was
  // recorded gives that slot's lease up (deploy-trigger.ts levelIdleSlot).
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ runId: z.string().uuid(), slot: z.enum(["a", "b"]) }).strict(),
  output: z.object({ held: z.boolean().nullable() }),
  handler: async (_ctx, input, tx) =>
    ok({ held: await releaseOneStagingSlotPin(tx, input.runId, input.slot) }),
});

/** The longest wait note a Stage's status shows. */
const WAIT_NOTE_CHARS = 400;

export const noteStageWaitOp = defineOperation({
  name: "deploy.note_stage_wait",
  readScope: "request",
  // Why human-only: internal step of deploy.trigger (system actor). Epic
  // #1872 — a Stage waiting for its staging slot says why in its status
  // (deploy.stage_status `waitingFor`), not in silence.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      runId: z.string().uuid(),
      /** The run holding the slot; null: it waits no more (the note is cleared). */
      heldByRunId: z.string().uuid().nullable(),
      slot: z.enum(["a", "b"]),
    })
    .strict(),
  output: z.object({ waitingFor: z.string().nullable() }),
  handler: async (_ctx, input, tx) => {
    if (input.heldByRunId === null) {
      await tx.execute(sql`
        UPDATE deploy_runs SET progress = NULL
         WHERE id = ${input.runId}::uuid AND progress->>'waiting' IS NOT NULL
      `);
      return ok({ waitingFor: null });
    }
    const holder = (
      (await tx.execute(sql`
        SELECT r.status, t.env FROM deploy_runs r JOIN deploy_targets t ON t.id = r.target_id
         WHERE r.id = ${input.heldByRunId}::uuid
      `)) as unknown as { status: string; env: string }[]
    )[0];
    const note = (
      holder?.env === "staging" && holder.status === "succeeded"
        ? `the previous Stage (build ${input.heldByRunId}) is still bringing the other staging slot (${input.slot}) up to date; this Stage starts as soon as it is done`
        : holder?.env === "production"
          ? `a Publish live (run ${input.heldByRunId}) is copying the staged build out of staging slot ${input.slot}, which this Stage refills; it starts when that is done`
          : `run ${input.heldByRunId} holds staging slot ${input.slot}, which this Stage refills; it starts when the slot is free`
    ).slice(0, WAIT_NOTE_CHARS);
    await tx.execute(sql`
      UPDATE deploy_runs SET progress = jsonb_build_object('waiting', ${note}::text)
       WHERE id = ${input.runId}::uuid AND status = 'running'
    `);
    return ok({ waitingFor: note });
  },
});

export const acquireLiveReleaseOp = defineOperation({
  name: "deploy.acquire_live_release",
  readScope: "request",
  // Why human-only: internal step of deploy.promote and the plugin-data
  // build (system actor); they take the lease before they release a new
  // version on the live channel.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z.object({ runId: z.string().uuid(), ttlMs: leaseTtl }).strict(),
  output: leaseAcquired,
  handler: async (_ctx, input, tx) => {
    const r = await acquireLiveRelease(tx, input);
    return ok(
      r.acquired
        ? { acquired: true, heldByRunId: null }
        : { acquired: false, heldByRunId: r.heldBy?.runId ?? null },
    );
  },
});

export const failDeployRunOp = defineOperation({
  name: "deploy.fail_run",
  readScope: "request",
  // Why human-only: internal step of every deploy run (system actor) — the
  // run's own failure record.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      runId: z.string().uuid(),
      message: z.string().min(1),
      /** The run's step timings so far (deploy_runs.phase_timings). */
      phaseTimings: z.array(phaseTimingSchema),
    })
    .strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    const failed = (await tx.execute(sql`
      UPDATE deploy_runs
      SET status = 'failed', finished_at = clock_timestamp(), error_message = ${input.message},
          phase_timings = ${jsonbParam(input.phaseTimings)}, lease_expires_at = NULL,
          -- #1319 — a failed build never writes its planned audit (#1594:
          -- nor needs the link check recorded for it).
          planned_audit = NULL, reference_check = NULL
      WHERE id = ${input.runId}::uuid AND status = 'running'
      RETURNING id
    `)) as unknown as { id: string }[];
    await releaseStagingPublication(tx, input.runId);
    await releaseLiveRelease(tx, input.runId);
    // #1883 — a failed Stage leaves the record rows of the pages it built
    // and its progress: the next Stage continues the build (build-plan.ts).
    await releaseStagingSlotPin(tx, input.runId);
    // #1959 — the imports it stamped wait for the next run's stamp, which
    // plans their pages whether or not that run continues this build. Only
    // when this call failed the run: a run that already succeeded (its
    // finish committed, its answer lost) shipped them, and its stamps say
    // what staging and live show.
    if (failed.length > 0) await unstampImportsOfFailedRun(tx, input.runId);
    return ok({});
  },
});
