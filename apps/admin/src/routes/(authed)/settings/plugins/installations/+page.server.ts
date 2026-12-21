// SPDX-License-Identifier: MPL-2.0

import { describeManifestChanges } from "@caelo-cms/admin-core";
import { activateApprovedExternalPlugin, storedManifestOf } from "@caelo-cms/plugin-host";
import {
  adminPanelOperations,
  externalCapabilityRefusal,
  externalDeclarationRefusals,
  externalUrlSlotRefusal,
  type PluginMailDecl,
} from "@caelo-cms/plugin-sdk";
import {
  describePluginOperations,
  execute,
  pluginOperationAllowlistRefusal,
} from "@caelo-cms/query-api";
import { fail } from "@sveltejs/kit";
import { diffLines } from "#lib/line-diff.js";
import { groupInstallations, versionOf } from "#lib/plugin-installations.js";
import { assertCsrfToken } from "#lib/server/csrf.js";
import { requirePermission } from "#lib/server/guards.js";
import { readPluginPackage } from "#lib/server/plugin-package.js";
import { getQueryContext } from "#lib/server/query.js";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, "plugins.install");
  const { adapter, registry } = getQueryContext();
  const result = await execute(registry, adapter, locals.ctx, "plugins.list_installations", {});
  if (!result.ok) throw new Error("Could not load plugin installation reviews");
  const rows = (
    result.value as {
      installations: {
        id: string;
        pluginId: string;
        slug: string;
        artifactDigest: string;
        currentStateDigest: string;
        status: string;
        origin: string;
        manifest: unknown;
        source: string;
        currentManifest: unknown;
        currentStatus: string;
        feedCost: string[] | null;
        installed: boolean;
        submittedAt: string;
        submittedBy: string | null;
        approvedAt: string | null;
        approvedBy: string | null;
      }[];
    }
  ).installations;
  const items = rows.map((row) => {
    // Epic #1893 — an artifact staged before this release may be of
    // manifest format 1: shown as refused with the rebuild, so one old
    // package does not take the whole page down.
    const stored = storedManifestOf(row.manifest);
    if (!stored.ok)
      return {
        kind: "refused" as const,
        id: row.id,
        pluginId: row.pluginId,
        slug: row.slug,
        version: versionOf(row.manifest),
        installed: row.installed,
        status: row.status,
        currentStatus: row.currentStatus,
        artifactDigest: row.artifactDigest,
        submittedAt: row.submittedAt,
        submittedBy: row.submittedBy,
        approvedAt: row.approvedAt,
        approvedBy: row.approvedBy,
        refusal: stored.refusal,
      };
    const manifest = stored.manifest;
    return {
      kind: "reviewable" as const,
      ...row,
      version: manifest.version,
      manifest,
      // #1729 — requested access no runtime-installed plugin can be granted
      // yet: approval would be refused, so the page says why instead of
      // offering it.
      unavailable: [
        ...(manifest.requestedCapabilities ?? []).map((capability) =>
          externalCapabilityRefusal(capability),
        ),
        // #1737 — a declaration no runtime-installed plugin can make yet.
        ...externalDeclarationRefusals(manifest),
        // A URL slot no runtime-installed plugin can claim (Q7 A).
        ...(manifest.urlContributions ?? []).map((claim) =>
          externalUrlSlotRefusal(claim.slot, manifest.urlTables !== undefined),
        ),
        // An allowlist naming an operation no plugin can call is refused
        // at approval too; a package staged before that check says so here.
        (manifest.requestedCapabilities ?? []).includes("cms_admin")
          ? pluginOperationAllowlistRefusal(
              registry,
              manifest.capabilityConstraints?.cms_admin?.operations ?? [],
            )
          : null,
      ].filter((refusal): refusal is string => refusal !== null),
      // #1729 — the core operations a cms_admin grant lets the plugin
      // call, by domain and by read or write (decision Q9), from the
      // markers of the operations this admin runs.
      cmsOperations: (manifest.requestedCapabilities ?? []).includes("cms_admin")
        ? describePluginOperations(
            registry,
            manifest.capabilityConstraints?.cms_admin?.operations ?? [],
          )
        : null,
      // The admin pages the Owner approves with this package: who may
      // open each one and which of the plugin's operations it can run.
      panels: (manifest.adminPanels ?? []).map((panel) => ({
        slug: panel.slug,
        title: panel.title,
        description: panel.description,
        permission: panel.permission,
        operations: [...new Set(adminPanelOperations(panel).map((o) => o.operation))],
      })),
      // #1729 (Q8 A) — the daily AI spending the Owner approves with this
      // exact package, in dollars; the ledger holds the plugin to it.
      aiDailyCapUsd: dollars(manifest.capabilityConstraints?.ai_provider?.maxDailyCostMicrocents),
      // #1735 — every mail the plugin can send, as its recipient reads it,
      // with who gets it.
      mails: Object.entries(manifest.mails ?? {}).map(([name, m]) => ({
        name,
        to: mailRecipientLabel(m.to),
        subject: m.template.subject,
        body: m.template.text,
        linkLabel: typeof m.link === "object" ? m.link.label : null,
      })),
      // #1735 — how many declared mails it may send in any 24 hours.
      mailDailyCap: manifest.capabilityConstraints?.email?.maxDailySends ?? null,
      // The editor toolbar items, with the text their "ask the AI"
      // buttons put into the chat composer.
      toolbarItems: (manifest.editorToolbar ?? []).map((item) => ({
        id: item.id,
        title: item.title,
        permission: item.permission,
        operation: item.operation,
        prompts: (item.prompts ?? []).map((p) => ({ label: p.label, text: p.text })),
      })),
    };
  });
  // #2047 — one entry per plugin. An update waiting for review shows what it
  // declares differently from the running version (the #1420 dialog's
  // words) and what changed in its code.
  const plugins = groupInstallations(items).map((entry) => {
    const { current, waiting } = entry;
    const update =
      current?.kind === "reviewable" && waiting?.kind === "reviewable"
        ? {
            fromVersion: current.version,
            changes: describeManifestChanges(current.manifest, waiting.manifest),
            code: diffLines(current.source, waiting.source),
          }
        : null;
    return { ...entry, update };
  });
  return { plugins };
};
/** Who a declared mail goes to, in the Owner's words. */
function mailRecipientLabel(to: PluginMailDecl["to"]): string {
  if ("team" in to) return "your team (the addresses you set)";
  if ("recipient" in to) return "each person on a list the plugin keeps";
  return "the visitor, at the address they gave";
}
/** Microcents as dollars; below a cent with four decimals, so a small cap does not read "$0.00". */
function dollars(microcents: number | undefined): string | null {
  if (microcents === undefined) return null;
  return (microcents / 1e8).toFixed(microcents < 1_000_000 ? 4 : 2);
}
function message(error: unknown): string {
  return typeof error === "object" && error && "message" in error
    ? String(error.message)
    : "Installation request failed";
}
export const actions: Actions = {
  stage: async ({ request, locals }) => {
    requirePermission(locals, "plugins.install");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const file = form.get("package");
    if (!(file instanceof File) || file.size > 20_000_000)
      return fail(400, { error: "Choose a plugin package JSON file smaller than 20 MB." });
    let artifact: unknown;
    try {
      artifact = await readPluginPackage(file);
    } catch {
      return fail(400, { error: "Invalid package JSON or compressed package." });
    }
    const { adapter, registry } = getQueryContext();
    const staged = await execute(
      registry,
      adapter,
      locals.ctx,
      "plugins.stage_installation",
      artifact,
    );
    if (!staged.ok) return fail(400, { error: message(staged.error) });
    // #1845 — the measurement before activation ran with the upload.
    const { refusal, unfinished } = staged.value as {
      refusal: string | null;
      unfinished: string | null;
    };
    if (refusal !== null || unfinished !== null)
      return fail(409, {
        error:
          refusal !== null
            ? `Package submitted, but it cannot be approved: ${refusal}`
            : `Package submitted, but its measurement could not finish: ${unfinished}`,
      });
    return {
      ok: true,
      message: "Package submitted. Review its source and requested access below.",
    };
  },
  approve: async ({ request, locals }) => {
    requirePermission(locals, "plugins.install");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const installationId = String(form.get("installationId") ?? "");
    const { adapter, registry } = getQueryContext();
    const approved = await execute(registry, adapter, locals.ctx, "plugins.approve_installation", {
      installationId,
      artifactDigest: form.get("artifactDigest"),
      expectedStateDigest: form.get("expectedStateDigest"),
      capabilities: form.getAll("capability"),
    });
    if (!approved.ok) return fail(409, { error: message(approved.error) });
    const live = await activateApprovedExternalPlugin(installationId);
    if (!live.loaded)
      return fail(409, { error: `Approval recorded; activation did not complete: ${live.reason}` });
    return { ok: true, message: "Approved package is running." };
  },
  retry: async ({ request, locals }) => {
    requirePermission(locals, "plugins.install");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const live = await activateApprovedExternalPlugin(String(form.get("installationId") ?? ""));
    if (!live.loaded) return fail(409, { error: `Activation did not complete: ${live.reason}` });
    return { ok: true, message: "Approved package is running." };
  },
  revoke: async ({ request, locals }) => {
    requirePermission(locals, "plugins.install");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const { adapter, registry } = getQueryContext();
    const revoked = await execute(registry, adapter, locals.ctx, "plugins.revoke_capability", {
      installationId: form.get("installationId"),
      capability: form.get("capability"),
    });
    if (!revoked.ok) return fail(409, { error: message(revoked.error) });
    // The op stops a disabled plugin in the running host after its commit.
    const result = revoked.value as { slug: string; disabled: boolean };
    return {
      ok: true,
      message: result.disabled
        ? "Access revoked. The plugin is disabled; its data is preserved."
        : "Update access revoked. The running version is unchanged.",
    };
  },
};
