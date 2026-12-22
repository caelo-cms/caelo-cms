// SPDX-License-Identifier: MPL-2.0

/**
 * #1757 — the rule family of the rendered pages: every rule of
 * ./page-rules.ts on each staged page (from the content feed, #1843), and
 * one rule that needs the site's robots.txt rules too:
 *
 * - `noindex-blocked` — a noindex page robots.txt keeps search engines
 *   from fetching. They never read its noindex and may keep listing the
 *   URL (Google: "noindex must be crawlable"); Disallow stops crawling,
 *   not indexing.
 */

import type { PluginAuditFinding, PluginContextTier1, RobotsRules } from "@caelo-cms/plugin-sdk";
import type { SeoAuditRule } from "../checks/index.js";
import { pageFindings } from "./page-rules.js";
import { mayFetch } from "./robots-match.js";

/** The crawler whose group decides whether search engines read a page. */
const SEARCH_CRAWLER = "Googlebot";

async function robotsRules(ctx: PluginContextTier1): Promise<RobotsRules> {
  if (!ctx.cms)
    throw new Error("seo: the cms_admin grant is missing, so robots.txt cannot be read");
  const r = (await ctx.cms.call("site_defaults.get_seo", {})) as { robotsRules?: unknown };
  if (!Array.isArray(r.robotsRules)) {
    throw new Error("seo: site_defaults.get_seo answered no robotsRules");
  }
  // Core validates the rules at every write and read (robotsRulesSchema).
  return r.robotsRules as RobotsRules;
}

/** Whether a search engine may fetch the page at `path`, as the build serves it. */
function fetchable(rules: RobotsRules, path: string, style: "directory" | "no-extension"): boolean {
  const served = style === "directory" && path !== "/" ? `${path}/` : path;
  return mayFetch(rules, SEARCH_CRAWLER, served);
}

/** A page the site keeps out of search, as the plugin's page index holds it. */
export interface NoindexPage {
  readonly pageId: string;
  readonly path: string;
}

/**
 * The rule family over the staged pages: every rule of ./page-rules.ts on
 * each page the content feed delivers (`page`), and, once per Stage audit,
 * `noindex-blocked` over the pages the site keeps out of search (`site`):
 * robots.txt is a site setting, so a change of it re-judges every noindex
 * page without any page coming again. `noindexPages` reads them from the
 * plugin's page index (the root wires it, ../rule-sets.ts).
 */
export function pagesAuditRule(
  noindexPages: (ctx: PluginContextTier1) => Promise<readonly NoindexPage[]>,
): SeoAuditRule {
  return {
    name: "pages",
    page: ({ audit }) => pageFindings(audit),
    async site(ctx, { pageUrlStyle }) {
      const noindex = await noindexPages(ctx);
      if (noindex.length === 0) return [];
      const rules = await robotsRules(ctx);
      const out: PluginAuditFinding[] = [];
      for (const p of noindex) {
        if (fetchable(rules, p.path, pageUrlStyle)) continue;
        out.push({
          rule: "noindex-blocked",
          severity: "error",
          pageId: p.pageId,
          message: `noindex not seen: ${p.path} is noindex, but robots.txt keeps search engines from fetching it, so they never read the noindex and may keep listing its URL. Disallow stops crawling, not indexing.`,
          fix: {
            tool: "propose_set_site_seo",
            hint: "Let crawlers reach the page (drop the Disallow that matches its path from robotsRules) until it is out of search; its noindex keeps it out.",
          },
        });
      }
      return out;
    },
  };
}
