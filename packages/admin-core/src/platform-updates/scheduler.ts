// SPDX-License-Identifier: MPL-2.0

/**
 * The auto-update scheduler (epic #696 Phase 5) — a task on the admin's
 * scheduler tick (#1140, scheduler/core-tasks.ts), every 15 minutes.
 *
 * Each run:
 *   1. reads the releases the release check cached and picks the ones
 *      newer than this install (#1910: not only the newest — the newest
 *      one whose soak period is over installs);
 *   2. reads each one's manifest facts and shipped plugins (network,
 *      outside any transaction, in parallel; release-facts.ts);
 *   3. runs `platform_updates.scheduler_tick`, which takes the lease (one
 *      instance decides per interval), applies the Owner's policy, soak,
 *      window and pause (shared auto-update.ts), queues an automatic request
 *      exactly like a manual install would — system actor, `trigger = 'auto'`
 *      — and writes the Owner's emails to the outbox;
 *   4. starts the upgrader for a new request (or one whose start was lost)
 *      through the same trigger the Owner's click uses, and records the
 *      outcome on the request. On self-hosted installs that trigger is the
 *      update agent (#696 Phase 4c): the request row is what it polls for,
 *      so nothing is queued unless the agent checks in without a problem;
 *   5. sends what is in the outbox through the configured email transport.
 *
 * Nothing here can do more than the Owner's policy allows: the upgrader job
 * re-checks every automatic request against the signed manifest and the
 * policy, and the AI never reaches any of it.
 */

import { buildEmailTransport, type EmailConfigRow } from "@caelo-cms/plugin-host";
import {
  type DatabaseAdapter,
  execute,
  type OperationRegistry,
  SYSTEM_ACTOR_ID,
} from "@caelo-cms/query-api";
import {
  autoUpdateCandidates,
  type ExecutionContext,
  type PlatformUpdateAgentStatus,
  type PlatformUpdateRoute,
  type ReleaseFacts,
} from "@caelo-cms/shared";
import { startUpgraderFor } from "../ops/platform-update-requests.js";
import type { PlatformUpdateStatus } from "../ops/platform-updates.js";
import {
  type CandidatePluginEntry,
  candidatePluginEntry,
} from "../ops/plugins/release_preapproval.js";
import { TASK_DUE_SLACK_SECONDS } from "../scheduler/task.js";
import { agentUnavailable } from "../security/upgrader/agent-trigger.js";
import type { UpgraderTrigger } from "../security/upgrader/job-trigger.js";
import { updateNotificationHtml } from "./notification-text.js";
import { type ManifestReader, readReleaseFacts } from "./release-facts.js";

/** How often a run decides (per install, not per instance: the op's lease spreads it). */
export const AUTO_UPDATE_TICK_MS = 15 * 60 * 1000;

/**
 * #1911 — how old the previous decision must be before the op decides
 * again. The scheduler task becomes due {@link TASK_DUE_SLACK_SECONDS}
 * early, and the op stamps its run after the manifests are read, which
 * takes longer on an instance that has not read them yet. A lease of the
 * full interval refused every run that came out a few seconds short, so
 * the scheduler decided every 30 minutes instead of 15. The due-table
 * claim already keeps two instances from running the task for one due
 * time; the lease only has to keep them from deciding twice within one
 * interval.
 */
export const AUTO_UPDATE_LEASE_SECONDS =
  Math.floor(AUTO_UPDATE_TICK_MS / 1000) - TASK_DUE_SLACK_SECONDS;

/** One release the tick weighs, as the op takes it (#1910). */
interface TickCandidate {
  readonly version: string;
  readonly facts: ReleaseFacts | { readonly unavailable: string };
  /** The release's shipped plugins; null when its manifest names none (or could not be read). */
  readonly plugins: CandidatePluginEntry[] | null;
}

/**
 * Read the facts and shipped plugins of every release the tick weighs
 * (`autoUpdateCandidates`, the same list the op decides about). Network
 * only, outside any transaction; the reader caches manifests, which never
 * change, so a later run reads only releases it has not seen.
 */
