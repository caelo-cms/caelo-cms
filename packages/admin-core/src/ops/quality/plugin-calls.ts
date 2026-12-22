// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1839 — the plugin calls of a running quality audit (migration
 * 0965): which admin process runs each one, and its answer once it has one.
 *
 *   quality_audits.claim_plugin_call   take a call to run it, or hear its
 *                                      recorded answer, or that another
 *                                      process runs it, or that the audit ended
 *   quality_audits.renew_plugin_call   keep a running call's claim while it runs
 *   quality_audits.finish_plugin_call  record its answer, or drop the claim of
 *                                      a call that failed (asked again, it runs again)
 *   quality_audits.recorded_plugin_call  the recorded answer of a call, for a
 *                                      later attempt that asks before it sends
 *                                      the call's arguments
 *
 * Why: a plugin operation cannot be cancelled, so a call the audit's job
 * stopped waiting for keeps running in the admin. Without a record the
 * job's next attempt started the same work again next to it, and on a busy
 * db-f1-micro every attempt was slower than the one before (searchVIU,
 * 2026-12-01). The admin side (quality/plugin-call-ledger.ts) runs each
 * call of an audit at most once at a time and hands its answer to every
 * later report of the same call.
 *
 * The rows live exactly as long as the audit runs: record_result and the
 * supersede in lifecycle.ts delete them (`deletePluginCallsOf`), and the
 * audit run's delete cascades. A claim takes the run row FOR SHARE, so no
 * claim lands after the op that ends the run deleted the rows.
 *
 * System-only and unaudited: the audit's job reports through the admin's
 * report endpoint, and a row per plugin call would add audit rows that say
 * nothing the audit run does not (like job_pieces).
 */

import { defineOperation, uuidArray } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { jsonbParam } from "../../sql-helpers.js";

type Tx = Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2];

const callRef = {
  auditRunId: z.string().uuid(),
  pluginSlug: z.string().regex(/^[a-z][a-z0-9-]{0,119}$/),
  /** `<label>#<sha-256 of the arguments>` (quality/plugin-call-ledger.ts). */
  callKey: z.string().min(1).max(200),
  /** The admin process asking (a per-process id). */
  runner: z.string().min(1).max(200),
};

/** The longest claim one renewal grants. */
const MAX_LEASE_SECONDS = 600;

/** Delete the plugin calls of `auditRunIds`: their audits ended. */
export async function deletePluginCallsOf(tx: Tx, auditRunIds: readonly string[]): Promise<void> {
  if (auditRunIds.length === 0) return;
  await tx.execute(sql`
    DELETE FROM quality_audit_plugin_calls WHERE audit_run_id = ANY(${uuidArray([...auditRunIds])})
  `);
}

export const claimPluginCallOp = defineOperation({
  name: "quality_audits.claim_plugin_call",
  readScope: "request",
  // Why human-only: job-internal — the admin's answer to the audit's
  // `plugin-findings` reports (quality/audit-job-kind.ts, #1839).
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({ ...callRef, leaseSeconds: z.number().int().min(5).max(MAX_LEASE_SECONDS) })
    .strict(),
  output: z.discriminatedUnion("state", [
    /** This process runs the call now (it was new, or its last claim ran out). */
    z.object({ state: z.literal("claimed") }),
    /** The call ran already: its answer. */
    z.object({ state: z.literal("answered"), answer: z.unknown() }),
    /** Another process runs it; its claim holds for `leaseSeconds` more. */
    z.object({ state: z.literal("running"), leaseSeconds: z.number().int().nonnegative() }),
    /** The audit is not running (it ended, was superseded or deleted). */
    z.object({ state: z.literal("ended"), status: z.string().nullable() }),
  ]),
  handler: async (_ctx, input, tx) => {
    // FOR SHARE: the op that ends the run (record_result, the supersede)
    // updates this row first, so it waits for this claim, and this claim
    // never lands after it deleted the run's calls.
    const run = (await tx.execute(sql`
      SELECT status FROM quality_audit_runs WHERE id = ${input.auditRunId}::uuid FOR SHARE
    `)) as unknown as { status: string }[];
    const status = run[0]?.status ?? null;
    if (status !== "running") return ok({ state: "ended" as const, status });
    // New, or a claim that ran out (its process died), or this process's
    // own claim it no longer runs (a finish that could not be recorded).
    const claimed = (await tx.execute(sql`
      INSERT INTO quality_audit_plugin_calls
        (audit_run_id, plugin_slug, call_key, state, runner, lease_until)
      VALUES (${input.auditRunId}::uuid, ${input.pluginSlug}, ${input.callKey}, 'running',
              ${input.runner}, now() + make_interval(secs => ${input.leaseSeconds}))
      ON CONFLICT (audit_run_id, plugin_slug, call_key) DO UPDATE
         SET runner = EXCLUDED.runner, lease_until = EXCLUDED.lease_until, started_at = now()
       WHERE quality_audit_plugin_calls.state = 'running'
         AND (quality_audit_plugin_calls.lease_until <= now()
              OR quality_audit_plugin_calls.runner = EXCLUDED.runner)
      RETURNING 1 AS claimed
    `)) as unknown as { claimed: number }[];
    if (claimed.length > 0) return ok({ state: "claimed" as const });
    const rows = (await tx.execute(sql`
      SELECT state, answer,
             GREATEST(0, CEIL(EXTRACT(EPOCH FROM lease_until - now())))::int AS lease_left
      FROM quality_audit_plugin_calls
      WHERE audit_run_id = ${input.auditRunId}::uuid AND plugin_slug = ${input.pluginSlug}
        AND call_key = ${input.callKey}
    `)) as unknown as { state: string; answer: unknown; lease_left: number }[];
    const row = rows[0];
    if (!row) {
      // Only a delete between the two statements does this, and only the
      // end of the run deletes: it ended.
      return ok({ state: "ended" as const, status: null });
    }
    return ok(
      row.state === "answered"
        ? { state: "answered" as const, answer: row.answer }
        : { state: "running" as const, leaseSeconds: row.lease_left },
    );
  },
});

