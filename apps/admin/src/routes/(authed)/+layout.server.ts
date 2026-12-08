// SPDX-License-Identifier: MPL-2.0

import { execute } from "@caelo-cms/query-api";
import type { InstallAiMode } from "@caelo-cms/shared";
import { error, redirect } from "@sveltejs/kit";
import { pluginNavLinks } from "#lib/plugin-panels.js";
import { activePluginPanels } from "#lib/server/plugin-panels.js";
import { getQueryContext } from "#lib/server/query.js";
import type { LayoutServerLoad } from "./$types";

/**
 * Permission-aware payload for the AppShell sidebar. Reads from the
 * already-resolved session in locals (populated by hooks.server.ts).
 * Unauthenticated users are bounced to /login.
 *
 * v0.11.4 (issue #76 follow-up) — the legacy /onboarding tour was
 * removed. Caelo is a chat-first product per CLAUDE.md §1A: the
 * operator opens /edit and describes outcomes, and the AI captures
 * site identity + builds the page from those outcomes. There's no
 * forms-based onboarding step. The `users.onboarded_at` column
 * remains but is no longer gate-checked anywhere — kept for
 * historical compatibility and to avoid a destructive migration on
 * dogfood installs.
 *
 * P18 — first-run AI provider check: if no AI provider is configured
 * anywhere (DB-stored OR env-fallback), redirect to the /welcome/ai
 * wizard (pick provider → paste key → land in chat) instead of
 * hitting "AI provider not configured" the first time they open
 * chat. The full management surface stays at /settings/ai; the
 * wizard links to it. Once any provider is configured, this check
 * is a one-query no-op per request.
 *
 * #1460 — the Owner's stored choice to run without a key (Power-MCP only)
 * counts as configured: no redirect. `aiMode` goes to every page so the chat
 * panel and the settings pages follow it; the load runs on every navigation,
 * so a key saved under Settings → AI reaches them at once.
 */

const AI_REDIRECT_ALLOWED_PREFIXES = [
  "/design/fonts", // Core font management and previews work before AI/provider setup.
  "/settings/ai", // landing page itself + sub-routes
  "/settings", // other Owner-only setup screens (deployments etc.)
  "/logout",
  "/api/", // any internal endpoints
];

function pathExempt(pathname: string): boolean {
  return AI_REDIRECT_ALLOWED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

export const load: LayoutServerLoad = async ({ locals, url }) => {
  if (!locals.user) throw redirect(303, "/login");

  const { adapter, registry } = getQueryContext();
  // #1853 — the AI mode and the spend badge in one transaction.
  const shell = await execute(registry, adapter, locals.ctx, "admin_shell.read", { spendDays: 7 });
  if (!shell.ok) throw error(500, "Could not read the AI mode (admin_shell.read).");
  const { mode: aiMode, spend } = shell.value as {
    mode: InstallAiMode;
    spend: { costMicrocents: number; days: number } | null;
  };

  // P18 — block all non-/settings routes until the Owner decided how this
  // install gets its AI. Skip the check on routes the Owner needs to reach
  // to fix the problem (anything under /settings) so we don't loop. The
  // pathname is read whatever the mode: that read is what reruns this load
  // on every navigation, so an open tab follows a key saved in another one.
  const exempt = pathExempt(url.pathname);
  if (aiMode === "unset" && !exempt) throw redirect(303, "/welcome/ai");

  // Live "AI spend — last 7 days" readout for the top bar. Best-effort: a
  // failed spend read answers null, and the badge is left out.
  // Microcents are 1e-8 USD.
  const aiSpend7d = spend
    ? {
        display: `$${(spend.costMicrocents / 1e8).toFixed(2)}`,
        costMicrocents: spend.costMicrocents,
        days: spend.days,
      }
    : null;

  return {
    permissions: [...locals.user.permissions].sort(),
    aiMode,
    aiSpend7d,
    // The admin pages active plugins declare, as far as this viewer may
    // open them. Read from the running host: an inactive plugin is not
    // loaded, so its pages are not listed.
    pluginNav: pluginNavLinks(activePluginPanels(), locals.user.permissions),
  };
};
