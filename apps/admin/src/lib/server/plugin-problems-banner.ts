// SPDX-License-Identifier: MPL-2.0

/**
 * #1008 — the editor preview says so when an active plugin does not run.
 *
 * A plugin that failed to load on this server stays active (its Owner's
 * decision), and the preview keeps rendering — editors keep working — but
 * the page then lacks that plugin's contribution (localized links, consent
 * banner, …). A preview that silently looks "fine" would be exactly the
 * hidden fallback CLAUDE.md §2 rules out, so the preview document carries a
 * banner naming each such plugin and the way out. Publish live refuses the
 * same state (admin-core deploy gate). Preview documents only — published
 * output never gets it. #1087: a plugin that is loaded but whose call failed
 * while the page rendered is listed the same way. #1845: so is an installed
 * plugin whose release still declares a field #1843 removed: it renders,
 * but runs without that part, and Publish live refuses.
 */

import type { PluginNotRunning, PluginRunningWithout } from "@caelo-cms/plugin-host";

/**
 * One plugin the preview is missing: active but not loaded on this server
 * (#1008), or loaded but its call failed while this page rendered (#1087,
 * `kind: "render-failed"`, from `pages.render_preview`'s `pluginFailures`).
 */
export interface PreviewPluginProblem extends PluginNotRunning {
  readonly kind?: "not-running" | "render-failed" | "runs-without";
}

/** Both kinds in one list, for the banner. */
export function previewPluginProblems(
  notRunning: ReadonlyArray<PluginNotRunning>,
  renderFailures: ReadonlyArray<{ slug: string; reason: string }> | undefined,
  runningWithout: ReadonlyArray<PluginRunningWithout> = [],
): PreviewPluginProblem[] {
  return [
    ...notRunning.map((p) => ({ ...p, kind: "not-running" as const })),
    ...(renderFailures ?? []).map((p) => ({ ...p, kind: "render-failed" as const })),
    ...runningWithout.map((p) => ({
      slug: p.slug,
      reason: p.reason,
      kind: "runs-without" as const,
    })),
  ];
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function describeProblem(p: PreviewPluginProblem): string {
  const slug = `<strong>${escapeHtml(p.slug)}</strong>`;
  // #1420 — nothing failed: the reason's advice is for the AI, and a reload
  // is exactly what does not help.
  if (p.waitsForOwner) return `<li>${slug} is stopped until its new release is approved.</li>`;
  const what =
    p.kind === "render-failed"
      ? "runs on this server but failed while rendering this page"
      : p.kind === "runs-without"
        ? "runs without part of its release"
        : "is active but could not be loaded on this server";
  return `<li>${slug} ${what}: ${escapeHtml(p.reason)}</li>`;
}

// The preview frame is sandboxed, so a link here could not leave it: the
// action lives in the strip above the preview (#1420).
const APPROVE_HINT = "“Review” in the bar above the preview approves it.";
const RELOAD_HINT = "Settings → Plugins shows the error and has “Reload on all servers”.";
const NEW_VERSION_HINT =
  "Settings → Plugins shows what it lacks; its new version, once approved, ends it.";

/** The banner markup for `problems`, or "" when every active plugin runs. */
export function pluginProblemsBanner(problems: ReadonlyArray<PreviewPluginProblem>): string {
  if (problems.length === 0) return "";
  const items = problems.map(describeProblem).join("");
  const plural = new Set(problems.map((p) => p.slug)).size > 1;
  // #1845 — nothing is missing from the page: the plugin renders, its
  // checks or derived rows do not run.
  const partly = problems.every((p) => p.kind === "runs-without");
  const heading = partly
    ? `${plural ? "Plugins run" : "A plugin runs"} without part of ${plural ? "their releases" : "its release"}; ` +
      `the page shows everything ${plural ? "they add" : "it adds"}. ` +
      `Publish live is blocked until ${plural ? "their new versions are" : "its new version is"} approved.`
    : `This preview is missing ${plural ? "plugins" : "a plugin"}, ` +
      `so the page is shown without ${plural ? "their contributions" : "its contribution"}. ` +
      `Publish live is blocked until ${plural ? "they work" : "it works"}.`;
  const hint = problems.every((p) => p.waitsForOwner)
    ? APPROVE_HINT
    : partly
      ? NEW_VERSION_HINT
      : RELOAD_HINT;
  return (
    `<div data-caelo-plugin-problems role="alert" style="position:sticky;top:0;z-index:2147483647;` +
    `margin:0;padding:10px 14px;background:#7f1d1d;color:#fff;font:14px/1.4 system-ui,sans-serif">` +
    `<p style="margin:0 0 4px;font-weight:600">${heading}</p>` +
    `<ul style="margin:0 0 4px 18px;padding:0">${items}</ul>` +
    `<p style="margin:0">${hint}</p></div>`
  );
}

/** `html` with the banner right after `<body …>` (or prepended without one). */
export function withPluginProblemsBanner(
  html: string,
  problems: ReadonlyArray<PreviewPluginProblem>,
): string {
  const banner = pluginProblemsBanner(problems);
  if (banner === "") return html;
  const body = /<body\b[^>]*>/i.exec(html);
  if (!body) return banner + html;
  const at = body.index + body[0].length;
  return html.slice(0, at) + banner + html.slice(at);
}
