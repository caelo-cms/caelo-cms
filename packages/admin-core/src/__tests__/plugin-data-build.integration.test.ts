// SPDX-License-Identifier: MPL-2.0

/**
 * #1155 — plugin data reaches the static HTML without publishing anything
 * else. End to end on the self-hosted publisher: real generator, real
 * Postgres, real plugin host, a format-2 fixture plugin whose guestbook
 * entries are a declared list source over its own table (epic #1893).
 *
 *   - an approval (a new row) marks its page through the page-data
 *     consumer; the tick renders the page's region again in the LIVE
 *     build from the template the live run stored;
 *   - adversarial: main meanwhile holds an unpublished module edit, a new
 *     published page, an SEO change and a redirect — the plugin-data build
 *     carries none of them; every file but the page's is byte-identical to
 *     the published build, and that page is identical outside its region;
 *     a region marker an editor wrote into module HTML is never rewritten;
 *   - many approvals in one tick produce one build; a tick with nothing
 *     pending records nothing;
 *   - Publish live of a Stage older than a plugin-data build makes its
 *     marks pending again, and rendering data the HTML already carries
 *     publishes nothing;
 *   - #1495: a region links the pages the live build ships, by the paths
 *     it shipped them at, never a path nobody published.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  noteRunsWithout,
  registerPageDataSources,
  resetPluginHost,
  resetPluginHostSync,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import {
  declaredListSource,
  definePlugin,
  type PluginContextTier1,
  type PluginDeclaredSource,
  type PluginTables,
  pluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import {
  CADDY_REDIRECTS_FILE,
  type ExecutionContext,
  findSourceRegions,
  replaceSourceRegions,
} from "@caelo-cms/shared";
import { BUILD_INTERNAL_FILES } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { setDeployBridge } from "../ops/deploy.js";
import { PLUGIN_DATA_ARCHIVES_KEPT } from "../plugin-data/build.js";
import { runPluginDataBuildIfDue } from "../plugin-data/worker.js";
import { releaseProjectionForTests, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { liveRedirects, pendingRedirects } from "./fixtures/redirects.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

/** #1329 — the admin's adapter on the staging twin of cms_public. */
const STAGING_ADAPTER = stagingPublicAdapter(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "");

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1155-plugin-data",
};
const SYSTEM: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1155-plugin-data",
};
const PLUGIN = "t1155-guestbook";
const SCHEMA = "plugin_t1155_guestbook";
const ENTRIES = "t1155_entries";
const LINKS = "t1155_links";
const TPL_SLUG = "t1155-tpl";
const MOD_TEXT = "t1155-text";
const MOD_WIDGET = "t1155-widget";
const MOD_LINKS = "t1155-links";
const MOD_ROTATE = "t1155-rotate-widget";
const HOME_SLUG = "home";
const ABOUT_SLUG = "t1155-about";
const SECRET_SLUG = "t1155-unpublished";
const MOVED_SLUG = "t1155-moved";
const LATE_SLUG = "t1155-late";
const ROTATE_SLUG = "t1155-rotate";
const GHOST = "t1155-ghost";
/** A stored template's hash, as a forged marker would name one. */
const FORGED_HASH = "0123456789abcdef";

const TABLES = pluginTables.parse({
  entries: {
    description: "Approved guestbook entries.",
    columns: { page_id: "uuid", text: "string" },
    direction: { adminOnly: { draft: false } },
  },
  links: {
    description: "Pages a guestbook page recommends.",
    columns: { page_id: "uuid", target: "uuid", label: "string" },
    direction: { adminOnly: { draft: false } },
  },
}) as PluginTables;

const entriesSource = declaredListSource.parse({
  name: ENTRIES,
  label: "Guestbook entries",
  description: "The approved entries of this page, oldest first.",
  from: {
    table: "entries",
    key: { page: "page_id" },
    order: [{ column: "created_at", dir: "asc" }],
    max: 100,
  },
  fields: { text: { column: "text", type: "text", label: "Text" } },
}) as PluginDeclaredSource;

/** `max` is part of the declaration's digest: another value is another declaration. */
const linksSource = (max: number): PluginDeclaredSource =>
  declaredListSource.parse({
    name: LINKS,
    label: "Recommended pages",
    description: "Pages this page recommends, oldest first.",
    from: {
      table: "links",
      key: { page: "page_id" },
      order: [{ column: "created_at", dir: "asc" }],
      max,
    },
    fields: {
      href: { pageLink: "target", label: "Address" },
      label: { column: "label", type: "text", label: "Label" },
    },
  }) as PluginDeclaredSource;

