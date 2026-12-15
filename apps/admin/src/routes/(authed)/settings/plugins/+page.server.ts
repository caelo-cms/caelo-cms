// SPDX-License-Identifier: MPL-2.0

/**
 * P11 — Owner observability + activation surface for plugins.
 * Tier 1 (core, signed) and Tier 2 (AI-authored, sandboxed) listed
 * separately; Approve / Disable / Reject / Re-enable / Reapprove
 * actions per row. Activate orchestrates prepare → provision → commit
 * with a public-schema rollback on commit failure. The Owner also holds a
 * plugin to fewer emails a day than approved with it (#1735).
 */

import {
  confirmHeldSource,
  describeError,
  describeSourceRun,
  type PluginMailCapEntry,
  type PluginSourceView,
  runSourceNow,
} from "@caelo-cms/admin-core";
import { externalArtifactDigest, loadActivatedPlugin } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { error, fail } from "@sveltejs/kit";
import { requirePermission } from "#lib/server/guards.js";
import { getQueryContext } from "#lib/server/query.js";
import type { Actions, PageServerLoad } from "./$types";

interface PluginRow {
  id: string;
  slug: string;
  version: string;
  tier: 1 | 2;
  status: "draft" | "awaiting_activation" | "active" | "disabled" | "rejected";
  manifestJson: unknown;
  sourceCode: string | null;
  sourcePath: string | null;
  validationErrors: Array<{
    kind: string;
    nodeType?: string;
    snippet?: string;
    location?: { line: number; column: number };
    hint: string;
  }>;
  manifestSignature: string | null;
  submittedBy: string;
  activatedBy: string | null;
  activatedAt: string | null;
  disabledBy: string | null;
  disabledAt: string | null;
  rejectedBy: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  createdAt: string;
  updatedAt: string;
  /** #1008 — what the running servers make of `status` (admin-core ops/plugins/health.ts). */
  health: {
    state: "running" | "failing" | "awaiting_approval" | "unreported" | "not_running";
    servers: { loaded: number; failing: number };
    awaitingCapabilities: string[];
    awaitingRelease: boolean;
    problem: PluginErrorSummary | null;
    recentErrors: PluginErrorSummary[];
    consumerBackoff: { consecutiveFailures: number; nextRetryAt: string; lastError: string } | null;
    /** #1998 — with its draft-feed pass's progress and expected end. */
    consumerRebuild?: {
      resumable: boolean;
      since: string;
      done?: number;
      total?: number;
      expectedEndAt?: string | null;
    } | null;
    unscheduledWorkers: { workerName: string; cron: string; reason: string }[];
    callCost: {
      since: string | null;
      calls: number;
      totalMs: number;
      ops: { op: string; calls: number; totalMs: number; maxMs: number }[];
    };
  };
  /** Plugins that must be active before this one can be activated. */
  requiresPlugins: string[];
  /** Active plugins that require this one (it cannot be disabled while any runs). */
  requiredBy: string[];
  /** #1267 — what a release-signed plugin asks for beyond the Owner's approval; it does not run until approved. */
  unapprovedCapabilities: string[];
  /** #1332 — this release's manifest is not the one the Owner approved; it does not run until approved. */
  releaseUnapproved: boolean;
}

interface PluginErrorSummary {
  phase: string;
  errorClass: "transient" | "plugin" | "core";
  message: string;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  report: "none" | "local" | "queued" | "sent" | "failed";
}

/** #1008 — a plugin found on disk that failed verification, so it is not installed. */
interface DiscoveryFailure extends PluginErrorSummary {
  slug: string;
}

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, "settings.write");
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, locals.ctx, "plugins.list", {});
  // An empty list here would read as "no plugins installed" (CLAUDE.md §2).
  if (!r.ok) {
    error(500, `Could not list plugins: ${"message" in r.error ? r.error.message : r.error.kind}`);
  }
  const value = r.value as { plugins: PluginRow[]; discoveryFailures: DiscoveryFailure[] };
  const plugins = value.plugins.map((p) => ({
    ...p,
    artifactDigest:
      p.tier === 2 ? externalArtifactDigest(p.manifestJson, p.sourceCode ?? "") : undefined,
    // #1332 — what an approval of a shipped plugin's release binds to.
  }));
  const tier1 = plugins.filter((p) => p.tier === 1);
  const tier2Active = plugins.filter((p) => p.tier === 2 && p.status === "active");
  const tier2AwaitingActivation = plugins.filter(
    (p) => p.tier === 2 && p.status === "awaiting_activation",
  );
  const tier2Failed = plugins.filter((p) => p.tier === 2 && p.status === "draft");
  const tier2Disabled = plugins.filter((p) => p.tier === 2 && p.status === "disabled");
  const tier2Rejected = plugins.filter((p) => p.tier === 2 && p.status === "rejected");
  // #1735 — each plugin's daily mail cap: the approved one and the Owner's.
  const caps = await execute(registry, adapter, locals.ctx, "plugins.list_mail_caps", {});
  if (!caps.ok)
    error(500, `Could not read the plugins' daily mail caps: ${describeError(caps.error)}`);
  // #1990 — the external data sources of the active plugins and where each stands.
  const sources = await execute(registry, adapter, locals.ctx, "plugin_sources.list", {});
  if (!sources.ok)
    error(500, `Could not read the plugins' external sources: ${describeError(sources.error)}`);
  return {
    sources: (sources.value as { sources: PluginSourceView[] }).sources,
    mailCaps: (caps.value as { plugins: PluginMailCapEntry[] }).plugins,
    tier1,
    tier2Active,
    tier2AwaitingActivation,
    tier2Failed,
    tier2Disabled,
    tier2Rejected,
    discoveryFailures: value.discoveryFailures,
  };
};

