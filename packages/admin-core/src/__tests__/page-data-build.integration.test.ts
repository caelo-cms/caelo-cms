// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — page data reaches the live HTML between releases,
 * end to end on the self-hosted publisher: real generator, real Postgres,
 * real plugin host, a format-2 fixture plugin whose approved comments are
 * a declared list source over its own table.
 *
 *   - Stage + Publish live: the page carries the source as a region, and
 *     the production run names the staged run's region templates;
 *   - a new approved row: the page-data consumer marks the page, the
 *     tick renders the region again from the stored template and the live
 *     rows, and only the bytes between the markers change;
 *   - a changed declaration (another digest): the region keeps its
 *     published bytes and its mark stays pending until the next Publish
 *     live.
 *
 * The plugin's table is made with the C0 emitter (`adminTablesFromSpec`)
 * because the loader does not provision format-2 tables yet (package A).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  registerPageDataSources,
  resetPluginHost,
  resetPluginHostSync,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import { adminGrantTarget } from "@caelo-cms/plugin-sandbox";
import { adminTablesFromSpec } from "@caelo-cms/plugin-sandbox/tables-schema";
import {
  declaredListSource,
  definePlugin,
  type PluginDeclaredSource,
  type PluginTables,
  pluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { DEFAULT_INSTALL_NAMES, type ExecutionContext, findSourceRegions } from "@caelo-cms/shared";
import { SQL } from "bun";
import { setDeployBridge } from "../ops/deploy.js";
import { runPluginDataBuildIfDue } from "../plugin-data/worker.js";
import { releaseProjectionForTests, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const STAGING_ADAPTER = stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "");
const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1893-page-data-build",
};
const PLUGIN = "t1893-comments";
const SCHEMA = "plugin_t1893_comments";
const SOURCE = "t1893_approved";
const TPL_SLUG = "t1893-tpl";
const MOD_SLUG = "t1893-comments-mod";
// The build refuses a site without a page at the root.
const PAGE_SLUG = "home";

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
    name: SOURCE,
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

const comments = definePlugin({
  slug: PLUGIN,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  requestedCapabilities: ["list_sources"],
  schema: {},
  operations: {},
  tables: TABLES,
  listSources: [source(10)],
});

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot: string;
let pageId = "";
let pluginId = "";
let prevSkipServeCheck: string | undefined;
let prevOutputRoot: string | undefined;
let restoreSiteBaseUrl: (() => Promise<void>) | null = null;
let restoreSiteLanguage: (() => Promise<void>) | null = null;

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>, asPlugin?: string): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (asPlugin) await tx.unsafe(`SET LOCAL caelo.plugin_id = '${asPlugin}'`);
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function addComment(author: string, at: string): Promise<void> {
  await sqlSystem(
    (tx) => tx`
      INSERT INTO ${tx(SCHEMA)}.comments (page_id, author, status, environment, created_at)
      VALUES (${pageId}::uuid, ${author}, 'approved', 'live', ${at}::timestamptz)`,
    pluginId,
  );
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`DELETE FROM change_consumers WHERE name = 'page-data'`;
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM plugin_data_stale_pages`;
    await tx`UPDATE plugin_data_build_state SET visitor_event_watermark = 0, last_tick_at = NULL, last_outcome = NULL, last_message = NULL WHERE id = 1`;
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug = ${PAGE_SLUG})`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug = ${PAGE_SLUG})`;
    await tx`DELETE FROM pages WHERE slug = ${PAGE_SLUG}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug = ${MOD_SLUG})`;
    await tx`DELETE FROM modules WHERE slug = ${MOD_SLUG}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
    await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
    await tx`DELETE FROM plugin_runtime WHERE plugin_slug = ${PLUGIN}`;
    await tx`DELETE FROM plugin_errors WHERE plugin_slug = ${PLUGIN}`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${PLUGIN}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${PLUGIN})`;
    await tx`DELETE FROM plugins WHERE slug = ${PLUGIN}`;
  });
}

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Stage, pass its audit, Publish live. Returns the production run. */
async function stageAndPublish(): Promise<{ id: string; stagedId: string; buildId: string }> {
  const staged = await ok<{ runId: string }>("deploy.trigger", {
    targetName: "staging",
    repoRoot: testRoot,
  });
  await sqlSystem(async (tx) => {
    await tx`
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, finished_at)
      VALUES (${staged.runId}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'passed',
              '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())`;
  });
  const promoted = await ok<{ toRunId: string; buildId: string }>("deploy.promote", {
    fromTarget: "staging",
    toTarget: "production",
    repoRoot: testRoot,
  });
  const rows = (await sqlSystem(
    (tx) => tx`SELECT build_id FROM deploy_runs WHERE id = ${promoted.toRunId}::uuid`,
  )) as { build_id: string }[];
  return { id: promoted.toRunId, stagedId: staged.runId, buildId: rows[0]?.build_id ?? "" };
}

