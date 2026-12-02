// SPDX-License-Identifier: MPL-2.0

/**
 * v0.2.16 — `add_plugin_to_page`. Lets the AI place a plugin's
 * `<div data-caelo-plugin>` placeholder on a specific page in one
 * tool call, instead of asking the operator to hand-edit template
 * HTML. The placeholder is the contract the static-generator's
 * plugin-pass bakes into (`staticRender`).
 *
 * Implementation: the placeholder lives inside a synthetic module
 * (one per page x plugin instance), which slots into the page's
 * existing module list at the requested block + position. This way
 * the existing `pages.set_modules` validator runs unchanged — pages
 * still reference modules only — and the per-page module carries
 * the right `data-page-id` for the static-generator regex to match.
 *
 * Pre-flight checks:
 *   1. plugin loaded + active (resolves via plugin-host's in-memory
 *      registry — covers Tier-1 directly + Tier-2 stubs from v0.2.16's
 *      DB load, with an explicit error for Tier-2 since execution
 *      isn't wired yet).
 *   2. the plugin bakes something into the placeholder (`staticRender`);
 *      a plugin that binds to a module the AI writes (forms, comments)
 *      is refused with its skill named (#1829).
 *   3. block exists on the page.
 */

import { loadedPlugins } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { addPluginToPageToolInput } from "@caelo-cms/shared";
import { describeError, toolError } from "./_describe-error.js";
import type { ToolDefinitionWithHandler } from "./dispatch.js";

interface PageWithModules {
  id: string;
  templateId: string;
  blocks: { blockName: string; modules: { moduleId: string }[] }[];
}

interface PageRow {
  id: string;
}

function uniqueSlug(pluginSlug: string): string {
  return `plugin-${pluginSlug}-${Date.now().toString(36)}`;
}

export const addPluginToPageTool: ToolDefinitionWithHandler<
  import("@caelo-cms/shared").AddPluginToPageToolInput
