// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1107 — plugin contributions to the Stage audit (docs/lists.md §9
 * hook 5). An active plugin that declares an `auditFindingsOperation`
 * is asked, as a render (read-only) invocation on the main line — the
 * state the staged build was rendered from — which findings it has about
 * the staged pages. Core's quality runner files them under
 * `plugin.<slug>/<rule>` in the same report as its own checks
 * (admin-core `quality/checks/plugin-findings.ts`).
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
  type PluginAuditFindingsArgs,
  type PluginSiteAuditArgs,
  pluginAuditFindings,
  pluginSiteAuditAnswer,
} from "@caelo-cms/plugin-sdk";
import type { z } from "zod";
import { auditCallsThatFit } from "./audit-fact-wire.js";
import {
  isPluginDisabled,
  type LoadedPlugin,
  loadedPlugins,
  MAIN_RENDER,
  renderInvocation,
  runPluginOperation,
} from "./dispatch.js";

/** A validated answer of an `auditFindingsOperation`. */
export type PluginAuditFindings = z.infer<typeof pluginAuditFindings>;

/** Slugs of the active plugins that contribute audit findings, sorted. */
export function auditFindingContributors(): string[] {
  return loadedPlugins
    .all()
    .filter((lp) => !isPluginDisabled(lp.slug))
    .filter((lp) => typeof lp.definition.auditFindingsOperation === "string")
    .map((lp) => lp.slug)
    .sort();
}

/** The release identity of each loaded plugin instance (a reload is a new instance). */
const releaseOf = new WeakMap<LoadedPlugin, string>();

/**
 * #1839 — which release of plugin `slug` answers audit calls now: an
 * installed plugin's approved artifact digest, a shipped one's version and
 * manifest digest. The admin keys its record of an audit's plugin calls by
 * it, so a release approved while an audit runs is asked again instead of
 * the old release's answers standing in for it.
 *
 * @throws when the plugin is not active or declares no audit operation.
 */
export function auditFindingsRelease(slug: string): string {
  const lp = loadedPlugins.all().find((p) => p.slug === slug && !isPluginDisabled(p.slug));
  if (
    !lp ||
    (typeof lp.definition.auditFindingsOperation !== "string" &&
      typeof lp.definition.siteAuditOperation !== "string")
  ) {
    throw new Error(
      `audit findings: plugin "${slug}" is not active or declares neither siteAuditOperation nor auditFindingsOperation`,
    );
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

/**
 * Ask plugin `slug` once for its findings (one call of its
 * `auditFindingsOperation`) and validate the answer.
 *
 * Core's quality runner makes the calls (admin-core
 * `quality/checks/plugin-findings.ts` `collectPluginFindings`): the first
 * with the staged pages; when that answer names `factBatches`, once more per
 * batch with the facts it read from the staged HTML. Since #1359 the runner
 * sits in the quality audit's job, which asks the admin for each call: the
 * plugin host lives only in the admin.
 *
 * @param args the staged build's pages, and on a batch call the facts;
 *   a batch call with `batchPages: "own"` carries only the batch's pages
 *   and needs the `auditRunId` the plugin reads the others by (#1721).
 * @param label names the call in errors (`pages`, `facts batch 2`).
 * @throws when the plugin does not contribute, the call fails, or the
 *   answer is malformed.
 */
export async function pluginAuditFindingsCall(
  slug: string,
  args: PluginAuditFindingsArgs,
  label: string,
): Promise<PluginAuditFindings> {
  const lp = loadedPlugins.all().find((p) => p.slug === slug && !isPluginDisabled(p.slug));
  const operationName = lp?.definition.auditFindingsOperation;
  if (!lp || typeof operationName !== "string") {
    throw new Error(
      `audit findings: plugin "${slug}" is not active or declares no auditFindingsOperation`,
    );
  }
  if (args.batchPages === "own" && !args.auditRunId) {
    throw new Error(
      `audit findings: ${slug} (${label}) is a batch call with only its own pages but no auditRunId to read the others by — the caller must pass the audit run (#1721)`,
    );
  }
  const call = async (callArgs: PluginAuditFindingsArgs, callLabel: string) => {
    const r = await runPluginOperation({
      invocation: renderInvocation(MAIN_RENDER),
      pluginSlug: slug,
      operationName,
      args: callArgs,
    });
    if (!r.ok) {
      throw new Error(
        `audit findings: ${slug}.${operationName} (${callLabel}) failed: ${r.error.kind}: ${r.error.message}`,
      );
    }
    const parsed = pluginAuditFindings.safeParse(r.value);
    if (!parsed.success) {
      throw new Error(
        `audit findings: plugin "${slug}" returned an invalid answer (${callLabel}): ${parsed.error.issues
          .slice(0, 5)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}`,
      );
    }
    return parsed.data;
  };
  // A sandboxed plugin gets its call as one message of at most 1 MB: a
  // batch whose facts take more goes as consecutive calls (audit-fact-wire.ts).
  return lp.tier === 2 ? callInParts(call, args, label) : call(args, label);
}

/**
 * One batch call as the consecutive calls that fit the sandbox wire
 * ({@link auditCallsThatFit}), their findings in call order. A part that
 * answers `factBatches` or `batchPages` comes back as it answered, so the
 * runner refuses it as it refuses any batch call that does.
 *
 * Exported for its unit test; `maxBytes` defaults to the wire's budget.
 */
export async function callInParts(
  call: (args: PluginAuditFindingsArgs, label: string) => Promise<PluginAuditFindings>,
  args: PluginAuditFindingsArgs,
  label: string,
  maxBytes?: number,
): Promise<PluginAuditFindings> {
  const parts = auditCallsThatFit(args, maxBytes);
  if (parts.length === 1) return call(parts[0] as PluginAuditFindingsArgs, label);
  const findings: PluginAuditFindings["findings"] = [];
  for (const [i, part] of parts.entries()) {
    const answer = await call(part, `${label}, part ${i + 1} of ${parts.length}`);
    if (answer.factBatches || answer.batchPages) return answer;
    findings.push(...answer.findings);
  }
  return { findings };
}

/** A validated answer of a `siteAuditOperation`. */
export type PluginSiteAuditFindings = z.infer<typeof pluginSiteAuditAnswer>;

/**
 * #1843 — the one whole-site call of plugin `slug`'s Stage audit
 * (`siteAuditOperation`), as a render (read-only) invocation on the main
 * line, its answer validated. Its page checks come from its content feed
 * answers instead (content-feed/audit.ts). Called through the audit's call
 * ledger (admin-core `quality/plugin-call-ledger.ts`), so it runs once per
 * audit however many attempts the audit takes.
 *
 * @throws when the plugin declares no siteAuditOperation, the call fails or
 *   its answer is malformed: its check then fails loudly.
 */
export async function pluginSiteAuditCall(
  slug: string,
  args: PluginSiteAuditArgs,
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
  });
  if (!r.ok) {
    throw new Error(
      `site audit: ${slug}.${operationName} failed: ${r.error.kind}: ${r.error.message}`,
    );
  }
  const parsed = pluginSiteAuditAnswer.safeParse(r.value);
  if (!parsed.success) {
    throw new Error(
      `site audit: plugin "${slug}" returned an invalid answer (a siteAuditOperation answers {findings}, no factBatches): ${parsed.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}
