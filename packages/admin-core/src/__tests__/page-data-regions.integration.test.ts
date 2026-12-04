// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — page data from a plugin's declared source through a
 * real build, against real Postgres:
 *
 *   - the build reads the source from the plugin's table (approved, live
 *     rows only), renders its section as a region with `caelo-src`
 *     markers, stores the region's template with the run, and reports the
 *     source cut at its `max` as a Stage warning;
 *   - rendering the stored template again from unchanged rows gives the
 *     bytes the page shipped; a new row changes only the region;
 *   - a changed declaration (another digest) makes the region wait;
 *   - the `page-data` journal consumer marks the live page when a row of
 *     the source's table changes.
 *
 * The plugin host's loader provisions the plugin's tables and registers
 * its declared sources, and the build reads them through the host's own
 * build services, as on a real install.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  loadedPlugins,
  localBuildPluginServices,
  registerPageDataSources,
  renderLiveRegions,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import {
  declaredListSource,
  definePlugin,
  type PluginDeclaredSource,
  type PluginTables,
  pluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, findSourceRegions } from "@caelo-cms/shared";
import { type DeployTarget, generateSite, pageOutputPath } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "page-data-regions-test",
};
const PFX = `pdr-${Date.now().toString(36)}`;
const SLUG = "t1893-guestbook";
const SCHEMA = "plugin_t1893_guestbook";

const TABLES = pluginTables.parse({
  comments: {
    description: "Visitor comments.",
    columns: { page_id: "uuid", author: "string", status: "enum:new,approved" },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["page_id", "author"] },
    retention: { live: "365d" },
    dailyCap: 1000,
  },
}) as PluginTables;

const source = (max: number): PluginDeclaredSource =>
  declaredListSource.parse({
    name: "t1893_comments",
    label: "Approved comments",
    description: "The approved comments of this page, newest first.",
    from: {
      table: "comments",
      key: { page: "page_id" },
      where: { status: "approved" },
      order: [{ column: "created_at", dir: "desc" }],
      max,
    },
    fields: { author: { column: "author", type: "text", label: "Author" } },
  }) as PluginDeclaredSource;

const DEFINITION = { slug: SLUG, listSources: [source(2)], tables: TABLES };

const PLUGIN = definePlugin({
  ...DEFINITION,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  requestedCapabilities: ["list_sources"],
  operations: {},
});

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter | null = null;
let registry: OperationRegistry;
let pluginId = "";
let templateId = "";
let pageId = "";
let targetId = "";
let languageBefore: string | null = null;
let baseUrlBefore: string | null = null;
const runId = crypto.randomUUID();
const liveRunId = crypto.randomUUID();
let root = "";

async function asSystem<T>(query: (tx: SQL) => Promise<T>, pluginId?: string): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (pluginId) await tx.unsafe(`SET LOCAL caelo.plugin_id = '${pluginId}'`);
      return query(tx as unknown as SQL);
    });
  } finally {
    await db.end();
  }
}

async function addComment(author: string, at: string, status = "approved"): Promise<void> {
  await asSystem(
    (tx) => tx`
      INSERT INTO ${tx(SCHEMA)}.comments (page_id, author, status, environment, created_at)
      VALUES (${pageId}::uuid, ${author}, ${status}, 'live', ${at}::timestamptz)`,
    pluginId,
  );
}

