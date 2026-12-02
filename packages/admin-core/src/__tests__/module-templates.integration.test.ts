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
 *   - every module snapshot of a copy carries its origin, and a revert
 *     (`revert_module`, `revert_site`) and a chat's merge write it back,
 *     so the copy keeps its update offer;
 *   - `followsTemplateVersion` on `update_modules_many` takes or dismisses
 *     an offer with the running template's version (in a chat too, through
 *     the merge); a revert brings the old version and the offer back; it is
 *     refused for a module that is no copy and while the plugin is off;
 *   - `add_plugin_to_page` points such a plugin at the templates.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type LoadedPlugin, loadedPlugins, moduleTemplateDigest } from "@caelo-cms/plugin-host";
import { type PluginModuleTemplate, pluginModuleTemplate } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { addPluginToPageTool } from "../ai/tools/add-plugin-to-page.js";
import { updateModulesManyTool } from "../ai/tools/bulk-pages-modules.js";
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
    await tx`DELETE FROM chat_messages WHERE chat_session_id IN (SELECT id FROM chat_sessions WHERE title LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM ai_calls WHERE chat_session_id IN (SELECT id FROM chat_sessions WHERE title LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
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

/** The template version 2.0.0 of the plugin ships. */
const NEWER = {
  ...TEMPLATE,
  html: TEMPLATE.html.replace("<h2>", "<h3>").replace("</h2>", "</h3>"),
} as PluginModuleTemplate;

/** What `list_module_templates` says about the copy named `name`. */
async function offerOf(name: string): Promise<string> {
  const listed = await listModuleTemplatesTool.handler(AI, { plugin: SLUG }, toolCtx);
  const found = new RegExp(`"${name}" \\(([^"]*)\\)`).exec(listed.content);
  if (!found) throw new Error(`no copy "${name}" in: ${listed.content}`);
  return found[1] ?? "";
}

/** The origin `insert_module_template` gives a copy of version 1.0.0. */
const ORIGIN_V1 = () => ({
  pluginId: PLUGIN_ID,
  template: TEMPLATE.name,
  version: "1.0.0",
  digest: moduleTemplateDigest(TEMPLATE),
});

/** The module's snapshots, oldest first, with their captured origin. */
async function moduleSnapshots(
  moduleId: string,
): Promise<{ snapshotId: string; origin: unknown }[]> {
  return (await asSystem(
    (tx) => tx`
      SELECT ms.site_snapshot_id::text AS "snapshotId", ms.state -> 'origin' AS origin
      FROM module_snapshots ms JOIN site_snapshots ss ON ss.id = ms.site_snapshot_id
      WHERE ms.module_id = ${moduleId}::uuid ORDER BY ss.created_at, ss.id`,
  )) as { snapshotId: string; origin: unknown }[];
}

/** The module row's origin columns and markup. */
async function rowOf(moduleId: string) {
  const rows = (await asSystem(
    (tx) => tx`
      SELECT source_plugin_id::text AS "pluginId", source_template AS template,
             source_version AS version, source_digest AS digest, html, display_name
      FROM modules WHERE id = ${moduleId}::uuid`,
  )) as {
    pluginId: string | null;
    template: string | null;
    version: string | null;
    digest: string | null;
    html: string;
    display_name: string;
  }[];
  const row = rows[0];
  if (!row) throw new Error(`no module ${moduleId}`);
  return row;
}

/** A row that lost its origin: the restore paths must write it back. */
async function clearOrigin(moduleId: string): Promise<void> {
  await asSystem(
    (tx) => tx`
      UPDATE modules SET source_plugin_id = NULL, source_template = NULL,
                         source_version = NULL, source_digest = NULL
      WHERE id = ${moduleId}::uuid`,
  );
}

async function okOp<T>(ctx: ExecutionContext, op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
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

  it("a copy keeps its origin through revert_module and revert_site", async () => {
    const copied = await insertModuleTemplateTool.handler(
      AI,
      { plugin: SLUG, template: "comment-list", displayName: `${PFX} Reverted copy` },
      toolCtx,
    );
    expect(copied.ok).toBe(true);
    const moduleId = (copied.value as { moduleId: string }).moduleId;
    const changed = TEMPLATE.html.replace("</section>", "<p>Changed.</p></section>");
    await okOp(SYSTEM, "modules.update", { moduleId, html: changed });

    // The create snapshot and the edit's both carry the origin.
    const snaps = await moduleSnapshots(moduleId);
    expect(snaps).toHaveLength(2);
    for (const snap of snaps) expect(snap.origin).toEqual(ORIGIN_V1());

    await clearOrigin(moduleId);
    await okOp(SYSTEM, "snapshots.revert_module", {
      snapshotId: snaps[0]?.snapshotId,
      moduleId,
    });
    expect(await rowOf(moduleId)).toMatchObject({ ...ORIGIN_V1(), html: TEMPLATE.html });

    await clearOrigin(moduleId);
    await okOp(SYSTEM, "snapshots.revert_site", { snapshotId: snaps[1]?.snapshotId });
    expect(await rowOf(moduleId)).toMatchObject({ ...ORIGIN_V1(), html: changed });

    // The reverted copy is still offered the newer template.
    load("2.0.0", { ...TEMPLATE, html: TEMPLATE.html.replace("h2", "h3").replace("h2", "h3") });
    try {
      const listed = await listModuleTemplatesTool.handler(AI, { plugin: SLUG }, toolCtx);
      expect(listed.content).toMatch(
        new RegExp(`"${PFX} Reverted copy" \\([^"]*UPDATE OFFERED: copied from 1\\.0\\.0`),
      );
    } finally {
      load("1.0.0", TEMPLATE);
    }
  });

  it("a copy made in a chat keeps its origin through the merge", async () => {
    const session = await okOp<{ chatSessionId: string; chatBranchId: string }>(
      SYSTEM,
      "chat.create_session",
      { isolation: "experiment", title: `${PFX}-merge` },
    );
    const inChat: ExecutionContext = { ...AI, chatBranchId: session.chatBranchId };
    const copied = await insertModuleTemplateTool.handler(
      inChat,
      { plugin: SLUG, template: "comment-list", displayName: `${PFX} Copy in a chat` },
      toolCtx,
    );
    expect(copied.ok).toBe(true);
    const moduleId = (copied.value as { moduleId: string }).moduleId;
    // A branched edit builds its state from the branch's last one.
    await okOp({ ...SYSTEM, chatBranchId: session.chatBranchId }, "modules.update", {
      moduleId,
      displayName: `${PFX} Copy in a chat, renamed`,
    });
    for (const snap of await moduleSnapshots(moduleId)) expect(snap.origin).toEqual(ORIGIN_V1());
    // The chat also follows the newer template; main sees it with the merge.
    load("2.0.0", NEWER);
    try {
      await okOp({ ...SYSTEM, chatBranchId: session.chatBranchId }, "modules.update", {
        moduleId,
        followsTemplateVersion: true,
      });
    } finally {
      load("1.0.0", TEMPLATE);
    }
    expect((await rowOf(moduleId)).version).toBe("1.0.0");

    await clearOrigin(moduleId);
    await okOp(SYSTEM, "chat.merge_to_main", { chatSessionId: session.chatSessionId });
    expect(await rowOf(moduleId)).toMatchObject({
      ...ORIGIN_V1(),
      version: "2.0.0",
      digest: moduleTemplateDigest(NEWER),
      display_name: `${PFX} Copy in a chat, renamed`,
    });
  });

  it("followsTemplateVersion takes or dismisses an offer; a revert brings it back", async () => {
    const copy = (await copies()).find((c) => c.slug === `${SLUG}-comment-list`);
    if (!copy) throw new Error("the first copy is missing");
    load("2.0.0", NEWER);
    try {
      expect(await offerOf("Comments")).toContain("UPDATE OFFERED");
      const listed = await listModuleTemplatesTool.handler(AI, { plugin: SLUG }, toolCtx);
      // The current code is there to compare, with how to take or dismiss.
      expect(listed.content).toContain(`current template 2.0.0: html: ${NEWER.html}`);
      expect(listed.content).toContain("followsTemplateVersion: true");

      const taken = await updateModulesManyTool.handler(
        AI,
        { items: [{ moduleId: copy.id, followsTemplateVersion: true }] },
        toolCtx,
      );
      expect(taken.ok).toBe(true);
      expect(taken.content).toContain("the update offer is cleared");
      // The server recorded the running template; the markup is untouched.
      expect(await rowOf(copy.id)).toMatchObject({
        version: "2.0.0",
        digest: moduleTemplateDigest(NEWER),
        html: TEMPLATE.html,
      });
      expect(await offerOf("Comments")).not.toContain("UPDATE OFFERED");
      const snaps = await moduleSnapshots(copy.id);
      expect(snaps.at(-1)?.origin).toMatchObject({ version: "2.0.0" });

      await okOp(SYSTEM, "snapshots.revert_module", {
        snapshotId: snaps.at(-2)?.snapshotId,
        moduleId: copy.id,
      });
      expect((await rowOf(copy.id)).version).toBe("1.0.0");
      expect(await offerOf("Comments")).toContain("UPDATE OFFERED");
    } finally {
      load("1.0.0", TEMPLATE);
    }
  });

  it("followsTemplateVersion is refused for a module that is no copy and while the plugin is off", async () => {
    const own = (await asSystem(
      (tx) => tx`SELECT id::text AS id FROM modules WHERE display_name = ${`${PFX} Body`}`,
    )) as { id: string }[];
    const ownId = own[0]?.id as string;
    const notCopy = await updateModulesManyTool.handler(
      AI,
      { items: [{ moduleId: ownId, followsTemplateVersion: true }] },
      toolCtx,
    );
    expect(notCopy.ok).toBe(false);
    expect(notCopy.content).toContain("is not a copy of a plugin's module template");

    const copy = (await copies())[0];
    if (!copy) throw new Error("no copy");
    const before = await rowOf(copy.id);
    loadedPlugins.unload(SLUG);
    try {
      const off = await updateModulesManyTool.handler(
        AI,
        { items: [{ moduleId: copy.id, followsTemplateVersion: true }] },
        toolCtx,
      );
      expect(off.ok).toBe(false);
      expect(off.content).toContain(
        `plugin "${SLUG}", which module ${copy.id} was copied from, does not run`,
      );
    } finally {
      load("1.0.0", TEMPLATE);
    }
    expect(await rowOf(copy.id)).toEqual(before);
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