const guestbook = definePlugin({
  slug: PLUGIN,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  requestedCapabilities: ["list_sources"],
  tables: TABLES,
  listSources: [entriesSource, linksSource(10)],
  operations: {
    approve: async (ctx, args) => {
      const a = args as { pageId: string; text: string };
      const q = (ctx as PluginContextTier1).adminQuery;
      if (!q) throw new Error("the fixture reads and writes its own tables");
      await q.insert("entries", { page_id: a.pageId, text: a.text });
      return { pageId: a.pageId };
    },
    recommend: async (ctx, args) => {
      const a = args as { pageId: string; target: string; label: string };
      const q = (ctx as PluginContextTier1).adminQuery;
      if (!q) throw new Error("the fixture reads and writes its own tables");
      await q.insert("links", { page_id: a.pageId, target: a.target, label: a.label });
      return { pageId: a.pageId };
    },
  },
});

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot: string;
let homeId = "";
let textModuleId = "";
let widgetModuleId = "";
let templateId = "";
let pluginId = "";
let prevSkipServeCheck: string | undefined;
let prevOutputRoot: string | undefined;
let restoreSiteBaseUrl: (() => Promise<void>) | null = null;
let restoreSiteLanguage: (() => Promise<void>) | null = null;

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  const slugs = [HOME_SLUG, ABOUT_SLUG, SECRET_SLUG, MOVED_SLUG, LATE_SLUG, ROTATE_SLUG];
  for (const url of [PUBLIC_ADMIN_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL]) {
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
  await sqlSystem(async (tx) => {
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`DELETE FROM change_consumers WHERE name = 'page-data'`;
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM plugin_data_stale_pages`;
    await tx`UPDATE plugin_data_build_state SET last_tick_at = NULL, last_outcome = NULL, last_message = NULL WHERE id = 1`;
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM pending_redirects WHERE from_path = '/t1155-old'`;
    await tx`DELETE FROM redirects WHERE from_path = '/t1155-old'`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug IN ${tx(slugs)})`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug IN ${tx(slugs)})`;
    await tx`DELETE FROM pages WHERE slug IN ${tx(slugs)}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (
      SELECT id FROM modules WHERE slug IN (${MOD_TEXT}, ${MOD_WIDGET}, ${MOD_LINKS}, ${MOD_ROTATE}))`;
    await tx`DELETE FROM modules WHERE slug IN (${MOD_TEXT}, ${MOD_WIDGET}, ${MOD_LINKS}, ${MOD_ROTATE})`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
    await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
    // #1752 — seedSite makes the home pages articles.
    await tx`UPDATE page_types SET definition = definition - 'seo' WHERE slug = 'home'`;
    await tx`DELETE FROM plugin_runtime WHERE plugin_slug = ${PLUGIN}`;
    await tx`DELETE FROM plugin_errors WHERE plugin_slug = ${PLUGIN}`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${PLUGIN}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${PLUGIN})`;
    await tx`DELETE FROM plugins WHERE slug IN (${PLUGIN}, ${GHOST})`;
  });
}

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function markAudited(deployRunId: string): Promise<void> {
  await sqlSystem(async (tx) => {
    await tx`
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, finished_at)
      VALUES (${deployRunId}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'passed',
              '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())`;
  });
}

/** Stage, pass its audit, Publish live. Returns the production run. */
async function stageAndPublish(): Promise<{ id: string; buildId: string }> {
  const staged = await ok<{ runId: string }>("deploy.trigger", {
    targetName: "staging",
    repoRoot: testRoot,
  });
  await markAudited(staged.runId);
  const promoted = await ok<{ toRunId: string; buildId: string }>("deploy.promote", {
    fromTarget: "staging",
    toTarget: "production",
    repoRoot: testRoot,
  });
  const rows = await sqlSystem(
    async (tx) =>
      (await tx`SELECT build_id FROM deploy_runs WHERE id = ${promoted.toRunId}::uuid`) as {
        build_id: string;
      }[],
  );
  return { id: promoted.toRunId, buildId: rows[0]?.build_id ?? "" };
}

async function tick(maxMarks?: number) {
  return runPluginDataBuildIfDue({
    adapter,
    registry,
    minIntervalSeconds: 0,
    repoRoot: testRoot,
    ...(maxMarks ? { maxMarks } : {}),
  });
}

/** Mark the pages whose live regions show changed rows, without building. */
async function drain(): Promise<void> {
  const r = await execute(registry, adapter, SYSTEM, "plugin_data.drain_page_data", {});
  if (!r.ok) throw new Error(JSON.stringify(r.error));
}

async function call(operationName: string, args: Record<string, unknown>): Promise<void> {
  const r = await runPluginOperation({
    pluginSlug: PLUGIN,
    operationName,
    args,
    invocation: { origin: "owner-panel", actorId: SYSTEM_ACTOR_ID },
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
}

/** A new approved entry: a row of the plugin's table (journaled, no hook). */
async function approve(text: string, pageId = homeId): Promise<void> {
  await call("approve", { pageId, text });
}

async function filesUnder(dir: string): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(child);
      else out.set(child, await readFile(join(dir, child)));
    }
  };
  await walk("");
  return out;
}

const productionDir = () => join(testRoot, "output", "production");

async function outputPathOf(buildDir: string, pageId: string): Promise<string> {
  const manifest = JSON.parse(await readFile(join(buildDir, "routing-manifest.json"), "utf8")) as {
    pages: { pageId?: string; outputPath: string }[];
  };
  const page = manifest.pages.find((p) => p.pageId === pageId);
  if (!page) throw new Error(`page ${pageId} is not in the routing manifest`);
  return page.outputPath;
}

const homeOutputPath = (buildDir: string) => outputPathOf(buildDir, homeId);

async function liveHome(): Promise<string> {
  const dir = join(productionDir(), "current");
  return readFile(join(dir, await homeOutputPath(dir)), "utf8");
}

async function pluginDataRuns() {
  return sqlSystem(
    async (tx) =>
      (await tx`
        SELECT id::text AS id, status, build_kind, base_run_id::text AS base_run_id, build_id,
               page_count, file_count, plugin_data
        FROM deploy_runs WHERE build_kind = 'plugin_data' ORDER BY started_at
      `) as {
        id: string;
        status: string;
        build_kind: string;
        base_run_id: string;
        build_id: string;
        page_count: number;
        file_count: number;
      }[],
  );
}

