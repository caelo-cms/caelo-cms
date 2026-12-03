// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the Stage audit's `comment-section-outdated`. Comments 1.x
 * baked the approved comments into `<div data-caelo-plugin="comments"
 * data-page-id="…">` (the comments skill's section and a removed AI tool
 * that placed plugin placeholders wrote it). Nothing fills it since
 * manifest format 2, so a page that shows such a module lost its comments
 * without a sign.
 * Each placed module is an error until a copy of the `comment-section`
 * template replaces it, so Publish live never ships those pages unnoticed.
 */

import {
  modulesWithOutdatedMarkup,
  OUTDATED_MODULES_USAGE_BATCH,
  type OutdatedMarkupRule,
  type OutdatedModuleCandidate,
  type OutdatedModuleUsage,
  outdatedModuleFindings,
  type PluginAuditFinding,
  type PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import { COMMENT_SECTION_TEMPLATE } from "./data.js";
import { OLD_PLACEHOLDER_RE } from "./write-hints.js";

/** The rule, the retired placeholder and the template that replaces it. */
export const COMMENT_SECTION_OUTDATED: OutdatedMarkupRule = {
  rule: "comment-section-outdated",
  label: "Comments missing",
  matches: (html) => OLD_PLACEHOLDER_RE.test(html),
  markup: 'the placeholder <div data-caelo-plugin="comments">',
  lost: "no comments and no comment form",
  plugin: "comments",
  template: COMMENT_SECTION_TEMPLATE,
};

/**
 * The findings of the modules that still hold the placeholder: every
 * module once (`modules.list`), then where the matching ones show
 * (`modules.list_usage`), two reads however many pages the site has.
 */
export async function outdatedCommentSections(
  ctx: PluginContextTier1,
): Promise<PluginAuditFinding[]> {
  if (!ctx.cms) throw new Error("comments: reading the site's modules needs the cms_admin grant");
  const { modules } = await ctx.cms.call<
    Record<string, never>,
    { modules: OutdatedModuleCandidate[] }
  >("modules.list", {});
  const stale = modulesWithOutdatedMarkup(modules, COMMENT_SECTION_OUTDATED);
  if (stale.length === 0) return [];
  const { usage } = await ctx.cms.call<{ moduleIds: string[] }, { usage: OutdatedModuleUsage[] }>(
    "modules.list_usage",
    { moduleIds: stale.slice(0, OUTDATED_MODULES_USAGE_BATCH).map((m) => m.id) },
  );
  return outdatedModuleFindings(stale, usage, COMMENT_SECTION_OUTDATED);
}
