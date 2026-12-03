// SPDX-License-Identifier: MPL-2.0

/**
 * #1511 / epic #1893 — the write hints say what the module template's
 * contract needs, and the template itself gets none: template, runtime
 * and hints describe one contract. A module from an older comments version
 * (the placeholder) is pointed at the template.
 */

import { describe, expect, it } from "bun:test";
import type { PluginContextTier1, PluginWrite } from "@caelo-cms/plugin-sdk";
import { COMMENT_SECTION } from "./data.js";
import plugin from "./index.js";
import { commentsModuleHints, writeHints } from "./write-hints.js";

const TEMPLATE = COMMENT_SECTION.html;
const PAGE = "11111111-1111-4111-8111-111111111111";

const module = (html: string): PluginWrite => ({
  kind: "module",
  moduleId: null,
  html,
  fields: [],
});

describe("comments write hints (#1511, epic #1893)", () => {
  it("has nothing to say about the module template", () => {
    expect(TEMPLATE).toContain('data-page-id="{{page.id}}"');
    expect(commentsModuleHints(TEMPLATE)).toEqual([]);
  });

  it("ignores modules that show no comments", () => {
    expect(writeHints([module("<section><h2>Hello</h2></section>")])).toEqual([]);
    expect(writeHints([{ kind: "values", moduleId: null, values: { x: 1 } }])).toEqual([]);
  });

  it("points a module of an older comments version at the template, and only at it", () => {
    const old =
      '<section data-comments><h2>{{site_text.comments_title}}</h2><div data-caelo-plugin="comments" data-page-id="{{page.id}}"></div></section>';
    const hints = commentsModuleHints(old);
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("insert_module_template");
    expect(hints[0]).toContain("comment-section");
    expect(hints[0]).toContain("remove_module_from");
  });

  it("points a form bound to one page at {{page.id}}, so one module serves many pages", () => {
    const hints = commentsModuleHints(TEMPLATE.replace("{{page.id}}", PAGE));
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain('data-page-id="{{page.id}}"');
  });

  it("says when the approved comments are gone or nested in another section", () => {
    const gone = TEMPLATE.replace(/\{\{#approved_comments\}\}.*\{\{\/approved_comments\}\}/, "");
    expect(commentsModuleHints(gone)[0]).toContain("shows no approved comments");
    const nested = TEMPLATE.replace(
      "{{#approved_comments}}",
      "{{#show}}{{#approved_comments}}",
    ).replace("{{/approved_comments}}", "{{/approved_comments}}{{/show}}");
    expect(commentsModuleHints(nested)[0]).toContain("top-level");
  });

  it("knows the newest-open, older-collapsed split and says when a copy leaves comments out (#1893)", () => {
    expect(TEMPLATE).toContain("{{#approved_comments.first_10}}");
    expect(TEMPLATE).toContain('{{#approved_comments.after_10}}<details class="comment-older">');
    // One plain loop (every comment open, the shape of an earlier copy) shows them all.
    const plain = TEMPLATE.replace(
      /\{\{#approved_comments\.first_10\}\}.*\{\{\/approved_comments\.after_10\}\}/,
      "{{#approved_comments}}<p>{{content}}</p>{{/approved_comments}}",
    );
    expect(plain).not.toContain(".after_10");
    expect(commentsModuleHints(plain)).toEqual([]);
    const newestOnly = TEMPLATE.replace(
      /\{\{#approved_comments\.after_10\}\}.*\{\{\/approved_comments\.after_10\}\}/,
      "",
    );
    expect(commentsModuleHints(newestOnly)[0]).toContain(
      "leaves out every comment after the newest 10",
    );
    const gap = TEMPLATE.replaceAll("approved_comments.first_10", "approved_comments.first_5");
    expect(commentsModuleHints(gap)[0]).toContain("leaves out comments 6 to 10");
    const nested = TEMPLATE.replace(
      "{{#approved_comments.after_10}}",
      "{{#show}}{{#approved_comments.after_10}}",
    ).replace("{{/approved_comments.after_10}}", "{{/approved_comments.after_10}}{{/show}}");
    expect(commentsModuleHints(nested)[0]).toContain("top-level");
  });

  it("lists every missing part of the form in one hint", () => {
    const html =
      "<section data-comments><div>{{#approved_comments}}<p>{{content}}</p>{{/approved_comments}}</div>" +
      '<form data-comment-form data-page-id="{{page.id}}" hidden><label>{{a}}<input name="authorName"></label><label>{{b}}</label></form></section>';
    const hints = commentsModuleHints(html);
    const missing = hints.find((h) => h.startsWith("The comment form is missing")) ?? "";
    for (const part of [
      'name="content"',
      'type="submit"',
      "data-comment-status",
      "data-comment-busy",
      "data-comment-sent",
      "data-comment-error",
    ]) {
      expect(missing).toContain(part);
    }
  });

  it("says when the form is gone", () => {
    const html = TEMPLATE.replace(/<form[\s\S]*<\/form>/, "");
    expect(commentsModuleHints(html).join(" ")).toContain("has no comment form");
  });

  it("asks for labels when the fields have none", () => {
    const html = TEMPLATE.replaceAll(/<\/?label[^>]*>/g, "");
    expect(commentsModuleHints(html).join(" ")).toContain("<label>");
  });

  it("names each literal text, so every language version can translate it", () => {
    const html = TEMPLATE.replace("{{name_label}}", "Your name").replace(
      "{{submit_label}}",
      "Send",
    );
    const hint = commentsModuleHints(html).find((h) => h.includes("field")) ?? "";
    expect(hint).toContain('"Your name"');
    expect(hint).toContain('"Send"');
    expect(
      commentsModuleHints(TEMPLATE.replace("<textarea ", '<textarea placeholder="Write here" ')),
    ).toEqual([expect.stringContaining('"Write here"')]);
  });

  it("stays within core's five hints and says each thing once", () => {
    const html = "<section data-comments><form data-comment-form></form></section>";
    const hints = writeHints([module(html), module(html), module(`${html}Hello`)]);
    expect(hints.length).toBeLessThanOrEqual(5);
    expect(new Set(hints).size).toBe(hints.length);
  });

  it("is wired as the plugin's write-hints operation, for module writes", async () => {
    expect(plugin.writeHintsOperation).toBe("write_hints");
    expect(plugin.writeHintsKinds).toEqual(["module"]);
    const op = plugin.operations.write_hints;
    if (!op) throw new Error("write_hints missing");
    const r = (await op({} as PluginContextTier1, {
      writes: [module(TEMPLATE.replace("{{page.id}}", PAGE))],
    })) as { hints: string[] };
    expect(r.hints).toHaveLength(1);
  });
});