const productionDir = () => join(testRoot, "output", "production");

async function livePage(): Promise<string> {
  const dir = join(productionDir(), "current");
  const manifest = JSON.parse(await readFile(join(dir, "routing-manifest.json"), "utf8")) as {
    pages: { pageId?: string; outputPath: string }[];
  };
  const page = manifest.pages.find((p) => p.pageId === pageId);
  if (!page) throw new Error("the post is not in the live routing manifest");
  return readFile(join(dir, page.outputPath), "utf8");
}

async function pendingMarks(): Promise<number> {
  const rows = (await sqlSystem(
    (tx) => tx`
      SELECT count(*)::int AS n FROM plugin_data_stale_pages
      WHERE baked_through IS NULL OR last_marked_at > baked_through`,
  )) as { n: number }[];
  return rows[0]?.n ?? -1;
}

async function tick() {
  return runPluginDataBuildIfDue({ adapter, registry, minIntervalSeconds: 0, repoRoot: testRoot });
}

beforeAll(async () => {
  await wipe();
  restoreSiteBaseUrl = await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com");
  restoreSiteLanguage = await pinSiteLanguage(ADMIN_URL as string, "en");
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  testRoot = await mkdtemp(join(tmpdir(), "caelo-t1893-"));
  prevSkipServeCheck = process.env.CAELO_SKIP_STAGING_SERVE_CHECK;
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  prevOutputRoot = process.env.CAELO_OUTPUT_ROOT;
  process.env.CAELO_OUTPUT_ROOT = testRoot;

  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: comments }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
  const rows = (await sqlSystem(
    (tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = ${PLUGIN}`,
  )) as { id: string }[];
  pluginId = rows[0]?.id ?? "";
  await adapter.provisionPluginAdminSchema({
    pluginId,
    sql: adminTablesFromSpec({
      pluginId,
      slug: PLUGIN,
      tables: TABLES,
      sources: [source(10)],
      target: adminGrantTarget(DEFAULT_INSTALL_NAMES.roles),
    }).sql,
  });

  const { templateId } = await ok<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: TPL_SLUG,
    displayName: "T",
    html: `<html><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
    css: "",
  });
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const page = await ok<{ pageId: string }>("pages.create", {
    slug: PAGE_SLUG,
    title: "Post",
    templateId,
  });
  pageId = page.pageId;
  const mod = await ok<{ moduleId: string }>("modules.create", {
    slug: MOD_SLUG,
    displayName: "Comments",
    html: `<section><h2>Comments on {{page.title}}</h2><ul>{{#${SOURCE}}}<li>{{author}}</li>{{/${SOURCE}}}</ul></section>`,
    fields: [],
  });
  await ok("pages.set_modules", {
    pageId,
    blocks: [{ blockName: "content", moduleIds: [mod.moduleId] }],
  });
  await ok("pages.update", { pageId, status: "published" });
  await ok("pages_seo.autofill", { pageId, metaDescription: "A post with comments." });
  await addComment("Ann", "2026-01-01T10:00:00Z");
  await releaseProjectionForTests(adapter, STAGING_ADAPTER);
});

