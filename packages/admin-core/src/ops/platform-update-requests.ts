// SPDX-License-Identifier: MPL-2.0

/**
 * Installing a Caelo release from Settings → Updates (epic #696 Phase 2).
 *
 *   platform_updates.request         the Owner asks for the newest release
 *                                    (routed to the upgrader or, for a
 *                                    cloud-setup change, the converge job, #819)
 *   platform_updates.cancel          …and withdraws it before the job ran
 *   platform_updates.continue        …or continues an update whose run died
 *                                    (#819, #1029; the job adopts the request)
 *   platform_updates.record_trigger  the admin notes whether it could start
 *                                    the upgrader job
 *   platform_updates.supersede_stale at admin boot: closes requests that
 *                                    asked the Owner to act but no longer
 *                                    apply (#817)
 *   platform_updates.list / .get     history + one run's timeline (AI-readable)
 *
 * The admin never installs anything itself. A request is a row the upgrader
 * job (packages/provisioning/src/upgrader-job.ts, its own service account)
 * or the converge job (converge-job.ts, the install's provisioner; #819)
 * picks up, by the request's `route`; the job decides — from the signed
 * release manifest, not from this row — whether the release may be
 * installed, and narrates its run into `platform_update_events`.
 *
 * The writes are human-only (CLAUDE.md §2: deployment is locked from the
 * AI; #696 maintainer decision 3: the AI only informs) and each needs the
 * `platform.update` permission plus the Owner's password, re-entered in the
 * same browser session (security/step-up/gate.ts), consumed by the action.
 */