export const actions: Actions = {
  activate: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const slug = form.get("slug");
    if (typeof slug !== "string" || !slug) return fail(400, { error: "slug required" });
    const { adapter, registry } = getQueryContext();

    // Step 1 — prepare: validate state + emit DDL (or signal re-enable).
    const prep = await execute(registry, adapter, locals.ctx, "plugins.prepare_activation", {
      slug,
    });
    if (!prep.ok) {
      return fail(400, { error: `prepare failed: ${prep.error.kind}` });
    }
    const prepared = prep.value as {
      pluginId: string;
      version: string;
      artifactDigest: string | null;
      schemaName: string;
      appliedSql: string;
      isReEnable: boolean;
      provisionedByLoader: boolean;
    };
    if (
      prepared.artifactDigest !== null &&
      form.get("artifactDigest") !== prepared.artifactDigest
    ) {
      return fail(409, {
        error:
          "This plugin changed since you opened the page. Review the current source before approving.",
      });
    }
    // Release-signed plugins provision their own schemas when the host
    // loads them (step 4), so the caller runs no DDL and passes none.
    const callerProvisions = !prepared.isReEnable && !prepared.provisionedByLoader;

    // Step 2 — provision the cms_public schema.
    if (callerProvisions) {
      try {
        await adapter.provisionPluginPublicSchema({
          pluginId: prepared.pluginId,
          sql: prepared.appliedSql,
        });
      } catch (e) {
        return fail(500, {
          error: `cms_public provisioning failed: ${(e as Error).message}`,
        });
      }
    }

    // Step 3 — commit: record migration row + flip status + create
    // per-plugin actor row. On commit failure, drop the public schema
    // we just created so cms_public doesn't leak.
    const commit = await execute(registry, adapter, locals.ctx, "plugins.activate", {
      slug,
      artifactDigest: form.get("artifactDigest") || undefined,
      schemaName: callerProvisions ? prepared.schemaName : undefined,
      appliedSql: callerProvisions ? prepared.appliedSql : undefined,
      version: callerProvisions ? prepared.version : undefined,
    });
    if (!commit.ok) {
      // Provisioning is idempotent. Preserve tables on a stale/failed commit:
      // they may contain a previous installation's data or belong to a concurrent activation.
      return fail(400, { error: `commit failed: ${commit.error.kind}` });
    }
    // Step 4 — put it in the running host. The loader only RECORDS a
    // discovered plugin; without this the row would say active while
    // nothing of the plugin was actually loaded until the next restart.
    const live = await loadActivatedPlugin(slug);
    if (!live.loaded) {
      return {
        ok: true,
        message: `Activated ${slug}, but it could not be loaded on this server (${live.reason}). It stays active; its health below shows the error — use "Reload on all servers" once the cause is fixed.`,
      };
    }
    return { ok: true, message: `Activated ${slug}.` };
  },
  // Re-enable without a host restart. Boot skips a disabled plugin
  // entirely now, so this is a real load, not just un-flagging: the
  // row flips here and the host picks the plugin up right after.
  reenable: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const slug = String(form.get("slug") ?? "");
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "plugins.activate", {
      slug,
      artifactDigest: form.get("artifactDigest") || undefined,
    });
    if (!r.ok) {
      const message =
        typeof r.error === "object" && r.error && "message" in r.error
          ? String((r.error as { message: unknown }).message)
          : "re-enable failed";
      return fail(400, { error: message });
    }
    const live = await loadActivatedPlugin(slug);
    if (!live.loaded) {
      return {
        ok: true,
        message: `Re-enabled ${slug}, but it could not be loaded on this server (${live.reason}). It stays enabled; its health below shows the error — use "Reload on all servers" once the cause is fixed.`,
      };
    }
    return { ok: true, message: `Plugin ${slug} re-enabled.` };
  },

  // #1008 — retry an active plugin that failed to load, on every server.
  reload: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const slug = form.get("slug");
    if (typeof slug !== "string" || !slug) return fail(400, { error: "slug required" });
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "plugins.reload", { slug });
    if (!r.ok) {
      return fail(400, {
        error: "message" in r.error ? String(r.error.message) : r.error.kind,
      });
    }
    return {
      ok: true,
      message: `Reloading ${slug} on every server. This server has retried already; the others follow on their next request.`,
    };
  },
  disable: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const slug = form.get("slug");
    if (typeof slug !== "string" || !slug) return fail(400, { error: "slug required" });
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "plugins.disable", { slug });
    if (!r.ok) return fail(400, { error: r.error.kind });
    return { ok: true, message: `Disabled ${slug}.` };
  },
  reject: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const slug = form.get("slug");
    const reason = form.get("reason");
    if (typeof slug !== "string" || !slug) return fail(400, { error: "slug required" });
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "plugins.reject", {
      slug,
      reason: typeof reason === "string" ? reason : undefined,
    });
    if (!r.ok) return fail(400, { error: r.error.kind });
    return { ok: true, message: `Rejected ${slug}.` };
  },
  revalidate: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const slug = form.get("slug");
    if (typeof slug !== "string" || !slug) return fail(400, { error: "slug required" });
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "plugins.revalidate", { slug });
    if (!r.ok) return fail(400, { error: r.error.kind });
    return { ok: true, message: `Revalidated ${slug}.` };
  },
  // #1990 — a plugin's external source: fetch it now or try it without
  // saving, pause or resume it, and decide on a result Caelo held.
  sourceRun: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const target = sourceTarget(form);
    const run = await runSourceNow(getQueryContext(), locals.ctx, {
      ...target,
      dryRun: form.get("dryRun") === "1",
    });
    if (!run.ok) return fail(400, { error: describeError(run.error) });
    const message = describeSourceRun(target.source, run.value);
    return run.value.outcome === "failed" ? fail(502, { error: message }) : { ok: true, message };
  },
  sourcePause: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const target = sourceTarget(form);
    const paused = form.get("paused") === "1";
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "plugin_sources.set_paused", {
      ...target,
      paused,
    });
    if (!r.ok) return fail(400, { error: describeError(r.error) });
    return {
      ok: true,
      message: paused
        ? `"${target.source}" is paused. Its entries stay as they are until you resume it.`
        : `"${target.source}" fetches on its schedule again.`,
    };
  },
  sourceConfirm: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const target = sourceTarget(form);
    const run = await confirmHeldSource(getQueryContext(), locals.ctx, {
      ...target,
      digest: String(form.get("digest") ?? ""),
      // The reader whose counts this page showed: a result held anew under
      // another reader since the page loaded is not confirmed by this click.
      reader: String(form.get("reader") ?? ""),
    });
    if (!run.ok) return fail(400, { error: describeError(run.error) });
    const message = describeSourceRun(target.source, run.value);
    return run.value.outcome === "failed" ? fail(502, { error: message }) : { ok: true, message };
  },
  sourceDiscard: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    const target = sourceTarget(form);
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "plugin_sources.discard_held", {
      ...target,
      digest: String(form.get("digest") ?? ""),
    });
    if (!r.ok) return fail(400, { error: describeError(r.error) });
    return {
      ok: true,
      message: `Discarded. The entries of "${target.source}" stay as they are until its document changes.`,
    };
  },
  // #1735 — hold one plugin to fewer mails a day than approved with it, or stop doing so.
  setMailCap: async ({ request, locals }) => mailCapAction(request, locals, "set"),
  clearMailCap: async ({ request, locals }) => mailCapAction(request, locals, "clear"),
};

