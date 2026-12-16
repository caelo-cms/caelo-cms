// SPDX-License-Identifier: MPL-2.0

/**
 * Owner queue for plugin proposals (activate / uninstall /
 * revoke_capability) that wait for a decision — the ones an external
 * agent queued over the Power-MCP, where there is no in-chat card. Approve
 * dispatches to the row's own executor; an approved activation is then
 * loaded into the running host, exactly as the in-chat gated tool does.
 * Approving needs `plugins.install` as well as `settings.write`.
 */

import { loadActivatedPlugin } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { error, fail } from "@sveltejs/kit";
import { assertCsrfToken } from "#lib/server/csrf.js";
import { requireApproverPermission, requirePermission } from "#lib/server/guards.js";
import { getQueryContext } from "#lib/server/query.js";
import type { Actions, PageServerLoad } from "./$types";

interface Proposal {
  id: string;
  kind: "activate" | "uninstall" | "revoke_capability" | "approve_release" | "apply_source_result";
  proposedBy: string;
  preview: Record<string, unknown>;
  createdAt: string;
}

function messageOf(e: unknown, fallback: string): string {
  return typeof e === "object" && e && "message" in e
    ? String((e as { message: unknown }).message)
    : fallback;
}

export const load: PageServerLoad = async ({ locals }) => {
  requirePermission(locals, "settings.write");
  const { adapter, registry } = getQueryContext();
  const r = await execute(registry, adapter, locals.ctx, "plugins.list_pending_actions", {});
  // An approval queue that fails to load must not read as "nothing pending".
  if (!r.ok) throw error(500, messageOf(r.error, "could not load pending plugin proposals"));
  return { proposals: (r.value as { proposals: Proposal[] }).proposals };
};

export const actions: Actions = {
  approve: async ({ request, locals }) => {
    // Reading the queue needs settings.write; approving needs what the
    // executor declares (#589) — activating runs code, uninstalling drops
    // data, revoking disables, so it includes plugins.install.
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const proposalId = String(form.get("proposalId") ?? "");
    const { adapter, registry } = getQueryContext();
    // The row's kind picks the executor. Read it server-side: the chat's
    // proposal card posts only the proposalId.
    const pending = await execute(registry, adapter, locals.ctx, "plugins.list_pending_actions", {
      limit: 200,
    });
    if (!pending.ok) return fail(500, { error: messageOf(pending.error, "approve failed") });
    const kind = (pending.value as { proposals: Proposal[] }).proposals.find(
      (p) => p.id === proposalId,
    )?.kind;
    if (!kind) return fail(404, { error: "That proposal is no longer pending." });
    const executor =
      kind === "activate" ? "plugins.execute_activation" : "plugins.execute_proposal";
    requireApproverPermission(locals, registry, executor);
    const r = await execute(registry, adapter, locals.ctx, executor, { proposalId });
    if (!r.ok) return fail(400, { error: messageOf(r.error, "approve failed") });
    const v = r.value as { slug: string };
    if (kind === "approve_release") {
      const live = await loadActivatedPlugin(v.slug);
      return {
        ok: true,
        message: live.loaded
          ? `"${v.slug}" runs again.`
          : `Approved, but "${v.slug}" could not load on this server (${live.reason}). Settings → Plugins shows the error.`,
      };
    }
    if (kind === "activate") {
      const live = await loadActivatedPlugin(v.slug);
      if (!live.loaded) {
        return {
          ok: true,
          message: `"${v.slug}" is activated but could not load on this server (${live.reason}). It stays active; Settings → Plugins shows the error and "Reload on all servers".`,
        };
      }
      return { ok: true, message: `"${v.slug}" is activated and running.` };
    }
    // A revoke that disabled the plugin already hot-updated the host
    // inside plugins.execute_proposal.
    return { ok: true, message: "Applied." };
  },
  reject: async ({ request, locals }) => {
    requirePermission(locals, "settings.write");
    const form = await request.formData();
    await assertCsrfToken(form, locals);
    const proposalId = String(form.get("proposalId") ?? "");
    const reason = form.get("reason") ? String(form.get("reason")) : undefined;
    const { adapter, registry } = getQueryContext();
    const r = await execute(registry, adapter, locals.ctx, "plugins.reject_proposal", {
      proposalId,
      ...(reason ? { reason } : {}),
    });
    if (!r.ok) return fail(400, { error: messageOf(r.error, "reject failed") });
    return { ok: true, message: "Proposal rejected." };
  },
};