import {
  type DatabaseAdapter,
  defineOperation,
  execute,
  type OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import {
  CAELO_VERSION,
  type ExecutionContext,
  err,
  isNewerVersion,
  ok,
  PLATFORM_UPDATE_EVENT_LEVELS,
  PLATFORM_UPDATE_PHASES,
  PLATFORM_UPDATE_ROUTES,
  PLATFORM_UPDATE_STALE_MINUTES,
  PLATFORM_UPDATE_STALE_REASON,
  PLATFORM_UPDATE_STATUSES,
  PLATFORM_UPDATE_TRIGGERS,
  releaseVersionSchema,
  updatePathText,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAuditFromCtx } from "../audit.js";
import { updatePathSchema } from "../platform-updates/release-check.js";
import {
  consumeStepUp,
  guardedActionRefusal,
  sessionHashSchema,
} from "../security/step-up/gate.js";
import { type UpgraderTrigger, UpgraderTriggerError } from "../security/upgrader/job-trigger.js";
import { offeredPluginChanges, readOfferedPluginChanges } from "./plugins/release_preapproval.js";

const handlerError = (operation: string, message: string) =>
  err({ kind: "HandlerError" as const, operation, message });

const iso = (v: Date | string | null): string | null =>
  v === null ? null : new Date(v).toISOString();

export const platformUpdateRequestSchema = z.object({
  id: z.string(),
  targetVersion: z.string(),
  fromVersion: z.string(),
  trigger: z.enum(PLATFORM_UPDATE_TRIGGERS),
  /** Email of the Owner who asked; null for automatic installs. */
  requestedBy: z.string().nullable(),
  requestedAt: z.string(),
  status: z.enum(PLATFORM_UPDATE_STATUSES),
  statusReason: z.string().nullable(),
  refusalCodes: z.array(z.string()),
  execution: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  manifestSecurity: z.boolean().nullable(),
  contractMigrations: z.boolean().nullable(),
  infraContractRequired: z.number().nullable(),
  infraContractInstalled: z.number().nullable(),
  backupId: z.string().nullable(),
  /** Which job installs it (#819): the upgrader (`app_roll`) or the converge job. */
  route: z.enum(PLATFORM_UPDATE_ROUTES),
});
/** One update request as the page and the AI see it. */
export type PlatformUpdateRequest = z.infer<typeof platformUpdateRequestSchema>;

export const platformUpdateEventSchema = z.object({
  id: z.number(),
  at: z.string(),
  phase: z.enum(PLATFORM_UPDATE_PHASES),
  level: z.enum(PLATFORM_UPDATE_EVENT_LEVELS),
  message: z.string(),
});
/** One timeline line of an upgrader run. */
export type PlatformUpdateEvent = z.infer<typeof platformUpdateEventSchema>;

interface RequestRow {
  id: string;
  target_version: string;
  from_version: string;
  trigger: PlatformUpdateRequest["trigger"];
  requested_by_email: string | null;
  requested_at: Date | string;
  status: PlatformUpdateRequest["status"];
  status_reason: string | null;
  refusal_codes: string[] | null;
  execution: string | null;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  manifest_security: boolean | null;
  contract_migrations: boolean | null;
  infra_contract_required: number | null;
  infra_contract_installed: number | null;
  backup_id: string | null;
  route: PlatformUpdateRequest["route"];
}

const REQUEST_COLUMNS = sql`
  r.id::text AS id, r.target_version, r.from_version, r.trigger,
  u.email AS requested_by_email, r.requested_at, r.status, r.status_reason,
  r.refusal_codes, r.execution, r.started_at, r.finished_at, r.manifest_security,
  r.contract_migrations, r.infra_contract_required, r.infra_contract_installed, r.backup_id,
  r.route
`;

function toRequest(r: RequestRow): PlatformUpdateRequest {
  return {
    id: r.id,
    targetVersion: r.target_version,
    fromVersion: r.from_version,
    trigger: r.trigger,
    requestedBy: r.requested_by_email,
    requestedAt: iso(r.requested_at) as string,
    status: r.status,
    statusReason: r.status_reason,
    refusalCodes: r.refusal_codes ?? [],
    execution: r.execution,
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    manifestSecurity: r.manifest_security,
    contractMigrations: r.contract_migrations,
    infraContractRequired: r.infra_contract_required,
    infraContractInstalled: r.infra_contract_installed,
    backupId: r.backup_id,
    route: r.route,
  };
}

async function readRequests(
  tx: TransactionRunner,
  where: ReturnType<typeof sql>,
  limit: number,
): Promise<PlatformUpdateRequest[]> {
  const rows = (await tx.execute(sql`
    SELECT ${REQUEST_COLUMNS}
      FROM platform_update_requests r
      LEFT JOIN users u ON u.id = r.requested_by
     WHERE ${where}
     ORDER BY r.requested_at DESC
     LIMIT ${limit}
  `)) as unknown as RequestRow[];
  return rows.map(toRequest);
}

async function appendEvent(
  tx: TransactionRunner,
  requestId: string,
  phase: PlatformUpdateEvent["phase"],
  level: PlatformUpdateEvent["level"],
  message: string,
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO platform_update_events (request_id, phase, level, message)
    VALUES (${requestId}::uuid, ${phase}, ${level}, ${message.slice(0, 4000)})
  `);
}

/**
 * End runs that died without reporting back (Cloud Run timeout, crash) as
 * failed, so they cannot block the next update. A dead automatic run may
 * have left the site half-rolled, so it pauses automatic installs until
 * the Owner looked — like the upgrader job's own recovery
 * (platform-updater `platform_updates.job_claim`).
 *
 * @returns the ids of the runs it ended
 */
export async function endStaleRuns(tx: TransactionRunner): Promise<string[]> {
  const stale = (await tx.execute(sql`
    UPDATE platform_update_requests
       SET status = 'failed', finished_at = now(), status_reason = ${PLATFORM_UPDATE_STALE_REASON},
           refusal_codes = ARRAY['stale']
     WHERE status = 'running'
       AND started_at < now() - make_interval(mins => ${PLATFORM_UPDATE_STALE_MINUTES})
     RETURNING id::text AS id, trigger, target_version
  `)) as unknown as { id: string; trigger: string; target_version: string }[];
  for (const s of stale) {
    await appendEvent(tx, s.id, "finish", "error", PLATFORM_UPDATE_STALE_REASON);
  }
  const deadAuto = stale.find((s) => s.trigger === "auto");
  if (deadAuto) {
    await tx.execute(sql`
      UPDATE platform_update_policy
         SET paused = true, paused_at = now(), paused_until = NULL, paused_by = NULL,
             paused_reason = ${`The automatic install of ${deadAuto.target_version} stopped before it finished.`}
       WHERE id = 1
    `);
  }
  return stale.map((s) => s.id);
}

/** Why a superseded request no longer asks for anything (its timeline's last line). */
export const SUPERSEDED_INSTALLED = (installed: string) =>
  `No longer needed: this install runs v${installed} now.`;
export const SUPERSEDED_NEWER = "No longer needed: a newer update was requested after this one.";

/**
 * Close the requests that asked the Owner to act (`needs_cloud_shell`) but
 * no longer apply (#817): their target is installed by now (e.g. the Owner
 * ran the upgrade from Cloud Shell, which never touches this database), or
 * a newer request exists. They become `superseded` and stay in the history
 * with a timeline line saying why; Settings → Updates no longer offers a
 * step for a release the install already runs.
 *
 * Only `needs_cloud_shell` is closed: every other end state records what
 * happened (installed, rolled back, failed) and stays true.
 *
 * @param installedVersion the release this admin runs (CAELO_VERSION)
 * @returns each request it closed, with the reason it recorded
 *   ({@link SUPERSEDED_INSTALLED} or {@link SUPERSEDED_NEWER})
 */
export async function supersedeRequests(
  tx: TransactionRunner,
  installedVersion: string,
): Promise<{ readonly id: string; readonly reason: string }[]> {
  const open = (await tx.execute(sql`
    SELECT r.id::text AS id, r.target_version,
           EXISTS (SELECT 1 FROM platform_update_requests n
                    WHERE n.requested_at > r.requested_at) AS has_newer
      FROM platform_update_requests r
     WHERE r.status = 'needs_cloud_shell'
  `)) as unknown as { id: string; target_version: string; has_newer: boolean }[];
  const closed: { id: string; reason: string }[] = [];
  for (const r of open) {
    // SemVer order, not text order: 0.10.9 < 0.10.10.
    const installed = !isNewerVersion(r.target_version, installedVersion);
    if (!installed && !r.has_newer) continue;
    const reason = installed ? SUPERSEDED_INSTALLED(installedVersion) : SUPERSEDED_NEWER;
    const rows = (await tx.execute(sql`
      UPDATE platform_update_requests
         SET status = 'superseded', status_reason = ${reason}
       WHERE id = ${r.id}::uuid AND status = 'needs_cloud_shell'
       RETURNING id
    `)) as unknown as { id: string }[];
    if (rows.length === 0) continue;
    await appendEvent(tx, r.id, "finish", "info", reason);
    closed.push({ id: r.id, reason });
  }
  return closed;
}

/**
 * {@link supersedeRequests} plus one audit row per request it closed, under
 * `operation` (the op that ran it: boot, a new request, the scheduler).
 * Every caller goes through here, so no request changes status unaudited.
 *
 * @returns the ids of the requests it closed
 */
export async function supersedeRequestsAudited(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  operation: string,
): Promise<string[]> {
  const closed = await supersedeRequests(tx, CAELO_VERSION);
  for (const { id, reason } of closed) {
    // The reason the row itself records: the release runs now, or a newer
    // request replaced it (the install may still run an older release).
    await recordAuditFromCtx(tx, ctx, {
      operation,
      input: { event: "superseded", requestId: id },
      succeeded: true,
      entityId: id,
      resultSummary: `superseded: ${reason}`,
    });
  }
  return closed.map((c) => c.id);
}

export const platformUpdatesRequestOp = defineOperation({
  name: "platform_updates.request",
  readScope: "request",
  // Why human-only: installing a Caelo release is a deployment (CLAUDE.md
  // §2, deployment locked from the AI; #696 decision 3: the AI only informs).
  // Owner permission + a password confirmation, checked in the handler.
  actorScope: ["human"],
  database: "cms_admin",
  input: z
    .object({
      targetVersion: releaseVersionSchema,
      sessionHash: sessionHashSchema,
      /**
       * Which job installs it (#819, update-route.ts). The route only picks
       * the job: either re-checks the release against its signed manifest.
       */
      route: z.enum(PLATFORM_UPDATE_ROUTES).default("app_roll"),
    })
    .strict(),
  output: z.object({ requestId: z.string() }),
  handler: async (ctx, input, tx) => {
    const op = "platform_updates.request";
    const refuse = async (message: string) => {
      await recordAuditFromCtx(tx, ctx, {
        operation: op,
        input: { targetVersion: input.targetVersion, route: input.route },
        succeeded: false,
        resultSummary: message.slice(0, 200),
      });
      return handlerError(op, message);
    };
    const refusal = await guardedActionRefusal(tx, ctx, {
      operation: "install a Caelo update",
      permission: "platform.update",
      sessionHash: input.sessionHash,
      purpose: "platform_update",
    });
    if (refusal) return refuse(refusal);

    // Only the newest release the release check found: the dialog showed
    // the Owner exactly that version and its notes.
    const cached = (
      (await tx.execute(sql`
        SELECT latest_version, latest_update_path, infra_change_from
          FROM release_check_cache WHERE id = 1
      `)) as unknown as {
        latest_version: string | null;
        latest_update_path: unknown;
        infra_change_from: string | null;
      }[]
    )[0];
    const latest = cached?.latest_version;
    if (!latest) {
      return refuse(
        "The newest Caelo release is not known yet (the hourly release check has not reached GitHub). Try again later.",
      );
    }
    if (input.targetVersion !== latest) {
      return refuse(
        `Only the newest release can be installed (${latest}); ${input.targetVersion} is not it. Reload the page.`,
      );
    }
    if (!isNewerVersion(input.targetVersion, CAELO_VERSION)) {
      return refuse(
        `This install already runs ${CAELO_VERSION}; ${input.targetVersion} is not newer.`,
      );
    }
    // #1993 — the stepping stones the release check found for this release,
    // as the page showed them; the job decides them again from the signed
    // manifests. A release with no way from here is not requested: the
    // reason names the step that exists instead.
    const path =
      cached?.infra_change_from === CAELO_VERSION && cached.latest_update_path !== null
        ? updatePathSchema.safeParse(cached.latest_update_path)
        : null;
    if (path !== null && !path.success) {
      return refuse(
        `release_check_cache.latest_update_path does not parse (${path.error.issues[0]?.message ?? "invalid"}); "Check now" on this page rewrites it.`,
      );
    }
    if (path?.data && "blocked" in path.data) return refuse(path.data.blocked);
    const via = path?.data && "via" in path.data ? path.data.via : [];
    const hold = path?.data && "via" in path.data ? (path.data.holdForPlugins ?? []) : [];
    // A run that died (Cloud Run timeout, crash) never reports back; end it
    // here too, not only on the next job run, so it cannot block updates.
    await endStaleRuns(tx);
    const active = await readRequests(tx, sql`r.status IN ('pending', 'running')`, 1);
    if (active[0]) {
      return refuse(
        `An update to ${active[0].targetVersion} is already ${active[0].status === "running" ? "being installed" : "waiting to start"}. Wait for it to finish (or cancel it while it waits).`,
      );
    }

    const inserted = (await tx.execute(sql`
      INSERT INTO platform_update_requests (target_version, from_version, trigger, requested_by, route)
      VALUES (${input.targetVersion}, ${CAELO_VERSION}, 'manual', ${ctx.actorId}::uuid, ${input.route})
      RETURNING id::text AS id
    `)) as unknown as { id: string }[];
    const requestId = inserted[0]?.id as string;
    const stones =
      via.length === 0
        ? ""
        : hold.length > 0
          ? ` It installs ${via.map((v) => `v${v}`).join(", then ")}, then asks to approve the changes ${input.targetVersion} makes to shipped plugins (${hold.join(", ")}); Update installs ${input.targetVersion} after that.`
          : ` It installs ${updatePathText(via, input.targetVersion)}.`;
    await appendEvent(
      tx,
      requestId,
      "queued",
      "info",
      input.route === "converge"
        ? `Update to ${input.targetVersion} requested (confirmed with the Owner's password).${stones} It also changes this install's cloud setup, so Caelo's converge job installs it.`
        : `Update to ${input.targetVersion} requested (confirmed with the Owner's password).${stones}`,
    );
    // The new request answers any older one that asked for a Cloud Shell step.
    await supersedeRequestsAudited(tx, ctx, op);
    await consumeStepUp(tx, ctx.actorId, input.sessionHash);
    await recordAuditFromCtx(tx, ctx, {
      operation: op,
      input: { targetVersion: input.targetVersion, route: input.route },
      succeeded: true,
      entityId: requestId,
      resultSummary: `requested ${CAELO_VERSION} → ${input.targetVersion} (${input.route})`,
    });
    return ok({ requestId });
  },
});