/** The plugin and source a source action names; the operation checks both. */
function sourceTarget(form: FormData): { pluginSlug: string; source: string } {
  return {
    pluginSlug: String(form.get("pluginSlug") ?? ""),
    source: String(form.get("source") ?? ""),
  };
}

/** Sets or clears the Owner's daily mail cap of one plugin (`plugins.set_mail_cap`). */
async function mailCapAction(request: Request, locals: App.Locals, mode: "set" | "clear") {
  requirePermission(locals, "settings.write");
  const form = await request.formData();
  const pluginId = String(form.get("pluginId") ?? "");
  const raw = String(form.get("dailyCap") ?? "").trim();
  const dailyCap = mode === "clear" ? null : Number(raw);
  if (dailyCap !== null && (raw === "" || !Number.isInteger(dailyCap))) {
    return fail(400, { error: "Enter a whole number of emails a day." });
  }
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, locals.ctx, "plugins.set_mail_cap", {
    pluginId,
    dailyCap,
  });
  if (!r.ok) return fail(400, { error: describeError(r.error) });
  const { plugin } = r.value as { plugin: PluginMailCapEntry };
  return {
    ok: true,
    message:
      dailyCap === null
        ? `${plugin.slug} may again send the ${plugin.effectiveDailyCap} emails a day approved with it.`
        : `${plugin.slug} now sends at most ${dailyCap} emails a day.`,
  };
}
