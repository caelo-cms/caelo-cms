// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — a pipeline Stage's record becomes the
 * record: the commit, in the transaction that records the Stage, and the
 * collection of what it superseded, after it.
 *
 * The build wrote generation `gen` chunk by chunk and nothing read it
 * (record.ts). {@link commitPipelineRecord} moves the target to it with
 * one update, together with the run's plan and the changed keys the plan
 * read: either the Stage is recorded with its record, or neither is.
 * {@link collectPipelineRecord} then removes the rows and kept objects the
 * commit superseded; a collection that is cut short is finished by the
 * next Stage before it writes.
 */

import { defineOperation, type TransactionRunner } from "@caelo-cms/query-api";
import type { BuildSearchFeed } from "@caelo-cms/shared";
import { err, ok } from "@caelo-cms/shared";
import { CONTENT_READ_CODE } from "@caelo-cms/static-generator";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { lockLeaseRow } from "../../deploy/deploy-lease.js";
import { clearPlannedKeys } from "../build-record.js";
import { consumerHosts } from "./consumer-hosts.js";
import { installConsumerHosts } from "./consumer-hosts-install.js";
import { type PipelineRecordSummary, purgeStore, TOUCHED_PAGES_MAX } from "./coordinator.js";
import { collectGroups, collectSuperseded, commitRecord, dropRecord, purged } from "./record.js";
import { recordPipelineChanges } from "./staged-changes.js";
import { type PipelineStore, pipelineKeys } from "./store.js";

const storedKbSchema = z
  .object({
    entries: z.number().int().nonnegative(),
    faces: z.number().int().nonnegative(),
    record: z.number().int().nonnegative(),
  })
  .strict();

const segmentRunsSchema = z.record(z.string().regex(/^[0-9a-f]{2}$/), z.string().uuid());

/** A {@link PipelineRecordSummary} as `deploy.finish_trigger` takes it. */
export const pipelineRecordSummarySchema: z.ZodType<PipelineRecordSummary> = z
  .object({
    targetId: z.string().uuid(),
    gen: z.number().int().min(1),
    plan: z.union([
      z
        .object({
          kind: z.literal("full"),
          cause: z.string(),
          reused: z.number().int().positive().optional(),
          storedKb: storedKbSchema.optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal("incremental"),
          rendered: z.number().int().nonnegative(),
          sampled: z.number().int().nonnegative(),
          kept: z.number().int().nonnegative(),
          removed: z.number().int().nonnegative(),
          reasons: z.record(z.string(), z.number()),
          reused: z.number().int().positive().optional(),
          storedKb: storedKbSchema.optional(),
        })
        .strict(),
    ]),
    baseRunId: z.string().uuid().nullable(),
    siteKey: z.object({ key: z.string(), parts: z.record(z.string(), z.string()) }).strict(),
    facts: z
      .object({
        keyFacts: z.record(z.string(), z.string()),
        siteFiles: z.record(z.string(), z.string()),
        segments: z
          .object({
            faces: segmentRunsSchema,
            entries: segmentRunsSchema.optional(),
            summary: z.string().uuid().optional(),
            record: segmentRunsSchema.optional(),
          })
          .strict()
          .optional(),
        groupPages: z
          .record(z.string().regex(/^[0-9a-f]{64}$/), z.number().int().positive())
          .optional(),
      })
      .strict(),
    throughSeq: z.string().regex(/^\d+$/).nullable(),
    same: z.number().int().nonnegative(),
    retire: z.array(z.string().max(300)),
    retireRuns: z.array(z.string().uuid()),
    contentReset: z.boolean(),
    retireGroups: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
    touched: z.array(z.string().uuid()).max(TOUCHED_PAGES_MAX).nullable(),
  })
  .strict();

/** What the store holds that no row names once `record` is committed: keys, and prefixes with a trailing slash. */
function purgeOf(record: PipelineRecordSummary): string[] {
  return [...record.retire, ...record.retireRuns.map((run) => `${pipelineKeys.keptPrefix(run)}/`)];
}

/**
 * Commit the generation run `runId` wrote as the record of its target.
 * Runs in the transaction that marks the Stage succeeded.
 */
