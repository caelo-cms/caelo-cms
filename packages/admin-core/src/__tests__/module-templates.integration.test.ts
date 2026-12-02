// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — module templates against real Postgres:
 *
 *   - `insert_module_template` copies a running plugin's template into the
 *     module library with its origin stamped, and with a target places it
 *     in the same transaction; a second copy gets a free slug;
 *   - a refused call (unknown template, values on layout chrome) writes
 *     nothing;
 *   - `list_module_templates` and `get_plugin` list the copies and mark
 *     UPDATE OFFERED once the plugin ships another template, and the copy
 *     itself is never changed;
 *   - the Stage's contract source lists copies made from an older plugin
 *     version;
 *   - `add_plugin_to_page` points such a plugin at the templates.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type LoadedPlugin, loadedPlugins } from "@caelo-cms/plugin-host";
import { type PluginModuleTemplate, pluginModuleTemplate } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { addPluginToPageTool } from "../ai/tools/add-plugin-to-page.js";
import type { ToolContext } from "../ai/tools/dispatch.js";
import { insertModuleTemplateTool } from "../ai/tools/insert-module-template.js";
import { listModuleTemplatesTool } from "../ai/tools/list-module-templates.js";
import { moduleContractAnswer } from "../quality/checks/plugin-module-contract-source.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "module-templates-test",
};
const AI: ExecutionContext = { ...SYSTEM, actorKind: "ai", requestId: "module-templates-ai" };
const PFX = `mtpl-${Date.now().toString(36)}`;
const PLUGIN_ID = "18930b00-0000-4000-8000-0000000000c1";
const SLUG = "t1893-tpl";

const TEMPLATE = pluginModuleTemplate.parse({
  name: "comment-list",
  description: "The approved comments under a post, newest first.",
  kind: "content",
  html: `<section class="t-comments"><h2>{{heading}}</h2><p>{{intro}}</p></section>`,
  css: ".t-comments{display:block}",
  fields: [
    { name: "heading", kind: "text", label: "Heading", default: "Comments" },
    { name: "intro", kind: "text", label: "Intro" },
  ],
  sources: [],
}) as PluginModuleTemplate;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let toolCtx: ToolContext;
let pageId = "";

function load(version: string, template: PluginModuleTemplate): void {
  loadedPlugins.set({
    pluginId: PLUGIN_ID,
    slug: SLUG,
    version,
    tier: 1,
    provenance: "release-signed",
    definition: {
      slug: SLUG,
      version,
      tier: 1,
      schema: {},
      operations: {},
      moduleTemplates: [template],
    } as unknown as LoadedPlugin["definition"],
    pluginActorId: "18930b00-0000-4000-8000-0000000000c2",
  });
}

async function asSystem<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx as unknown as SQL);
    });
  } finally {
    await db.end();
  }
}

async function wipe(): Promise<void> {
  await asSystem(async (tx) => {
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM page_modules WHERE module_id IN (SELECT id FROM modules WHERE source_plugin_id = ${PLUGIN_ID}::uuid)`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE ${`${PFX}%`} OR source_plugin_id = ${PLUGIN_ID}::uuid)`;
    await tx`DELETE FROM modules WHERE display_name LIKE ${`${PFX}%`} OR source_plugin_id = ${PLUGIN_ID}::uuid`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${`${PFX}-tpl`})`;
    await tx`DELETE FROM templates WHERE slug = ${`${PFX}-tpl`}`;
    await tx`DELETE FROM plugins WHERE id = ${PLUGIN_ID}::uuid`;
  });
}

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  toolCtx = { registry, adapter } as unknown as ToolContext;
  await asSystem(
    (tx) => tx`
      INSERT INTO plugins (id, slug, version, tier, status, manifest_json, manifest_signature, submitted_by)
      VALUES (${PLUGIN_ID}::uuid, ${SLUG}, '1.0.0', 1, 'active',
              ${JSON.stringify({
                moduleTemplates: [TEMPLATE],
                tables: {
                  comments: { direction: { collect: { within: "1h" } }, dailyCap: 1000 },
                  posts: { direction: { publish: { when: "release", columns: ["title"] } } },
                },
              })}::text::jsonb, 'test-signature',
              ${SYSTEM.actorId}::uuid)`,
  );
  load("1.0.0", TEMPLATE);
  const tpl = await execute(registry, adapter, SYSTEM, "templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} TPL`,
    html: `<html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
  });
  if (!tpl.ok) throw new Error(`template seed failed: ${JSON.stringify(tpl.error)}`);
  const templateId = (tpl.value as { templateId: string }).templateId;
  await execute(registry, adapter, SYSTEM, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const built = await execute(registry, adapter, SYSTEM, "pages.build_page", {
    page: { slug: `${PFX}-post`, title: `${PFX} Post`, templateId, status: "published" },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} Body`,
        description: "The post body.",
        kind: "content",
        html: "<p>{{body}}</p>",
        fields: [{ name: "body", kind: "text", label: "Body" }],
        content: { source: "inline", values: { body: "Hello" } },
      },
    ],
  });
  if (!built.ok) throw new Error(`build_page: ${JSON.stringify(built.error)}`);
  pageId = (built.value as { pageId: string }).pageId;
});

afterAll(async () => {
  loadedPlugins.unload(SLUG);
  await wipe();
  await adapter.close();
});

async function copies(): Promise<
  { id: string; slug: string; html: string; source_version: string; source_template: string }[]