async function readCandidates(
  status: PlatformUpdateStatus,
  opts: Pick<AutoUpdateSchedulerOpts, "readManifest" | "provider">,
): Promise<TickCandidate[]> {
  // #2021 — nothing is weighed from a list a failed check left behind
  // (`platform_updates.scheduler_tick` reads the same and says why).
  const listKnown = status.checkFailure === null;
  const latest =
    status.latestVersion === null || !listKnown
      ? null
      : { version: status.latestVersion, publishedAt: status.publishedAt };
  const recentReleases = listKnown ? status.recentReleases : null;
  const versions = autoUpdateCandidates(latest, recentReleases, status.installedVersion);
  return Promise.all(
    versions.map(async ({ version }): Promise<TickCandidate> => {
      const facts = await readReleaseFacts(
        {
          installedVersion: status.installedVersion,
          targetVersion: version,
          provider: opts.provider,
          // #1993 — a release with no way from here (no stepping stone the
          // update job could install) is never queued, nor one whose way
          // cannot be told because no release list is stored (null).
          releases: recentReleases?.map((r) => r.version) ?? null,
        },
        opts.readManifest,
      );
      // readReleaseFacts read this manifest already; the reader answers from its cache.
      const manifest = "unavailable" in facts ? null : await opts.readManifest(version);
      const plugins =
        manifest?.ok && manifest.manifest.plugins
          ? manifest.manifest.plugins.map(candidatePluginEntry)
          : null;
      return { version, facts, plugins };
    }),
  );
}

/** The upgrader this install has right now (resolved per tick: env can be fixed without a redeploy of this code). */
export type UpgraderResolver = () =>
  | { readonly ok: true; readonly trigger: UpgraderTrigger | null }
  | { readonly ok: false; readonly error: string; readonly nextStep: string };

export interface AutoUpdateSchedulerOpts {
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
  readonly upgrader: UpgraderResolver;
  /**
   * The converge job (#819): releases that change the cloud setup install
   * through it, automatically only when the Owner's `autoConverge` allows.
   */
  readonly converge: UpgraderResolver;
  readonly readManifest: ManifestReader;
  /**
   * The install's provider as Settings → Updates resolves it (`self-hosted`
   * when `CAELO_PROVIDER` is unset). On `self-hosted` the update agent's
   * heartbeat decides whether anything is queued.
   */
  readonly provider: string | undefined;
  /** Names this instance in the scheduler's status line. */
  readonly holder: string;
  /** Logs (stderr by default). */
  readonly log?: (line: string) => void;
}

let n = 0;
const systemCtx = (): ExecutionContext => ({
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: `auto-update-${Date.now()}-${n++}`,
});

/** One run (the scheduler task's body). */
export async function runAutoUpdateTick(opts: AutoUpdateSchedulerOpts): Promise<{
  readonly ran: boolean;
  readonly action: string | null;
  readonly requestId: string | null;
  readonly delivered: number;
}> {
  const { adapter, registry } = opts;
  const log = opts.log ?? ((line: string) => console.error(line));
  const call = async <T>(op: string, input: unknown): Promise<T> => {
    const r = await execute(registry, adapter, systemCtx(), op, input);
    if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
    return r.value as T;
  };

  const status = await call<PlatformUpdateStatus>("platform_updates.status", {});
  const candidates = await readCandidates(status, opts);
  const upgrader = opts.upgrader();
  if (!upgrader.ok) log(`[auto-update] the upgrader is misconfigured: ${upgrader.error}`);
  let trigger = upgrader.ok ? upgrader.trigger : null;
  let upgraderProblem: string | null = upgrader.ok
    ? null
    : `${upgrader.error} ${upgrader.nextStep}`;
  // Self-hosted: the request row IS the trigger and the update agent on the
  // server picks it up. Queue nothing while the agent is missing, silent or
  // reporting a problem — a request nobody claims would only end as failed
  // and use up the release's one automatic attempt.
  if (trigger && opts.provider === "self-hosted") {
    const { agent } = await call<{ agent: PlatformUpdateAgentStatus | null }>(
      "platform_updates.agent_status",
      {},
    );
    const unavailable = agentUnavailable(agent);
    if (unavailable) {
      trigger = null;
      upgraderProblem = `${unavailable.error} ${unavailable.nextStep}`;
    }
  }

  const converge = opts.converge();
  if (!converge.ok) log(`[auto-update] the converge job is misconfigured: ${converge.error}`);
  const convergeTrigger = converge.ok ? converge.trigger : null;

  const tick = await call<{
    ran: boolean;
    action: string | null;
    reason: string | null;
    requestId: string | null;
    restartRequestId: string | null;
    startRoute: PlatformUpdateRoute | null;
  }>("platform_updates.scheduler_tick", {
    holder: opts.holder,
    intervalSeconds: AUTO_UPDATE_LEASE_SECONDS,
    candidates,
    upgraderAvailable: trigger !== null,
    upgraderProblem,
    convergeAvailable: convergeTrigger !== null,
  });
  if (tick.ran) log(`[auto-update] ${tick.action}: ${tick.reason}`);

  const toStart = tick.requestId ?? tick.restartRequestId;
  // The request names its job: a cloud-setup release goes to the converge job.
  const startWith = tick.startRoute === "converge" ? convergeTrigger : trigger;
  if (toStart && startWith) {
    const started = await startUpgraderFor(registry, adapter, systemCtx(), toStart, startWith);
    if (!started.ok) {
      log(
        `[auto-update] could not start the ${tick.startRoute === "converge" ? "converge job" : "upgrader"}: ${started.error} ${started.nextStep}`,
      );
    }
  }

  const delivered = await deliverUpdateNotifications(opts);
  return { ran: tick.ran, action: tick.action, requestId: tick.requestId, delivered };
}

