// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the shard launcher of a Google Cloud
 * install (`gcp`, `gcp-firebase`): ONE execution of the render job
 * (`caelo-<env>-render`, provisioning render-job-setup.ts) with one task
 * per shard. Cloud Run gives each task its shard number
 * (`CLOUD_RUN_TASK_INDEX`); the manifest's URL is the execution's only
 * override.
 *
 * The launcher waits for the execution inside the request that carries the
 * build: it asks Cloud Run for the execution's state, never the other way
 * round. A task has no way to call the admin, and the coordinator reads the
 * results from the run's store by itself, so there is no chunk event here.
 *
 * How many shards (`shardsFor`):
 *
 *   - 0 below {@link RENDER_JOB_FROM_PAGES} pages: the admin's own child
 *     renders them sooner than a job starts;
 *   - otherwise up to {@link MAX_RENDER_SHARDS}, as many as the install's
 *     CPU budget holds beside the build's carrier (the project's Cloud Run
 *     CPU quota minus the services' share, job-capacity/budget.ts). A new
 *     project's 20 vCPU leave the jobs 14: five shards and the carrier
 *     take 6;
 *   - 0 when the budget holds fewer than {@link MIN_RENDER_SHARDS}: two
 *     tasks are not worth a job's start.
 *
 * The tasks are booked in the capacity ledger before they start (#1776):
 * class `immediate`, so they always start, and an index build's helpers
 * make room after their piece when the budget is over. The booking has a
 * short lease that the wait renews, so tasks whose admin died give their
 * vCPU back within minutes.
 *
 * Trust boundary: the admin may run this one job with overrides, cancel
 * and read its executions. A compromised admin could make the tasks read
 * another manifest, but the job's account reaches only the pipeline bucket,
 * which the admin's own account reaches anyway.
 */

import { CHUNK_PAGES } from "@caelo-cms/static-generator";
import { z } from "zod";
import type { CapacityReading } from "../../job-capacity/budget.js";
import type { RenderBooking } from "../../job-capacity/ledger.js";
import { RENDER_TASK_VCPU } from "../../job-capacity/plan.js";
import {
  defaultGoogleDeps,
  type GoogleDeps,
  googleCall,
} from "../../security/operator-access/google-iam.js";
import { SHARD_FAILURE_NOTES_ENV_VAR } from "./gcp/render-task.js";
import type { ShardEnd, ShardLauncher, ShardRun } from "./launcher.js";

/** The admin env var naming the render job (`projects/<p>/locations/<r>/jobs/<j>`). */
export const RENDER_JOB_ENV_VAR = "CAELO_RENDER_JOB";

/** The env var a task reads its run's manifest URL from (static-generator shard-cli.ts). */
export const SHARD_MANIFEST_ENV_VAR = "CAELO_SHARD_MANIFEST";

/**
 * Pages from which a Stage renders in the job. Below it the admin's child
 * renders them: the design's threshold (a job's start is taken as about 30
 * seconds, a page as 6 to 13 ms of CPU). Both are estimates until a real
 * install has run the job; the first measured start decides this number.
 */
export const RENDER_JOB_FROM_PAGES = 1500;

/** Fewer shards than this are not worth a job's start. */
export const MIN_RENDER_SHARDS = 3;

/**
 * More shards than this buy nothing by the design's estimate: at five, the
 * shards' CPU matches the time the admin needs to read a site's content
 * from the database.
 */
export const MAX_RENDER_SHARDS = 5;

/** vCPU of the build carrier, which holds the build's request while the shards render. */
export const BUILD_CARRIER_VCPU = 1;

/** How often the wait asks Cloud Run for the execution's state. */
const POLL_MS = 1000;

/** The booking's lease, and how often the wait renews it. */
const LEASE_SECONDS = 180;
const RENEW_EVERY_MS = 60_000;

/** How long the wait gives a cancelled execution to end. */
const CANCEL_WAIT_MS = 30_000;

/** After this long without an answer about the execution the wait gives up. */
const UNREADABLE_FOR_MS = 120_000;

const JOB_NAME = /^projects\/[^/]+\/locations\/[^/]+\/jobs\/[^/]+$/;

/**
 * How many render tasks a Stage of `pages` pages gets at a CPU budget.
 * Pure; exported for tests.
 *
 * @param budgetVcpu - the vCPU the install's jobs may use; null for no limit.
 */
export function renderShardsFor(pages: number, budgetVcpu: number | null): number {
  if (pages < RENDER_JOB_FROM_PAGES) return 0;
  const byBudget =
    budgetVcpu === null
      ? MAX_RENDER_SHARDS
      : Math.floor((budgetVcpu - BUILD_CARRIER_VCPU) / RENDER_TASK_VCPU);
  const shards = Math.min(MAX_RENDER_SHARDS, Math.ceil(pages / CHUNK_PAGES), byBudget);
  return shards < MIN_RENDER_SHARDS ? 0 : shards;
}

const executionSchema = z.object({
  taskCount: z.number().int().optional(),
  succeededCount: z.number().int().optional(),
  failedCount: z.number().int().optional(),
  cancelledCount: z.number().int().optional(),
  completionTime: z.string().optional(),
});
type Execution = z.infer<typeof executionSchema>;

// Cloud Run's JSON leaves out a field at its default: task 0 has no
// `index`, and a task that exited with 0 has no `exitCode`.
const taskSchema = z.object({
  name: z.string(),
  index: z.number().int().optional(),
  completionTime: z.string().optional(),
  logUri: z.string().optional(),
  conditions: z
    .array(z.object({ type: z.string().optional(), state: z.string().optional() }))
    .optional(),
  lastAttemptResult: z
    .object({
      status: z.object({ code: z.number().optional(), message: z.string().optional() }).optional(),
      exitCode: z.number().int().optional(),
      termSignal: z.number().int().optional(),
    })
    .optional(),
});
/** One task of an execution, as Cloud Run reports it. */
export type RenderTask = z.infer<typeof taskSchema>;

/**
 * Whether a task finished its shard: Cloud Run's `Completed` condition
 * when the task carries one, else an ended task whose last attempt exited
 * with 0. Pure; exported for tests.
 */
export function taskSucceeded(task: RenderTask): boolean {
  const completed = task.conditions?.find((c) => c.type === "Completed")?.state;
  if (completed === "CONDITION_SUCCEEDED") return true;
  if (completed === "CONDITION_FAILED") return false;
  const last = task.lastAttemptResult;
  return (
    task.completionTime !== undefined &&
    (last?.exitCode ?? 0) === 0 &&
    (last?.status?.code ?? 0) === 0 &&
    last?.termSignal === undefined
  );
}

const tasksPageSchema = z.object({
  tasks: z.array(taskSchema).default([]),
  nextPageToken: z.string().optional(),
});

/** Whether an execution has ended. Pure; exported for tests. */
export function executionEnded(e: Execution): boolean {
  if (e.completionTime !== undefined) return true;
  const done = (e.succeededCount ?? 0) + (e.failedCount ?? 0) + (e.cancelledCount ?? 0);
  return e.taskCount !== undefined && e.taskCount > 0 && done >= e.taskCount;
}

const tail = (name: string): string => name.split("/").pop() ?? name;

/** What a shard's exit code means, and what to do (docs/dev/stage-pipeline.md, section 9). */
function whyFailed(task: RenderTask): string {
  const exit = task.lastAttemptResult?.exitCode;
  const status = task.lastAttemptResult?.status?.message?.trim();
  if (exit === 1) {
    return "exit 1: a chunk failed, and its result in the run names the cause. Stage again once that is fixed";
  }
  if (exit === 2) {
    return "exit 2: it could not start (its manifest, a bundle segment that does not match, or a refused read or write in the pipeline bucket). The task's log has the message; if it names a refused read or write, run `cms-provision upgrade`, which sets the bucket's grants";
  }
  const how =
    exit !== undefined
      ? `exit ${exit}`
      : task.lastAttemptResult?.termSignal !== undefined
        ? `signal ${task.lastAttemptResult.termSignal}`
        : "no exit code";
  return `${how}${status ? ` (${status.slice(0, 300)})` : ""}: the task ended without finishing its chunks (out of memory, its timeout, or its instance was lost). Stage again; the task's log says which`;
}

/**
 * Each shard's outcome from an execution's tasks. Pure; exported for tests.
 *
 * @param stopped - the run was stopped and the execution cancelled: a task
 *   that did not finish says so instead of naming a failure.
 */
export function shardEnds(args: {
  readonly job: string;
  readonly execution: string;
  readonly shards: number;
  readonly tasks: readonly RenderTask[];
  readonly stopped: boolean;
}): ShardEnd[] {
  const where = (task: RenderTask | undefined) =>
    `${task ? `task ${tail(task.name)} of ` : ""}execution ${tail(args.execution)} of the Cloud Run job ${tail(args.job)}${task?.logUri ? ` (log: ${task.logUri})` : ""}`;
  return Array.from({ length: args.shards }, (_, shard): ShardEnd => {
    const task = args.tasks.find((t) => (t.index ?? 0) === shard);
    if (task && taskSucceeded(task)) return { shard, ok: true };
    if (args.stopped) {
      return {
        shard,
        ok: false,
        message: `shard ${shard} was stopped with its run (${where(task)})`,
      };
    }
    if (!task) {
      return {
        shard,
        ok: false,
        message: `shard ${shard} has no task in ${where(undefined)}: the execution ended before it started one. Stage again; if it repeats, the project's Cloud Run CPU quota may be used up (Settings → Deployments → Job capacity)`,
      };
    }
    return {
      shard,
      ok: false,
      message: `shard ${shard} failed in ${where(task)}: ${whyFailed(task)}`,
    };
  });
}

/** What the launcher needs beside Cloud Run. */
export interface CloudRunShardLauncherDeps {
  /** The vCPU the install's jobs may use now (the quota minus the services' share). */
  readonly readBudget: () => Promise<CapacityReading>;
  /** Books a run's tasks in the capacity ledger (job-capacity/ledger.ts `bookRender`). */
  readonly book: (runId: string, tasks: number, leaseSeconds: number) => Promise<RenderBooking>;
  readonly google?: GoogleDeps;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly pollMs?: number;
}

const describe = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The launcher for a Cloud Run render job.
 *
 * @param job - the job's full resource name.
 */
export function cloudRunShardLauncher(job: string, deps: CloudRunShardLauncherDeps): ShardLauncher {
  if (!JOB_NAME.test(job)) {
    throw new Error(`${RENDER_JOB_ENV_VAR} is not a Cloud Run job name: ${job}`);
  }
  const google = deps.google ?? defaultGoogleDeps();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? POLL_MS;
  const label = `Cloud Run job ${tail(job)}`;

  /** Every task of an execution. */
  async function tasksOf(execution: string): Promise<RenderTask[]> {
    const tasks: RenderTask[] = [];
    for (let pageToken: string | undefined; ; ) {
      const page = tasksPageSchema.parse(
        await googleCall(
          google,
          `https://run.googleapis.com/v2/${execution}/tasks?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`,
          "GET",
        ),
      );
      tasks.push(...page.tasks);
      if (!page.nextPageToken) return tasks;
      pageToken = page.nextPageToken;
    }
  }

  /** Wait for the execution's end and answer each shard's outcome. Never rejects. */
  async function wait(args: {
    readonly execution: string;
    readonly shards: number;
    readonly signal: AbortSignal;
    readonly booking: RenderBooking;
  }): Promise<ShardEnd[]> {
    const { execution, shards, signal, booking } = args;
    const all = (message: string): ShardEnd[] =>
      Array.from({ length: shards }, (_, shard) => ({ shard, ok: false, message }));
    let stopping: number | null = null;
    let lastRenew = now();
    let unreadableSince: number | null = null;
    let last: Execution | null = null;
    // An abort ends the pause between two looks at once.
    let wake: (() => void) | null = null;
    const onAbort = (): void => wake?.();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        if (signal.aborted && stopping === null) {
          stopping = now();
          // Every task ends: nobody reads what they would still write.
          await googleCall(
            google,
            `https://run.googleapis.com/v2/${execution}:cancel`,
            "POST",
            {},
          ).catch((e: unknown) =>
            console.error(
              `[stage-pipeline] could not cancel ${execution} (its tasks end when they find no input): ${describe(e)}`,
            ),
          );
        }
        try {
          last = executionSchema.parse(
            await googleCall(google, `https://run.googleapis.com/v2/${execution}`, "GET"),
          );
          unreadableSince = null;
        } catch (e) {
          unreadableSince ??= now();
          if (now() - unreadableSince >= UNREADABLE_FOR_MS) {
            return all(
              `the state of execution ${tail(execution)} of the ${label} could not be read for ${Math.round(UNREADABLE_FOR_MS / 1000)} s (${describe(e)}); its tasks may still run. Stage again`,
            );
          }
        }
        if (last !== null && executionEnded(last)) break;
        if (stopping !== null && now() - stopping >= CANCEL_WAIT_MS) break;
        if (now() - lastRenew >= RENEW_EVERY_MS) {
          lastRenew = now();
          await booking
            .renew()
            .catch((e: unknown) =>
              console.error(
                `[stage-pipeline] the render tasks' CPU booking was not renewed: ${describe(e)}`,
              ),
            );
        }
        if (signal.aborted && stopping === null) continue;
        await new Promise<void>((resolve) => {
          wake = resolve;
          void sleep(pollMs).then(resolve);
        });
        wake = null;
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    // Every task succeeded: nothing to look up.
    if (stopping === null && last !== null && (last.succeededCount ?? 0) >= shards) {
      return Array.from({ length: shards }, (_, shard) => ({ shard, ok: true }));
    }
    try {
      return shardEnds({
        job,
        execution,
        shards,
        tasks: await tasksOf(execution),
        stopped: stopping !== null,
      });
    } catch (e) {
      return all(
        stopping !== null
          ? `the run was stopped (execution ${tail(execution)} of the ${label})`
          : `execution ${tail(execution)} of the ${label} ended with ${last?.failedCount ?? 0} failed and ${last?.cancelledCount ?? 0} cancelled of ${shards} tasks, and the tasks could not be read (${describe(e)}). Stage again`,
      );
    }
  }

  return {
    async shardsFor(pages) {
      if (pages < RENDER_JOB_FROM_PAGES) return 0;
      return renderShardsFor(pages, (await deps.readBudget()).budgetVcpu);
    },

    async start({ runId, manifestUrl, shards, signal, failureNotesUrl }): Promise<ShardRun> {
      if (!Number.isInteger(shards) || shards < 1) {
        throw new Error(`a run has at least one shard, got ${shards}`);
      }
      if (signal.aborted) {
        return {
          startedAt: new Date(now()),
          ended: Promise.resolve(
            Array.from({ length: shards }, (_, shard) => ({
              shard,
              ok: false,
              message: "the run was stopped before its render tasks started",
            })),
          ),
        };
      }
      let booking: RenderBooking;
      try {
        booking = await deps.book(runId, shards, LEASE_SECONDS);
      } catch (e) {
        throw new Error(`could not book CPU for the Stage's render tasks: ${describe(e)}`);
      }
      const release = () =>
        booking
          .release()
          .catch((e: unknown) =>
            console.error(
              `[stage-pipeline] the render tasks' CPU was not given back (its lease does it): ${describe(e)}`,
            ),
          );
      // Taken before Cloud Run is asked: no object a task of this execution
      // creates is older, and the coordinator refuses an output created
      // before it (shard-output.ts).
      const startedAt = new Date(now());
      let execution: string;
      try {
        const op = (await googleCall(google, `https://run.googleapis.com/v2/${job}:run`, "POST", {
          overrides: {
            taskCount: shards,
            containerOverrides: [
              {
                env: [
                  { name: SHARD_MANIFEST_ENV_VAR, value: manifestUrl },
                  ...(failureNotesUrl
                    ? [{ name: SHARD_FAILURE_NOTES_ENV_VAR, value: failureNotesUrl }]
                    : []),
                ],
              },
            ],
          },
        })) as { metadata?: { name?: string } };
        const name = op.metadata?.name;
        if (!name) throw new Error("Cloud Run started the render but returned no execution name");
        execution = name;
      } catch (e) {
        await release();
        throw new Error(
          `could not start the Stage's render tasks (${label}): ${describe(e)} — run \`cms-provision upgrade\` if the job is missing`,
        );
      }
      await booking
        .recordExecution(execution)
        .catch((e: unknown) =>
          console.error(
            `[stage-pipeline] the render tasks' execution was not recorded with its booking: ${describe(e)}`,
          ),
        );
      return { startedAt, ended: wait({ execution, shards, signal, booking }).finally(release) };
    },
  };
}
