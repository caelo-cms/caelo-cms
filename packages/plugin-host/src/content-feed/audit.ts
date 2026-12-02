// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 2) — the Stage audit on the content feed, the host's side.
 *
 * A plugin's page checks come from its feed answers (`findings`), stored
 * per plugin and page (`plugin_feed_findings`): the audit reads them and
 * calls no plugin for them. Its checks that span pages, or read the Stage's
 * own index, are ONE call per Stage audit (`siteAuditOperation`, through the
 * audit's call ledger, #1842).
 *
 * The audit waits for a plugin that is catching up (its full pass runs,
 * after activation, a new version, new settings or its own request): its
 * findings of the staged pages are not all there yet. The quality audit's
 * job starts only once no feed plugin catches up ({@link feedAuditWait});
 * until then the audit stays queued and says for whom it waits.
 */

import { execute } from "@caelo-cms/query-api";
import { describeFeedWait, type ExecutionContext } from "@caelo-cms/shared";
import { hostInfra, hostSystemActorId, isPluginDisabled, loadedPlugins } from "../dispatch.js";
import { stagePageSubscribers } from "./subscribers.js";

/** A plugin whose checks the Stage audit runs on the feed's terms. */
export interface FeedAuditContributor {
  readonly slug: string;
  /** Its page findings come from the content feed (it subscribes to the staged pages). */
  readonly feed: boolean;
  /** It declares the one whole-site call (`siteAuditOperation`). */
  readonly siteAudit: boolean;
}

/**
 * The active plugins the audit reads feed findings from or calls once for
 * the whole site, sorted by slug.
 */
export function feedAuditContributors(): FeedAuditContributor[] {
  const feed = new Set(stagePageSubscribers().map((s) => s.plugin.slug));
  return loadedPlugins
    .all()
    .filter((lp) => !isPluginDisabled(lp.slug))
    .map((lp) => ({
      slug: lp.slug,
      feed: feed.has(lp.slug),
      siteAudit: typeof lp.definition.siteAuditOperation === "string",
    }))
    .filter((c) => c.feed || c.siteAudit)
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

/** A plugin the audit waits for, with its full pass's progress. */
export interface FeedAuditWait {
  readonly pluginId: string;
  readonly slug: string;
  /** Why its full pass runs. */
  readonly reason: "new" | "version" | "settings" | "request" | "stage" | null;
  readonly done: number;
  readonly total: number;
}

/** One plugin's feed state, as `content_feed.status` reports it. */
export interface FeedStatus {
  readonly pluginId: string;
  readonly slug: string;
  readonly state: "caught_up" | "catching_up" | "waiting_for_stage" | "failed";
  readonly reason: FeedAuditWait["reason"];
  readonly done: number;
  readonly total: number;
  readonly error: string | null;
}

const systemCtx = (): ExecutionContext => ({
  actorId: hostSystemActorId(),
  actorKind: "system",
  requestId: "content-feed-audit",
});

async function op<T>(name: string, input: unknown): Promise<T> {
  const infra = hostInfra();
  const r = await execute(infra.registry, infra.adapter, systemCtx(), name, input);
  if (!r.ok)
    throw new Error(`${name}: ${"message" in r.error ? String(r.error.message) : r.error.kind}`);
  return r.value as T;
}

/** The feed state of every active subscriber (one statement). */
export async function feedStatuses(): Promise<FeedStatus[]> {
  const subs = stagePageSubscribers();
  if (subs.length === 0) return [];
  const r = await op<{ plugins: FeedStatus[] }>("content_feed.status", {
    plugins: subs.map((s) => ({ pluginId: s.plugin.pluginId, slug: s.plugin.slug })),
  });
  return r.plugins;
}

/**
 * The plugins a Stage audit waits for now: active subscribers whose full
 * pass is under way (`catching_up`). A pass that failed, or one that waits
 * for a Stage to fill the page store, does not hold the audit: the audit
 * runs and names it (an audit never waits for something that cannot end).
 */
export async function feedAuditWait(): Promise<FeedAuditWait[]> {
  return (await feedStatuses())
    .filter((s) => s.state === "catching_up")
    .map((s) => ({
      pluginId: s.pluginId,
      slug: s.slug,
      reason: s.reason,
      done: s.done,
      total: s.total,
    }));
}

/** What the audit reads of one plugin's feed findings. */
export type FeedAuditFindings =
  | {
      readonly state: "ready";
      /** The most severe first, at most `limit`, each naming its page. */
      readonly findings: readonly {
        readonly pageId: string;
        readonly rule: string;
        readonly severity: "error" | "warning" | "info";
        readonly message: string;
        readonly fix?: { readonly tool: string; readonly hint: string };
      }[];
      /** Every stored finding of the staged pages. */
      readonly total: number;
    }
  | { readonly state: "missing"; readonly message: string };

/**
 * The stored findings of plugin `slug` for the staged pages, or why they
 * are not complete: the plugin is catching up (the audit started before it
 * was done), it was activated after the Stage was built (the store has
 * nothing for it), its full pass failed, or its handler failed on this
 * Stage (`deployRunId`) so some staged pages never reached it.
 */
export async function feedFindingsForAudit(
  slug: string,
  deployRunId: string,
  limit: number,
): Promise<FeedAuditFindings> {
  const sub = stagePageSubscribers().find((s) => s.plugin.slug === slug);
  if (!sub)
    return {
      state: "missing",
      message: `plugin "${slug}" no longer subscribes to the staged pages (it was deactivated or its new version reads none) — Stage again so the check reads what is active`,
    };
  const [status] = await op<{ plugins: FeedStatus[] }>("content_feed.status", {
    plugins: [{ pluginId: sub.plugin.pluginId, slug }],
  }).then((r) => r.plugins);
  if (status?.state === "catching_up")
    return {
      state: "missing",
      message: `${describeFeedWait([status])}: it began while this check ran, so its findings of the staged pages are not complete. Run the check again once it is done (retry_quality_audit; get_plugin shows its progress).`,
    };
  if (status?.state === "waiting_for_stage")
    return {
      state: "missing",
      message: `plugin "${slug}" has not read the staged pages yet (it was activated after this Stage was built, which read no page for it). Stage again: the Stage gives it the pages, and the check after it reads its findings.`,
    };
  if (status?.state === "failed")
    return {
      state: "missing",
      message: `plugin "${slug}" could not re-check every page: its full pass failed (${status.error ?? "no reason recorded"}). Fix the plugin (get_plugin shows its health); its pass retries on its own, then run the check again (retry_quality_audit).`,
    };
  const r = await op<{
    findings: Extract<FeedAuditFindings, { state: "ready" }>["findings"];
    total: number;
    uncovered: number;
    uncoveredSample: string[];
    stageError: string | null;
  }>("content_feed.audit_findings", {
    pluginId: sub.plugin.pluginId,
    deployRunId,
    limit,
  });
  if (r.uncovered > 0)
    return {
      state: "missing",
      message: `plugin "${slug}" did not check ${r.uncovered} staged page${r.uncovered === 1 ? "" : "s"} (${r.uncoveredSample.join(", ")}${r.uncovered > r.uncoveredSample.length ? ", …" : ""})${r.stageError ? `: its content-feed handler failed on this Stage — ${r.stageError}` : ": they never reached it on this Stage"}. Fix the plugin (get_plugin shows its health), then Stage again.`,
    };
  // A handler that failed on this Stage (a settings-only delivery, its final
  // call) may leave every page's hash covered while its findings of the
  // Stage were dropped: the previous ones would read as this Stage's.
  if (r.stageError)
    return {
      state: "missing",
      message: `plugin "${slug}" failed on this Stage, so its findings are not this Stage's: its content-feed handler said — ${r.stageError}. Fix the plugin (get_plugin shows its health), then Stage again.`,
    };
  return { state: "ready", findings: r.findings, total: r.total };
}