async function wipe(): Promise<void> {
  resetPluginHost();
  for (const url of [PUBLIC_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL]) {
    const pub = new SQL(url as string);
    try {
      await pub.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      });
    } finally {
      await pub.end();
    }
  }
  await asSystem(async (tx) => {
    const ours = tx`SELECT id FROM plugins WHERE slug = ${SLUG}`;
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`DELETE FROM plugin_data_stale_pages WHERE plugin_id IN (${ours})`;
    await tx`DELETE FROM change_consumers WHERE name = 'page-data'`;
    await tx`DELETE FROM deploy_runs WHERE id IN (${runId}::uuid, ${liveRunId}::uuid)`;
    await tx`DELETE FROM plugin_runtime WHERE plugin_slug = ${SLUG}`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (${ours}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (${ours})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE display_name LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${`${PFX}-tpl`})`;
    await tx`DELETE FROM templates WHERE slug = ${`${PFX}-tpl`}`;
  });
}

/** The build's services: the host's own, which read the loaded plugin's declared sources. */
const plugins = localBuildPluginServices;

function target(): DeployTarget {
  return {
    id: targetId,
    name: "staging",
    env: "staging",
    outDir: "out",
    baseUrl: "https://pagedata.example",
    robotsDefault: "noindex",
    pageUrlStyle: "directory",
  };
}

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  stagingAdapter = stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "");
  const report = await bootstrap({
    infra: { adapter, stagingAdapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM.actorId,
    testPlugins: [{ definition: PLUGIN }],
  });
  expect(report.failed).toEqual([]);
  pluginId = loadedPlugins.bySlug(SLUG)?.pluginId ?? "";
  if (!pluginId) throw new Error("the fixture plugin did not load");

  const row = await asSystem(
    (tx) => tx`SELECT site_language, site_base_url FROM site_defaults WHERE id = 1`,
  );
  const before = row[0] as { site_language: string | null; site_base_url: string | null };
  languageBefore = before.site_language;
  baseUrlBefore = before.site_base_url;
  await asSystem(
    (tx) =>
      tx`UPDATE site_defaults SET site_base_url = 'https://pagedata.example', site_language = 'en' WHERE id = 1`,
  );
  const targets = (await asSystem(
    (tx) =>
      tx`SELECT id::text AS id FROM deploy_targets WHERE env = 'staging' ORDER BY name LIMIT 1`,
  )) as { id: string }[];
  targetId = targets[0]?.id ?? "";
  if (!targetId) throw new Error("no staging deploy target seeded");
  await asSystem(
    (tx) => tx`
      INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
      VALUES (${runId}::uuid, ${targetId}::uuid, ${SYSTEM.actorId}::uuid, 'running', now())`,
  );

  const tpl = await execute(registry, adapter, SYSTEM, "templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} TPL`,
    html: `<html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
  });
  if (!tpl.ok) throw new Error(`template seed failed: ${JSON.stringify(tpl.error)}`);
  templateId = (tpl.value as { templateId: string }).templateId;
  await execute(registry, adapter, SYSTEM, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const built = await execute(registry, adapter, SYSTEM, "pages.build_page", {
    page: { slug: `${PFX}-post`, title: `${PFX} Post`, templateId, status: "published" },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} Comments`,
        description: "The approved comments under a post.",
        kind: "content",
        html: `<section><h2>{{heading}}</h2><ul>{{#t1893_comments}}<li>{{author}} on {{page.title}}</li>{{/t1893_comments}}</ul></section>`,
        fields: [{ name: "heading", kind: "text", label: "Heading" }],
        content: { source: "inline", values: { heading: "Comments" } },
      },
    ],
  });
  if (!built.ok) throw new Error(`build_page: ${JSON.stringify(built.error)}`);
  pageId = (built.value as { pageId: string }).pageId;
  // #1812 — a staging build renders every page and needs one at the root.
  const home = await execute(registry, adapter, SYSTEM, "pages.build_page", {
    page: { slug: `${PFX}-home`, title: `${PFX} Home`, templateId, status: "published" },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} Welcome`,
        description: "The welcome text of the home page.",
        kind: "content",
        html: "<p>{{welcome}}</p>",
        fields: [{ name: "welcome", kind: "text", label: "Welcome" }],
        content: { source: "inline", values: { welcome: "Welcome" } },
      },
    ],
  });
  if (!home.ok) throw new Error(`build_page (home): ${JSON.stringify(home.error)}`);
  const designated = await execute(registry, adapter, SYSTEM, "pages.set_home_page", {
    pageId: (home.value as { pageId: string }).pageId,
  });
  if (!designated.ok) throw new Error(`set_home_page: ${JSON.stringify(designated.error)}`);
  await addComment("Ann", "2026-01-01T10:00:00Z");
  await addComment("Ben", "2026-01-02T10:00:00Z");
  await addComment("Cy", "2026-01-03T10:00:00Z");
  await addComment("Spam", "2026-01-04T10:00:00Z", "new");
  root = mkdtempSync(join(tmpdir(), "caelo-page-data-regions-"));
});

afterAll(async () => {
  await wipe();
  await asSystem(
    (tx) =>
      tx`UPDATE site_defaults SET site_language = ${languageBefore}, site_base_url = ${baseUrlBefore} WHERE id = 1`,
  );
  await adapter.close();
  await stagingAdapter?.close();
});

async function pageHtml(): Promise<string> {
  return readFile(join(root, "out", "builds", runId, pageOutputPath(`/${PFX}-post`)), "utf8");
}

describe("page data in a build", () => {
  it("renders the source as a region, stores its template and reports the cut", async () => {
    const result = await adapter.withAdminTransaction(SYSTEM, (tx) =>
      generateSite({
        publishAt: new Date().toISOString(),
        tx,
        plugins,
        target: target(),
        runId,
        repoRoot: root,
      }),
    );
    const html = await pageHtml();
    const regions = findSourceRegions(html);
    expect(regions).toHaveLength(1);
    const region = regions[0];
    expect(region).toMatchObject({ slug: SLUG, source: "t1893_comments", pageId });
    // Newest first, capped at max 2; the unapproved row never shows.
    expect(region?.inner).toBe(`<li>Cy on ${PFX} Post</li><li>Ben on ${PFX} Post</li>`);
    expect(html).not.toContain("Spam");
    expect(html).toContain("<h2>Comments</h2>");
    expect(result.truncatedLists).toContainEqual(
      expect.objectContaining({
        pluginSource: { plugin: SLUG, source: "t1893_comments" },
        shown: 2,
      }),
    );
    const stored = (await asSystem(
      (tx) => tx`
        SELECT t.tpl_hash, t.template, r.page_id::text AS page_id, r.key_value,
               (SELECT source_template_run_id::text FROM deploy_runs WHERE id = ${runId}::uuid) AS tpl_run
        FROM deploy_source_templates t
        JOIN deploy_source_regions r ON r.run_id = t.run_id AND r.tpl_hash = t.tpl_hash
        WHERE t.run_id = ${runId}::uuid`,
    )) as {
      tpl_hash: string;
      template: string;
      page_id: string;
      key_value: string;
      tpl_run: string;
    }[];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      tpl_hash: region?.tplHash,
      page_id: pageId,
      key_value: pageId,
      tpl_run: runId,
    });
    // Page title and module text are frozen into the template; entry keys stay.
    expect(stored[0]?.template).toContain("{{author}}");
    expect(stored[0]?.template).toContain(`on ${PFX} Post`);
  });

  it("renders the stored template again: same rows, same bytes; a new row, only the region", async () => {
    const html = await pageHtml();
    const region = findSourceRegions(html)[0];
    if (!region) throw new Error("no region");
    const ref = { slug: SLUG, source: region.source, pageId, tplHash: region.tplHash };
    const again = await adapter.withAdminTransaction(SYSTEM, (tx) =>
      renderLiveRegions(tx, {
        templateRunId: runId,
        pageUrlStyle: "directory",
        pagePaths: {},
        regions: [ref],
      }),
    );
    expect(again[0]?.text).toBe(region.text);
    await addComment("Dee", "2026-01-05T10:00:00Z");
    const after = await adapter.withAdminTransaction(SYSTEM, (tx) =>
      renderLiveRegions(tx, {
        templateRunId: runId,
        pageUrlStyle: "directory",
        pagePaths: {},
        regions: [ref],
      }),
    );
    expect(after[0]?.waiting).toBeNull();
    expect(after[0]?.text).toContain(`<li>Dee on ${PFX} Post</li><li>Cy on ${PFX} Post</li>`);
  });

  it("waits when the plugin's declaration changed since the build", async () => {
    const region = findSourceRegions(await pageHtml())[0];
    if (!region) throw new Error("no region");
    const changed = { ...DEFINITION, listSources: [source(5)] };
    registerPageDataSources({ pluginId, definition: changed });
    try {
      const r = await adapter.withAdminTransaction(SYSTEM, (tx) =>
        renderLiveRegions(tx, {
          templateRunId: runId,
          pageUrlStyle: "directory",
          pagePaths: {},
          regions: [{ slug: SLUG, source: region.source, pageId, tplHash: region.tplHash }],
        }),
      );
      expect(r[0]?.text).toBeNull();
      expect(r[0]?.waiting).toContain("declaration");
    } finally {
      registerPageDataSources({ pluginId, definition: DEFINITION });
    }
  });

  it("marks the live page when a row of the source changes (page-data consumer)", async () => {
    const prodTargets = (await asSystem(
      (tx) => tx`SELECT id::text AS id FROM deploy_targets WHERE env = 'production'`,
    )) as { id: string }[];
    const prod = prodTargets[0]?.id;
    if (!prod) throw new Error("no production deploy target seeded");
    await asSystem(async (tx) => {
      await tx`
        INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at, finished_at, build_id,
                                 source_template_run_id)
        VALUES (${liveRunId}::uuid, ${prod}::uuid, ${SYSTEM.actorId}::uuid, 'succeeded',
                now() + interval '1 day', now() + interval '1 day', 'live-build', ${runId}::uuid)`;
    });
    const drain = async () => {
      const r = await execute(registry, adapter, SYSTEM, "plugin_data.drain_page_data", {});
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      return r.value as { marked: number; more: boolean };
    };
    // The first call is the consumer's rebuild: every live region page once.
    expect((await drain()).marked).toBe(1);
    await asSystem(
      (tx) => tx`DELETE FROM plugin_data_stale_pages WHERE plugin_id = ${pluginId}::uuid`,
    );
    // Nothing changed since: nothing to mark.
    expect((await drain()).marked).toBe(0);
    await addComment("Eve", "2026-01-06T10:00:00Z");
    expect((await drain()).marked).toBe(1);
    const marks = (await asSystem(
      (tx) => tx`
        SELECT page_id::text AS page_id, last_source FROM plugin_data_stale_pages
        WHERE plugin_id = ${pluginId}::uuid`,
    )) as { page_id: string; last_source: string }[];
    expect(marks).toEqual([{ page_id: pageId, last_source: "page-data" }]);
  });
});
