// SPDX-License-Identifier: MPL-2.0

/**
 * #1008 — what a build would ship without: active plugins that do not run.
 *
 * A plugin that failed to load stays active (the Owner's decision is never
 * undone by an error). Editing and previews keep working without it — the
 * preview says so loudly — but a site built without it lacks what it adds
 * (localized links, a consent banner, …). So:
 *
 *   - a Stage records the problems on its run and reports them (staging is
 *     where the operator looks, and it is noindex);
 *   - a production build, and Publish live of a Stage, is refused while any
 *     active plugin does not run — here or on any live server — and a Stage
 *     built while one was not running is never promoted, even after the
 *     plugin recovered: it was rendered without it.
 *
 * #1845 — the same holds for an installed plugin whose approved release
 * still declares a field #1843 removed (plugin-host
 * removed-declarations.ts): it runs, its visitor operations answer, but
 * without its change consumer or its audit page checks, so the site would
 * go live unchecked by it or with rows it no longer keeps current
 * (`kind: "runs_without"`). A version on the content feed, approved by the
 * Owner, and a new Stage clear it.
 */

import {
  LIVE_WINDOW_MS,
  pluginNotRunningReason,
  pluginRunsHere,
  pluginsRunningWithout,
  reconcilePluginHostNow,
} from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { z } from "zod";

/** One active plugin a build would lack, and why. */
export const deployPluginProblem = z.object({
  slug: z.string(),
  reason: z.string(),
  /**
   * #1845 — `runs_without`: it runs without fields its release declares
   * that #1843 removed (its checks or derived rows); absent: it does not run.
   */
  kind: z.literal("runs_without").optional(),
});
export type DeployPluginProblem = z.infer<typeof deployPluginProblem>;

/**
 * Bring this server's plugin host in line with the plugin rows before a
 * build decides on them (forced, past the request throttle), so a change
 * another instance made a moment ago is seen. Call it OUTSIDE any
 * transaction, before the build's start step: the reconcile reads the rows
 * and may load a plugin through connections of its own, which the pool
 * guard refuses from inside a transaction (#1225 — it used to run inside
 * the start step, was refused there, and the failure was swallowed).
 *
 * @returns null, or the AI-actionable refusal when it failed.
 */
export async function reconcilePluginsForBuild(): Promise<string | null> {
  try {
    await reconcilePluginHostNow();
    return null;
  } catch (e) {
    return `${e instanceof Error ? e.message : String(e)}. Nothing was built or published, because the plugin check could not see what runs on this server. Try again; if it repeats, the server log names the cause.`;
  }
}

/**
 * The active plugins that do not run: on this server (the one that would
 * build) and, from their runtime rows, on any other live server.
 *
 * Derived from the plugin rows, not only from this instance's memory: the
 * caller reconciled the host first ({@link reconcilePluginsForBuild}), and
 * every active row must then be running here — so a change another
 * instance made a moment ago, or a host that never finished booting, cannot
 * let a build through.
 *
 * Another server counts while it served a request within the live window
 * (#1361: it confirms its rows at request start; the admin has no CPU for
 * a timer between requests). One that idled longer serves nobody, so its
 * row neither blocks nor passes anything: an idle server is never read as
 * a failed one.
 */
