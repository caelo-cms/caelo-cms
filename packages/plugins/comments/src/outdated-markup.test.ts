// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — `comment-section-outdated`: a placed module that still holds
 * the comments 1.x placeholder blocks Publish live with the template that
 * replaces it; the template's own copy and unplaced modules pass. The
 * audit reads the modules and their placements in two core reads, the
 * only ones its grant allows.
 */

import { describe, expect, it } from "bun:test";
import type { PluginContextTier1, PluginSiteAuditArgs } from "@caelo-cms/plugin-sdk";
import { modulesWithOutdatedMarkup, outdatedModuleFindings } from "@caelo-cms/plugin-sdk";
import { COMMENT_SECTION } from "./data.js";
import plugin from "./index.js";
import { COMMENT_SECTION_OUTDATED } from "./outdated-markup.js";

const PAGE = "11111111-1111-4111-8111-111111111111";
/** What the comments skill of 1.x had the AI write: one section for every page. */
const SKILL_SECTION =
  '<section data-comments-section><h2>{{site_text.comments_title}}</h2><div data-caelo-plugin="comments" data-page-id="{{page.id}}"></div><form data-comment-form hidden></form></section>';
/** What the removed placeholder tool wrote: one module per page, its id in the markup. */
const PER_PAGE = `<div data-caelo-plugin="comments" data-page-id="${PAGE}"><!-- comments loads here --></div>`;

const ids = ["a", "b", "c", "d"].map((c) => `${c.repeat(8)}-0000-4000-8000-000000000000`);
const modules = [
  { id: ids[0] as string, slug: "comments-old", displayName: "Comments", html: SKILL_SECTION },
  { id: ids[1] as string, slug: "plugin-comments-x", displayName: "comments", html: PER_PAGE },
  { id: ids[2] as string, slug: "comments-new", displayName: "New", html: COMMENT_SECTION.html },
  { id: ids[3] as string, slug: "library-only", displayName: "Unused", html: PER_PAGE },
];
const usage = [
  {
    moduleId: ids[0] as string,
    placementCount: 0,
    placementCountCapped: false,
    samplePaths: [],
    layouts: ["blog"],
    nestedIn: [],
  },
  {
    moduleId: ids[1] as string,
    placementCount: 1,
    placementCountCapped: false,
    samplePaths: ["/posts/hello"],
    layouts: [],
    nestedIn: [],
  },
  {
    moduleId: ids[3] as string,
    placementCount: 0,
    placementCountCapped: false,
    samplePaths: [],
    layouts: [],
    nestedIn: [],
  },
];

describe("comment-section-outdated (epic #1893)", () => {
  it("matches the old placeholder in both forms, never the template", () => {
    const stale = modulesWithOutdatedMarkup(modules, COMMENT_SECTION_OUTDATED);
    expect(stale.map((m) => m.slug)).toEqual(["comments-old", "plugin-comments-x", "library-only"]);
  });

  it("names each placed module with where it shows and the comment-section template", () => {
    const stale = modulesWithOutdatedMarkup(modules, COMMENT_SECTION_OUTDATED);
    const findings = outdatedModuleFindings(stale, usage, COMMENT_SECTION_OUTDATED);
    expect(findings.map((f) => [f.rule, f.severity, f.fix?.tool])).toEqual([
      ["comment-section-outdated", "error", "insert_module_template"],
      ["comment-section-outdated", "error", "insert_module_template"],
    ]);
    const [layout, page] = findings;
    expect(layout?.message).toStartWith(
      'Comments missing: module "Comments" (comments-old) in layout blog',
    );
    expect(layout?.message).toContain('<div data-caelo-plugin="comments">');
    expect(layout?.message).toContain("no comments and no comment form");
    expect(layout?.fix?.hint).toContain(
      'plugin "comments", template "comment-section", target "layout", targetRef "blog"',
    );
    expect(page?.message).toContain("on 1 page (/posts/hello)");
    expect(page?.fix?.hint).toContain('target "page", targetRef "/posts/hello"');
    expect(page?.fix?.hint).toContain("remove_module_from");
  });

  it("runs as the Stage audit's whole-site call, reading only what its grant names", async () => {
    expect(plugin.siteAuditOperation).toBe("audit");
    const allowed = plugin.capabilityConstraints?.cms_admin?.operations ?? [];
    expect([...allowed].sort()).toEqual(["modules.list", "modules.list_usage", "pages.search"]);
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
    const args: PluginSiteAuditArgs = { pages: [], runId: PAGE, pageUrlStyle: "directory" };
    const audit = plugin.operations.audit;
    if (!audit) throw new Error("no audit operation");
    const answer = (await audit(ctx, args)) as { findings: { rule: string }[] };
    expect(answer.findings.map((f) => f.rule)).toEqual([
      "comment-section-outdated",
      "comment-section-outdated",
    ]);
    // The placements of the matching modules only, in one call.
    expect(calls).toEqual([
      { op: "modules.list", input: {} },
      { op: "modules.list_usage", input: { moduleIds: [ids[0], ids[1], ids[3]] } },
    ]);
  });

  it("asks for no placements when no module holds the placeholder", async () => {
    const calls: string[] = [];
    const ctx = {
      cms: {
        call: async (op: string) => {
          calls.push(op);
          return { modules: [modules[2]] };
        },
      },
    } as unknown as PluginContextTier1;
    const audit = plugin.operations.audit;
    if (!audit) throw new Error("no audit operation");
    expect(await audit(ctx, { pages: [], runId: PAGE, pageUrlStyle: "directory" })).toEqual({
      findings: [],
    });
    expect(calls).toEqual(["modules.list"]);
  });

  it("names the rule and its fix in the skill", () => {
    const body = plugin.skills?.map((s) => s.body).join("\n") ?? "";
    expect(body).toContain("comment-section-outdated");
    expect(body).toContain("insert_module_template 'comment-section'");
  });
});
