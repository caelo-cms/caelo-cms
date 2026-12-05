// SPDX-License-Identifier: MPL-2.0

/**
 * #1155 — plugin data reaches the static HTML without publishing anything
 * else. End to end on the self-hosted publisher: real generator, real
 * Postgres (both databases), real plugin host, a fixture plugin that bakes
 * guestbook entries and declares `bakedData`.
 *
 *   - an approval marks the page; the tick bakes it into the LIVE build:
 *     the region carries the entry, its `data-baked-at` (the delta feed's
 *     `since`) moves past it;
 *   - adversarial: main meanwhile holds an unpublished module edit, a new
 *     published page, an SEO change and a redirect — the plugin-data build
 *     carries none of them; every file but the page's is byte-identical to
 *     the published build, and that page is identical outside its region;
 *     a bake marker an editor wrote into module HTML is never rewritten;
 *   - many approvals in one tick produce one build; a tick with nothing
 *     pending records nothing;
 *   - forged visitor hints (an undeclared operation, an unknown page)
 *     schedule nothing; a declared visitor trigger does;
 *   - Publish live of a Stage older than a plugin-data build makes its
 *     bakes pending again, and re-baking data the HTML already carries
 *     publishes nothing;
 *   - #1495: a region's page links come from the live build, never from a
 *     base URL or path nobody published; a link the live build cannot
 *     answer keeps the region as published and its mark pending.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  noteRunsWithout,
  resetPluginHost,
  resetPluginHostSync,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import { definePlugin, type PluginContextTier1, z } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { CADDY_REDIRECTS_FILE, type ExecutionContext } from "@caelo-cms/shared";
import {
  BUILD_INTERNAL_FILES,
  findBakeRegions,
  replaceBakeRegions,
  sitemapPartIn,
} from "@caelo-cms/static-generator";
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
const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1155-plugin-data",
};
const PLUGIN = "t1155-guestbook";
const TPL_SLUG = "t1155-tpl";
const MOD_TEXT = "t1155-text";
const MOD_WIDGET = "t1155-widget";
const HOME_SLUG = "home";
const ABOUT_SLUG = "t1155-about";
const SECRET_SLUG = "t1155-unpublished";
const MOVED_SLUG = "t1155-moved";
const LATE_SLUG = "t1155-late";
const ROTATE_SLUG = "t1155-rotate";
const ROTATE_TARGET_SLUG = "t1155-rotate-target";
const MOD_ROTATE = "t1155-rotate-widget";
const UNKNOWN_PAGE = "11550000-0000-4000-8000-000000000001";
const GHOST = "t1155-ghost";

/** What the fixture plugin bakes; the test appends as "approvals" happen. */
const entries: string[] = ["first entry"];
/** #1495 — pages the fixture links under its entries, through core's URL builder. */
let linkedPages: string[] = [];
/** #1495 — only this page's region links; null: every region. */
let linkingPage: string | null = null;
/** #1495 — what the fixture does when core cannot name a link. */
let onLinkError: "throw" | "render-on" | "fail-otherwise" = "throw";

