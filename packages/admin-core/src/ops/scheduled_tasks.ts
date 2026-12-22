// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1140 — the scheduler tick's due-table ops (migration 0550).
 *
 *   scheduled_tasks.due      which tasks can be due within the next seconds
 *   scheduled_tasks.claim    lease one task when it is due and unleased
 *   scheduled_tasks.finish   record how the run went and when it is due next
 *
 * The tick (scheduler/tick.ts) first asks which tasks can be due soon, one
 * statement for the whole list, and skips the others without a transaction
 * each. That answer only ever leaves out what cannot be due yet; the claim
 * alone decides what runs. The tick claims each task right before it runs
 * it, so a task it never reaches (the tick's time budget ran out) stays due
 * for the next tick instead of sitting leased. Concurrent ticks on several admin
 * instances serialise on the row: the claim's UPDATE requires the task to be
 * due and its lease free, so all but one find nothing to claim.
 *
 * Every row write here is system-only and unaudited per call: a tick every
 * few minutes would write thousands of audit rows a month that say nothing a
 * row of this table does not. What a task itself changes goes through its
 * own audited ops.
 */

import { defineOperation, textArray } from "@caelo-cms/query-api";
import { err, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";

/**
 * The shape of a due-table key: `core:<task>`, `plugin:<slug>/<worker>` or
 * `plugin-batch:<slug>/<operation>` (migration 1020, which replaced 0550's
 * CHECK so scheduled plugin batches get a row). The CHECK refuses
 * `[:cntrl:]` in a worker or operation name, and what that class holds
 * beyond ASCII depends on the database's locale (C1 controls and the line
 * and paragraph separators under glibc, format characters too under ICU). This refuses every
 * character any of them does (the Unicode categories Cc, Cf, Zl, Zp), so a
 * key that passes here is one the table takes; {@link SCHEDULED_TASK_KEY_SQL}
 * is the table's own rule, for the statement that has to agree with it.
 */
export const SCHEDULED_TASK_KEY =
  /^(core:[a-z0-9_-]{1,80}|plugin(?:-batch)?:[a-z][a-z0-9-]{0,119}\/[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}/]{1,120})$/u;

/** Migration 1020's CHECK on `scheduled_tasks.task_key`, letter for letter. */
export const SCHEDULED_TASK_KEY_SQL =
  "^(core:[a-z0-9_-]{1,80}|plugin(-batch)?:[a-z][a-z0-9-]{0,119}/[^[:cntrl:]/]{1,120})$";

/**
 * The most task keys one `scheduled_tasks.due` call takes. The tick asks
 * in batches of this many (scheduler/tick.ts), so the number of plugin
 * workers, which no manifest limit bounds, never fails a tick.
 */
export const DUE_READ_MAX_KEYS = 2000;

const taskKey = z.string().regex(SCHEDULED_TASK_KEY);
const holder = z.string().min(1).max(200);

export const scheduledTasksClaimOp = defineOperation({
  name: "scheduled_tasks.claim",
  readScope: "request",
  // Why system-only: only the scheduler tick (an authenticated internal
  // request, never a person or the AI) decides what runs when.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      taskKey,
      /** Which tick claims it (instance + tick id), for the lease. */
      holder,
      /** How long the lease holds before another tick may take the task over. */
      leaseSeconds: z.number().int().min(10).max(3600),
    })
    .strict(),
  output: z.object({ claimed: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    // A task the table has never seen is due at once.
    await tx.execute(sql`
      INSERT INTO scheduled_tasks (task_key) VALUES (${input.taskKey})
      ON CONFLICT (task_key) DO NOTHING
    `);
    const rows = (await tx.execute(sql`
      UPDATE scheduled_tasks
         SET lease_holder = ${input.holder},
             lease_until = now() + make_interval(secs => ${input.leaseSeconds}),
             last_started_at = now()
       WHERE task_key = ${input.taskKey}
         AND next_due_at <= now()
         AND (lease_until IS NULL OR lease_until <= now())
       RETURNING task_key
    `)) as unknown as { task_key: string }[];
    return ok({ claimed: rows.length > 0 });
  },
});

