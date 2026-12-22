// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the findings for modules that still hold a plugin's
 * retired markup: one blocking finding per placed module, naming where it
 * shows and the template that replaces it; unplaced modules pass; past
 * the cap the rest are counted.
 */

import { describe, expect, it } from "bun:test";
import { pluginAuditFinding } from "./audit-finding.js";
import {
  modulesWithOutdatedMarkup,
  OUTDATED_MODULES_NAMED,
  type OutdatedMarkupRule,
  type OutdatedModuleUsage,
  outdatedModuleFindings,
} from "./outdated-modules.js";

const RULE: OutdatedMarkupRule = {
  rule: "widget-outdated",
  label: "Widget missing",
  matches: (html) => html.includes("data-old-widget"),
  markup: "the placeholder <div data-old-widget>",
  lost: "no widget",
  plugin: "widgets",
  template: "widget",
};

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const mod = (n: number, html = "<div data-old-widget></div>") => ({
  id: id(n),
  slug: `m-${n}`,
  displayName: `Module ${n}`,
  html,
});
const unplaced = (n: number): OutdatedModuleUsage => ({
  moduleId: id(n),
  placementCount: 0,
  placementCountCapped: false,
  samplePaths: [],
  layouts: [],
  nestedIn: [],
});

describe("outdated module findings (#1893)", () => {
  it("picks the modules whose markup holds the retired markup", () => {
    const picked = modulesWithOutdatedMarkup([mod(1), mod(2, "<section></section>")], RULE);
    expect(picked.map((m) => m.slug)).toEqual(["m-1"]);
  });

  it("names a page placement, with the page as the copy's target", () => {
    const [f, ...rest] = outdatedModuleFindings(
      [mod(1)],
      [{ ...unplaced(1), placementCount: 1, samplePaths: ["/blog/a"] }],
      RULE,
    );
    expect(rest).toEqual([]);
    expect(f).toMatchObject({ rule: "widget-outdated", severity: "error" });
    expect(f?.pageId).toBeUndefined();
    expect(f?.message).toStartWith('Widget missing: module "Module 1" (m-1) on 1 page (/blog/a)');
    expect(f?.message).toContain("the placeholder <div data-old-widget>");
    expect(f?.message).toContain("no widget");
    expect(f?.fix?.tool).toBe("insert_module_template");
    expect(f?.fix?.hint).toContain('plugin "widgets", template "widget"');
    expect(f?.fix?.hint).toContain('target "page", targetRef "/blog/a"');
    expect(f?.fix?.hint).toContain('remove the old module "m-1" with remove_module_from');
    expect(pluginAuditFinding.safeParse(f).success).toBe(true);
  });

  it("names a layout placement first, and many pages with a sample", () => {
    const [layout, pages] = outdatedModuleFindings(
      [mod(1), mod(2)],
      [
        { ...unplaced(1), layouts: ["main", "landing"] },
        {
          ...unplaced(2),
          placementCount: 100,
          placementCountCapped: true,
          samplePaths: ["/a", "/b", "/c"],
        },
      ],
      RULE,
    );
    expect(layout?.message).toContain(
      "in layouts main, landing (every page that uses them) still holds",
    );
    expect(layout?.fix?.hint).toContain(
      'target "layout", targetRef "main" (and each other layout it is in)',
    );
    expect(pages?.message).toContain("on more than 100 pages (/a, /b, /c, …)");
    expect(pages?.fix?.hint).toContain('target "template" when those pages share a template');
  });

  it("names a module inside another module's list", () => {
    const [f] = outdatedModuleFindings([mod(1)], [{ ...unplaced(1), nestedIn: ["tabs"] }], RULE);
    expect(f?.message).toContain("inside module tabs still holds");
    expect(f?.fix?.hint).toContain("inside module tabs");
  });

  it("passes a module nothing places: no visitor misses anything", () => {
    expect(outdatedModuleFindings([mod(1)], [unplaced(1)], RULE)).toEqual([]);
  });

  it("names the first modules and counts the rest, unchecked ones included", () => {
    const n = OUTDATED_MODULES_NAMED + 3;
    const modules = Array.from({ length: n + 1 }, (_, i) => mod(i));
    // The last module has no usage: it was past the usage call's limit.
    const usage = modules
      .slice(0, n)
      .map((m, i) => ({ ...unplaced(i), placementCount: 1, samplePaths: [`/${m.slug}`] }));
    const findings = outdatedModuleFindings(modules, usage, RULE);
    expect(findings).toHaveLength(OUTDATED_MODULES_NAMED + 1);
    expect(findings.every((f) => f.severity === "error" && f.rule === "widget-outdated")).toBe(
      true,
    );
    expect(findings.at(-1)?.message).toBe(
      "Widget missing: 4 more modules still hold the placeholder <div data-old-widget> of an older widgets version, so the pages that show them give visitors no widget.",
    );
    expect(findings.at(-1)?.fix?.tool).toBe("insert_module_template");
  });

  it("keeps a long name within the finding's limits", () => {
    const long = { ...mod(1), displayName: "x".repeat(2000), slug: "y".repeat(600) };
    const [f] = outdatedModuleFindings(
      [long],
      [{ ...unplaced(1), placementCount: 1, samplePaths: ["/a"] }],
      RULE,
    );
    expect(pluginAuditFinding.safeParse(f).success).toBe(true);
    expect(f?.message.endsWith("…")).toBe(true);
  });
});
