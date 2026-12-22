// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — `search-results-outdated`: a placed module that still holds
 * the site-search 1.x placeholder blocks Publish live with the template
 * that replaces it; the template's own copy passes. The Stage audit
 * reports it whether or not the site has test queries.
 */

import { describe, expect, it } from "bun:test";
import type { PluginContextTier1, PluginSiteAuditArgs } from "@caelo-cms/plugin-sdk";
import { modulesWithOutdatedMarkup, outdatedModuleFindings } from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";
import { SEARCH_RESULTS_OUTDATED } from "./outdated-markup.js";
import { SITE_SEARCH_TEMPLATES } from "./template.js";

const RUN = "11111111-1111-4111-8111-111111111111";
/** The results module the site-search 1.x skill had the AI write. */
const OLD_RESULTS =
  '<section data-caelo-search-results><p data-caelo-search-summary></p><ol data-caelo-search-list></ol></section><div data-caelo-plugin="site-search" data-page-id="{{page.id}}"></div>';
const ids = ["a", "b"].map((c) => `${c.repeat(8)}-0000-4000-8000-000000000000`);
const modules = [
  { id: ids[0] as string, slug: "search-results", displayName: "Results", html: OLD_RESULTS },
  {
    id: ids[1] as string,
    slug: "search-results-new",
    displayName: "Results (new)",
    html: SITE_SEARCH_TEMPLATES[0]?.html ?? "",
  },
];
const usage = [
  {
    moduleId: ids[0] as string,
    placementCount: 1,
    placementCountCapped: false,
    samplePaths: ["/suche"],
    layouts: [],
    nestedIn: [],
  },
];

describe("search-results-outdated (epic #1893)", () => {
  it("matches the old placeholder, never the template", () => {
    const stale = modulesWithOutdatedMarkup(modules, SEARCH_RESULTS_OUTDATED);
    expect(stale.map((m) => m.slug)).toEqual(["search-results"]);
  });

  it("names the results page and the search-results template", () => {
    const stale = modulesWithOutdatedMarkup(modules, SEARCH_RESULTS_OUTDATED);
    const [f, ...rest] = outdatedModuleFindings(stale, usage, SEARCH_RESULTS_OUTDATED);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ rule: "search-results-outdated", severity: "error" });
    expect(f?.message).toStartWith(
      'Search results outdated: module "Results" (search-results) on 1 page (/suche)',
    );
    expect(f?.message).toContain('<div data-caelo-plugin="site-search">');
    expect(f?.message).toContain("no popular searches");
    expect(f?.fix?.tool).toBe("insert_module_template");
    expect(f?.fix?.hint).toContain(
      'plugin "site-search", template "search-results", target "page", targetRef "/suche"',
    );
  });

  it("reports it in the Stage audit even without test queries", async () => {
    expect(plugin.siteAuditOperation).toBe("audit");
    const calls: string[] = [];
    const ctx = {
      config: { get: async () => ({}) },
      cms: {
        call: async (op: string) => {
          calls.push(op);
          return op === "modules.list" ? { modules } : { usage };
        },
      },
    } as unknown as PluginContextTier1;
    const args: PluginSiteAuditArgs = { pages: [], runId: RUN, pageUrlStyle: "directory" };
    const audit = plugin.operations.audit;
    if (!audit) throw new Error("no audit operation");
    const answer = (await audit(ctx, args)) as { findings: { rule: string }[] };
    expect(answer.findings.map((f) => f.rule)).toEqual(["search-results-outdated"]);
    expect(calls).toEqual(["modules.list", "modules.list_usage"]);
  });

  it("names the rule and its fix in the skill", () => {
    const body = plugin.skills?.map((s) => s.body).join("\n") ?? "";
    expect(body).toContain("search-results-outdated");
    expect(body).toContain('insert_module_template "search-results"');
  });
});