export const platformUpdatesCancelOp = defineOperation({
  name: "platform_updates.cancel",
  readScope: "request",
  // Why human-only: withdraws the Owner's own deployment request (same gate
  // as platform_updates.request: Owner permission + password confirmation).
  actorScope: ["human"],
  database: "cms_admin",
  input: z.object({ requestId: z.string().uuid(), sessionHash: sessionHashSchema }).strict(),
  output: z.object({ cancelled: z.literal(true) }),
  handler: async (ctx, input, tx) => {
    const op = "platform_updates.cancel";
    const refusal = await guardedActionRefusal(tx, ctx, {
      operation: "cancel a Caelo update",
      permission: "platform.update",
      sessionHash: input.sessionHash,
      purpose: "platform_update",
    });
    if (refusal) return handlerError(op, refusal);
    const rows = (await tx.execute(sql`
      UPDATE platform_update_requests
         SET status = 'cancelled', cancelled_by = ${ctx.actorId}::uuid, cancelled_at = now(),
             finished_at = now(), status_reason = 'Cancelled by the Owner before it started.'
       WHERE id = ${input.requestId}::uuid AND status = 'pending'
       RETURNING id
    `)) as unknown as { id: string }[];
    if (rows.length === 0) {
      return handlerError(
        op,
        "Only an update that has not started yet can be cancelled. A running update finishes — or rolls back — on its own.",
      );
    }
    await appendEvent(tx, input.requestId, "finish", "warn", "Cancelled by the Owner.");
    await consumeStepUp(tx, ctx.actorId, input.sessionHash);
    await recordAuditFromCtx(tx, ctx, {
      operation: op,
      input: { requestId: input.requestId },
      succeeded: true,
      entityId: input.requestId,
    });
    return ok({ cancelled: true as const });
  },
});

