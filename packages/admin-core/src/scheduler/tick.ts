// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1140 — one scheduler tick: run every task that is due.
 *
 * The admin only does work inside a request. The scheduler (Cloud Scheduler
 * on Google Cloud, a compose service on self-hosted) calls
 * `POST /api/internal/scheduler/tick` every few minutes, and that request
 * runs {@link runSchedulerTick}, holding the request open until the work is
 * done, so the work runs on the CPU the request is billed for.
 *
 * First one read says which tasks can be due within the next seconds
 * (`scheduled_tasks.due`), so the others cost no transaction each; the
 * tick asks again whenever that many seconds have passed. Then for each
 * listed task, in the order given: claim it in the due-table
 * (`scheduled_tasks.claim`, which succeeds only when it is due and nobody
 * holds it), run it, record the outcome and its next due time
 * (`scheduled_tasks.finish`). Claiming right before running means a task
 * the tick never reaches stays due for the next one, and concurrent ticks
 * on several instances run each task once.
 *
 * Bounds:
 *   - the tick stops claiming once its time budget is spent; the rest wait
 *     for the next tick (the order puts the cheap, frequent tasks first);
 *   - the tick stops waiting for a run after the task's lease. Such a run
 *     keeps its lease until it expires, so no other tick starts it again
 *     meanwhile; its outcome is only in the logs.
 *
 * A task that throws is recorded as failed and retried at its next due
 * time; it never stops the tick. Neither does one task's bookkeeping: a
 * key the due-table's rule refuses, or a claim or finish that fails for
 * one task, is reported as that task's failed run and the others run. A
 * failing due-read does stop the tick: that is the database, and the
 * scheduler's next call retries.
 */

import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SYSTEM_ACTOR_ID } from "../audit.js";
import { DUE_READ_MAX_KEYS, SCHEDULED_TASK_KEY } from "../ops/scheduled_tasks.js";
import {
  NO_OCCURRENCE_RECHECK_SECONDS,
  type ScheduledTask,
  TASK_DUE_SLACK_SECONDS,
} from "./task.js";

/** How long one tick keeps claiming tasks. Below every scheduler's request timeout. */
export const TICK_BUDGET_MS = 4 * 60 * 1000;

/** How long before the caller's next tick this one ends ({@link tickBudgetFor}). */
export const NEXT_TICK_SLACK_MS = 10 * 1000;

/**
 * #1998 — the budget of a tick whose caller waits for it before the next
 * one: it ends {@link NEXT_TICK_SLACK_MS} before that one is due, so a task
 * that works until the tick's end (the draft feed's passes) does not push
 * the next tick, and a per-minute plugin worker keeps its cadence. Cloud
 * Scheduler starts a tick every interval whatever the last one does, and
 * gives no `nextTickInMs`: then {@link TICK_BUDGET_MS}.
 *
 * @example tickBudgetFor(60_000) // → 50_000 (the self-hosted clock at 1 minute)
 */
export function tickBudgetFor(nextTickInMs: number | undefined): number {
  if (nextTickInMs === undefined) return TICK_BUDGET_MS;
  return Math.max(0, Math.min(TICK_BUDGET_MS, nextTickInMs - NEXT_TICK_SLACK_MS));
}

/**
 * How far ahead the due-read looks. A task it leaves out cannot be claimed
 * for this long, so the tick skips it without asking; once this long has
 * passed since the read, the tick reads again. Short, so a tick with
 * little to do claims little (a 5-minute task is not looked at four
 * minutes early), and a long tick pays one statement per this many seconds.
 */
export const DUE_LOOKAHEAD_MS = 15 * 1000;

/** What happened to one task in a tick. */
export interface TaskRunReport {
  readonly key: string;
  readonly outcome: "ok" | "failed" | "timed_out";
  readonly durationMs: number;
  /** The task's summary, or why it failed. */
  readonly detail: string | null;
}

/** What one tick did. */
export interface SchedulerTickReport {
  readonly holder: string;
  readonly ran: readonly TaskRunReport[];
  /** Tasks that were not due (or another tick holds them). */
  readonly notDue: number;
  /** Tasks the tick did not reach within its budget; due again next tick. */
  readonly deferred: readonly string[];
}