async function pendingMarks(): Promise<number> {
  const rows = await sqlSystem(
    async (tx) =>
      (await tx`
        SELECT count(*)::int AS n FROM plugin_data_stale_pages
        WHERE baked_through IS NULL OR last_marked_at > baked_through
      `) as { n: number }[],
  );
  return rows[0]?.n ?? -1;
}

/** A published page of the suite's template with the given modules in its content block. */
async function publishedPage(slug: string, title: string, moduleIds: string[]): Promise<string> {
  const page = await ok<{ pageId: string }>("pages.create", { slug, title, templateId });
  if (moduleIds.length > 0) {
    await ok("pages.set_modules", {
      pageId: page.pageId,
      blocks: [{ blockName: "content", moduleIds }],
    });
  }
  await ok("pages.update", { pageId: page.pageId, status: "published" });
  await ok("pages_seo.autofill", { pageId: page.pageId, metaDescription: `${title}.` });
  return page.pageId;
}

async function seedSite(): Promise<void> {
  const tpl = await ok<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: TPL_SLUG,
    displayName: "T",
    html: `<html><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
    css: "",
  });
  templateId = tpl.templateId;
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  // #1752 — an article page: its article:modified_time follows the date the
  // plugin-data build gives its sitemap entry.
  await ok("page_types.set_seo_many", { pageTypes: [{ pageType: "home", ogType: "article" }] });
  const home = await ok<{ pageId: string }>("pages.create", {
    slug: HOME_SLUG,
    title: "Home",
    templateId,
  });
  homeId = home.pageId;
  // A region marker an editor (or the AI) typed into module HTML: it must
  // never open a region a plugin-data build rewrites.
  const text = await ok<{ moduleId: string }>("modules.create", {
    slug: MOD_TEXT,
    displayName: "Text",
    html: `<p>published text</p>${forgedRegion("EDITOR TEXT")}`,
    fields: [],
  });
  textModuleId = text.moduleId;
  const widget = await ok<{ moduleId: string }>("modules.create", {
    slug: MOD_WIDGET,
    displayName: "Guestbook",
    html: `<section><div class="entries">{{#${ENTRIES}}}<p class="entry">{{text}}</p>{{/${ENTRIES}}}</div></section>`,
    fields: [],
  });
  widgetModuleId = widget.moduleId;
  await ok("pages.set_modules", {
    pageId: homeId,
    blocks: [{ blockName: "content", moduleIds: [text.moduleId, widget.moduleId] }],
  });
  await ok("pages.update", { pageId: homeId, status: "published" });
  await ok("pages_seo.autofill", { pageId: homeId, metaDescription: "The published home page." });
  await publishedPage(ABOUT_SLUG, "About", [text.moduleId]);
}