const guestbook = definePlugin({
  slug: PLUGIN,
  version: "0.1.0",
  tier: 1,
  requestedCapabilities: ["cms_admin"],
  schema: { votes: { id: "uuid", page_id: "string" } },
  tableKinds: { votes: "visitor-state" },
  // #1340 — declared inserts; the op events this suite seeds name them.
  publicOperations: [
    {
      name: "vote",
      kind: "write" as const,
      captcha: "none" as const,
      input: z.looseObject({}),
      writes: ["votes"],
      run: {
        action: "insert" as const,
        table: "votes",
        values: { page_id: { from: "input" as const, field: "pageId", orElse: "" } },
        answer: {},
      },
    },
    {
      name: "noop",
      kind: "write" as const,
      captcha: "none" as const,
      input: z.looseObject({}),
      writes: ["votes"],
      run: {
        action: "insert" as const,
        table: "votes",
        values: { page_id: { from: "input" as const, field: "pageId", orElse: "" } },
        answer: {},
      },
    },
  ],
  operations: {
    approve: async (_ctx, args) => {
      const a = args as { pageId: string; text: string };
      entries.push(a.text);
      return { pageId: a.pageId };
    },
  },
  staticRender: async (ctx, { pageId, pageUrlStyle }) => {
    const html = entries.map((e) => `<p class="entry">${e}</p>`).join("");
    if (linkedPages.length === 0 || (linkingPage !== null && linkingPage !== pageId)) return html;
    const cms = (ctx as PluginContextTier1).cms;
    if (!cms) throw new Error("the fixture needs its cms_admin grant");
    try {
      const { urls } = await cms.call<unknown, { urls: Record<string, string> }>(
        "pages.resolve_public_urls",
        { pageIds: linkedPages, pageUrlStyle },
      );
      return `${html}${Object.values(urls)
        .map((u) => `<a href="${u}">linked</a>`)
        .join("")}`;
    } catch (e) {
      if (onLinkError === "render-on") return html;
      if (onLinkError === "fail-otherwise") throw new Error("t1495 unrelated render failure");
      throw e;
    }
  },
  // The build's bake cache key: without it a Stage would reuse its first bake.
  metaSignature: async () => String(entries.length),
  bakedData: {
    description: "Approved guestbook entries, baked into their page.",
    triggers: [
      { operation: "approve", pageIds: { from: "result", key: "pageId" } },
      { operation: "vote", pageIds: { from: "args", key: "pageId" } },
    ],
  },
});

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot: string;
let homeId = "";
let textModuleId = "";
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