/**
 * Send the outbox. Delivery happens outside any transaction; each row ends
 * as sent, failed, no_transport (Settings → Email has none configured) or
 * no_recipients — recorded and shown on Settings → Updates, never dropped
 * silently.
 *
 * @returns how many emails the transport accepted
 */
export async function deliverUpdateNotifications(
  opts: Pick<AutoUpdateSchedulerOpts, "adapter" | "registry" | "log">,
): Promise<number> {
  const { adapter, registry } = opts;
  const log = opts.log ?? ((line: string) => console.error(line));
  const claim = await execute(
    registry,
    adapter,
    systemCtx(),
    "platform_updates.notification_claim",
    {
      limit: 20,
    },
  );
  if (!claim.ok) throw new Error(`notification_claim: ${JSON.stringify(claim.error)}`);
  const { notifications, recipients } = claim.value as {
    notifications: { id: string; subject: string; body: string }[];
    recipients: string[];
  };
  if (notifications.length === 0) return 0;

  const cfgResult = await execute(registry, adapter, systemCtx(), "email_config.get", {});
  if (!cfgResult.ok) throw new Error(`email_config.get: ${JSON.stringify(cfgResult.error)}`);
  const c = (cfgResult.value as { config: EmailConfigRow }).config;
  const transport = buildEmailTransport({
    transport: c.transport,
    fromAddress: c.fromAddress,
    config: c.config,
  });

  let sent = 0;
  for (const note of notifications) {
    let status: "sent" | "failed" | "no_transport" | "no_recipients";
    let detail: string | null = null;
    const to: string[] = [];
    if (!transport) {
      status = "no_transport";
      detail = "No email transport is configured (Settings → Email).";
    } else if (recipients.length === 0) {
      status = "no_recipients";
      detail = "No user holding the platform.update permission has an email address.";
    } else {
      const failures: string[] = [];
      for (const r of recipients) {
        try {
          await transport.send({
            to: r,
            subject: note.subject,
            html: updateNotificationHtml(note.body),
          });
          to.push(r);
        } catch (e) {
          failures.push(`${r}: ${(e as Error).message}`);
        }
      }
      status = to.length > 0 ? "sent" : "failed";
      detail = failures.length > 0 ? failures.join("; ").slice(0, 2000) : null;
      if (status === "sent") sent += 1;
    }
    if (status !== "sent") log(`[auto-update] email "${note.subject}" not sent: ${detail}`);
    const fin = await execute(
      registry,
      adapter,
      systemCtx(),
      "platform_updates.notification_finish",
      { id: note.id, status, detail, recipients: to },
    );
    if (!fin.ok) log(`[auto-update] could not record delivery: ${JSON.stringify(fin.error)}`);
  }
  return sent;
}
