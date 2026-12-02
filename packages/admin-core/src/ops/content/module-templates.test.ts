// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — a plugin's module templates are held to the checks
 * `modules.create` runs before the plugin runs, and the Stage's
 * `plugin-module-contract` findings say what to do.
 */

import { afterEach, describe, expect, it } from "bun:test";
import {
  assertModuleTemplates,
  moduleTemplateDigest,
  moduleTemplateProblems,
  setModuleTemplateValidator,
} from "@caelo-cms/plugin-host";
import { type PluginModuleTemplate, pluginModuleTemplate } from "@caelo-cms/plugin-sdk";
import { moduleContractFindings } from "../../quality/checks/plugin-module-contract.js";
import { moduleTemplateValidator } from "./module-templates.js";

const GOOD = pluginModuleTemplate.parse({
  name: "comment-list",
  description: "The approved comments under a post, newest first.",
  kind: "content",
  html: `<section class="comments"><h2>{{heading}}</h2><ul>{{#t_comments}}<li>{{author}}</li>{{/t_comments}}</ul></section>`,
  css: ".comments{display:block}",
  js: "",
  fields: [{ name: "heading", kind: "text", label: "Heading" }],
  sources: ["t_comments"],
}) as PluginModuleTemplate;

const plugin = (templates: PluginModuleTemplate[]) => ({
  slug: "t-comments",
  moduleTemplates: templates,
  listSources: [{ name: "t_comments" }],
});

afterEach(() => setModuleTemplateValidator(moduleTemplateValidator));

describe("module template checks", () => {
  it("passes a template that would pass as a module", () => {
    setModuleTemplateValidator(moduleTemplateValidator);
    expect(moduleTemplateProblems(plugin([GOOD]))).toEqual([]);
    expect(() => assertModuleTemplates(plugin([GOOD]))).not.toThrow();
  });

  it("refuses script that builds content, broken JS and a section inside a tag", () => {
    setModuleTemplateValidator(moduleTemplateValidator);
    const builds = {
      ...GOOD,
      name: "builds",
      js: `document.querySelector(".comments").innerHTML = "<p>Be the first to write a comment about this post today</p>";`,
    };
    const broken = { ...GOOD, name: "broken", js: "function (" };
    const inTag = {
      ...GOOD,
      name: "in-tag",
      html: `<div{{#nothing}} class="x"{{/nothing}}>{{heading}}</div>`,
    };
    const problems = moduleTemplateProblems(plugin([builds, broken, inTag]));
    expect(problems.some((p) => p.startsWith("builds: its script builds visible content"))).toBe(
      true,
    );
    expect(problems.some((p) => p.startsWith("broken: "))).toBe(true);
    expect(problems.some((p) => p.startsWith("in-tag: "))).toBe(true);
    expect(() => assertModuleTemplates(plugin([broken]))).toThrow(
      /would not pass as modules: broken:/,
    );
  });

  it("fails loudly without a validator", () => {
    setModuleTemplateValidator(null);
    expect(() => moduleTemplateProblems(plugin([GOOD]))).toThrow(/no module template validator/);
    // A plugin without templates needs none.
    expect(moduleTemplateProblems(plugin([]))).toEqual([]);
  });

  it("digests a template by content, not key order", () => {
    const reordered = Object.fromEntries(
      Object.entries(GOOD).reverse(),
    ) as unknown as PluginModuleTemplate;
    expect(moduleTemplateDigest(reordered)).toBe(moduleTemplateDigest(GOOD));
    expect(moduleTemplateDigest({ ...GOOD, css: "" })).not.toBe(moduleTemplateDigest(GOOD));
  });
});

describe("plugin-module-contract findings", () => {
  const copy = {
    moduleId: "6b834a26-541f-4fb3-9462-f2f69b27e486",
    displayName: "Comments",
    pluginSlug: "t-comments",
    template: "comment-list",
    copiedVersion: "1.0.0",
    runningVersion: "2.0.0",
  };

  it("an answer with hints blocks with the next step; a fitting copy passes", () => {
    const f = moduleContractFindings({
      copies: [
        { ...copy, hints: ["The form needs a hidden field named page_id."], error: null },
        { ...copy, moduleId: "7b834a26-541f-4fb3-9462-f2f69b27e486", hints: [], error: null },
      ],
      more: false,
    });
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({
      ruleId: "plugin-module-contract/outdated-copy",
      severity: "error",
      fix: { tool: "update_modules_many" },
    });
    expect(f[0]?.message).toContain("hidden field named page_id");
    expect(f[0]?.message).toContain("at version 1.0.0");
  });

  it("a plugin that cannot answer is a warning; a cut list says so", () => {
    const f = moduleContractFindings({
      copies: [{ ...copy, hints: [], error: "check_writes failed: timeout" }],
      more: true,
    });
    expect(f.map((x) => [x.ruleId, x.severity])).toEqual([
      ["plugin-module-contract/check-failed", "warning"],
      ["plugin-module-contract/limit-reached", "info"],
    ]);
  });
});
