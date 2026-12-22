// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — a plugin's one whole-site call of the Stage audit
 * (`siteAuditOperation`). A plugin's page checks are answered from its
 * content feed and stored per page (content-feed/audit.ts); what spans
 * pages, or reads the Stage's own index, is this call, once per audit
 * through the audit's call ledger (admin-core `quality/plugin-call-ledger.ts`).
 *
 * The same path for every plugin, shipped or runtime-installed (CLAUDE.md
 * §2 one plugin model): the hook is a manifest field, the call goes
 * through the broker like every other plugin operation, and the answer is
 * Zod-validated here before core sees it.
 *
 * Loud (CLAUDE.md §2): a failing call or a malformed answer throws; the
 * runner then reports the plugin's check as failed and the audit fails,
 * instead of reading as "no findings".
 */

import { releaseManifestDigest } from "@caelo-cms/plugin-sandbox";
import {
  manifestFromDefinition,
  type PluginSiteAuditArgs,
  pluginSiteAuditAnswer,
} from "@caelo-cms/plugin-sdk";
import type { z } from "zod";
import {
  isPluginDisabled,
  type LoadedPlugin,
  loadedPlugins,
  MAIN_RENDER,
  renderInvocation,
  runPluginOperation,
} from "./dispatch.js";

/** The release identity of each loaded plugin instance (a reload is a new instance). */
const releaseOf = new WeakMap<LoadedPlugin, string>();

/**
 * #1839 — which release of plugin `slug` answers its whole-site call now:
 * an installed plugin's approved artifact digest, a shipped one's version
 * and manifest digest. The admin keys its record of an audit's plugin
 * calls by it, so a release approved while an audit runs is asked again
 * instead of the old release's answer standing in for it.
 *
 * @throws when the plugin is not active or declares no siteAuditOperation.
 */
export function siteAuditRelease(slug: string): string {
  const lp = loadedPlugins.all().find((p) => p.slug === slug && !isPluginDisabled(p.slug));
  if (!lp || typeof lp.definition.siteAuditOperation !== "string") {
    throw new Error(`site audit: plugin "${slug}" is not active or declares no siteAuditOperation`);
  }
  let release = releaseOf.get(lp);
  if (release === undefined) {
    release =
      lp.externalApproval?.artifactDigest ??
      `${lp.version}+${releaseManifestDigest(manifestFromDefinition(lp.definition))}`;
    releaseOf.set(lp, release);
  }
  return release;
}

/** A validated answer of a `siteAuditOperation`. */
export type PluginSiteAuditFindings = z.infer<typeof pluginSiteAuditAnswer>;

/**
 * #1843 — the one whole-site call of plugin `slug`'s Stage audit
 * (`siteAuditOperation`), as a render (read-only) invocation on the main
 * line, its answer validated. Called through the audit's call
 * ledger (admin-core `quality/plugin-call-ledger.ts`), so it runs once per
 * audit however many attempts the audit takes.
 *
 * @param signal the caller's cancellation (#1843): the plugin's running
 *   SQL stops with it.
 * @throws when the plugin declares no siteAuditOperation, the call fails or
 *   its answer is malformed: its check then fails loudly.
 */
export async function pluginSiteAuditCall(
  slug: string,
  args: PluginSiteAuditArgs,
  signal?: AbortSignal,
): Promise<PluginSiteAuditFindings> {
  const lp = loadedPlugins.all().find((p) => p.slug === slug && !isPluginDisabled(p.slug));
  const operationName = lp?.definition.siteAuditOperation;
  if (!lp || typeof operationName !== "string") {
    throw new Error(`site audit: plugin "${slug}" is not active or declares no siteAuditOperation`);
  }
  const r = await runPluginOperation({
    invocation: renderInvocation(MAIN_RENDER),
    pluginSlug: slug,
    operationName,
    args,
    ...(signal ? { signal } : {}),
  });
  if (!r.ok) {
    throw new Error(
      `site audit: ${slug}.${operationName} failed: ${r.error.kind}: ${r.error.message}`,
    );
  }
  const parsed = pluginSiteAuditAnswer.safeParse(r.value);
  if (!parsed.success) {
    throw new Error(
      `site audit: plugin "${slug}" returned an invalid answer (a siteAuditOperation answers {findings}): ${parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}
