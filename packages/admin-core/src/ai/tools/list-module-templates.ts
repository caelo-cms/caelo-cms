// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — `list_module_templates`: the modules the running
 * plugins ship for the AI to copy (docs/plugin-page-data.md "Module
 * templates"), each with enough to choose without asking the operator
 * (CLAUDE.md §1A): what it is for, its kind, the plugin data it shows, the
 * page types it fits, its fields, and the copies already in the library —
 * with `update offered` where the plugin now ships another version.
 */

import { type RunningModuleTemplate, runningModuleTemplates } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import {
  type ExecutionContext,
  type ListModuleTemplatesToolInput,
  listModuleTemplatesToolInput,
} from "@caelo-cms/shared";
import { type TemplateCopy, updateOffered } from "../../ops/content/module-templates.js";
import { describeError } from "./_describe-error.js";
import type { ToolContext, ToolDefinitionWithHandler } from "./dispatch.js";

/** The library's copies of the given plugins' templates, by `pluginId/template`. */
export async function templateCopies(
  ctx: ExecutionContext,
  toolCtx: ToolContext,
  pluginIds: readonly string[],
): Promise<{ ok: true; value: Map<string, TemplateCopy[]> } | { ok: false; message: string }> {
  const r = await execute(toolCtx.registry, toolCtx.adapter, ctx, "modules.list_template_copies", {
    pluginIds: [...new Set(pluginIds)],
  });
  if (!r.ok) return { ok: false, message: describeError(r.error) };
  const out = new Map<string, TemplateCopy[]>();
  for (const c of (r.value as { copies: TemplateCopy[] }).copies) {
    const key = `${c.pluginId}/${c.template}`;
    out.set(key, [...(out.get(key) ?? []), c]);
  }
  return { ok: true, value: out };
}

/** One template's copies in a line: name, id, pages, and whether an update is offered. */
export function copiesLine(t: RunningModuleTemplate, copies: readonly TemplateCopy[]): string {
  if (copies.length === 0) return "copies: none yet";
  return `copies: ${copies
    .map(
      (c) =>
        `"${c.displayName}" (${c.moduleId}, on ${c.pageCount} page(s)${
          updateOffered(c, t)
            ? `; UPDATE OFFERED: copied from ${c.copiedVersion}, the plugin now ships ${t.pluginVersion}`
            : ""
        })`,
    )
    .join(", ")}`;
}

/** How to take or dismiss an update offer, for every surface that shows one. */
export const UPDATE_OFFER_STEPS =
  "To take an offer, merge the current template into the copy with update_modules_many and set followsTemplateVersion: true on its item; to keep the copy as it is, send only moduleId and followsTemplateVersion: true. Either clears the offer.";

/**
 * One template with its copies. A template a copy is offered an update of
 * also shows its current code, so the AI can compare and merge without
 * another call.
 */
function templateBlock(t: RunningModuleTemplate, copies: readonly TemplateCopy[]): string {
  const x = t.template;
  const lines = [
    `- ${t.pluginSlug}/${x.name} (${x.kind}): ${x.description}`,
    `  shows: ${x.sources.length > 0 ? x.sources.join(", ") : "no plugin data"}; fits page types: ${x.pageTypes?.join(", ") ?? "any"}; fields: ${x.fields.map((f) => f.name).join(", ") || "none"}`,
    `  ${copiesLine(t, copies)}`,
  ];
  if (copies.some((c) => updateOffered(c, t))) {
    lines.push(
      `  current template ${t.pluginVersion}: html: ${x.html}`,
      `  css: ${x.css}`,
      ...(x.js ? [`  js: ${x.js}`] : []),
      `  fields: ${JSON.stringify(x.fields)}`,
      `  ${UPDATE_OFFER_STEPS}`,
    );
  }
  return lines.join("\n");
}

export const listModuleTemplatesTool: ToolDefinitionWithHandler<ListModuleTemplatesToolInput> = {
  name: "list_module_templates",
  description: [
    "List the ready-made modules active plugins ship (a comment list, a rating box): what each is for, its kind, the plugin data it shows, the page types it fits, its fields, and the copies already in the module library.",
    "USE FOR: before building something a plugin offers -> copy it with `insert_module_template` instead of writing it; checking copies marked UPDATE OFFERED.",
    "DO NOT USE FOR: the site's own modules -> `list_modules`.",
    "UPDATE OFFERED: the plugin ships another version than a copy was made from; a copy is never changed for you. The template's current code is listed with it: merge what fits into the copy with `update_modules_many` and `followsTemplateVersion: true` on its item, or send that flag alone to keep the copy as it is. Tell the operator what changes on the site, not how.",
  ].join("\n"),
  schema: listModuleTemplatesToolInput,
  handler: async (ctx, input, toolCtx) => {
    const needle = input.search?.toLowerCase();
    const templates = runningModuleTemplates(input.plugin).filter(
      (t) =>
        needle === undefined ||
        t.template.name.includes(needle) ||
        t.template.description.toLowerCase().includes(needle),
    );
    if (templates.length === 0) {
      return {
        ok: true,
        content: input.plugin
          ? `plugin "${input.plugin}" ships no module templates${needle ? ` matching "${input.search}"` : ""}, or it is not active (list_plugins).`
          : `no active plugin ships module templates${needle ? ` matching "${input.search}"` : ""}.`,
      };
    }
    const copies = await templateCopies(
      ctx,
      toolCtx,
      templates.map((t) => t.pluginId),
    );
    if (!copies.ok) {
      return { ok: false, content: `modules.list_template_copies failed: ${copies.message}` };
    }
    return {
      ok: true,
      content: templates
        .map((t) => templateBlock(t, copies.value.get(`${t.pluginId}/${t.template.name}`) ?? []))
        .join("\n"),
    };
  },
};
