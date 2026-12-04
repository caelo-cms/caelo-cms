// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #696 Phase 2 + 5 — the AI's read of in-product Caelo updates:
 * recent install attempts, one attempt's timeline, the automatic-update
 * policy, and what the auto-update scheduler last decided. Read-only by design (CLAUDE.md §2; #696 maintainer decision 3):
 * the Owner installs updates and changes the policy at Settings → Updates,
 * each time confirmed with the Owner's password, which the AI cannot give. The
 * formatted results say so, so the AI points there instead of trying.
 */

import type { PlatformUpdateAgentStatus } from "@caelo-cms/shared";
import { z } from "zod";
import type {
  PlatformUpdateEvent,
  PlatformUpdateRequest,
} from "../../ops/platform-update-requests.js";
import type { SchedulerStatus } from "../../ops/platform-update-scheduler.js";
import { UPDATES_PATH } from "../../ops/platform-updates.js";
import type { ManifestChange } from "../../ops/plugins/manifest-changes.js";
import type {
  OfferedPluginChange,
  OfferedPluginChanges,
} from "../../ops/plugins/release_preapproval.js";
import { makeReadTool } from "./_make-read-tool.js";

const OWNER_ONLY = `Only the Owner can install updates or change this, at ${UPDATES_PATH} (Settings → Updates), confirmed with the Owner's password. You cannot: tell the operator and link the page.`;

const STATUS_WORDS: Record<PlatformUpdateRequest["status"], string> = {
  pending: "waiting for the upgrader to start",
  running: "being installed now",
  succeeded: "installed",
  rolled_back: "rolled back (the new release was unhealthy; the previous one serves again)",
  failed: "failed",
  refused: "refused",
  needs_cloud_shell:
    "needs the Owner to run the upgrade by hand once (Cloud Shell on Google Cloud, the upgrade command on a self-hosted server)",
  cancelled: "cancelled",
  superseded:
    "no longer needed (the install has moved past it: it runs this release or a newer one, or a newer update was requested)",
};

/** One request as a line the AI can pass on. */
export function formatUpdateRequest(r: PlatformUpdateRequest): string {
  const who =
    r.trigger === "auto" ? "automatic" : `requested by ${r.requestedBy ?? "a former user"}`;
  const reason = r.statusReason ? ` — ${r.statusReason}` : "";
  return `${r.requestedAt.slice(0, 16).replace("T", " ")} UTC: ${r.fromVersion} → ${r.targetVersion} (${who}): ${STATUS_WORDS[r.status]}${reason} [id ${r.id}]`;
}

export const listCaeloUpdatesTool = makeReadTool<{ limit?: number }>({
  name: "list_caelo_updates",
  description:
    "Caelo update install history, newest first (version, who asked, outcome). Use for: did an update go through, why it failed, what changed recently. Current/newest version -> `get_caelo_version`.",
  opName: "platform_updates.list",
  input: z.object({ limit: z.number().int().min(1).max(50).optional() }).strict(),
  format: (value) => {
    const { requests } = value as { requests: PlatformUpdateRequest[] };
    if (requests.length === 0) {
      return `No update has been installed from the admin yet. ${OWNER_ONLY}`;
    }
    return [...requests.map(formatUpdateRequest), OWNER_ONLY].join("\n");
  },
});

const PLUGIN_STATE_WORDS: Record<OfferedPluginChange["state"], string> = {
  needs_approval: "not approved yet",
  approved: "approved ahead by the Owner",
  broken: "cannot be approved ahead",
};

function formatChange(c: ManifestChange): string {
  const parts = [
    ...c.added.map((n) => `+${n}`),
    ...c.removed.map((n) => `-${n}`),
    ...c.changed.filter((n) => n !== c.area).map((n) => `~${n}`),
  ];
  return parts.length > 0 ? `${c.area} (${parts.join(", ")})` : c.area;
}

/**
 * #1894 — what the offered release changes of the site's shipped plugins,
 * for the AI to pass on before the Owner installs it. Empty when no newer
 * release is offered.
 */
export function formatOfferedPluginChanges(offered: OfferedPluginChanges): string[] {
  if (offered.release === null) return [];
  const v = `v${offered.release}`;
  if (!offered.listed) {
    return [
      `Caelo has not read yet which shipped plugins ${v} changes (the release check reads it from the release manifest; "Check now" on ${UPDATES_PATH}). Automatic installs wait until it is read.`,
    ];
  }
  if (offered.plugins.length === 0) {
    return [
      `${v} changes none of the shipped plugins this site runs: nothing to approve before installing it.`,
    ];
  }
  const lines = [
    `${v} changes shipped plugins this site runs. The Owner approves each change on ${UPDATES_PATH} BEFORE installing; one installed unapproved stops on the live site until approved, and an automatic install waits for the approval. You cannot approve: tell the operator what they will be asked.`,
  ];
  for (const p of offered.plugins) {
    const details = [
      p.capabilities.length > 0
        ? `new permissions: ${p.capabilities.map((c) => `${c.label} (${c.allows})`).join("; ")}`
        : null,
      p.changes === null
        ? "what it changes is unknown (the approved manifest was never recorded)"
        : p.changes.length > 0
          ? `changes: ${p.changes.map(formatChange).join("; ")}`
          : p.unchangedSummary,
      // #1845 — the verdict of CI's measurement of this release, as the card shows it.
      p.costPerPage[0] ?? null,
      p.problem,
    ].filter((d): d is string => d !== null);
    lines.push(`- ${p.slug} ${p.version}: ${PLUGIN_STATE_WORDS[p.state]}. ${details.join(". ")}`);
  }
  return lines;
}

/** What `platform_updates.get` returns. */
interface CaeloUpdateValue {
  readonly request: PlatformUpdateRequest | null;
  readonly events: PlatformUpdateEvent[];
  readonly offered: OfferedPluginChanges;
}

/** `get_caelo_update`'s answer: the install's timeline, then the offered release's plugin changes. */
export function formatCaeloUpdate({ request, events, offered }: CaeloUpdateValue): string {
  const plugins = formatOfferedPluginChanges(offered);
  if (!request) {
    return ["No update has been installed from the admin yet.", ...plugins, OWNER_ONLY].join("\n");
  }
  const lines = events.map(
    (e) =>
      `${e.at.slice(11, 19)} [${e.phase}] ${e.level === "info" ? "" : `${e.level}: `}${e.message}`,
  );
  return [formatUpdateRequest(request), ...lines, ...plugins, OWNER_ONLY].join("\n");
}

export const getCaeloUpdateTool = makeReadTool<{ requestId?: string }>({
  name: "get_caelo_update",
  description:
    "Step-by-step timeline of one Caelo update install (signature check, backup, migrations, roll, health check, rollback); omit requestId = most recent (ids: `list_caelo_updates`). Also lists what the newest offered release changes of the site's shipped plugins (new permissions, declarations) and whether the Owner approved that ahead. Use to explain what happened, why it stopped, or what installing the next update will ask.",
  opName: "platform_updates.get",
  input: z.object({ requestId: z.string().uuid().optional() }).strict(),
  format: (value) => formatCaeloUpdate(value as CaeloUpdateValue),
  includeValue: false,
});

export const getCaeloUpdatePolicyTool = makeReadTool<Record<string, never>>({
  name: "get_caelo_update_policy",
  description:
    "Caelo auto-update policy: auto-install or notify only, which kinds (security, patch, minor; never major), maintenance window, soak periods, paused or not. Scheduler's last decision + update emails -> `get_caelo_auto_update_status`.",
  opName: "platform_update_policy.get",
  input: z.object({}).strict(),
  format: (value) => {
    const p = value as {
      mode: string;
      autoSecurity: boolean;
      autoPatch: boolean;
      autoMinor: boolean;
      autoConverge: boolean;
      windowStart: string | null;
      windowEnd: string | null;
      windowTimezone: string;
      soakHours: number;
      securitySoakHours: number;
      paused: boolean;
      pausedReason: string | null;
      pausedUntil: string | null;
      pausedByOwner: boolean;
    };
    const kinds = [
      p.autoSecurity && "security fixes",
      p.autoPatch && "patch releases",
      p.autoMinor && "minor releases",
    ].filter(Boolean);
    const lines = [
      p.mode === "auto"
        ? `Automatic installs: on for ${kinds.length ? kinds.join(", ") : "nothing yet (no kind switched on)"}; major releases never; releases that destroy database data never; releases that change the cloud setup only when the Owner also allowed those (otherwise the Owner is emailed instead).`
        : "Automatic installs: off — the Owner is notified and installs by hand.",
      ...(p.mode === "auto" && p.autoConverge
        ? [
            "The Owner also allowed releases that change the Google Cloud project to install automatically: Caelo's converge job runs them under the same kinds, soak and window. An install without a converge job still announces them for the Owner to run from a terminal.",
          ]
        : []),
      p.windowStart
        ? `Maintenance window: ${p.windowStart}–${p.windowEnd} (${p.windowTimezone}).`
        : "Maintenance window: any time.",
      `Soak period: ${p.soakHours} h after a release is published (security fixes with a published advisory: ${p.securitySoakHours} h).`,
    ];
    if (p.paused) {
      lines.push(
        `Paused ${p.pausedByOwner ? "by the Owner" : "after a failed automatic install"}${p.pausedUntil ? ` until ${p.pausedUntil}` : " until the Owner resumes"}${p.pausedReason ? `: ${p.pausedReason}` : ""}`,
      );
    }
    lines.push(OWNER_ONLY);
    return lines.join("\n");
  },
});

const ACTION_WORDS: Record<NonNullable<SchedulerStatus["lastAction"]>, string> = {
  none: "nothing to do",
  notify: "the Owner installs it by hand",
  wait: "waiting",
  install: "queued an automatic install",
  manual:
    "the Owner installs it from Settings → Updates (it makes destructive database changes, or it changes the cloud setup and the policy does not install those automatically)",
  needs_cloud_shell: "needs the Owner to run it in Cloud Shell (it changes the cloud setup)",
  blocked: "cannot install automatically",
};

export const getCaeloAutoUpdateStatusTool = makeReadTool<Record<string, never>>({
  name: "get_caelo_auto_update_status",
  description:
    "What the auto-update scheduler last decided about the newest release (installing, waiting for soak/window, paused, or why not) + update emails sent to the Owner and their delivery. Use for: will/when an update install by itself, why an update email did (not) arrive. Policy -> `get_caelo_update_policy`.",
  opName: "platform_updates.scheduler_status",
  input: z.object({}).strict(),
  format: (value) => {
    const s = value as SchedulerStatus;
    const lines: string[] = [];
    if (s.lastRunAt === null) {
      lines.push("The automatic-update scheduler has not run on this install yet.");
    } else {
      lines.push(
        `Last check ${s.lastRunAt.slice(0, 16).replace("T", " ")} UTC${s.lastVersion ? ` about v${s.lastVersion}` : ""}: ${s.lastAction ? ACTION_WORDS[s.lastAction] : "no decision"}${s.lastWaitUntil ? ` (until about ${s.lastWaitUntil.slice(0, 16).replace("T", " ")} UTC)` : ""}.`,
      );
      if (s.lastReason) lines.push(s.lastReason);
    }
    if (s.skippedVersion !== null && s.skippedVersion !== s.lastVersion) {
      lines.push(
        `The Owner skipped the automatic install of v${s.skippedVersion}; it does not install on its own.`,
      );
    }
    if (s.notifications.length === 0) {
      lines.push("No update emails yet.");
    } else {
      lines.push("Update emails (newest first):");
      for (const n of s.notifications) {
        lines.push(
          `- ${n.createdAt.slice(0, 16).replace("T", " ")} UTC "${n.subject}": ${n.deliveryStatus.replace("_", " ")}${n.deliveryDetail ? ` (${n.deliveryDetail})` : ""}`,
        );
      }
    }
    lines.push(OWNER_ONLY);
    return lines.join("\n");
  },
});

/** The self-hosted update agent's last check-in, for the AI (#696 Phase 4c). */
export function formatUpdateAgent(agent: PlatformUpdateAgentStatus | null): string {
  if (agent === null) {
    return `No update agent has checked in. On a self-hosted install that means updates cannot be installed from ${UPDATES_PATH} yet: the Owner sets the agent up on the server (the page shows the command). Google Cloud installs use their own upgrader instead and need no agent.`;
  }
  const state = !agent.checkedInRecently
    ? `last checked in ${agent.lastSeenAt} and is not running now`
    : agent.problem
      ? `is running but cannot install updates: ${agent.problem}`
      : "is running and ready to install updates the Owner starts";
  return `The update agent on ${agent.host} (Caelo ${agent.agentVersion}) ${state}. ${OWNER_ONLY}`;
}

export const getCaeloUpdateAgentTool = makeReadTool<Record<string, never>>({
  name: "get_caelo_update_agent",
  description:
    "Self-hosted only: is the server's update agent running (needed to install updates from Settings → Updates), or what is wrong (not set up, not running, cosign/Docker missing). Use when Install update is missing or an update didn't start.",
  opName: "platform_updates.agent_status",
  input: z.object({}).strict(),
  format: (value) =>
    formatUpdateAgent((value as { agent: PlatformUpdateAgentStatus | null }).agent),
  includeValue: false,
});