/** Insert visitor op events the way the gateway does (public_role, no read back). */
async function asGateway(fn: (tx: Bun.SQL) => Promise<unknown>): Promise<void> {
  const sql = new SQL(PUBLIC_URL as string);
  try {
    await sql.begin(async (tx) => {
      await fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  const slugs = [
    HOME_SLUG,
    ABOUT_SLUG,
    SECRET_SLUG,
    MOVED_SLUG,
    LATE_SLUG,
    ROTATE_SLUG,
    ROTATE_TARGET_SLUG,
  ];
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM plugin_data_stale_pages`;
    await tx`UPDATE plugin_data_build_state SET visitor_event_watermark = 0, last_tick_at = NULL, last_outcome = NULL, last_message = NULL WHERE id = 1`;
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM pending_redirects WHERE from_path = '/t1155-old'`;
    await tx`DELETE FROM redirects WHERE from_path = '/t1155-old'`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug IN ${tx(slugs)})`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug IN ${tx(slugs)})`;
    await tx`DELETE FROM pages WHERE slug IN ${tx(slugs)}`;
    await tx`DELETE FROM modules WHERE slug IN (${MOD_TEXT}, ${MOD_WIDGET}, ${MOD_ROTATE})`;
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

async function approve(text: string, pageId = homeId): Promise<void> {
  const r = await runPluginOperation({
    pluginSlug: PLUGIN,
    operationName: "approve",
    args: { pageId, text },
    invocation: { origin: "owner-panel", actorId: SYSTEM_ACTOR_ID },
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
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

async function homeOutputPath(buildDir: string): Promise<string> {
  const manifest = JSON.parse(await readFile(join(buildDir, "routing-manifest.json"), "utf8")) as {
    pages: { pageId?: string; outputPath: string }[];
  };
  const page = manifest.pages.find((p) => p.pageId === homeId);
  if (!page) throw new Error("home is not in the routing manifest");
  return page.outputPath;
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

async function seedSite(): Promise<void> {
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
  // #1752 — an article page: its article:modified_time follows the date the
  // plugin-data build gives its sitemap entry.
  await ok("page_types.set_seo_many", { pageTypes: [{ pageType: "home", ogType: "article" }] });
  const home = await ok<{ pageId: string }>("pages.create", {
    slug: HOME_SLUG,
    title: "Home",
    templateId,
  });
  homeId = home.pageId;
  // A bake marker an editor (or the AI) typed into module HTML: it must
  // never open a region a plugin-data build rewrites.
  const text = await ok<{ moduleId: string }>("modules.create", {
    slug: MOD_TEXT,
    displayName: "Text",
    html: `<p>published text</p><!--caelo-bake:${PLUGIN}:${homeId}:0.1.0-->EDITOR TEXT<!--/caelo-bake:${PLUGIN}:${homeId}-->`,
    fields: [],
  });
  textModuleId = text.moduleId;
  const widget = await ok<{ moduleId: string }>("modules.create", {
    slug: MOD_WIDGET,
    displayName: "Guestbook",
    html: `<section><div data-caelo-plugin="${PLUGIN}" data-page-id="${homeId}"></div></section>`,
    fields: [],
  });
  await ok("pages.set_modules", {
    pageId: homeId,
    blocks: [{ blockName: "content", moduleIds: [text.moduleId, widget.moduleId] }],
  });
  await ok("pages.update", { pageId: homeId, status: "published" });
  await ok("pages_seo.autofill", { pageId: homeId, metaDescription: "The published home page." });
  const about = await ok<{ pageId: string }>("pages.create", {
    slug: ABOUT_SLUG,
    title: "About",
    templateId,
  });
  await ok("pages.set_modules", {
    pageId: about.pageId,
    blocks: [{ blockName: "content", moduleIds: [text.moduleId] }],
  });
  await ok("pages.update", { pageId: about.pageId, status: "published" });
  await ok("pages_seo.autofill", { pageId: about.pageId, metaDescription: "About us." });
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
  await seedSite();
  const report = await bootstrap({
    infra: { adapter, registry },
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
  // The gateway may record op events only for a plugin the admin published.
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

describe("#1155 — plugin data reaches the HTML without publishing anything else", () => {
  let published = { id: "", buildId: "" };
  let firstPluginRun = "";

  it("nothing is pending before an approval", async () => {
    published = await stageAndPublish();
    const r = await tick();
    expect(r.outcome).toBe("nothing_pending");
    expect(await pluginDataRuns()).toEqual([]);
  });

  it("an approval marks its page as stale", async () => {
    await approve("second entry");
    const rows = await sqlSystem(
      async (tx) =>
        (await tx`
          SELECT page_id::text AS page_id, last_source, baked_through
          FROM plugin_data_stale_pages WHERE plugin_id = ${pluginId}::uuid
        `) as { page_id: string; last_source: string; baked_through: unknown }[],
    );
    expect(rows).toEqual([{ page_id: homeId, last_source: "operation", baked_through: null }]);
  });

  it("bakes the approval into the live build and carries no unpublished change", async () => {
    // main moves on without a Publish live: a module edit, a new published
    // page, an SEO change and a redirect.
    await ok("modules.update", {
      moduleId: textModuleId,
      html: `<p>UNPUBLISHED EDIT</p><!--caelo-bake:${PLUGIN}:${homeId}:0.1.0-->EDITOR TEXT<!--/caelo-bake:${PLUGIN}:${homeId}-->`,
    });
    const { templateId } = (
      await sqlSystem(
        async (tx) =>
          (await tx`SELECT id::text AS "templateId" FROM templates WHERE slug = ${TPL_SLUG}`) as {
            templateId: string;
          }[],
      )
    )[0] as { templateId: string };
    const secret = await ok<{ pageId: string }>("pages.create", {
      slug: SECRET_SLUG,
      title: "Not published",
      templateId,
    });
    await ok("pages.update", { pageId: secret.pageId, status: "published" });
    await ok("pages_seo.autofill", { pageId: secret.pageId, metaDescription: "Secret." });
    await ok("pages_seo.set", { pageId: homeId, metaDescription: "UNPUBLISHED SEO" });
    await ok("redirects.create_many", {
      redirects: [{ fromPath: "/t1155-old", toPath: "/", statusCode: 301 }],
    });

    const base = await filesUnder(join(productionDir(), "builds", published.buildId));
    const homePath = await homeOutputPath(join(productionDir(), "builds", published.buildId));
    const baseHome = base.get(homePath)?.toString("utf8") ?? "";
    const baseRegion = findBakeRegions(baseHome).find((r) => r.slug === PLUGIN);
    expect(baseHome).toContain("first entry");
    expect(baseHome).not.toContain("second entry");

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
      // The page, and the sitemap and feed entries of it (search-engine-feed.md):
      // #1879 — the sitemap part that holds it and the index's date of that part.
      file_count: 4,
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
    // live record move with the page whose baked content changed, and only
    // its entries do.
    // #1879 — of the sitemap, the index and the part that holds the page.
    const homePart = sitemapPartIn(base.get("sitemap.xml")?.toString("utf8") ?? "", homeId) ?? "";
    const searchFiles = new Set(["sitemap.xml", homePart, "feed.xml"]);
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
    const baseSitemap = base.get(homePart)?.toString("utf8") ?? "";
    const liveSitemap = live.get(homePart)?.toString("utf8") ?? "";
    expect(stripLastmod(liveSitemap)).toBe(stripLastmod(baseSitemap));
    expect(liveSitemap).toContain(
      `<loc>${homeVersion?.url}</loc>\n    <lastmod>${changedAt}</lastmod>`,
    );
    const liveIndex = live.get("sitemap.xml")?.toString("utf8") ?? "";
    expect(stripLastmod(liveIndex)).toBe(
      stripLastmod(base.get("sitemap.xml")?.toString("utf8") ?? ""),
    );
    expect(liveIndex).toContain(`/${homePart}</loc>\n    <lastmod>${changedAt}</lastmod>`);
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
    const liveHome = live.get(homePath)?.toString("utf8") ?? "";
    const modifiedTime = /<meta property="article:modified_time" content="[^"]*" \/>/;
    // #1753 — the JSON-LD graph's modified dates move with it; nothing else does.
    const graphModified = /"dateModified":"[^"]*"/g;
    const strip = (html: string) =>
      replaceBakeRegions(html, () => "")
        .replace(modifiedTime, "")
        .replace(graphModified, "");
    expect(strip(liveHome)).toBe(strip(baseHome));
    // #1752 — the article's modified time moved to the same date as its sitemap entry.
    expect(baseHome).toMatch(modifiedTime);
    expect(liveHome).toContain(`<meta property="article:modified_time" content="${changedAt}" />`);
    expect(liveHome).toContain(`"dateModified":"${changedAt}"`);
    // The publication date stays, though it was the same instant (Codex review on #1797).
    const graphPublished = /"datePublished":"([^"]*)"/.exec(baseHome)?.[1];
    expect(graphPublished).toBeDefined();
    expect(liveHome).toContain(`"datePublished":"${graphPublished}"`);
    expect(liveHome).toContain("second entry");
    for (const unpublished of ["UNPUBLISHED EDIT", "UNPUBLISHED SEO", SECRET_SLUG, "t1155-old"]) {
      expect(liveHome).not.toContain(unpublished);
    }
    expect(
      [...live.entries()].some(
        ([path, b]) => !redirectFiles.has(path) && b.toString("utf8").includes("t1155-old"),
      ),
    ).toBe(false);
    // The marker an editor typed stays text, untouched.
    expect(liveHome).toContain("EDITOR TEXT");
    // The delta feed's `since` moved past the approval.
    const liveRegion = findBakeRegions(liveHome).find((x) => x.slug === PLUGIN);
    expect(liveRegion?.version).toBe("0.1.0");
    expect(Date.parse(liveRegion?.bakedAt ?? "")).toBeGreaterThan(
      Date.parse(baseRegion?.bakedAt ?? ""),
    );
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

  it("forged visitor hints schedule nothing", async () => {
    await asGateway(async (tx) => {
      // An operation the plugin does not declare as a trigger …
      await tx`INSERT INTO gateway_plugin_op_events (plugin_id, operation, input_hash, succeeded, page_id)
               VALUES (${pluginId}::uuid, ${`${PLUGIN}.noop`}, ${"a".repeat(64)}, true, ${homeId}::uuid)`;
      // … and the declared one naming a page that does not exist.
      await tx`INSERT INTO gateway_plugin_op_events (plugin_id, operation, input_hash, succeeded, page_id)
               VALUES (${pluginId}::uuid, ${`${PLUGIN}.vote`}, ${"b".repeat(64)}, true, ${UNKNOWN_PAGE}::uuid)`;
    });
    entries.push("visitor entry");
    const r = await tick();
    expect(r.hintedPages).toBe(0);
    expect(r.outcome).toBe("nothing_pending");
    expect(await pluginDataRuns()).toHaveLength(2);
  });

  it("a declared visitor trigger naming a real page schedules a build", async () => {
    await asGateway(async (tx) => {
      await tx`INSERT INTO gateway_plugin_op_events (plugin_id, operation, input_hash, succeeded, page_id)
               VALUES (${pluginId}::uuid, ${`${PLUGIN}.vote`}, ${"c".repeat(64)}, true, ${homeId}::uuid)`;
    });
    const r = await tick();
    expect(r.hintedPages).toBe(1);
    expect(r.outcome).toBe("built");
    const rows = await sqlSystem(
      async (tx) =>
        (await tx`SELECT last_source FROM plugin_data_stale_pages WHERE page_id = ${homeId}::uuid`) as {
          last_source: string;
        }[],
    );
    expect(rows[0]?.last_source).toBe("visitor");
  });

  it("a Stage built before a plugin-data build and published after it gets the data re-baked", async () => {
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

  it("re-baking data the HTML already carries publishes nothing", async () => {
    await approve("seventh entry");
    // A human publishes after the approval: the Stage baked it already.
    await stageAndPublish();
    expect(await pendingMarks()).toBe(1);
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

  it("#1845 review — a plugin that runs without part of its release keeps baking its data", async () => {
    await approve("eleventh entry");
    // Its release declares a field #1843 removed: its render points run,
    // Publish live waits for its new version; its approved data goes live.
    noteRunsWithout(PLUGIN, ["auditFindingsOperation"]);
    try {
      const baked = await tick();
      expect(baked.outcome).toBe("built");
      expect(await pendingMarks()).toBe(0);
    } finally {
      noteRunsWithout(PLUGIN, []);
    }
  });

  it("a region another plugin version rendered is left for the next Publish live", async () => {
    await approve("tenth entry");
    // Rewrite the live page as if version 0.0.9 had rendered its region.
    const current = join(productionDir(), "current");
    const path = await homeOutputPath(current);
    const liveRow = (
      await sqlSystem(
        async (tx) =>
          (await tx`
            SELECT build_id FROM deploy_runs r JOIN deploy_targets t ON t.id = r.target_id
            WHERE t.env = 'production' AND r.status = 'succeeded'
            ORDER BY r.finished_at DESC LIMIT 1
          `) as { build_id: string }[],
      )
    )[0] as { build_id: string };
    const archived = join(productionDir(), "builds", liveRow.build_id, path);
    const html = await readFile(archived, "utf8");
    const old = html.replace(
      `<!--caelo-bake:${PLUGIN}:${homeId}:0.1.0-->`,
      `<!--caelo-bake:${PLUGIN}:${homeId}:0.0.9-->`,
    );
    expect(old).not.toBe(html);
    await writeFile(archived, old, "utf8");
    const r = await tick();
    expect(r.outcome).toBe("unchanged");
    expect(r.message).toContain(`${PLUGIN}@0.0.9`);
    const after = await readFile(archived, "utf8");
    expect(after).not.toContain("tenth entry");
    // Back to the running version's region; the next tick bakes the entry.
    await writeFile(archived, html, "utf8");
    await approve("tenth entry, again");
    expect((await tick()).outcome).toBe("built");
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
        VALUES (${g?.id ?? ""}::uuid, ${homeId}::uuid, now() - interval '1 day', now() - interval '1 day', 'operation')`;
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
    // … so the next tick re-bakes on top of it instead of blocking.
    const r = await tick();
    expect(r.outcome).toBe("built");
    const home = (await filesUnder(join(productionDir(), "current"))).get(
      await homeOutputPath(join(productionDir(), "current")),
    );
    expect(home?.toString("utf8")).toContain("eleventh entry");
  });

  it("#1220 a tick skips while another run releases the live site, and bakes on the next one", async () => {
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

  it("#1220 a run starts only while the live build is still the one baked from, checked with the lease held", async () => {
    const SYS = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "t1220" };
    const [prod] = await sqlSystem(
      async (tx) =>
        (await tx`SELECT id::text AS id FROM deploy_targets WHERE env = 'production' LIMIT 1`) as {
          id: string;
        }[],
    );
    const before = await pluginDataRuns();
    // A Publish live or rollback committed since the bake read `published.id`.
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

  it("#1220 a tick does not mark its bakes done once a release replaced what it published", async () => {
    const SYS = { actorId: SYSTEM_ACTOR_ID, actorKind: "system" as const, requestId: "t1220" };
    await approve("thirteenth entry");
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
    const LIVE_ORIGIN = "https://example.com";
    const liveHome = async (): Promise<string> => {
      const dir = join(productionDir(), "current");
      return readFile(join(dir, await homeOutputPath(dir)), "utf8");
    };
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
    const setStoredBaseUrl = (url: string) =>
      sqlSystem((tx) => tx`UPDATE site_defaults SET site_base_url = ${url} WHERE id = 1`);
    const renderErrors = () =>
      sqlSystem(
        async (tx) =>
          (await tx`SELECT message FROM plugin_errors
                    WHERE plugin_slug = ${PLUGIN} AND phase = 'render'`) as { message: string }[],
      );
    const lastMessage = async (): Promise<string> => {
      const rows = await sqlSystem(
        async (tx) =>
          (await tx`SELECT last_message FROM plugin_data_build_state WHERE id = 1`) as {
            last_message: string | null;
          }[],
      );
      return rows[0]?.last_message ?? "";
    };

    it("links with the published origin after the stored base URL changed", async () => {
      const aboutId = await pageIdOf(ABOUT_SLUG);
      linkedPages = [aboutId];
      await stageAndPublish();
      await approve("linked entry");
      expect((await tick()).outcome).toBe("built");
      expect(await liveHome()).toContain(`href="${LIVE_ORIGIN}/${ABOUT_SLUG}/"`);

      // A saved setting is draft state until a Publish live (#1158).
      await setStoredBaseUrl("https://not-published.example");
      try {
        await approve("entry after the setting changed");
        expect((await tick()).outcome).toBe("built");
        const html = await liveHome();
        expect(html).toContain("entry after the setting changed");
        expect(html).toContain(`href="${LIVE_ORIGIN}/${ABOUT_SLUG}/"`);
        expect(html).not.toContain("not-published.example");
      } finally {
        await setStoredBaseUrl(LIVE_ORIGIN);
      }
    });

    it("links the published path of a page moved and staged but not published", async () => {
      await ok("pages.update", { pageId: await pageIdOf(ABOUT_SLUG), slug: MOVED_SLUG });
      const staged = await ok<{ runId: string }>("deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      });
      await markAudited(staged.runId);
      await approve("entry after the move was staged");
      expect((await tick()).outcome).toBe("built");
      const html = await liveHome();
      expect(html).toContain("entry after the move was staged");
      expect(html).toContain(`href="${LIVE_ORIGIN}/${ABOUT_SLUG}/"`);
      expect(html).not.toContain(MOVED_SLUG);
    });

    it("keeps the region and the mark while a link names a page the live build lacks", async () => {
      const { templateId } = (
        await sqlSystem(
          async (tx) =>
            (await tx`SELECT id::text AS "templateId" FROM templates WHERE slug = ${TPL_SLUG}`) as {
              templateId: string;
            }[],
        )
      )[0] as { templateId: string };
      const late = await ok<{ pageId: string }>("pages.create", {
        slug: LATE_SLUG,
        title: "Late",
        templateId,
      });
      await ok("pages.update", { pageId: late.pageId, status: "published" });
      await ok("pages_seo.autofill", { pageId: late.pageId, metaDescription: "Late." });
      linkedPages = [...linkedPages, late.pageId];

      const before = await liveHome();
      const runsBefore = (await pluginDataRuns()).length;
      await approve("entry linking an unpublished page");
      const markedAt = async () =>
        (
          await sqlSystem(
            async (tx) =>
              (await tx`SELECT last_marked_at::text AS at FROM plugin_data_stale_pages
                        WHERE page_id = ${homeId}::uuid`) as { at: string }[],
          )
        )[0]?.at;
      const queuedAt = await markedAt();
      const kept = await tick();
      expect(kept.outcome).toBe("unchanged");
      expect(kept.message).toContain(late.pageId);
      expect(await lastMessage()).toContain(late.pageId);
      expect(await liveHome()).toBe(before);
      expect((await pluginDataRuns()).length).toBe(runsBefore);
      expect(await pendingMarks()).toBe(1);
      // Back of the queue: the batch takes the oldest marks, so a held-back
      // mark must not keep newer ones out of it.
      expect(await markedAt()).not.toBe(queuedAt);

      // A plain refusal is no plugin failure: nothing lands in plugin health.
      expect(await renderErrors()).toEqual([]);

      // A plugin that catches the error and renders on is no way around it.
      onLinkError = "render-on";
      const swallowed = await tick();
      expect(swallowed.outcome).toBe("unchanged");
      expect(await liveHome()).toBe(before);
      expect(await pendingMarks()).toBe(1);

      // Another error after the refusal is the plugin's own failure: plugin
      // health shows it, and the tick still finishes for everyone else.
      onLinkError = "fail-otherwise";
      const failing = await tick();
      expect(failing.outcome).toBe("unchanged");
      expect(await liveHome()).toBe(before);
      expect(await pendingMarks()).toBe(1);
      const errors = await renderErrors();
      expect(errors.length).toBe(1);
      expect(errors[0]?.message).toContain("t1495 unrelated render failure");
      onLinkError = "throw";

      // A Publish live ships the page; the next tick clears the mark.
      await stageAndPublish();
      await tick();
      expect(await pendingMarks()).toBe(0);
      const html = await liveHome();
      expect(html).toContain("entry linking an unpublished page");
      expect(html).toContain(`href="${LIVE_ORIGIN}/${MOVED_SLUG}/"`);
      expect(html).toContain(`href="${LIVE_ORIGIN}/${LATE_SLUG}/"`);
      linkedPages = [];
    });

    it("a held-back mark does not keep newer marks out of a full batch", async () => {
      const { templateId } = (
        await sqlSystem(
          async (tx) =>
            (await tx`SELECT id::text AS "templateId" FROM templates WHERE slug = ${TPL_SLUG}`) as {
              templateId: string;
            }[],
        )
      )[0] as { templateId: string };
      const page = await ok<{ pageId: string }>("pages.create", {
        slug: ROTATE_SLUG,
        title: "Rotate",
        templateId,
      });
      const widget = await ok<{ moduleId: string }>("modules.create", {
        slug: MOD_ROTATE,
        displayName: "Guestbook two",
        html: `<section><div data-caelo-plugin="${PLUGIN}" data-page-id="${page.pageId}"></div></section>`,
        fields: [],
      });
      await ok("pages.set_modules", {
        pageId: page.pageId,
        blocks: [{ blockName: "content", moduleIds: [widget.moduleId] }],
      });
      await ok("pages.update", { pageId: page.pageId, status: "published" });
      await ok("pages_seo.autofill", { pageId: page.pageId, metaDescription: "Rotate." });
      await stageAndPublish();
      expect((await tick()).outcome).not.toBe("failed");

      const target = await ok<{ pageId: string }>("pages.create", {
        slug: ROTATE_TARGET_SLUG,
        title: "Not live",
        templateId,
      });
      await ok("pages.update", { pageId: target.pageId, status: "published" });
      await ok("pages_seo.autofill", { pageId: target.pageId, metaDescription: "Not live." });
      linkedPages = [target.pageId];
      linkingPage = homeId;

      // The batch holds one mark, and the oldest is the one that cannot bake.
      await approve("held back in a full batch");
      await approve("waiting behind it", page.pageId);
      expect((await tick(1)).outcome).toBe("unchanged");
      expect(await pendingMarks()).toBe(2);
      expect((await tick(1)).outcome).toBe("built");
      expect(await pendingMarks()).toBe(1);
      const dir = join(productionDir(), "current");
      const manifest = JSON.parse(await readFile(join(dir, "routing-manifest.json"), "utf8")) as {
        pages: { pageId?: string; outputPath: string }[];
      };
      const path = manifest.pages.find((p) => p.pageId === page.pageId)?.outputPath ?? "";
      expect(await readFile(join(dir, path), "utf8")).toContain("waiting behind it");
      linkedPages = [];
      linkingPage = null;
    });
  });
});
