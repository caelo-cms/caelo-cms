// SPDX-License-Identifier: MPL-2.0

/**
 * Plugin contributions to the Stage audit: one site check per active
 * plugin that checks pages through the content feed or declares a
 * whole-site call, id `plugin.<slug>`, its findings filed as
 * `plugin.<slug>/<rule>` in the same report as core's checks.
 *
 * #1843 — the audit never calls a plugin for its page checks. A plugin's
 * page findings are the ones its content feed handler answered, stored per
 * page (plugin-host content-feed/audit.ts), and its checks across pages
 * are ONE call per audit (`siteAuditOperation`, label `site`), through the
 * audit's call ledger so a later attempt gets the recorded answer.
 *
 * The contributors are read per audit, not once per process: activating
 * or archiving a plugin changes what the next Stage's audit runs without
 * a restart (CLAUDE.md §2 activation is a hard state).
 */

import type { PluginAuditFinding } from "@caelo-cms/plugin-sdk";
import { SITE_CALL_LABEL, type SiteAuditCallArgs } from "../audit-job-wire.js";
import type { SiteCheck } from "./check.js";
import type { Finding } from "./findings.js";
import { CheckRegistry } from "./registry.js";
import { MAX_CHECK_CALL_TIMEOUT_MS, MAX_FINDINGS_PER_CALL, withTimeout } from "./runner.js";

/** One validated answer of a plugin's whole-site call. */
export interface PluginAuditAnswer {
  readonly findings: readonly PluginAuditFinding[];
}

/**
 * One whole-site call of plugin `slug`: plugin-host `pluginSiteAuditCall`
 * in the admin; in the audit's job, a report that asks the admin to make
 * it (#1359).
 *
 * `signal` aborts when the caller stopped waiting (the call's budget ran
 * out); the admin's side stops the plugin's running reads with it (#1843).
 */
export type PluginAuditCall = (
  args: SiteAuditCallArgs,
  label: string,
  signal: AbortSignal,
) => Promise<PluginAuditAnswer>;

/**
 * #1632 — the budget of ONE plugin call. A plugin call goes through the
 * broker and reads the plugin's data: allow more than a pure check's
 * default. A call past it is hung, and the check fails naming that call.
 */
export const PLUGIN_AUDIT_CALL_TIMEOUT_MS = 60_000;

/** How {@link collectSiteFindings} runs a plugin's call (tests shorten it). */
export interface PluginAuditCallOptions {
  /** One call's budget ({@link PLUGIN_AUDIT_CALL_TIMEOUT_MS}). */
  readonly callTimeoutMs?: number;
}

/** The whole check runs under the runner's ceiling, the backstop that ends every audit. */
const PLUGIN_CHECK_TIMEOUT_MS = MAX_CHECK_CALL_TIMEOUT_MS;

/**
 * #1843 — the one whole-site call of a plugin (`siteAuditOperation`):
 * one budgeted call labelled `site` with every staged page.
 */
export async function collectSiteFindings(
  call: PluginAuditCall,
  slug: string,
  pages: readonly { readonly pageId: string; readonly path: string }[],
  pageUrlStyle: "directory" | "no-extension",
  options: PluginAuditCallOptions = {},
): Promise<PluginAuditFinding[]> {
  const callTimeoutMs = options.callTimeoutMs ?? PLUGIN_AUDIT_CALL_TIMEOUT_MS;
  const waiting = new AbortController();
  try {
    const answer = await withTimeout(
      call(
        // The page list and the URL style; the admin adds the Stage's run.
        { pages: pages.map((p) => ({ pageId: p.pageId, path: p.path })), pageUrlStyle },
        SITE_CALL_LABEL,
        waiting.signal,
      ),
      callTimeoutMs,
      `plugin "${slug}" (${SITE_CALL_LABEL})`,
    );
    return [...answer.findings];
  } finally {
    waiting.abort();
  }
}

/** What `feed-findings` answers about one plugin (plugin-host `feedFindingsForAudit`). */
export type FeedFindingsAnswer =
  | {
      readonly state: "ready";
      readonly findings: readonly (PluginAuditFinding & { readonly pageId: string })[];
      readonly total: number;
    }
  | { readonly state: "missing"; readonly message: string };

/** A plugin on the content feed's terms (`AuditStart.feedContributors`). */
export interface FeedAuditContributor {
  readonly slug: string;
  readonly feed: boolean;
  readonly siteAudit: boolean;
}

