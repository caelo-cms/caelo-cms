// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — `insert_module_template`: copy a plugin's module
 * template into the module library and, with a target, place it in the
 * same transaction (op `modules.insert_from_plugin_template`). The copy is
 * the site's own module from then on (docs/plugin-page-data.md "Module
 * templates").
 */

import { execute } from "@caelo-cms/query-api";
import {
  type ExecutionContext,
  type InsertModuleTemplateToolInput,
  insertModuleTemplateToolInput,
} from "@caelo-cms/shared";
import { PLACE_MODULE_MAX_PAGES } from "../../ops/content/place-module.js";
import { blockNotFoundError } from "./_block-name-enum.js";
import { describeError, toolError } from "./_describe-error.js";
import { resolvePageRef } from "./_page-ref.js";
import { pluginWriteHintsSuffix, storedModuleWrites } from "./_plugin-write-hints.js";
import { resolveLayoutSlug, resolveTemplateId } from "./add-module.js";
import type { ToolContext, ToolDefinitionWithHandler, ToolResult } from "./dispatch.js";

/** Where the copy goes, as the op takes it. */
type Place =
  | { readonly kind: "pages"; readonly pageIds: string[]; readonly label: string }
  | { readonly kind: "layout"; readonly layoutId: string; readonly label: string };

/** Resolve `target` + `targetRef` and check the block before anything is written. */
async function resolvePlace(
  ctx: ExecutionContext,
  toolCtx: ToolContext,
  input: InsertModuleTemplateToolInput & { target: "page" | "layout" | "template" },
): Promise<{ ok: true; place: Place } | { ok: false; result: ToolResult }> {
  const ref = input.targetRef as string;
  const blockName = input.blockName as string;
  if (input.target === "layout") {
    const slug = await resolveLayoutSlug(ctx, toolCtx, ref);
    const got = await execute(toolCtx.registry, toolCtx.adapter, ctx, "layouts.get", { slug });
    if (!got.ok)
      return {
        ok: false,
        result: toolError(got.error, `layouts.get failed: ${describeError(got.error)}`),
      };
    const layout = (
      got.value as { layout: { id: string; slug: string; blocks: { name: string }[] } | null }
    ).layout;
    if (!layout)
      return { ok: false, result: { ok: false, content: `no layout "${ref}" (list_layouts).` } };
    if (!layout.blocks.some((b) => b.name === blockName)) {
      return {
        ok: false,
        result: {
          ok: false,
          content: `block "${blockName}" is not on layout "${layout.slug}"; it has ${layout.blocks.map((b) => b.name).join(", ")}. Nothing was written.`,
        },
      };
    }
    return {
      ok: true,
      place: { kind: "layout", layoutId: layout.id, label: `layout "${layout.slug}"` },
    };
  }
  let pageIds: string[];
  let label: string;
  if (input.target === "page") {
    const page = await resolvePageRef(ctx, toolCtx, ref);
    if (!page.ok) return { ok: false, result: { ok: false, content: page.message } };
    pageIds = [page.pageId];
    label = `page ${page.pageId}`;
  } else {
    const templateId = await resolveTemplateId(ctx, toolCtx, ref);
    if (templateId === null)
      return {
        ok: false,
        result: { ok: false, content: `no template "${ref}" (list_templates).` },
      };
    const listed = await execute(toolCtx.registry, toolCtx.adapter, ctx, "pages.list", {});
    if (!listed.ok)
      return {
        ok: false,
        result: toolError(listed.error, `pages.list failed: ${describeError(listed.error)}`),
      };
    pageIds = (listed.value as { pages: { id: string; templateId: string }[] }).pages
      .filter((p) => p.templateId === templateId)
      .map((p) => p.id);
    if (pageIds.length === 0) {
      return {
        ok: false,
        result: {
          ok: false,
          content: `no page uses template "${ref}" yet, so nothing was written; target a page instead.`,
        },
      };
    }
    if (pageIds.length > PLACE_MODULE_MAX_PAGES) {
      return {
        ok: false,
        result: {
          ok: false,
          refusal: true,
          content: `template "${ref}" has ${pageIds.length} pages, more than one call places (${PLACE_MODULE_MAX_PAGES}); place it on the layout or per page. Nothing was written.`,
        },
      };
    }
    label = `${pageIds.length} page(s) of template "${ref}"`;
  }
  const first = pageIds[0] as string;
  const got = await execute(toolCtx.registry, toolCtx.adapter, ctx, "pages.get_with_modules", {
    pageId: first,
  });
  if (!got.ok)
    return {
      ok: false,
      result: toolError(got.error, `pages.get_with_modules failed: ${describeError(got.error)}`),
    };
  const blocks = (got.value as { page: { blocks: { blockName: string }[] } }).page.blocks;
  if (!blocks.some((b) => b.blockName === blockName)) {
    return {
      ok: false,
      result: blockNotFoundError({
        blockName,
        blockNames: blocks.map((b) => b.blockName),
        pageId: first,
        argName: "blockName",
      }),
    };
  }
  return { ok: true, place: { kind: "pages", pageIds, label } };
}

export const insertModuleTemplateTool: ToolDefinitionWithHandler<InsertModuleTemplateToolInput> = {
  name: "insert_module_template",
  description: [
    "Copy a ready-made module an active plugin ships (`list_module_templates`) into the module library, and with `target` place it in the same call.",
    "USE FOR: showing plugin data on pages (comments under posts, a rating) -> copy the plugin's template instead of writing that markup yourself.",
    "DO NOT USE FOR: placing a copy that already exists -> `add_module` with its `moduleId`; changing a copy -> `update_modules_many`.",
    "The copy is the site's own module: adapt its look like any module. Tell the operator what now shows where, not how it was built.",
  ].join("\n"),
  schema: insertModuleTemplateToolInput,
  handler: async (ctx, input, toolCtx) => {
    let place: Place | null = null;
    if (input.target !== undefined) {
      const resolved = await resolvePlace(ctx, toolCtx, { ...input, target: input.target });
      if (!resolved.ok) return resolved.result;
      place = resolved.place;
    }
    const r = await execute(
      toolCtx.registry,
      toolCtx.adapter,
      ctx,
      "modules.insert_from_plugin_template",
      {
        plugin: input.plugin,
        template: input.template,
        displayName: input.displayName,
        ...(place
          ? {
              place: {
                target:
                  place.kind === "pages"
                    ? { kind: "pages", pageIds: place.pageIds }
                    : { kind: "layout", layoutId: place.layoutId },
                blockName: input.blockName,
                position: input.position ?? "bottom",
                ...(input.values !== undefined ? { values: input.values } : {}),
              },
            }
          : {}),
      },
    );
    if (!r.ok) {
      return toolError(r.error, `insert_module_template wrote nothing: ${describeError(r.error)}`);
    }
    const v = r.value as { moduleId: string; slug: string; pluginVersion: string };
    const where = place ? ` and placed it on ${place.label}, block "${input.blockName}"` : "";
    const hints = await pluginWriteHintsSuffix(
      ctx,
      await storedModuleWrites(ctx, toolCtx, [v.moduleId]),
    );
    return {
      ok: true,
      content: `copied ${input.plugin}/${input.template} (version ${v.pluginVersion}) as module ${v.moduleId} (slug=${v.slug})${where}.${place ? "" : " Place it with add_module and this moduleId."}${hints}`,
      value: { moduleId: v.moduleId, slug: v.slug },
    };
  },
};