export const platformUpdatesContinueOp = defineOperation({
  name: "platform_updates.continue",
  readScope: "request",
  // Why human-only: re-starts a deployment the Owner asked for (CLAUDE.md
  // §2; same gate as platform_updates.request: Owner permission + a
  // password confirmation, checked in the handler).
  actorScope: ["human"],
  database: "cms_admin",
  input: z.object({ requestId: z.string().uuid(), sessionHash: sessionHashSchema }).strict(),
  output: z.object({ targetVersion: z.string(), route: z.enum(PLATFORM_UPDATE_ROUTES) }),
  handler: async (ctx, input, tx) => {
    const op = "platform_updates.continue";
    const refusal = await guardedActionRefusal(tx, ctx, {
      operation: "continue a Caelo update",
      permission: "platform.update",
      sessionHash: input.sessionHash,
      purpose: "platform_update",
    });
    if (refusal) return handlerError(op, refusal);
    // Either job adopts its route's running request once its run has ended
    // (#819, #1029): the converge job resumes from its checkpoint, the
    // upgrader starts over from its checks. The page offers this only on
    // installs with those jobs; the self-hosted agent adopts nothing.
    const rows = (await tx.execute(sql`
      SELECT target_version, route FROM platform_update_requests
       WHERE id = ${input.requestId}::uuid AND status = 'running'
    `)) as unknown as { target_version: string; route: PlatformUpdateRequest["route"] }[];
    const row = rows[0];
    if (!row) {
      return handlerError(
        op,
        "Only an update that is still marked as running can be continued. Reload the page: it shows what to do instead.",
      );
    }
    await appendEvent(
      tx,
      input.requestId,
      "queued",
      "info",
      "Continued by the Owner (confirmed with the Owner's password).",
    );
    await consumeStepUp(tx, ctx.actorId, input.sessionHash);
    await recordAuditFromCtx(tx, ctx, {
      operation: op,
      input: { requestId: input.requestId },
      succeeded: true,
      entityId: input.requestId,
      resultSummary: `continue the update to ${row.target_version}`,
    });
    return ok({ targetVersion: row.target_version, route: row.route });
  },
});

