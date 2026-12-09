// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — module templates in the module library
 * (docs/plugin-page-data.md "Module templates").
 *
 * A running plugin may ship modules for the AI to copy. The copy is the
 * site's own module from then on: `modules.insert_from_plugin_template`
 * creates it through `modules.create`'s body with where it came from
 * (`modules.source_*`, migration 1178, carried by every module snapshot),
 * and places it through `pages.place_module` in the same transaction. A
 * newer template is offered as an update and never applied to a copy.
 *
 * {@link moduleTemplateValidator} holds a template to the checks
 * `modules.create` runs on markup and script, so a plugin whose template
 * would be refused never runs (plugin-host `setModuleTemplateValidator`).
 */

import {
  type ModuleTemplateValidator,
  moduleTemplateDigest,
  type RunningModuleTemplate,
  runningModuleTemplates,
} from "@caelo-cms/plugin-host";
import { defineOperation, OperationAbortError, uuidArray } from "@caelo-cms/query-api";
import {
  describeFieldPathProblems,
  describeUndeclaredSections,
  type ExecutionContext,
  err,
  fieldPathProblems,
  moduleCreateSchema,
  ok,
  undeclaredSectionsInMarkup,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { recordAudit } from "../../audit.js";
import { branchVisibilityFilter } from "../../branch.js";
import { analyseModuleJs } from "../../quality/checks/module-js-analysis.js";
import { CONTRACT_CHECK_MAX_COPIES } from "../../quality/checks/plugin-module-contract.js";
import { claimedListSourceNames } from "./list-source-names.js";
import { moduleJsSyntaxError } from "./module-js-syntax.js";
import { createModule } from "./modules.js";
import { placeModuleOp } from "./place-module.js";

const INSERT_OP = "modules.insert_from_plugin_template";

/**
 * The checks `modules.create` runs on a module's code, for a template: the
 * module input's shape, script syntax, sections over nothing declared,
 * placeholder paths a field cannot answer, and script that builds content
 * the markup should carry (CLAUDE.md §1A). Link targets and values are
 * checked when the copy is made, against this site.
 */
export const moduleTemplateValidator: ModuleTemplateValidator = (template, plugin) => {
  const problems: string[] = [];
  const shape = moduleCreateSchema.safeParse({
    slug: template.name,
    displayName: template.name,
    description: template.description,
    kind: template.kind,
    html: template.html,
    css: template.css,
    js: template.js ?? "",
    fields: template.fields,
  });
  if (!shape.success) {
    for (const i of shape.error.issues.slice(0, 5)) {
      problems.push(`${i.path.join(".") || "module"}: ${i.message}`);
    }
    return problems;
  }
  const js = template.js ?? "";
  const syntax = moduleJsSyntaxError(js);
  if (syntax) problems.push(syntax);
  const sources = new Set([...claimedListSourceNames(), ...plugin.sources]);
  const undeclared = undeclaredSectionsInMarkup(template.html, template.fields, sources);
  if (undeclared.length > 0) problems.push(describeUndeclaredSections(undeclared));
  const paths = fieldPathProblems(template.html, template.fields);
  if (paths.length > 0) problems.push(describeFieldPathProblems(paths));
  if (syntax === null && js.trim().length > 0) {
    const facts = analyseModuleJs(js);
    if (
      facts.siteWide === null &&
      (facts.rendersContent.length > 0 || facts.writesText.length > 0)
    ) {
      problems.push(
        `its script builds visible content (${[...facts.rendersContent, ...facts.writesText].slice(0, 3).join("; ")}); content belongs in the markup, the script only shows, hides and toggles`,
      );
    }
  }
  return problems;
};

/** The running template `plugin`/`name`, or an AI-actionable refusal. */
function runningTemplate(
  plugin: string,
  name: string,
): { ok: true; value: RunningModuleTemplate } | { ok: false; message: string } {
  const all = runningModuleTemplates(plugin);
  const found = all.find((t) => t.template.name === name);
  if (found) return { ok: true, value: found };
  const offered = all.map((t) => `"${t.template.name}"`).join(", ");
  return {
    ok: false,
    message:
      all.length === 0
        ? `plugin "${plugin}" offers no module templates: it does not run, or ships none. list_module_templates shows what the running plugins offer; list_plugins shows whether "${plugin}" is active.`
        : `plugin "${plugin}" has no template "${name}"; it offers ${offered}. Nothing was created.`,
  };
}

/**
 * A free module slug for a copy: `<plugin>-<template>`, then `-2`, `-3`, …
 * Free on main and in the caller's chat both: a copy made in a chat merges
 * into main, where a slug main already uses would refuse the Stage.
 */
async function freeSlug(
  tx: Parameters<Parameters<typeof defineOperation>[0]["handler"]>[2],
  ctx: ExecutionContext,
  base: string,
): Promise<string> {
  const stem = base.slice(0, 58).replace(/-+$/, "");
  const namespace = ctx.chatBranchId ?? "00000000-0000-0000-0000-000000000000";
  const rows = (await tx.execute(sql`
    SELECT slug FROM modules
    WHERE (slug = ${stem} OR slug LIKE ${`${stem}-%`}) AND deleted_at IS NULL
      AND COALESCE(chat_branch_id, '00000000-0000-0000-0000-000000000000'::uuid)
          IN ('00000000-0000-0000-0000-000000000000'::uuid, ${namespace}::uuid)
  `)) as unknown as { slug: string }[];
  const taken = new Set(rows.map((r) => r.slug));
  if (!taken.has(stem)) return stem;
  for (let n = 2; ; n += 1) {
    if (!taken.has(`${stem}-${n}`)) return `${stem}-${n}`;
  }
}

const positionSchema = z.union([z.enum(["top", "bottom"]), z.number().int().min(0).max(1000)]);

export const insertFromPluginTemplateInput = z
  .object({
    plugin: z.string().min(1).max(55),
    template: z.string().min(1).max(64),
    displayName: z.string().min(1).max(128),
    /** Place the copy in the same transaction (`pages.place_module`'s target). */
    place: z
      .object({
        target: z.discriminatedUnion("kind", [
          z
            .object({
              kind: z.literal("pages"),
              pageIds: z.array(z.string().uuid()).min(1).max(5000),
            })
            .strict(),
          z.object({ kind: z.literal("layout"), layoutId: z.string().uuid() }).strict(),
        ]),
        blockName: z.string().min(1).max(80),
        position: positionSchema,
        values: z.record(z.string(), z.unknown()).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const insertFromPluginTemplateOp = defineOperation({
  name: INSERT_OP,
  readScope: "request",
  // CLAUDE.md §11 — the AI reaches this through `insert_module_template`.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: insertFromPluginTemplateInput,
  output: z.object({
    moduleId: z.string(),
    slug: z.string(),
    pluginVersion: z.string(),
    placements: z.array(z.object({ pageId: z.string(), position: z.number().int() })),
    layoutPosition: z.number().int().nullable(),
  }),
  handler: async (ctx, input, tx) => {
    const found = runningTemplate(input.plugin, input.template);
    if (!found.ok) {
      return err({
        kind: "HandlerError",
        operation: INSERT_OP,
        message: found.message,
        refusal: true,
      });
    }
    const { template } = found.value;
    if (input.place?.target.kind === "layout" && input.place.values !== undefined) {
      return err({
        kind: "HandlerError",
        operation: INSERT_OP,
        message:
          "layout chrome has no content of its own: drop `values` (the copy renders the template's field defaults; change them later with update_modules_many).",
        refusal: true,
      });
    }
    const create = {
      slug: await freeSlug(tx, ctx, `${input.plugin}-${template.name}`),
      displayName: input.displayName,
      description: template.description,
      kind: template.kind,
      html: template.html,
      css: template.css,
      js: template.js ?? "",
      fields: [...template.fields],
    };
    // The origin goes in with the row, so the create snapshot carries it and
    // a revert or merge of the copy keeps its update offer.
    const created = await createModule(ctx, moduleCreateSchema.parse(create), tx, {
      pluginId: found.value.pluginId,
      template: template.name,
      version: found.value.pluginVersion,
      digest: moduleTemplateDigest(template),
    });
    if (!created.ok) throw new OperationAbortError(created.error);
    const moduleId = created.value.moduleId;
    let placements: { pageId: string; position: number }[] = [];
    let layoutPosition: number | null = null;
    if (input.place) {
      const placed = await placeModuleOp.handler(ctx, { ...input.place, module: { moduleId } }, tx);
      if (!placed.ok) throw new OperationAbortError(placed.error);
      placements = placed.value.placements.map((p) => ({ pageId: p.pageId, position: p.position }));
      layoutPosition = placed.value.layoutPosition;
    }
    await recordAudit(tx, {
      actorId: ctx.actorId,
      requestId: ctx.requestId,
      operation: INSERT_OP,
      input: { plugin: input.plugin, template: input.template, placed: input.place !== undefined },
      succeeded: true,
      entityId: moduleId,
      resultSummary: `copied ${input.plugin}/${template.name}@${found.value.pluginVersion}`,
    });
    return ok({
      moduleId,
      slug: create.slug,
      pluginVersion: found.value.pluginVersion,
      placements,
      layoutPosition,
    });
  },
});

/** One copy of a template in the module library. */
export const templateCopySchema = z.object({
  moduleId: z.string(),
  slug: z.string(),
  displayName: z.string(),
  pluginId: z.string(),
  /** The plugin's slug; null when the plugin was uninstalled since. */
  pluginSlug: z.string().nullable(),
  template: z.string(),
  copiedVersion: z.string(),
  copiedDigest: z.string(),
  /** Pages showing the copy (placements on pages; layout chrome counts as 0). */
  pageCount: z.number().int(),
});
export type TemplateCopy = z.infer<typeof templateCopySchema>;

/** Most copies one read returns. */
const COPIES_MAX = 500;

export const listTemplateCopiesOp = defineOperation({
  name: "modules.list_template_copies",
  readScope: "request",
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      /** The plugins whose copies to list; omitted: every copy (the module library). */
      pluginIds: z.array(z.string().uuid()).max(200).optional(),
    })
    .strict(),
  output: z.object({ copies: z.array(templateCopySchema) }),
  handler: async (ctx, input, tx) => {
    if (input.pluginIds !== undefined && input.pluginIds.length === 0) return ok({ copies: [] });
    const which =
      input.pluginIds === undefined
        ? sql`m.source_plugin_id IS NOT NULL`
        : sql`m.source_plugin_id = ANY(${uuidArray(input.pluginIds)})`;
    const rows = (await tx.execute(sql`
      SELECT m.id::text AS "moduleId", m.slug, m.display_name AS "displayName",
             m.source_plugin_id::text AS "pluginId",
             (SELECT p.slug FROM plugins p WHERE p.id = m.source_plugin_id) AS "pluginSlug",
             m.source_template AS template,
             m.source_version AS "copiedVersion", m.source_digest AS "copiedDigest",
             (SELECT count(DISTINCT pm.page_id)::int FROM page_modules pm WHERE pm.module_id = m.id) AS "pageCount"
      FROM modules m
      WHERE ${which} AND m.deleted_at IS NULL
        ${branchVisibilityFilter(ctx)}
      ORDER BY m.source_template, m.display_name
      LIMIT ${COPIES_MAX}
    `)) as unknown as TemplateCopy[];
    return ok({ copies: rows });
  },
});

/** Whether the running template differs from what `copy` was made from. */
export function updateOffered(copy: TemplateCopy, running: RunningModuleTemplate): boolean {
  return copy.copiedDigest !== running.digest;
}

export const outdatedTemplateCopiesOp = defineOperation({
  name: "modules.outdated_template_copies",
  // Why site-wide: the Stage check reviews every copy made from an older
  // plugin version (partial index modules_source_plugin_idx), capped.
  readScope: "site",
  // Why human-only: read by the Stage audit (system); the AI sees the same
  // copies through list_module_templates.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({
    copies: z.array(
      z.object({
        moduleId: z.string(),
        displayName: z.string(),
        pluginSlug: z.string(),
        template: z.string(),
        copiedVersion: z.string(),
        runningVersion: z.string(),
        html: z.string(),
        fields: z.array(z.record(z.string(), z.unknown())),
      }),
    ),
    more: z.boolean(),
  }),
  handler: async (_ctx, _input, tx) => {
    const running = new Map<string, { slug: string; version: string }>();
    for (const t of runningModuleTemplates()) {
      running.set(t.pluginId, { slug: t.pluginSlug, version: t.pluginVersion });
    }
    if (running.size === 0) return ok({ copies: [], more: false });
    const rows = (await tx.execute(sql`
      SELECT id::text AS "moduleId", display_name AS "displayName",
             source_plugin_id::text AS "pluginId", source_template AS template,
             source_version AS "copiedVersion", html, fields
      FROM modules
      WHERE source_plugin_id = ANY(${uuidArray([...running.keys()])})
        AND deleted_at IS NULL AND chat_branch_id IS NULL
      ORDER BY source_plugin_id, id
    `)) as unknown as {
      moduleId: string;
      displayName: string;
      pluginId: string;
      template: string;
      copiedVersion: string;
      html: string;
      fields: unknown;
    }[];
    const outdated = rows.flatMap((r) => {
      const plugin = running.get(r.pluginId);
      if (!plugin || plugin.version === r.copiedVersion) return [];
      return [
        {
          moduleId: r.moduleId,
          displayName: r.displayName,
          pluginSlug: plugin.slug,
          template: r.template,
          copiedVersion: r.copiedVersion,
          runningVersion: plugin.version,
          html: r.html,
          fields: Array.isArray(r.fields) ? (r.fields as Record<string, unknown>[]) : [],
        },
      ];
    });
    return ok({
      copies: outdated.slice(0, CONTRACT_CHECK_MAX_COPIES),
      more: outdated.length > CONTRACT_CHECK_MAX_COPIES,
    });
  },
});