> {
  return (await asSystem(
    (tx) => tx`
      SELECT id::text AS id, slug, html, source_version, source_template FROM modules
      WHERE source_plugin_id = ${PLUGIN_ID}::uuid AND deleted_at IS NULL ORDER BY created_at, slug`,
  )) as {
    id: string;
    slug: string;
    html: string;
    source_version: string;
    source_template: string;
  }[];
}

describe("module templates", () => {
  it("copies a template into the library with its origin, then with a free slug", async () => {
    const r = await insertModuleTemplateTool.handler(
      AI,
      { plugin: SLUG, template: "comment-list", displayName: "Comments" },
      toolCtx,
    );
    expect(r.ok).toBe(true);
    expect(r.content).toContain("Place it with add_module");
    const again = await insertModuleTemplateTool.handler(
      AI,
      { plugin: SLUG, template: "comment-list", displayName: "Comments 2" },
      toolCtx,
    );
    expect(again.ok).toBe(true);
    const rows = await copies();
    expect(rows.map((c) => c.slug)).toEqual([`${SLUG}-comment-list`, `${SLUG}-comment-list-2`]);
    expect(rows[0]).toMatchObject({ source_version: "1.0.0", source_template: "comment-list" });
    expect(rows[0]?.html).toBe(TEMPLATE.html);
  });

  it("places the copy on a page in the same call", async () => {
    const r = await insertModuleTemplateTool.handler(
      AI,
      {
        plugin: SLUG,
        template: "comment-list",
        displayName: "Comments on the post",
        target: "page",
        targetRef: pageId,
        blockName: "content",
        position: "bottom",
        values: { intro: "Say something." },
      },
      toolCtx,
    );
    expect(r.ok).toBe(true);
    const moduleId = (r.value as { moduleId: string }).moduleId;
    const placed = (await asSystem(
      (tx) =>
        tx`SELECT count(*)::int AS n FROM page_modules WHERE page_id = ${pageId}::uuid AND module_id = ${moduleId}::uuid`,
    )) as { n: number }[];
    expect(placed[0]?.n).toBe(1);
  });

  it("refuses an unknown template, a missing block and values on layout chrome, writing nothing", async () => {
    const before = (await copies()).length;
    const unknown = await insertModuleTemplateTool.handler(
      AI,
      { plugin: SLUG, template: "no-such", displayName: "X" },
      toolCtx,
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.content).toContain('it offers "comment-list"');
    const block = await insertModuleTemplateTool.handler(
      AI,
      {
        plugin: SLUG,
        template: "comment-list",
        displayName: "X",
        target: "page",
        targetRef: pageId,
        blockName: "sidebar",
      },
      toolCtx,
    );
    expect(block.ok).toBe(false);
    const layoutValues = await execute(
      registry,
      adapter,
      AI,
      "modules.insert_from_plugin_template",
      {
        plugin: SLUG,
        template: "comment-list",
        displayName: "X",
        place: {
          target: { kind: "layout", layoutId: "18930b00-0000-4000-8000-0000000000c3" },
          blockName: "header",
          position: "top",
          values: { intro: "x" },
        },
      },
    );
    expect(layoutValues.ok).toBe(false);
    expect((await copies()).length).toBe(before);
  });

  it("offers a newer template as an update and never changes a copy", async () => {
    const listed = await listModuleTemplatesTool.handler(AI, { plugin: SLUG }, toolCtx);
    expect(listed.content).toContain(`${SLUG}/comment-list (content)`);
    expect(listed.content).toContain('"Comments"');
    expect(listed.content).not.toContain("UPDATE OFFERED");

    const newer = {
      ...TEMPLATE,
      html: `<section class="t-comments"><h3>{{heading}}</h3><p>{{intro}}</p></section>`,
    };
    load("2.0.0", newer);
    try {
      const offered = await listModuleTemplatesTool.handler(AI, { plugin: SLUG }, toolCtx);
      expect(offered.content).toContain(
        "UPDATE OFFERED: copied from 1.0.0, the plugin now ships 2.0.0",
      );
      const { getPluginTool } = await import("../ai/tools/operator-dashboard-tools.js");
      const detail = await getPluginTool.handler(AI, { slug: SLUG }, toolCtx);
      expect(detail.content).toContain("module template comment-list: copies:");
      expect(detail.content).toContain(
        "tables: comments (collect: visitors write outside, collected within 1h, at most 1000 visitor inserts a day), posts (publish: reaches visitors with Publish live)",
      );
      expect(detail.content).toContain("UPDATE OFFERED");
      // The copies keep the markup they were made with.
      expect((await copies()).every((c) => c.html === TEMPLATE.html)).toBe(true);
      // The Stage's contract check asks about copies of an older version.
      const answer = await moduleContractAnswer(registry, adapter, SYSTEM);
      expect(answer.copies.length).toBe(3);
      expect(answer.copies[0]).toMatchObject({
        pluginSlug: SLUG,
        copiedVersion: "1.0.0",
        runningVersion: "2.0.0",
        // The fixture plugin has no writeHintsOperation: nothing to say.
        hints: [],
        error: null,
      });
    } finally {
      load("1.0.0", TEMPLATE);
    }
  });

  it("add_plugin_to_page points a plugin with templates at insert_module_template", async () => {
    const r = await addPluginToPageTool.handler(
      AI,
      { pageId, pluginSlug: SLUG, blockName: "content", position: "bottom" },
      toolCtx,
    );
    expect(r.ok).toBe(false);
    expect(r.content).toContain("insert_module_template");
  });
});