export const platformUpdatesRecordTriggerOp = defineOperation({
  name: "platform_updates.record_trigger",
  readScope: "request",
  // Why human-only: the admin's bookkeeping right after a request — whether
  // the upgrader job could be started for it. The Owner's session records
  // its own requests; the auto-update scheduler (system) its automatic ones.
  actorScope: ["human", "system"],
  database: "cms_admin",
  input: z
    .object({
      requestId: z.string().uuid(),
      outcome: z.discriminatedUnion("started", [
        z.object({ started: z.literal(true), execution: z.string().min(1).max(200) }),
        z.object({
          started: z.literal(false),
          error: z.string().min(1).max(1500),
          nextStep: z.string().min(1).max(1500),
        }),
      ]),
    })
    .strict(),
  output: z.object({ recorded: z.literal(true) }),
  handler: async (ctx, input, tx) => {
    const op = "platform_updates.record_trigger";
    const mine =
      ctx.actorKind === "system" ? sql`trigger = 'auto'` : sql`requested_by = ${ctx.actorId}::uuid`;
    // Only for the requester's own request, and only while it has not
    // moved on: a retried or late call must not add a contradicting line to
    // a request the job claimed, finished or the Owner cancelled.
    if (input.outcome.started) {
      const rows = (await tx.execute(sql`
        SELECT status FROM platform_update_requests
         WHERE id = ${input.requestId}::uuid AND ${mine}
           AND status IN ('pending', 'running')
      `)) as unknown as { status: string }[];
      if (!rows[0]) {
        return handlerError(op, "No such update request of yours is waiting or running.");
      }
      await appendEvent(
        tx,
        input.requestId,
        "queued",
        "info",
        `Upgrader started (run ${input.outcome.execution}).`,
      );
    } else {
      // The job never ran, so nothing changed; end the request so it does
      // not block the next attempt.
      const reason = `The upgrader could not be started: ${input.outcome.error} ${input.outcome.nextStep}`;
      const rows = (await tx.execute(sql`
        UPDATE platform_update_requests
           SET status = 'failed', status_reason = ${reason.slice(0, 4000)}, finished_at = now()
         WHERE id = ${input.requestId}::uuid AND ${mine}
           AND status = 'pending'
         RETURNING id
      `)) as unknown as { id: string }[];
      if (!rows[0]) {
        return handlerError(op, "No such update request of yours is waiting to start.");
      }
      await appendEvent(tx, input.requestId, "finish", "error", reason);
    }
    await recordAuditFromCtx(tx, ctx, {
      operation: op,
      input: { requestId: input.requestId, started: input.outcome.started },
      succeeded: input.outcome.started,
      entityId: input.requestId,
    });
    return ok({ recorded: true as const });
  },
});