afterAll(async () => {
  if (prevSkipServeCheck === undefined) delete process.env.CAELO_SKIP_STAGING_SERVE_CHECK;
  else process.env.CAELO_SKIP_STAGING_SERVE_CHECK = prevSkipServeCheck;
  if (prevOutputRoot === undefined) delete process.env.CAELO_OUTPUT_ROOT;
  else process.env.CAELO_OUTPUT_ROOT = prevOutputRoot;
  await wipe();
  await restoreSiteBaseUrl?.();
  await restoreSiteLanguage?.();
  await rm(testRoot, { recursive: true, force: true });
  await adapter.close();
});

describe("epic #1893 — page data between releases", () => {
  let published: { id: string; stagedId: string; buildId: string };

  it("Publish live ships the source as a region and names its templates", async () => {
    published = await stageAndPublish();
    const html = await livePage();
    const regions = findSourceRegions(html);
    expect(regions).toHaveLength(1);
    expect(regions[0]).toMatchObject({ slug: PLUGIN, source: SOURCE, pageId });
    expect(regions[0]?.inner).toBe("<li>Ann</li>");
    expect(html).toContain("<h2>Comments on Post</h2>");
    const runs = (await sqlSystem(
      (tx) => tx`
        SELECT source_template_run_id::text AS tpl FROM deploy_runs WHERE id = ${published.id}::uuid`,
    )) as { tpl: string }[];
    expect(runs[0]?.tpl).toBe(published.stagedId);
    // The first drain is the consumer's rebuild: it marks every live region
    // page once; the tick renders it again and publishes nothing new.
    const first = await tick();
    expect(first.outcome === "unchanged" || first.outcome === "built").toBe(true);
    expect(await pendingMarks()).toBe(0);
  });

  it("a new approved row reaches the live page with the next tick, only inside the region", async () => {
    const before = await livePage();
    await addComment("Ben", "2026-01-02T10:00:00Z");
    const r = await tick();
    expect(r.outcome).toBe("built");
    const after = await livePage();
    const region = findSourceRegions(after)[0];
    expect(region?.inner).toBe("<li>Ben</li><li>Ann</li>");
    // Outside the region the bytes are the published ones, but for the
    // page's modified date, which moves with its data as for format 1
    // (#1752, #1753).
    const graphModified = /"dateModified":"[^"]*"/g;
    const outside = (s: string) => {
      const reg = findSourceRegions(s)[0];
      if (!reg) throw new Error("no region");
      return s.replace(reg.text, "<REGION>").replace(graphModified, "");
    };
    expect(outside(after)).toBe(outside(before));
    expect(after.match(graphModified)).not.toEqual(before.match(graphModified));
    const run = (await sqlSystem(
      (tx) => tx`
        SELECT build_kind, base_run_id::text AS base, source_template_run_id::text AS tpl
        FROM deploy_runs WHERE build_kind = 'plugin_data' ORDER BY started_at DESC LIMIT 1`,
    )) as { build_kind: string; base: string; tpl: string }[];
    expect(run[0]?.tpl).toBe(published.stagedId);
    expect(await pendingMarks()).toBe(0);
  });

  it("a changed declaration waits for the next Publish live", async () => {
    const lp = { pluginId, definition: { ...comments, listSources: [source(20)] } };
    registerPageDataSources(lp);
    try {
      const before = await livePage();
      await addComment("Cy", "2026-01-03T10:00:00Z");
      const r = await tick();
      expect(r.message ?? "").toContain("keep their published plugin data");
      expect(await livePage()).toBe(before);
      expect(await pendingMarks()).toBe(1);
    } finally {
      registerPageDataSources({ pluginId, definition: comments });
    }
    // Back to the declaration the live build was made with: it renders.
    const r = await tick();
    expect(r.outcome).toBe("built");
    expect(findSourceRegions(await livePage())[0]?.inner).toBe(
      "<li>Cy</li><li>Ben</li><li>Ann</li>",
    );
    expect(await pendingMarks()).toBe(0);
  });
});