/** Where a feed plugin's check reads its findings (the admin, through reports; fakes in tests). */
export interface FeedAuditSource {
  readonly contributors: readonly FeedAuditContributor[];
  /** The plugin's stored findings of the staged pages (no plugin call). */
  storedFindings(slug: string): Promise<FeedFindingsAnswer>;
  /** One call of the plugin's whole-site audit (label `site`). */
  readonly call: (slug: string) => PluginAuditCall;
  /** How the staged build serves page URLs. */
  readonly pageUrlStyle: "directory" | "no-extension";
  /** One whole-site call's budget ({@link PLUGIN_AUDIT_CALL_TIMEOUT_MS}; tests shorten it). */
  readonly callTimeoutMs?: number;
}

/**
 * #1843 — the check of a plugin on the content feed: its stored page
 * findings (when it subscribes to the staged pages) and its one whole-site
 * call (when it declares one), filed as `plugin.<slug>/<rule>`. Stored
 * findings it does not have yet fail the check loudly with the reason
 * (plugin-host `feedFindingsForAudit`): a partial set never reads as clean.
 */
export function createFeedAuditCheck(
  contributor: FeedAuditContributor,
  source: FeedAuditSource,
): SiteCheck {
  const { slug } = contributor;
  const id = pluginCheckId(slug);
  return {
    id,
    title: `Plugin ${slug}`,
    scope: "site",
    timeoutMs: PLUGIN_CHECK_TIMEOUT_MS,
    async run({ pages }) {
      const staged = new Set(pages.map((p) => p.pageId));
      const found: PluginAuditFinding[] = [];
      let more = 0;
      if (contributor.feed) {
        const stored = await source.storedFindings(slug);
        if (stored.state !== "ready") throw new Error(stored.message);
        // A stored finding of a page this build does not show is the
        // feed's old data, not the plugin's fault: it is left out.
        for (const f of stored.findings) if (staged.has(f.pageId)) found.push(f);
        more = Math.max(0, stored.total - stored.findings.length);
      }
      if (contributor.siteAudit) {
        found.push(
          ...(await collectSiteFindings(
            source.call(slug),
            slug,
            pages.map((p) => ({ pageId: p.pageId, path: p.path })),
            source.pageUrlStyle,
            source.callTimeoutMs === undefined ? {} : { callTimeoutMs: source.callTimeoutMs },
          )),
        );
      }
      return fileOnce(id, found, more);
    },
  };
}

/** The check id of plugin `slug`'s contributions. */
export function pluginCheckId(slug: string): string {
  return `plugin.${slug}`;
}

const SEVERITY_ORDER: Readonly<Record<Finding["severity"], number>> = {
  error: 0,
  warning: 1,
  info: 2,
};

/**
 * Map plugin findings onto the findings contract: each identical finding
 * once (a stored finding the whole-site call names again), and — past the
 * runner's per-call cap — the most severe first plus one `limit-reached`
 * note, so a large site's report says what it left out instead of the
 * whole check failing.
 */
export function fileOnce(
  id: string,
  found: readonly PluginAuditFinding[],
  /** Findings the source left out already (stored findings past the cap, #1843). */
  more = 0,
): Finding[] {
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const f of found) {
    const key = JSON.stringify([f.rule, f.severity, f.pageId ?? null, f.message]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ruleId: `${id}/${f.rule}`,
      severity: f.severity,
      ...(f.pageId ? { pageId: f.pageId } : {}),
      message: f.message,
      ...(f.fix ? { fix: f.fix } : {}),
    });
  }
  if (out.length + more <= MAX_FINDINGS_PER_CALL) return out;
  const kept = [...out]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, MAX_FINDINGS_PER_CALL - 1);
  kept.push({
    ruleId: `${id}/limit-reached`,
    severity: "info",
    message: `Findings limit reached: the plugin reported ${out.length + more} findings, the report shows the ${MAX_FINDINGS_PER_CALL - 1} most severe. Fix those and Stage again to see the rest.`,
  });
  return kept;
}

/**
 * `base` plus one check per contributing plugin, as a new registry (the
 * base is shared by every audit of the process and stays untouched).
 */
export function withPluginAuditChecks(base: CheckRegistry, feed: FeedAuditSource): CheckRegistry {
  if (feed.contributors.length === 0) return base;
  const out = new CheckRegistry();
  for (const entry of base.list()) {
    if (entry.kind === "lighthouse") out.registerLighthouse(entry.run);
    else if (entry.kind === "rendered") out.registerRendered(entry.check, entry.source);
    else out.register(entry.check, entry.source);
  }
  for (const c of feed.contributors) {
    out.register(createFeedAuditCheck(c, feed), { kind: "plugin", slug: c.slug });
  }
  return out;
}