export interface SchedulerTickDeps {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
  readonly tasks: readonly ScheduledTask[];
  /** Names this tick in the leases (instance + request). */
  readonly holder: string;
  readonly budgetMs?: number;
  /** How far ahead the due-read looks ({@link DUE_LOOKAHEAD_MS}); tests shorten it. */
  readonly dueLookaheadMs?: number;
  /** Task keys per due-read call ({@link DUE_READ_MAX_KEYS}); tests make it small. */
  readonly dueReadBatch?: number;
  /** Milliseconds since the epoch; tests pin it. */
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

let n = 0;
const ctx = (holder: string): ExecutionContext => ({
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: `scheduler-tick-${holder}-${n++}`,
});

async function call<T>(deps: SchedulerTickDeps, op: string, input: unknown): Promise<T> {
  const r = await execute(deps.registry, deps.adapter, ctx(deps.holder), op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

const TIMED_OUT = Symbol("timed out");

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Run `task` but stop waiting after its lease; `tickEnd`: when the tick's budget is spent. */
async function runBounded(
  task: ScheduledTask,
  tickEnd: number,
  now: () => number,
): Promise<string | undefined | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), task.leaseSeconds * 1000);
  });
  try {
    const deadline = Math.min(tickEnd, now() + task.leaseSeconds * 1000);
    return await Promise.race([task.run({ deadline }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** When the task is due next, as `scheduled_tasks.finish` takes it. */
function nextDue(
  task: ScheduledTask,
  finishedAt: number,
): { afterSeconds: number | null; at: string | null } {
  if ("everySeconds" in task.cadence) {
    return {
      afterSeconds: Math.max(0, task.cadence.everySeconds - TASK_DUE_SLACK_SECONDS),
      at: null,
    };
  }
  const next = task.cadence.nextAfter(new Date(finishedAt));
  return {
    afterSeconds: null,
    at: (next ?? new Date(finishedAt + NO_OCCURRENCE_RECHECK_SECONDS * 1000)).toISOString(),
  };
}

/**
 * Run one tick over `deps.tasks`.
 *
 * @throws when a due-table op fails (the database); task failures are
 *   reported, never thrown.
 */
export async function runSchedulerTick(deps: SchedulerTickDeps): Promise<SchedulerTickReport> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.error(line));
  const budget = deps.budgetMs ?? TICK_BUDGET_MS;
  const started = now();
  const ran: TaskRunReport[] = [];
  const deferred: string[] = [];
  let notDue = 0;

  // One read says which tasks can be due within the lookahead; the others
  // are skipped without a transaction each (#1853). The read is a filter
  // only: it is repeated once the lookahead has passed, so a task that
  // turns due while a slow task ahead of it runs is still claimed in this
  // tick, and the claim below alone decides what runs.
  const lookahead = deps.dueLookaheadMs ?? DUE_LOOKAHEAD_MS;
  let candidates = new Set<string>();
  let readAt = Number.NEGATIVE_INFINITY;
  const reported = new Set<string>();
  /** One task's failure that is not its run: reported once, and the tick goes on. */
  const failTask = (key: string, detail: string, durationMs = 0): void => {
    ran.push({ key, outcome: "failed", durationMs, detail });
    log(`[scheduler] ${key} failed: ${detail}`);
  };
  const refusedDetail =
    "the due-table refuses this key (a control or invisible character in the worker's name): it never runs until the name is changed";
  // A key the code's rule refuses is never asked for. The claim and the
  // finish take only keys that rule accepts, while the database's rule,
  // which the due-read judges by, may let through what the code's refuses
  // (a zero-width space under a glibc locale): such a task would be listed
  // as due and then refused at its claim.
  for (const task of deps.tasks) {
    if (SCHEDULED_TASK_KEY.test(task.key) || reported.has(task.key)) continue;
    reported.add(task.key);
    failTask(task.key, refusedDetail);
  }
  const askable = deps.tasks.filter((t) => !reported.has(t.key)).map((t) => t.key);
  const batch = Math.min(deps.dueReadBatch ?? DUE_READ_MAX_KEYS, DUE_READ_MAX_KEYS);
  const readDue = async (): Promise<void> => {
    // Stamped before the read: the database's answer is never older than this.
    const asked = now();
    const due: string[] = [];
    const refused: string[] = [];
    // One call for every install's task list; more plugin workers than one
    // call takes are asked for in further calls, never refused.
    for (let i = 0; i < askable.length; i += batch) {
      const answer = await call<{ due: string[]; refused: string[] }>(deps, "scheduled_tasks.due", {
        taskKeys: askable.slice(i, i + batch),
        withinSeconds: Math.ceil(lookahead / 1000),
      });
      due.push(...answer.due);
      refused.push(...answer.refused);
    }
    candidates = new Set(due);
    readAt = asked;
    // A key the due-table refuses never runs. That must not stop the
    // others, and it must not pass unnoticed: reported as a failed run, in
    // every tick's answer and log.
    for (const key of refused) {
      if (reported.has(key)) continue;
      reported.add(key);
      failTask(key, refusedDetail);
    }
  };

  for (const task of deps.tasks) {
    if (now() - started >= budget) {
      deferred.push(task.key);
      continue;
    }
    if (now() - readAt >= lookahead && askable.length > 0) await readDue();
    if (reported.has(task.key)) continue;
    if (!candidates.has(task.key)) {
      notDue += 1;
      continue;
    }
    // #1998 — nothing to do here now: not claimed, so it costs nothing.
    if (task.idle?.()) {
      notDue += 1;
      continue;
    }
    let claimed: boolean;
    try {
      ({ claimed } = await call<{ claimed: boolean }>(deps, "scheduled_tasks.claim", {
        taskKey: task.key,
        holder: deps.holder,
        leaseSeconds: task.leaseSeconds,
      }));
    } catch (e) {
      // Not run, and nothing leased: the task is due again next tick.
      failTask(task.key, `its claim failed, so it did not run: ${message(e)}`.slice(0, 2000));
      continue;
    }
    if (!claimed) {
      notDue += 1;
      continue;
    }
    const t0 = now();
    let outcome: TaskRunReport["outcome"];
    let detail: string | null;
    try {
      const result = await runBounded(task, started + budget, now);
      if (result === TIMED_OUT) {
        outcome = "timed_out";
        detail = `still running after its ${task.leaseSeconds} s lease; it keeps the lease until it expires`;
      } else {
        outcome = "ok";
        detail = result ?? null;
      }
    } catch (e) {
      outcome = "failed";
      detail = message(e).slice(0, 2000);
    }
    const durationMs = Math.max(0, now() - t0);
    ran.push({ key: task.key, outcome, durationMs, detail });
    if (outcome === "failed") log(`[scheduler] ${task.key} failed: ${detail}`);
    if (outcome === "timed_out") {
      log(`[scheduler] ${task.key} ${detail}`);
      continue;
    }
    let unrecorded: string | null = null;
    try {
      const finish = await execute(
        deps.registry,
        deps.adapter,
        ctx(deps.holder),
        "scheduled_tasks.finish",
        {
          taskKey: task.key,
          holder: deps.holder,
          outcome,
          error: outcome === "failed" ? detail : null,
          durationMs,
          ...nextDue(task, now()),
        },
      );
      // Lost lease: another tick took over after this run outlived it.
      // Its record stands.
      if (!finish.ok) unrecorded = JSON.stringify(finish.error);
    } catch (e) {
      unrecorded = message(e);
    }
    if (unrecorded !== null) {
      // The run happened, but its outcome and next due time are not on its
      // row: reported as failed, so it does not pass for a recorded run.
      ran.pop();
      const why = `ran (${outcome}), but its outcome was not recorded: ${unrecorded}`;
      failTask(task.key, why.slice(0, 2000), durationMs);
    }
  }
  return { holder: deps.holder, ran, notDue, deferred };
}