export const platformUpdatesSupersedeStaleOp = defineOperation({
  name: "platform_updates.supersede_stale",
  readScope: "request",
  // Why system-only: the admin's own bookkeeping at boot (#817) — after an
  // upgrade from Cloud Shell the new admin closes the request that asked
  // for it. Nothing for the Owner or the AI to decide.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ superseded: z.array(z.string()) }),
  handler: async (ctx, _input, tx) => {
    const superseded = await supersedeRequestsAudited(tx, ctx, "platform_updates.supersede_stale");
    return ok({ superseded });
  },
});

export const platformUpdatesListOp = defineOperation({
  name: "platform_updates.list",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      limit: z.number().int().min(1).max(100).optional(),
      status: z.enum(PLATFORM_UPDATE_STATUSES).optional(),
    })
    .strict(),
  output: z.object({ requests: z.array(platformUpdateRequestSchema) }),
  handler: async (_ctx, input, tx) => {
    const where = input.status ? sql`r.status = ${input.status}` : sql`true`;
    return ok({ requests: await readRequests(tx, where, input.limit ?? 20) });
  },
});

export const platformUpdatesGetOp = defineOperation({
  name: "platform_updates.get",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      /** Omit for the most recent request. */
      requestId: z.string().uuid().optional(),
    })
    .strict(),
  output: z.object({
    request: platformUpdateRequestSchema.nullable(),
    events: z.array(platformUpdateEventSchema),
    /**
     * #1894 — what the release offered now changes of the shipped plugins
     * this install runs, and which changes the Owner has approved ahead, so
     * the AI can tell the operator what installing it will ask of them.
     */
    offered: offeredPluginChanges,
  }),
  handler: async (_ctx, input, tx) => {
    const where = input.requestId ? sql`r.id = ${input.requestId}::uuid` : sql`true`;
    const [request] = await readRequests(tx, where, 1);
    const offered = await readOfferedPluginChanges(tx);
    if (!request) {
      if (input.requestId) {
        return handlerError("platform_updates.get", `No update request ${input.requestId}.`);
      }
      return ok({ request: null, events: [], offered });
    }
    const events = (await tx.execute(sql`
      SELECT id, at, phase, level, message FROM platform_update_events
       WHERE request_id = ${request.id}::uuid
       ORDER BY id
       LIMIT 1000
    `)) as unknown as {
      id: number | string;
      at: Date | string;
      phase: PlatformUpdateEvent["phase"];
      level: PlatformUpdateEvent["level"];
      message: string;
    }[];
    return ok({
      request,
      offered,
      events: events.map((e) => ({
        id: Number(e.id),
        at: iso(e.at) as string,
        phase: e.phase,
        level: e.level,
        message: e.message,
      })),
    });
  },
});

