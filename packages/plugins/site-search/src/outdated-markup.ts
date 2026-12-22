// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the Stage audit's `search-results-outdated`. Site-search
 * 1.x baked the counting switch and the approved popular searches into
 * `<div data-caelo-plugin="site-search" data-page-id="…">` on the results
 * page. Nothing fills it since manifest format 2 (both are page data of
 * the `search-results` template now), so a results page that shows such a
 * module offers no popular searches and counts no search, without a sign.
 * Each placed module is an error until a copy of the template replaces
 * it, so Publish live never ships that page unnoticed.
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
import { RESULTS_TEMPLATE } from "./template.js";
import { PLACEHOLDER } from "./write-hints.js";

/** The rule, the retired placeholder and the template that replaces it. */
export const SEARCH_RESULTS_OUTDATED: OutdatedMarkupRule = {
  rule: "search-results-outdated",
  label: "Search results outdated",
  matches: (html) => PLACEHOLDER.test(html),
  markup: 'the placeholder <div data-caelo-plugin="site-search">',
  lost: "no popular searches in the search field, and none of their searches is counted",
  plugin: "site-search",
  template: RESULTS_TEMPLATE,
};

/**
 * The findings of the modules that still hold the placeholder: every
 * module once (`modules.list`), then where the matching ones show
 * (`modules.list_usage`), two reads however many pages the site has.
 */
export async function outdatedResultsSections(
  ctx: PluginContextTier1,
): Promise<PluginAuditFinding[]> {
  if (!ctx.cms)
    throw new Error("site-search: reading the site's modules needs the cms_admin grant");
  const { modules } = await ctx.cms.call<
    Record<string, never>,
    { modules: OutdatedModuleCandidate[] }
  >("modules.list", {});
  const stale = modulesWithOutdatedMarkup(modules, SEARCH_RESULTS_OUTDATED);
  if (stale.length === 0) return [];
  const { usage } = await ctx.cms.call<{ moduleIds: string[] }, { usage: OutdatedModuleUsage[] }>(
    "modules.list_usage",
    { moduleIds: stale.slice(0, OUTDATED_MODULES_USAGE_BATCH).map((m) => m.id) },
  );
  return outdatedModuleFindings(stale, usage, SEARCH_RESULTS_OUTDATED);
}
