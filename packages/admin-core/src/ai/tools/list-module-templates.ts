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

function templateBlock(t: RunningModuleTemplate, copies: readonly TemplateCopy[]): string {
  const x = t.template;
  return [
    `- ${t.pluginSlug}/${x.name} (${x.kind}): ${x.description}`,
    `  shows: ${x.sources.length > 0 ? x.sources.join(", ") : "no plugin data"}; fits page types: ${x.pageTypes?.join(", ") ?? "any"}; fields: ${x.fields.map((f) => f.name).join(", ") || "none"}`,
    `  ${copiesLine(t, copies)}`,
  ].join("\n");
}

export const listModuleTemplatesTool: ToolDefinitionWithHandler<ListModuleTemplatesToolInput> = {
  name: "list_module_templates",
  description: [
    "List the ready-made modules active plugins ship (a comment list, a rating box): what each is for, its kind, the plugin data it shows, the page types it fits, its fields, and the copies already in the module library.",
    "USE FOR: before building something a plugin offers -> copy it with `insert_module_template` instead of writing it; checking copies marked UPDATE OFFERED.",
    "DO NOT USE FOR: the site's own modules -> `list_modules`.",
    "UPDATE OFFERED: the plugin ships another version than a copy was made from. A copy is never changed for you: compare, then adapt it with `update_modules_many`, or insert a fresh copy and move the placements.",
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