> = {
  name: "add_plugin_to_page",
  description:
    "Place an active plugin's baked output (e.g. a language switcher) on ONE page at a block + position. Active slugs: `list_plugins`. " +
    "Only for plugins that render into the placeholder; any other (forms: visitors see a module you write) refuses and names its skill — follow that instead. " +
    "Comments: follow the comments skill instead (this places only the list, without a form). " +
    'Many pages (every page of a template, the whole site): write ONE module whose placeholder is <div data-caelo-plugin="<slug>" data-page-id="{{page.id}}"></div> and place it with add_module (target template: its existing pages; target layout: every page of that layout, later ones too) — not one call per page.',
  schema: addPluginToPageToolInput,
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["pageId", "pluginSlug", "blockName", "position"],
    properties: {
      pageId: { type: "string", format: "uuid" },
      pluginSlug: { type: "string", minLength: 1, maxLength: 80 },
      blockName: { type: "string", minLength: 1, maxLength: 80 },
      position: {
        oneOf: [
          { type: "string", enum: ["top", "bottom"] },
          { type: "integer", minimum: 0, maximum: 1000 },
        ],
      },
    },
  },
  handler: async (ctx, input, toolCtx) => {
    // 1. Confirm the plugin is loaded.
    const loaded = loadedPlugins.bySlug(input.pluginSlug);
    if (!loaded) {
      return {
        ok: false,
        content: `plugin "${input.pluginSlug}" is not loaded. Check /settings/plugins for installed plugins; the slug must match exactly.`,
      };
    }
    // Epic #1893 — a plugin that ships module templates shows its data
    // through a copy of one, never through a placeholder.
    if ((loaded.definition.moduleTemplates?.length ?? 0) > 0) {
      return {
        ok: false,
        content: `plugin "${loaded.slug}" ships ready-made modules instead of a placeholder. Nothing was placed. Copy one with insert_module_template (list_module_templates shows them), with target/targetRef/blockName to place it in the same call.`,
        nextAction: {
          tool: "list_module_templates",
          reason: `pick a template of "${loaded.slug}" and copy it with insert_module_template`,
        },
      };
    }
    // #1829 — a placeholder is filled only by a plugin's staticRender. For
    // any other plugin it stays an empty box on the built page while the
    // tool reports success, which is how a placed form showed nothing.
    if (loaded.definition.staticRender === undefined) {
      return { ok: false, content: nothingToRender(loaded.slug, loaded.definition.skills) };
    }

    // 2. Confirm the page exists before splicing.
    const pageR = await execute(toolCtx.registry, toolCtx.adapter, ctx, "pages.get", {
      pageId: input.pageId,
    });
    if (!pageR.ok) {
      return toolError(pageR.error, `pages.get failed: ${describeError(pageR.error)}`);
    }
    const page = (pageR.value as { page: PageRow | null }).page;
    if (!page) {
      return { ok: false, content: `page ${input.pageId} not found or deleted` };
    }

    // 3. Read the page's existing block layout to validate the target
    //    block + compute the splice index.
    const got = await execute(toolCtx.registry, toolCtx.adapter, ctx, "pages.get_with_modules", {
      pageId: input.pageId,
    });
    if (!got.ok) {
      return toolError(got.error, `pages.get_with_modules failed: ${describeError(got.error)}`);
    }
    const pageBlocks = (got.value as { page: PageWithModules }).page;
    const targetBlock = pageBlocks.blocks.find((b) => b.blockName === input.blockName);
    if (!targetBlock) {
      const allowed = pageBlocks.blocks.map((b) => b.blockName).join(", ");
      return {
        ok: false,
        content: `block "${input.blockName}" does not exist on this page's template. Available blocks: ${allowed}`,
      };
    }

    // 4. Create the synthetic module that wraps the placeholder div.
    //    Static-generator's plugin-pass regex is loose around the
    //    placeholder (any inner text becomes the bake target), so the
    //    initial inner copy is just a polite "loading" sentence that
    //    gets replaced at deploy.
    const moduleSlug = uniqueSlug(input.pluginSlug);
    const placeholderHtml =
      `<div data-caelo-plugin="${escapeAttr(input.pluginSlug)}" ` +
      `data-page-id="${escapeAttr(input.pageId)}">` +
      `<!-- ${escapeAttr(input.pluginSlug)} loads here -->` +
      `</div>`;
    const created = await execute(toolCtx.registry, toolCtx.adapter, ctx, "modules.create", {
      slug: moduleSlug,
      displayName: `${input.pluginSlug} (placeholder)`,
      html: placeholderHtml,
      css: "",
      js: "",
    });
    if (!created.ok) {
      return toolError(created.error, `modules.create failed: ${describeError(created.error)}`);
    }
    const newModuleId = (created.value as { moduleId: string }).moduleId;

    // 5. Splice into the target block at the requested position.
    const existingIds = targetBlock.modules.map((m) => m.moduleId);
    const insertIdx =
      input.position === "top"
        ? 0
        : input.position === "bottom"
          ? existingIds.length
          : Math.min(input.position, existingIds.length);
    const newBlockIds = [
      ...existingIds.slice(0, insertIdx),
      newModuleId,
      ...existingIds.slice(insertIdx),
    ];
    const blocks = pageBlocks.blocks.map((b) =>
      b.blockName === input.blockName
        ? { blockName: b.blockName, moduleIds: newBlockIds }
        : { blockName: b.blockName, moduleIds: b.modules.map((m) => m.moduleId) },
    );
    const setRes = await execute(toolCtx.registry, toolCtx.adapter, ctx, "pages.set_modules", {
      pageId: input.pageId,
      blocks,
    });
    if (!setRes.ok) {
      return toolError(setRes.error, `pages.set_modules failed: ${describeError(setRes.error)}`);
    }
    return {
      ok: true,
      content:
        `placed plugin "${input.pluginSlug}" on page ${input.pageId} ` +
        `(block="${input.blockName}", position=${insertIdx}, moduleId=${newModuleId}). ` +
        `Plugin will render at the next deploy.`,
    };
  },
};

/**
 * The refusal for a plugin with nothing to bake: what visitors would see,
 * and where the AI learns the plugin's own way onto a page.
 */
export function nothingToRender(
  slug: string,
  skills: ReadonlyArray<{ readonly slug: string }> | undefined,
): string {
  const named = (skills ?? []).map((s) => `"${s.slug}"`);
  const next =
    named.length > 0
      ? `Load its skill ${named.join(" / ")} with load_skill and follow it: visitors see a module you write, which the plugin's runtime binds to.`
      : "It has no way onto a page through a placeholder; tell the operator what it does instead (get_plugin).";
  return `plugin "${slug}" renders nothing into a placeholder, so add_plugin_to_page would place an empty box. Nothing was placed. ${next}`;
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}
