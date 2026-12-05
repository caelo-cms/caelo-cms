// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the Stage audit's `page-rating-outdated`. Ratings 1.x drew
 * its stars in the `<caelo-rating page-id="…">` Web Component, which the
 * plugin no longer defines: a page that shows a module holding it lost its
 * rating without a sign. Each placed module is an error until a copy of
 * the `page-rating` template replaces it, so Publish live never ships
 * those pages unnoticed.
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
import { RATING_TEMPLATE } from "./data.js";
import { OLD_COMPONENT_RE } from "./write-hints.js";

/** The rule, the retired element and the template that replaces it. */
export const PAGE_RATING_OUTDATED: OutdatedMarkupRule = {
  rule: "page-rating-outdated",
  label: "Rating missing",
  matches: (html) => OLD_COMPONENT_RE.test(html),
  markup: "the element <caelo-rating>",
  lost: "no rating and no stars to vote with",
  plugin: "ratings",
  template: RATING_TEMPLATE,
};

/**
 * The findings of the modules that still hold the element: every module
 * once (`modules.list`), then where the matching ones show
 * (`modules.list_usage`), two reads however many pages the site has.
 */
export async function outdatedRatingModules(
  ctx: PluginContextTier1,
): Promise<PluginAuditFinding[]> {
  if (!ctx.cms) throw new Error("ratings: reading the site's modules needs the cms_admin grant");
  const { modules } = await ctx.cms.call<
    Record<string, never>,
    { modules: OutdatedModuleCandidate[] }
  >("modules.list", {});
  const stale = modulesWithOutdatedMarkup(modules, PAGE_RATING_OUTDATED);
  if (stale.length === 0) return [];
  const { usage } = await ctx.cms.call<{ moduleIds: string[] }, { usage: OutdatedModuleUsage[] }>(
    "modules.list_usage",
    { moduleIds: stale.slice(0, OUTDATED_MODULES_USAGE_BATCH).map((m) => m.id) },
  );
  return outdatedModuleFindings(stale, usage, PAGE_RATING_OUTDATED);
}