export async function activePluginProblems(tx: TransactionRunner): Promise<DeployPluginProblem[]> {
  const active = (await tx.execute(sql`
    SELECT slug FROM plugins WHERE status = 'active' ORDER BY slug
  `)) as unknown as { slug: string }[];
  const out = new Map<string, string>();
  for (const { slug } of active) {
    if (!pluginRunsHere(slug)) {
      out.set(
        slug,
        `not running on this server: ${pluginNotRunningReason(slug) ?? "the plugin host has not loaded it"}`,
      );
    }
  }
  const elsewhere = (await tx.execute(sql`
    SELECT DISTINCT ON (r.plugin_slug) r.plugin_slug, e.message
    FROM plugin_runtime r
    JOIN plugins p ON p.slug = r.plugin_slug AND p.status = 'active'
    JOIN plugin_errors e ON e.id = r.error_id
    WHERE r.state = 'error'
      AND r.heartbeat_at > now() - ${LIVE_WINDOW_MS}::int * interval '1 millisecond'
    ORDER BY r.plugin_slug, e.last_seen_at DESC
  `)) as unknown as { plugin_slug: string; message: string }[];
  for (const row of elsewhere) {
    if (!out.has(row.plugin_slug)) {
      out.set(row.plugin_slug, `not loading on another server: ${row.message}`);
    }
  }
  const problems: DeployPluginProblem[] = [...out.entries()].map(([slug, reason]) => ({
    slug,
    reason,
  }));
  // #1845 — every server runs the approved artifact: this one's load tells.
  const activeSlugs = new Set(active.map((a) => a.slug));
  for (const p of pluginsRunningWithout()) {
    if (activeSlugs.has(p.slug) && !out.has(p.slug))
      problems.push({ slug: p.slug, reason: p.reason, kind: "runs_without" });
  }
  return problems.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** `"slug" (reason)` of each problem, joined. */
function listed(problems: ReadonlyArray<DeployPluginProblem>): string {
  return problems.map((p) => `"${p.slug}" (${p.reason})`).join("; ");
}

/** The problems split into plugins that do not run and plugins that run without part of their release. */
function byKind(problems: ReadonlyArray<DeployPluginProblem>) {
  return {
    notRunning: problems.filter((p) => p.kind !== "runs_without"),
    partly: problems.filter((p) => p.kind === "runs_without"),
  };
}

/** The refusal message for Publish live / a production build, AI-actionable. */
export function describePluginProblems(problems: ReadonlyArray<DeployPluginProblem>): string {
  const { notRunning, partly } = byKind(problems);
  const what = [
    ...(notRunning.length > 0
      ? [
          `${notRunning.length === 1 ? "an active plugin is" : `${notRunning.length} active plugins are`} not running — ${listed(notRunning)}`,
        ]
      : []),
    ...(partly.length > 0
      ? [
          `${partly.length === 1 ? "an active plugin runs" : `${partly.length} active plugins run`} without part of its release — ${listed(partly)}`,
        ]
      : []),
  ];
  const fix = [
    ...(notRunning.length > 0
      ? [
          "fix the cause, then reload it on every server (reload_plugin, or Settings → Plugins → Reload on all servers)",
        ]
      : []),
    ...(partly.length > 0
      ? [
          "ship the version on the content feed it names and have the Owner approve it, or deactivate it (Settings → Plugins), which lifts this block",
        ]
      : []),
  ];
  return (
    `Publish live is blocked: ${what.join("; ")}. ` +
    `The site would go live without what it adds. ${capitalized(fix.join("; "))}, Stage again, and publish that Stage. ` +
    "Nothing was switched off; editing keeps working."
  );
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The Stage warning for a build that ran while active plugins did not:
 * the staging site lacks what they add, and this Stage can never be
 * published. Null when every active plugin ran. Shown with the Stage
 * result (toast, Open changes, the stage_changes tool), not only on the
 * editor preview, so a successful Stage never hides it.
 */
export function describeStagedPluginProblems(
  problems: ReadonlyArray<DeployPluginProblem>,
): string | null {
  if (problems.length === 0) return null;
  const { notRunning, partly } = byKind(problems);
  const parts: string[] = [];
  if (notRunning.length > 0)
    parts.push(
      `This Stage was built without ${notRunning.length === 1 ? "an active plugin" : `${notRunning.length} active plugins`}: ${listed(notRunning)}. ` +
        "The staging site lacks what they add, and Publish live will refuse this Stage. " +
        "Fix the cause, reload the plugin (reload_plugin, or Settings → Plugins → Reload on all servers), then Stage again.",
    );
  if (partly.length > 0)
    parts.push(
      `This Stage was built while ${partly.length === 1 ? "an active plugin ran" : `${partly.length} active plugins ran`} without part of ${partly.length === 1 ? "its" : "their"} release: ${listed(partly)}. ` +
        "Its audit lacks their checks, and Publish live will refuse this Stage. " +
        "Once the Owner approved the new version, Stage again.",
    );
  return parts.join(" ");
}

/**
 * Why a Stage run may not be promoted: it was built while active plugins
 * were not running (recorded on the run), or it records nothing — a run
 * from before plugin health was recorded (NULL) or with an unreadable
 * value — so whether it is complete is unknown. Null when it may.
 */
export function stagedWithoutPlugins(recorded: unknown): string | null {
  const parsed = z.array(deployPluginProblem).safeParse(recorded);
  if (!parsed.success) {
    return (
      "This Stage was built before Caelo recorded whether every active plugin ran, so it may lack a plugin's output. " +
      "Stage again, then publish the new Stage."
    );
  }
  if (parsed.data.length === 0) return null;
  const { notRunning, partly } = byKind(parsed.data);
  const parts: string[] = [];
  if (notRunning.length > 0)
    parts.push(
      `This Stage was built while ${notRunning.map((p) => `"${p.slug}"`).join(", ")} ${notRunning.length === 1 ? "was" : "were"} not running, so it lacks ${notRunning.length === 1 ? "that plugin's" : "those plugins'"} output.`,
    );
  if (partly.length > 0)
    parts.push(
      `This Stage was built while ${partly.map((p) => `"${p.slug}"`).join(", ")} ran without part of ${partly.length === 1 ? "its" : "their"} release, so its audit lacks ${partly.length === 1 ? "that plugin's" : "those plugins'"} checks.`,
    );
  return `${parts.join(" ")} Stage again once they run in full (get_plugin shows their health), then publish the new Stage.`;
}
