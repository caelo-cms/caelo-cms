// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — `page-rating-outdated`: a placed module that still holds
 * the ratings 1.x `<caelo-rating>` element blocks Publish live with the
 * template that replaces it; the template's own copy and unplaced modules
 * pass. The audit reads the modules and their placements in two core
 * reads, the only ones its grant allows.
 */

import { describe, expect, it } from "bun:test";
import type { PluginContextTier1, PluginSiteAuditArgs } from "@caelo-cms/plugin-sdk";
import { modulesWithOutdatedMarkup, outdatedModuleFindings } from "@caelo-cms/plugin-sdk";
import { PAGE_RATING } from "./data.js";
import plugin from "./index.js";
import { PAGE_RATING_OUTDATED } from "./outdated-markup.js";

const RUN = "11111111-1111-4111-8111-111111111111";
const ids = ["a", "b", "c"].map((c) => `${c.repeat(8)}-0000-4000-8000-000000000000`);
const modules = [
  {
    id: ids[0] as string,
    slug: "recipe-rating",
    displayName: "Recipe rating",
    html: '<div class="stars"><caelo-rating page-id="{{page.id}}"></caelo-rating></div>',
  },
  { id: ids[1] as string, slug: "rating-new", displayName: "Rating", html: PAGE_RATING.html },
  {
    id: ids[2] as string,
    slug: "rating-draft",
    displayName: "Unused",
    html: "<CAELO-RATING></CAELO-RATING>",
  },
];
const usage = [
  {
    moduleId: ids[0] as string,
    placementCount: 42,
    placementCountCapped: false,
    samplePaths: ["/recipes/a", "/recipes/b", "/recipes/c"],
    layouts: [],
    nestedIn: [],
  },
  {
    moduleId: ids[2] as string,
    placementCount: 0,
    placementCountCapped: false,
    samplePaths: [],
    layouts: [],
    nestedIn: [],
  },
];

describe("page-rating-outdated (epic #1893)", () => {
  it("matches the 1.x element in any case, never the template", () => {
    const stale = modulesWithOutdatedMarkup(modules, PAGE_RATING_OUTDATED);
    expect(stale.map((m) => m.slug)).toEqual(["recipe-rating", "rating-draft"]);
  });

  it("names the placed module with its pages and the page-rating template", () => {
    const stale = modulesWithOutdatedMarkup(modules, PAGE_RATING_OUTDATED);
    const [f, ...rest] = outdatedModuleFindings(stale, usage, PAGE_RATING_OUTDATED);
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ rule: "page-rating-outdated", severity: "error" });
    expect(f?.message).toStartWith(
      'Rating missing: module "Recipe rating" (recipe-rating) on 42 pages (/recipes/a, /recipes/b, /recipes/c, …)',
    );
    expect(f?.message).toContain("the element <caelo-rating>");
    expect(f?.message).toContain("no rating and no stars to vote with");
    expect(f?.fix?.tool).toBe("insert_module_template");
    expect(f?.fix?.hint).toContain('plugin "ratings", template "page-rating", target "template"');
    expect(f?.fix?.hint).toContain('remove the old module "recipe-rating" with remove_module_from');
  });

  it("runs as the Stage audit's whole-site call, reading only what its grant names", async () => {
    expect(plugin.siteAuditOperation).toBe("audit");
    expect(plugin.requestedCapabilities).toContain("cms_admin");
    const allowed = plugin.capabilityConstraints?.cms_admin?.operations ?? [];
    expect([...allowed].sort()).toEqual(["modules.list", "modules.list_usage"]);
    const calls: { op: string; input: unknown }[] = [];
    const ctx = {
      cms: {
        call: async (op: string, input: unknown) => {
          calls.push({ op, input });
          if (!allowed.includes(op)) throw new Error(`${op} is not granted`);
          return op === "modules.list" ? { modules } : { usage };
        },
      },
    } as unknown as PluginContextTier1;
    const args: PluginSiteAuditArgs = { pages: [], runId: RUN, pageUrlStyle: "directory" };
    const audit = plugin.operations.audit;
    if (!audit) throw new Error("no audit operation");
    const answer = (await audit(ctx, args)) as { findings: { rule: string }[] };
    expect(answer.findings.map((f) => f.rule)).toEqual(["page-rating-outdated"]);
    expect(calls).toEqual([
      { op: "modules.list", input: {} },
      { op: "modules.list_usage", input: { moduleIds: [ids[0], ids[2]] } },
    ]);
  });

  it("names the rule and its fix in the skill", () => {
    const body = plugin.skills?.map((s) => s.body).join("\n") ?? "";
    expect(body).toContain("page-rating-outdated");
    expect(body).toContain("insert_module_template 'page-rating'");
  });
});