export async function commitPipelineRecord(
  tx: TransactionRunner,
  runId: string,
  record: PipelineRecordSummary,
  feed: BuildSearchFeed,
): Promise<void> {
  await commitRecord(tx, {
    targetId: record.targetId,
    runId,
    gen: record.gen,
    siteKey: record.siteKey,
    facts: record.facts,
    contentCode: CONTENT_READ_CODE,
    purge: purgeOf(record),
  });
  // The key groups no row of this generation names go with the commit:
  // this transaction also releases the staging publication, so the next
  // Stage plans with them gone and stores any it needs again. Collected
  // after the release, a group the next Stage had planned with (taken
  // from the record, not stored anew) would go from under its rows
  // (Codex review of #2055).
  await collectGroups(tx, record.targetId, record.retireGroups);
  // What the Stage changes against live, for the Publish live that ships it.
  await recordPipelineChanges(tx, {
    runId,
    targetId: record.targetId,
    gen: record.gen,
    feed,
    touched: record.touched,
  });
  // The run keeps how it was planned (why every page, or how many), with
  // the pages it rendered to the files the record already held.
  await tx.execute(sql`
    UPDATE deploy_runs
    SET build_plan = ${JSON.stringify({ ...record.plan, same: record.same })}::text::jsonb
    WHERE id = ${runId}::uuid
  `);
  if (record.throughSeq !== null) await clearPlannedKeys(tx, record.targetId, record.throughSeq);
  // From here on the run's answers are the target's (consumer-hosts.ts).
  installConsumerHosts();
  for (const host of consumerHosts()) {
    await host.committed?.(tx, { targetId: record.targetId, runId, gen: record.gen });
  }
}

/** Test seam: awaited as a collection begins (null: nothing). */
let beforeCollection: ((runId: string) => Promise<void>) | null = null;

/**
 * Test seam — hold every collection at its start: the next Stage can run
 * in between, as it can in production once the commit has released the
 * staging publication.
 */
export function setBeforeCollectionForTests(hook: ((runId: string) => Promise<void>) | null): void {
  beforeCollection = hook;
}

/**
 * Collect what the committed generation superseded: the closed rows, by
 * the run's chunk log, and the kept objects nothing names any more. It
 * runs after the staging publication is released, beside the next Stage:
 * nothing it removes is anything a Stage reads (the key groups went with
 * the commit, `commitPipelineRecord`).
 */
export async function collectPipelineRecord(
  deps: {
    readonly inTx: <T>(holder: string, fn: (tx: TransactionRunner) => Promise<T>) => Promise<T>;
    readonly store: PipelineStore;
  },
  runId: string,
  record: PipelineRecordSummary,
): Promise<void> {
  await beforeCollection?.(runId);
  while (
    await deps.inTx("stage_pipeline.collect", (tx) =>
      collectSuperseded(tx, record.targetId, runId, record.gen),
    )
  ) {
    // A few chunks of the log per transaction.
  }
  // The store's part: the commit put these on the target's purge list, so
  // a deletion that is cut short here is finished by the next Stage.
  const purge = purgeOf(record);
  await purgeStore(deps.store, purge);
  await deps.inTx("stage_pipeline.collect", (tx) => purged(tx, record.targetId, purge));
}

/**
 * `stage_pipeline.rebuild` — the rebuild-from-source of the pipeline's
 * record (CLAUDE.md §2): it empties what the committed Stage was built
 * under, so the next Stage builds every page and writes the whole record
 * anew, in a new generation ("Build everything again" does the same for
 * one Stage; maintained == rebuilt is `pipeline-stage.integration.test.ts`).
 *
 * A Stage writes the record while it holds the staging publication lease,
 * so the rebuild locks the lease's row for its transaction: a Stage that
 * starts meanwhile waits for it, and while a Stage holds the lease the
 * rebuild is refused (as `stage_build.rebuild_read_keys`).
 */
export const rebuildPipelineRecordOp = defineOperation({
  name: "stage_pipeline.rebuild",
  // Why human-only: maintenance of the Stage's derived state; nobody decides it.
  actorScope: ["system"],
  // Why site-wide: a rebuild of derived state; the next Stage reads every page by purpose.
  readScope: "site",
  database: "cms_admin",
  input: z.object({ targetId: z.string().uuid() }).strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    const lock = await lockLeaseRow(tx, "staging-publication", { skipLocked: false });
    if (!lock.locked) {
      return err({
        kind: "HandlerError",
        operation: "stage_pipeline.rebuild",
        message: `A Stage holds the staging publication${lock.heldBy ? ` (run ${lock.heldBy.runId})` : ""} and writes the record itself. Run the rebuild again once it has ended.`,
        refusal: true,
      });
    }
    await dropRecord(tx, input.targetId);
    installConsumerHosts();
    for (const host of consumerHosts()) await host.dropped?.(tx, { targetId: input.targetId });
    return ok({});
  },
});