/**
 * Which of a tick's tasks can be due within `withinSeconds` from now: one
 * statement for the whole task list, so a tick asks once instead of
 * opening a transaction per task (24 core tasks plus every plugin worker,
 * on every tick of every install: 220 of an idle tick's 346 statements,
 * #1853).
 *
 * The answer is a filter, not a decision. It leaves out only a task that
 * cannot be claimed before `withinSeconds` have passed: due later than
 * that, or leased beyond it. The tick asks again once that time has
 * passed, and still claims each listed task with `scheduled_tasks.claim`
 * when it reaches it, which alone decides who runs it. A task that turns
 * due while a slow task ahead of it runs is therefore claimed in the same
 * tick, as before this read existed.
 *
 * A key the table's rule refuses is reported in `refused` and never
 * written, so one such key cannot stop the others: the tick reports it as
 * a failed run. The database judges with the table's own rule
 * ({@link SCHEDULED_TASK_KEY_SQL}), whatever its locale makes of it.
 */
export const scheduledTasksDueOp = defineOperation({
  name: "scheduled_tasks.due",
  readScope: "request",
  // Why system-only: see scheduled_tasks.claim.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      taskKeys: z.array(z.string().min(1).max(400)).min(1).max(DUE_READ_MAX_KEYS),
      withinSeconds: z.number().int().min(0).max(3600),
    })
    .strict(),
  output: z.object({ due: z.array(z.string()), refused: z.array(z.string()) }),
  handler: async (_ctx, input, tx) => {
    const keys = textArray(input.taskKeys);
    // A task the table has never seen is due at once: its row is written
    // here and reported, like the rows that can be due (the SELECT does
    // not see the rows its own statement inserts).
    const rows = (await tx.execute(sql`
      WITH given AS (
        SELECT k, k ~ ${SCHEDULED_TASK_KEY_SQL} AS valid FROM unnest(${keys}) AS k
      ),
      seen AS (
        INSERT INTO scheduled_tasks (task_key)
        SELECT k FROM given WHERE valid
        ON CONFLICT (task_key) DO NOTHING
        RETURNING task_key
      )
      SELECT task_key, false AS refused FROM seen
      UNION
      SELECT t.task_key, false FROM scheduled_tasks t
       WHERE t.task_key = ANY(${keys})
         AND t.next_due_at <= now() + make_interval(secs => ${input.withinSeconds})
         AND (t.lease_until IS NULL
              OR t.lease_until <= now() + make_interval(secs => ${input.withinSeconds}))
      UNION
      SELECT k, true FROM given WHERE NOT valid
    `)) as unknown as { task_key: string; refused: boolean }[];
    return ok({
      due: rows.filter((r) => !r.refused).map((r) => r.task_key),
      refused: rows.filter((r) => r.refused).map((r) => r.task_key),
    });
  },
});

export const scheduledTasksFinishOp = defineOperation({
  name: "scheduled_tasks.finish",
  readScope: "request",
  // Why system-only: see scheduled_tasks.claim.
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      taskKey,
      holder,
      outcome: z.enum(["ok", "failed"]),
      error: z.string().max(2000).nullable(),
      durationMs: z.number().int().min(0),
      /**
       * When the task is due next: `afterSeconds` counts from the start of
       * this run (an interval task), `at` is an absolute time (a cron
       * worker's next occurrence). Exactly one is set.
       */
      afterSeconds: z
        .number()
        .int()
        .min(0)
        .max(31 * 86_400)
        .nullable(),
      at: z.string().datetime().nullable(),
    })
    .strict()
    .refine((v) => (v.afterSeconds === null) !== (v.at === null), {
      message: "set exactly one of afterSeconds and at",
    }),
  output: z.object({ recorded: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    const next =
      input.at !== null
        ? sql`${input.at}::timestamptz`
        : sql`last_started_at + make_interval(secs => ${input.afterSeconds})`;
    const rows = (await tx.execute(sql`
      UPDATE scheduled_tasks
         SET next_due_at = ${next},
             lease_holder = NULL,
             lease_until = NULL,
             last_finished_at = now(),
             last_outcome = ${input.outcome},
             last_error = ${input.error},
             last_duration_ms = ${input.durationMs}
       WHERE task_key = ${input.taskKey}
         AND lease_holder = ${input.holder}
       RETURNING task_key
    `)) as unknown as { task_key: string }[];
    if (rows.length === 0) {
      // Another tick took the task over after this one's lease expired: its
      // record wins, and this run's result is only in the logs.
      return err({
        kind: "HandlerError" as const,
        operation: "scheduled_tasks.finish",
        message: `${input.taskKey} is no longer leased by ${input.holder}: the run outlived its lease and another tick took the task over. Raise the task's lease or make the task shorter.`,
      });
    }
    return ok({ recorded: true });
  },
});