/** Region markers around `inner`, as module HTML could spell them. */
function forgedRegion(inner: string): string {
  return (
    `<!--caelo-src:${PLUGIN}:${ENTRIES}:${homeId}:${FORGED_HASH}-->` +
    `${inner}<!--/caelo-src:${PLUGIN}:${ENTRIES}:${homeId}-->`
  );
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
  testRoot = await mkdtemp(join(tmpdir(), "caelo-t1155-"));
  prevSkipServeCheck = process.env.CAELO_SKIP_STAGING_SERVE_CHECK;
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  prevOutputRoot = process.env.CAELO_OUTPUT_ROOT;
  process.env.CAELO_OUTPUT_ROOT = testRoot;
  const report = await bootstrap({
    infra: { adapter, stagingAdapter: STAGING_ADAPTER, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: guestbook }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
  const rows = await sqlSystem(
    async (tx) =>
      (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${PLUGIN}`) as { id: string }[],
  );
  pluginId = rows[0]?.id ?? "";
  await seedSite();
  await approve("first entry");
  // #1329 — the plugin registry follows the release: released once here.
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

/** The entries the home page's region shows, in order. */
function entriesOf(html: string): string[] {
  const region = findSourceRegions(html).find((r) => r.source === ENTRIES);
  return [...(region?.inner ?? "").matchAll(/<p class="entry">([^<]*)<\/p>/g)].map(
    (m) => m[1] ?? "",
  );
}

describe("#1155 — plugin data reaches the HTML without publishing anything else", () => {
  let published = { id: "", buildId: "" };
  let firstPluginRun = "";

  it("the first tick renders the live regions once and publishes nothing new", async () => {
    published = await stageAndPublish();
    expect(entriesOf(await liveHome())).toEqual(["first entry"]);
    // The first drain is the consumer's rebuild: it marks every live region
    // page once; rendering the same rows changes no byte.
    expect((await tick()).outcome).toBe("unchanged");
    expect(await pendingMarks()).toBe(0);
    expect((await tick()).outcome).toBe("nothing_pending");
    expect(await pluginDataRuns()).toEqual([]);
  });

  it("an approval marks its page as stale", async () => {
    await approve("second entry");
    await drain();
    const rows = await sqlSystem(
      async (tx) =>
        (await tx`
          SELECT page_id::text AS page_id, last_source,
                 baked_through IS NULL OR last_marked_at > baked_through AS pending
          FROM plugin_data_stale_pages WHERE plugin_id = ${pluginId}::uuid
        `) as { page_id: string; last_source: string; pending: boolean }[],
    );
    expect(rows).toEqual([{ page_id: homeId, last_source: "page-data", pending: true }]);
  });

  it("renders the approval into the live build and carries no unpublished change", async () => {
    // main moves on without a Publish live: a module edit, a new published
    // page, an SEO change and a redirect.
    await ok("modules.update", {
      moduleId: textModuleId,
      html: `<p>UNPUBLISHED EDIT</p>${forgedRegion("EDITOR TEXT")}`,
    });
    await publishedPage(SECRET_SLUG, "Not published", []);
    await ok("pages_seo.set", { pageId: homeId, metaDescription: "UNPUBLISHED SEO" });
    await ok("redirects.create_many", {
      redirects: [{ fromPath: "/t1155-old", toPath: "/", statusCode: 301 }],
    });

    const base = await filesUnder(join(productionDir(), "builds", published.buildId));
    const homePath = await homeOutputPath(join(productionDir(), "builds", published.buildId));
    const baseHome = base.get(homePath)?.toString("utf8") ?? "";
    expect(entriesOf(baseHome)).toEqual(["first entry"]);

    const r = await tick();
    expect(r.outcome).toBe("built");
    expect(r.runIds).toHaveLength(1);
    firstPluginRun = r.runIds[0] ?? "";

    const [run] = await pluginDataRuns();
    expect(run).toMatchObject({
      id: firstPluginRun,
      status: "succeeded",
      build_kind: "plugin_data",
      base_run_id: published.id,
      build_id: firstPluginRun,
      page_count: 1,
      // The page, and the sitemap and feed entries of it (search-engine-feed.md).
      file_count: 3,
    });

    const live = await filesUnder(join(productionDir(), "current"));
    // #1550 — a saved redirect is draft state (Staged): the plugin-data
    // build re-syncs the LIVE table over the build's own copy, never a
    // pending change. The change stays Staged for the next Publish live.
    const redirectFiles = new Set(["_redirects", "_redirects.cloudflare", CADDY_REDIRECTS_FILE]);
    expect(live.get(CADDY_REDIRECTS_FILE)?.toString("utf8")).not.toContain("/t1155-old");
    expect(await liveRedirects(ADMIN_URL!, "/t1155-old")).toEqual([]);
    expect(await pendingRedirects(ADMIN_URL!, "/t1155-old")).toEqual([
      expect.objectContaining({ fromPath: "/t1155-old", state: "staged" }),
    ]);
    // Same files as the published build serves (#1271: its internal files
    // — asset references, parity digests — never reach current/): no new page …
    const served = [...base.keys()].filter((p) => !BUILD_INTERNAL_FILES.has(p));
    expect([...live.keys()].sort()).toEqual(served.sort());
    // docs/dev/search-engine-feed.md — the two files that speak for the
    // live record move with the page whose plugin data changed, and only
    // its entries do.
    const searchFiles = new Set(["sitemap.xml", "feed.xml"]);
    for (const [path, body] of base) {
      if (BUILD_INTERNAL_FILES.has(path)) continue;
      if (path === homePath || redirectFiles.has(path) || searchFiles.has(path)) continue;
      expect({ path, same: live.get(path)?.equals(body) }).toEqual({ path, same: true });
    }
    const [homeVersion] = (await sqlSystem(
      (tx) => tx`SELECT kind, run_id::text AS run_id, url, changed_at
                 FROM live_page_versions WHERE page_id = ${homeId}::uuid ORDER BY id DESC LIMIT 1`,
    )) as { kind: string; run_id: string; url: string; changed_at: Date }[];
    expect(homeVersion).toMatchObject({ kind: "changed", run_id: firstPluginRun });
    const changedAt = homeVersion?.changed_at.toISOString() ?? "";
    const stripLastmod = (xml: string) => xml.replace(/<lastmod>[^<]*<\/lastmod>/g, "");
    const baseSitemap = base.get("sitemap.xml")?.toString("utf8") ?? "";
    const liveSitemap = live.get("sitemap.xml")?.toString("utf8") ?? "";
    expect(stripLastmod(liveSitemap)).toBe(stripLastmod(baseSitemap));
    expect(liveSitemap).toContain(
      `<loc>${homeVersion?.url}</loc>\n    <lastmod>${changedAt}</lastmod>`,
    );
    const liveFeed = live.get("feed.xml")?.toString("utf8") ?? "";
    expect(liveFeed).toContain(`<id>urn:uuid:${homeId}</id>`);
    expect(liveFeed).toContain(`<updated>${changedAt}</updated>`);
    for (const unpublished of ["UNPUBLISHED SEO", SECRET_SLUG]) {
      expect(liveFeed).not.toContain(unpublished);
      expect(liveSitemap).not.toContain(unpublished);
    }
    // … announced like a Publish live (sends are off in test runs).
    const notes = (await sqlSystem(
      (tx) => tx`SELECT channel, status FROM search_engine_notifications
                 WHERE run_id = ${firstPluginRun}::uuid ORDER BY channel`,
    )) as { channel: string; status: string }[];
    expect(notes.map((n) => n.channel)).toEqual(["indexnow", "websub"]);
    // … and the page differs only inside the plugin's region.
    const liveHomeHtml = live.get(homePath)?.toString("utf8") ?? "";
    const modifiedTime = /<meta property="article:modified_time" content="[^"]*" \/>/;
    // #1753 — the JSON-LD graph's modified dates move with it; nothing else does.
    const graphModified = /"dateModified":"[^"]*"/g;
    const strip = (html: string) =>
      replaceSourceRegions(html, () => "")
        .replace(modifiedTime, "")
        .replace(graphModified, "");
    expect(strip(liveHomeHtml)).toBe(strip(baseHome));
    // #1752 — the article's modified time moved to the same date as its sitemap entry.
    expect(baseHome).toMatch(modifiedTime);
    expect(liveHomeHtml).toContain(
      `<meta property="article:modified_time" content="${changedAt}" />`,
    );
    expect(liveHomeHtml).toContain(`"dateModified":"${changedAt}"`);
    // The publication date stays, though it was the same instant (Codex review on #1797).
    const graphPublished = /"datePublished":"([^"]*)"/.exec(baseHome)?.[1];
    expect(graphPublished).toBeDefined();
    expect(liveHomeHtml).toContain(`"datePublished":"${graphPublished}"`);
    expect(entriesOf(liveHomeHtml)).toEqual(["first entry", "second entry"]);
    for (const unpublished of ["UNPUBLISHED EDIT", "UNPUBLISHED SEO", SECRET_SLUG, "t1155-old"]) {
      expect(liveHomeHtml).not.toContain(unpublished);
    }
    expect(
      [...live.entries()].some(
        ([path, b]) => !redirectFiles.has(path) && b.toString("utf8").includes("t1155-old"),
      ),
    ).toBe(false);
    // The markers an editor typed stay inert text, untouched: one region.
    expect(liveHomeHtml).toContain("EDITOR TEXT");
    expect(findSourceRegions(liveHomeHtml)).toHaveLength(1);
  });

  it("the run lists as a plugin-data build and is audited", async () => {
    const { runs } = await ok<{ runs: { id: string; buildKind: string }[] }>("deploy.list_runs", {
      limit: 10,
    });
    expect(runs.find((x) => x.id === firstPluginRun)?.buildKind).toBe("plugin_data");
    const audit = await sqlSystem(
      async (tx) =>
        (await tx`
          SELECT result_summary FROM audit_events
          WHERE operation = 'deploy.build_plugin_data' AND entity_id = ${firstPluginRun}::uuid
        `) as { result_summary: string }[],
    );
    expect(audit.map((a) => a.result_summary)).toEqual(["built"]);
  });

  // #1706 — the release keeps the live build's robots.txt, so its run carries
  // that build's robots rules: a rollback to it (gcp-firebase re-derives
  // robots.txt from the run) must not drop them.
  it("the run carries the robots rules of the build it re-baked", async () => {
    // The Publish live it built on carries the staged build's rules, and the
    // plugin-data run carries them on (self-hosted names the live build
    // `<run>-production`, so nothing joins through build_id).
    const rows = await sqlSystem(
      async (tx) =>
        (await tx`
          SELECT r.robots_rules AS own, live.robots_rules AS base
          FROM deploy_runs r
          JOIN deploy_runs live ON live.id = r.base_run_id
          WHERE r.id = ${firstPluginRun}::uuid
        `) as { own: unknown; base: unknown }[],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.base).not.toBeNull();
    expect(rows[0]?.own).toEqual(rows[0]?.base);
  });

  it("a tick with nothing pending publishes nothing", async () => {
    const r = await tick();
    expect(r.outcome).toBe("nothing_pending");
    expect(await pluginDataRuns()).toHaveLength(1);
  });

  it("many approvals in one tick produce one build", async () => {
    await approve("third entry");
    await approve("fourth entry");
    await approve("fifth entry");
    const r = await tick();
    expect(r.outcome).toBe("built");
    expect(r.runIds).toHaveLength(1);
    const runs = await pluginDataRuns();
    expect(runs).toHaveLength(2);
    // Built on the previous plugin-data build, the one that was live.
    expect(runs[1]?.base_run_id).toBe(firstPluginRun);
    const home = (await filesUnder(join(productionDir(), "current"))).get(
      await homeOutputPath(join(productionDir(), "current")),
    );
    for (const e of ["third entry", "fourth entry", "fifth entry"]) {
      expect(home?.toString("utf8")).toContain(e);
    }
  });

  it("a Stage built before a plugin-data build and published after it gets the data rendered again", async () => {
    const staged = await ok<{ runId: string }>("deploy.trigger", {
      targetName: "staging",
      repoRoot: testRoot,
    });
    await markAudited(staged.runId);
    await approve("sixth entry");
    expect((await tick()).outcome).toBe("built");
    // Publish live of the older Stage: its HTML lacks the sixth entry.
    await ok("deploy.promote", {
      fromTarget: "staging",
      toTarget: "production",
      repoRoot: testRoot,
    });
    const livePath = await homeOutputPath(join(productionDir(), "current"));
    const homeAfterPromote = (await filesUnder(join(productionDir(), "current"))).get(livePath);
    expect(homeAfterPromote?.toString("utf8")).not.toContain("sixth entry");
    expect(await pendingMarks()).toBe(1);
    expect((await tick()).outcome).toBe("built");
    const home = (await filesUnder(join(productionDir(), "current"))).get(livePath);
    expect(home?.toString("utf8")).toContain("sixth entry");
  });

  it("rendering data the HTML already carries publishes nothing", async () => {
    await approve("seventh entry");
    // A human publishes after the approval: the Stage rendered it already.
    await stageAndPublish();
    const before = (await pluginDataRuns()).length;
    const r = await tick();
    expect(r.outcome).toBe("unchanged");
    expect(await pluginDataRuns()).toHaveLength(before);
    expect(await pendingMarks()).toBe(0);
  });

  it("a live build another Caelo release rendered waits for the next Publish live", async () => {
    await approve("eighth entry");
    const live = await sqlSystem(
      async (tx) =>
        (await tx`
          SELECT r.id::text AS id, r.caelo_version FROM deploy_runs r
          JOIN deploy_targets t ON t.id = r.target_id
          WHERE t.env = 'production' AND r.status = 'succeeded'
          ORDER BY r.finished_at DESC LIMIT 1
        `) as { id: string; caelo_version: string }[],
    );
    const run = live[0] as { id: string; caelo_version: string };
    await sqlSystem(
      (tx) => tx`UPDATE deploy_runs SET caelo_version = '0.0.1-old' WHERE id = ${run.id}::uuid`,
    );
    const blocked = await tick();
    expect(blocked.outcome).toBe("blocked");
    expect(blocked.message).toContain("next Publish live");
    expect(await pendingMarks()).toBe(1);
    await sqlSystem(
      (tx) =>
        tx`UPDATE deploy_runs SET caelo_version = ${run.caelo_version} WHERE id = ${run.id}::uuid`,
    );
    expect((await tick()).outcome).toBe("built");
  });

  it("a plugin that is not running keeps its marks until it runs again (#1008)", async () => {
    await approve("ninth entry");
    // Active, and failing to load on another live server.
    await sqlSystem(async (tx) => {
      const [e] = (await tx`
        INSERT INTO plugin_errors (plugin_slug, plugin_id, fingerprint, phase, error_class, message, last_instance)
        VALUES (${PLUGIN}, ${pluginId}::uuid, ${"e".repeat(64)}, 'register', 'plugin', 'boom', 'other-1')
        RETURNING id::text AS id`) as { id: string }[];
      await tx`
        INSERT INTO plugin_runtime (instance_id, plugin_slug, state, error_id)
        VALUES ('other-1', ${PLUGIN}, 'error', ${e?.id ?? ""}::uuid)`;
    });
    try {
      const blocked = await tick();
      expect(blocked.outcome).toBe("blocked");
      expect(blocked.message).toContain(`Waiting for "${PLUGIN}"`);
      expect(await pendingMarks()).toBe(1);
    } finally {
      await sqlSystem(async (tx) => {
        await tx`DELETE FROM plugin_runtime WHERE instance_id = 'other-1'`;
        await tx`DELETE FROM plugin_errors WHERE last_instance = 'other-1'`;
      });
    }
    expect((await tick()).outcome).toBe("built");
  });

  it("#1845 review — a plugin that runs without part of its release keeps rendering its data", async () => {
    await approve("eleventh entry");
    // Its release declares a field #1843 removed: its page-data regions
    // render, Publish live waits for its new version; its approved data
    // goes live.
    noteRunsWithout(PLUGIN, ["auditFindingsOperation"]);
    try {
      const rendered = await tick();
      expect(rendered.outcome).toBe("built");
      expect(await pendingMarks()).toBe(0);
    } finally {
      noteRunsWithout(PLUGIN, []);
    }
  });

  it("a plugin that cannot render does not take the batch from one that can (review #1170)", async () => {
    // An active plugin this host does not run, with the OLDEST stale mark.
    await sqlSystem(async (tx) => {
      const [g] = (await tx`
        INSERT INTO plugins (slug, version, tier, status, manifest_json, manifest_signature, submitted_by, activated_at)
        VALUES (${GHOST}, '0.1.0', 1, 'active', '{}'::jsonb, 'sig', ${SYSTEM_ACTOR_ID}::uuid, now())
        RETURNING id::text AS id`) as { id: string }[];
      await tx`
        INSERT INTO plugin_data_stale_pages (plugin_id, page_id, first_marked_at, last_marked_at, last_source)
        VALUES (${g?.id ?? ""}::uuid, ${homeId}::uuid, now() - interval '1 day', now() - interval '1 day', 'page-data')`;
    });
    try {
      await approve("eleventh entry");
      // A batch of one: before the fix it was always the ghost's mark.
      const r = await runPluginDataBuildIfDue({
        adapter,
        registry,
        minIntervalSeconds: 0,
        maxMarks: 1,
        repoRoot: testRoot,
      });
      expect(r.outcome).toBe("built");
      expect(r.message).toContain("Waiting for");
      const home = (await filesUnder(join(productionDir(), "current"))).get(
        await homeOutputPath(join(productionDir(), "current")),
      );
      expect(home?.toString("utf8")).toContain("eleventh entry");
    } finally {
      await sqlSystem((tx) => tx`DELETE FROM plugins WHERE slug = ${GHOST}`);
    }
  });

  it("keeps a bounded number of plugin-data archives (review #1170)", async () => {
    for (let i = 0; i < PLUGIN_DATA_ARCHIVES_KEPT + 2; i += 1) {
      await approve(`retention entry ${i}`);
      expect((await tick()).outcome).toBe("built");
    }
    const runs = await pluginDataRuns();
    expect(runs.length).toBeGreaterThan(PLUGIN_DATA_ARCHIVES_KEPT + 2);
    const dirs = new Set(await readdir(join(productionDir(), "builds")));
    const archived = runs.filter((r) => dirs.has(r.build_id));
    // The live one, the newest and the kept older ones — nothing more.
    expect(archived.length).toBeLessThanOrEqual(PLUGIN_DATA_ARCHIVES_KEPT + 2);
    expect(dirs.has(runs.at(-1)?.build_id ?? "")).toBe(true);
  });

  it("publication history is not crowded out by plugin-data builds (review #1170)", async () => {
    const all = await ok<{ runs: { buildKind: string }[] }>("deploy.list_runs", { limit: 1 });
    expect(all.runs[0]?.buildKind).toBe("plugin_data");
    const site = await ok<{ runs: { buildKind: string; targetName: string }[] }>(
      "deploy.list_runs",
      { limit: 2, buildKind: "site" },
    );
    expect(site.runs.map((r) => r.buildKind)).toEqual(["site", "site"]);
  });

  it("after a rollback, plugin data keeps reaching the HTML (review #1170)", async () => {
    await ok("deploy.rollback", {
      targetName: "production",
      runId: published.id,
      repoRoot: testRoot,
    });
    // The rollback run carries the restored build's Caelo version …
    const rows = await sqlSystem(
      async (tx) =>
        (await tx`
          SELECT r.caelo_version FROM deploy_runs r JOIN deploy_targets t ON t.id = r.target_id
          WHERE t.env = 'production' AND r.status = 'succeeded'
          ORDER BY r.finished_at DESC LIMIT 1
        `) as { caelo_version: string | null }[],
    );
    expect(rows[0]?.caelo_version).not.toBeNull();
    // … so the next tick renders on top of it instead of blocking.
    const r = await tick();
    expect(r.outcome).toBe("built");
    const home = (await filesUnder(join(productionDir(), "current"))).get(
      await homeOutputPath(join(productionDir(), "current")),
    );
    expect(home?.toString("utf8")).toContain("eleventh entry");
  });

  it("#1220 a tick skips while another run releases the live site, and renders on the next one", async () => {
    await approve("twelfth entry");
    // A Publish live (or another plugin-data build) holds the live-release
    // lease as its run, with no transaction open: the tick does not wait.
    const holder = crypto.randomUUID();
    await sqlSystem(async (tx) => {
      await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, lease_expires_at)
               SELECT ${holder}::uuid, id, ${SYSTEM_ACTOR_ID}::uuid, 'running',
                      clock_timestamp() + interval '10 minutes'
               FROM deploy_targets WHERE env = 'production' LIMIT 1`;
      await tx`INSERT INTO deploy_leases (name, holder_run_id, acquired_at, expires_at)
               VALUES ('live-release', ${holder}::uuid, clock_timestamp(),
                       clock_timestamp() + interval '10 minutes')
               ON CONFLICT (name) DO UPDATE SET holder_run_id = EXCLUDED.holder_run_id,
                 acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at`;
    });
    const before = await pluginDataRuns();
    try {
      const busy = await tick();
      expect(busy.outcome).toBe("busy");
      expect(busy.message).toContain(holder);
      expect(busy.runIds).toEqual([]);
      // Nothing recorded, the mark still pending.
      expect(await pluginDataRuns()).toHaveLength(before.length);
      const pending = await sqlSystem(
        async (tx) =>
          (await tx`SELECT count(*)::int AS n FROM plugin_data_stale_pages
                    WHERE baked_through IS NULL OR last_marked_at > baked_through`) as {
            n: number;
          }[],
      );
      expect(pending[0]?.n).toBeGreaterThan(0);
    } finally {
      await sqlSystem(async (tx) => {
        await tx`UPDATE deploy_leases SET holder_run_id = NULL, acquired_at = NULL, expires_at = NULL
                 WHERE holder_run_id = ${holder}::uuid`;
        await tx`DELETE FROM deploy_runs WHERE id = ${holder}::uuid`;
      });
    }
    const built = await tick();
    expect(built.outcome).toBe("built");
    expect(await pluginDataRuns()).toHaveLength(before.length + 1);
    const home = (await filesUnder(join(productionDir(), "current"))).get(
      await homeOutputPath(join(productionDir(), "current")),
    );
    expect(home?.toString("utf8")).toContain("twelfth entry");
    const lease = await sqlSystem(
      async (tx) =>
        (await tx`SELECT holder_run_id FROM deploy_leases WHERE name = 'live-release'`) as {
          holder_run_id: string | null;
        }[],
    );
    expect(lease[0]?.holder_run_id ?? null).toBeNull();
  });

  it("#1220 a run starts only while the live build is still the one rendered from, checked with the lease held", async () => {
    const SYS = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "t1220" };
    const [prod] = await sqlSystem(
      async (tx) =>
        (await tx`SELECT id::text AS id FROM deploy_targets WHERE env = 'production' LIMIT 1`) as {
          id: string;
        }[],
    );
    const before = await pluginDataRuns();
    // A Publish live or rollback committed since the render read `published.id`.
    const r = await execute(registry, adapter, SYS, "deploy.begin_plugin_data_run", {
      runId: crypto.randomUUID(),
      targetId: prod?.id,
      liveRunId: published.id,
      caeloVersion: "x",
      startedAt: new Date().toISOString(),
      leaseTtlMs: 120_000,
    });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.value).toMatchObject({ started: false });
    expect((r.value as { reason: string }).reason).toContain("live build changed");
    // Rolled back with its savepoint: no run, the lease free.
    expect(await pluginDataRuns()).toHaveLength(before.length);
    const lease = await sqlSystem(
      async (tx) =>
        (await tx`SELECT holder_run_id FROM deploy_leases WHERE name = 'live-release'`) as {
          holder_run_id: string | null;
        }[],
    );
    expect(lease[0]?.holder_run_id ?? null).toBeNull();
  });

  it("#1220 a tick does not mark its renders done once a release replaced what it published", async () => {
    const SYS = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "t1220" };
    await approve("thirteenth entry");
    await drain();
    const [prod] = await sqlSystem(
      async (tx) =>
        (await tx`SELECT id::text AS id FROM deploy_targets WHERE env = 'production' LIMIT 1`) as {
          id: string;
        }[],
    );
    const pending = async () =>
      (
        await sqlSystem(
          async (tx) =>
            (await tx`SELECT plugin_id::text AS plugin_id, page_id::text AS page_id
                      FROM plugin_data_stale_pages
                      WHERE baked_through IS NULL OR last_marked_at > baked_through`) as {
              plugin_id: string;
              page_id: string;
            }[],
        )
      ).map((x) => ({ id: x.plugin_id, pages: [x.page_id] }));
    const marks = await pending();
    expect(marks.length).toBeGreaterThan(0);
    // The tick believes the target serves `published.id`; a later release
    // (the plugin-data build of the previous test, a Publish live, a
    // rollback) serves something else now.
    const r = await execute(registry, adapter, SYS, "deploy.finish_plugin_data_tick", {
      outcome: "built",
      message: null,
      pendingPlugins: 1,
      marks: marks.length,
      runIds: [],
      baked: {
        bakedAt: new Date().toISOString(),
        plugins: marks,
        targets: [{ targetId: prod?.id, liveRunId: published.id }],
      },
    });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    expect(r.value).toEqual({ marksAdvanced: false });
    expect(await pending()).toEqual(marks);
    expect((await tick()).outcome).toBe("built");
    expect(await pending()).toEqual([]);
  });

  describe("#1495 — a tick publishes no URL a human did not publish", () => {
    const pageIdOf = async (slug: string): Promise<string> => {
      const rows = await sqlSystem(
        async (tx) =>
          (await tx`SELECT id::text AS id FROM pages WHERE slug = ${slug} AND deleted_at IS NULL`) as {
            id: string;
          }[],
      );
      if (!rows[0]) throw new Error(`no page ${slug}`);
      return rows[0].id;
    };
    /** The `href`s the home page's links region shows, in order. */
    const linksOf = (html: string): string[] => {
      const region = findSourceRegions(html).find((r) => r.source === LINKS);
      return [...(region?.inner ?? "").matchAll(/<a href="([^"]*)">/g)].map((m) => m[1] ?? "");
    };
    let aboutId = "";

    it("links the path the live build shipped, never a path staged but not published", async () => {
      aboutId = await pageIdOf(ABOUT_SLUG);
      const links = await ok<{ moduleId: string }>("modules.create", {
        slug: MOD_LINKS,
        displayName: "Recommended",
        html: `<nav>{{#${LINKS}}}<a href="{{href}}">{{label}}</a>{{/${LINKS}}}</nav>`,
        fields: [],
      });
      await ok("pages.set_modules", {
        pageId: homeId,
        blocks: [
          { blockName: "content", moduleIds: [textModuleId, widgetModuleId, links.moduleId] },
        ],
      });
      await call("recommend", { pageId: homeId, target: aboutId, label: "About us" });
      await stageAndPublish();
      await tick();
      expect(linksOf(await liveHome())).toEqual([`/${ABOUT_SLUG}/`]);

      // The page moves on main and the move is staged, not published.
      await ok("pages.update", { pageId: aboutId, slug: MOVED_SLUG });
      const staged = await ok<{ runId: string }>("deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      });
      await markAudited(staged.runId);
      await approve("entry after the move was staged");
      expect((await tick()).outcome).toBe("built");
      const html = await liveHome();
      expect(entriesOf(html)).toContain("entry after the move was staged");
      expect(linksOf(html)).toEqual([`/${ABOUT_SLUG}/`]);
      expect(html).not.toContain(MOVED_SLUG);
    });

    it("leaves out a link to a page the live build does not ship, until a Publish live ships it", async () => {
      const lateId = await publishedPage(LATE_SLUG, "Late", []);
      await call("recommend", { pageId: homeId, target: lateId, label: "Late" });
      await tick();
      const before = await liveHome();
      expect(linksOf(before)).toEqual([`/${ABOUT_SLUG}/`]);
      expect(before).not.toContain(LATE_SLUG);

      // A Publish live ships the moved page and the late one; the region follows.
      await stageAndPublish();
      await tick();
      expect(await pendingMarks()).toBe(0);
      expect(linksOf(await liveHome())).toEqual([`/${MOVED_SLUG}/`, `/${LATE_SLUG}/`]);
    });

    it("a held-back mark does not keep newer marks out of a full batch", async () => {
      const widget = await ok<{ moduleId: string }>("modules.create", {
        slug: MOD_ROTATE,
        displayName: "Guestbook two",
        html: `<section>{{#${ENTRIES}}}<p class="entry">{{text}}</p>{{/${ENTRIES}}}</section>`,
        fields: [],
      });
      const rotateId = await publishedPage(ROTATE_SLUG, "Rotate", [widget.moduleId]);
      await stageAndPublish();
      expect((await tick()).outcome).not.toBe("failed");

      // The links source's declaration changes after the live build: the
      // home page's regions wait for the next Publish live, the other
      // page's do not.
      registerPageDataSources({
        pluginId,
        definition: { ...guestbook, listSources: [entriesSource, linksSource(20)] },
      });
      try {
        // The batch holds one mark, and the oldest is the one that waits.
        await call("recommend", { pageId: homeId, target: aboutId, label: "Again" });
        await drain();
        await approve("waiting behind it", rotateId);
        expect((await tick(1)).outcome).toBe("unchanged");
        expect(await pendingMarks()).toBe(2);
        expect((await tick(1)).outcome).toBe("built");
        expect(await pendingMarks()).toBe(1);
        const dir = join(productionDir(), "current");
        const rotated = await readFile(join(dir, await outputPathOf(dir, rotateId)), "utf8");
        expect(rotated).toContain("waiting behind it");
      } finally {
        registerPageDataSources({ pluginId, definition: guestbook });
      }
      expect((await tick()).outcome).toBe("built");
      expect(await pendingMarks()).toBe(0);
    });
  });
});