/**
 * Start the upgrader job for a request the Owner just made, and record on
 * the request whether that worked (`platform_updates.record_trigger`). A job
 * that could not be started ends the request, with the next step, so it
 * never blocks the next attempt. Never throws for a trigger failure.
 */
export async function startUpgraderFor(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  requestId: string,
  trigger: UpgraderTrigger,
): Promise<{ ok: true; execution: string } | { ok: false; error: string; nextStep: string }> {
  let outcome: { ok: true; execution: string } | { ok: false; error: string; nextStep: string };
  try {
    outcome = { ok: true, execution: await trigger.start() };
  } catch (e) {
    outcome = {
      ok: false,
      error: (e instanceof Error ? e.message : String(e)).slice(0, 1500),
      nextStep:
        e instanceof UpgraderTriggerError ? e.nextStep.slice(0, 1500) : "Try again in a moment.",
    };
  }
  const recorded = await execute(registry, adapter, ctx, "platform_updates.record_trigger", {
    requestId,
    outcome: outcome.ok
      ? { started: true, execution: outcome.execution }
      : { started: false, error: outcome.error, nextStep: outcome.nextStep },
  });
  if (!recorded.ok) {
    // The job may run regardless; the timeline shows it. Say what is missing.
    console.error("[platform_updates] could not record the upgrader start", recorded.error);
  }
  return outcome;
}