export const renewPluginCallOp = defineOperation({
  name: "quality_audits.renew_plugin_call",
  readScope: "request",
  // Why human-only: job-internal (see claim_plugin_call).
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({ ...callRef, leaseSeconds: z.number().int().min(5).max(MAX_LEASE_SECONDS) })
    .strict(),
  output: z.object({ renewed: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      UPDATE quality_audit_plugin_calls
         SET lease_until = now() + make_interval(secs => ${input.leaseSeconds})
       WHERE audit_run_id = ${input.auditRunId}::uuid AND plugin_slug = ${input.pluginSlug}
         AND call_key = ${input.callKey} AND state = 'running' AND runner = ${input.runner}
      RETURNING 1 AS renewed
    `)) as unknown as { renewed: number }[];
    return ok({ renewed: rows.length > 0 });
  },
});

export const finishPluginCallOp = defineOperation({
  name: "quality_audits.finish_plugin_call",
  readScope: "request",
  // Why human-only: job-internal (see claim_plugin_call).
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      ...callRef,
      /** The plugin's validated answer; null when the call failed (its claim is dropped). */
      answer: z.unknown().nullable(),
    })
    .strict(),
  output: z.object({
    recorded: z.boolean(),
    /**
     * #1843 — the audit's status when it is no longer running (a newer
     * Stage superseded it while the plugin ran, or it ended): the answer
     * serves nobody, and the job stops instead of running the rest.
     */
    endedAs: z.string().nullable(),
  }),
  handler: async (_ctx, input, tx) => {
    const where = sql`audit_run_id = ${input.auditRunId}::uuid AND plugin_slug = ${input.pluginSlug}
         AND call_key = ${input.callKey} AND state = 'running' AND runner = ${input.runner}`;
    // Matches nothing when the audit ended meanwhile (its calls are
    // deleted) or another process took over a claim that ran out.
    const rows =
      input.answer === null
        ? ((await tx.execute(sql`
            DELETE FROM quality_audit_plugin_calls WHERE ${where} RETURNING 1 AS done
          `)) as unknown as { done: number }[])
        : ((await tx.execute(sql`
            UPDATE quality_audit_plugin_calls
               SET state = 'answered', answer = ${jsonbParam(input.answer)}, answered_at = now()
             WHERE ${where}
            RETURNING 1 AS done
          `)) as unknown as { done: number }[]);
    const audit = (await tx.execute(sql`
      SELECT status FROM quality_audit_runs WHERE id = ${input.auditRunId}::uuid
    `)) as unknown as { status: string }[];
    const status = audit[0]?.status ?? "gone";
    return ok({
      recorded: rows.length > 0 && input.answer !== null,
      endedAs: status === "running" ? null : status,
    });
  },
});

export const recordedPluginCallOp = defineOperation({
  name: "quality_audits.recorded_plugin_call",
  readScope: "request",
  // Why human-only: job-internal (see claim_plugin_call).
  actorScope: ["system"],
  database: "cms_admin",
  input: z
    .object({
      auditRunId: callRef.auditRunId,
      pluginSlug: callRef.pluginSlug,
      callKey: callRef.callKey,
    })
    .strict(),
  output: z.discriminatedUnion("state", [
    /** The call's recorded answer. */
    z.object({ state: z.literal("answered"), answer: z.unknown() }),
    /** A process runs it now; its claim holds for `leaseSeconds` more: ask again. */
    z.object({ state: z.literal("running"), leaseSeconds: z.number().int().nonnegative() }),
    /** Not asked yet, or it failed: send the call. */
    z.object({ state: z.literal("unknown") }),
    /** The audit is not running. */
    z.object({ state: z.literal("ended"), status: z.string().nullable() }),
  ]),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT r.status, c.state, c.answer,
             GREATEST(0, CEIL(EXTRACT(EPOCH FROM c.lease_until - now())))::int AS lease_left
      FROM quality_audit_runs r
      LEFT JOIN quality_audit_plugin_calls c
        ON c.audit_run_id = r.id AND c.plugin_slug = ${input.pluginSlug}
           AND c.call_key = ${input.callKey}
      WHERE r.id = ${input.auditRunId}::uuid
    `)) as unknown as {
      status: string;
      state: string | null;
      answer: unknown;
      lease_left: number | null;
    }[];
    const row = rows[0];
    if (row?.status !== "running") {
      return ok({ state: "ended" as const, status: row?.status ?? null });
    }
    if (row.state === "answered") return ok({ state: "answered" as const, answer: row.answer });
    // A claim whose lease ran out runs nowhere any more: the call is sent again.
    if (row.state === "running" && (row.lease_left ?? 0) > 0) {
      return ok({ state: "running" as const, leaseSeconds: row.lease_left ?? 0 });
    }
    return ok({ state: "unknown" as const });
  },
});
