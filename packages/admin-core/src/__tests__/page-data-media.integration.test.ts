// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — a site image inside a page-data region keeps its
 * published URL when the plugin-data build renders the region again.
 *
 * A region's template freezes the module's own values (a text field that
 * holds a library image's URL here). The build's media pass turns every
 * `/_caelo/media/…` URL of a page into its published `/_assets/…` file,
 * the region's bytes included; the plugin-data build renders the region
 * from its stored template and publishes no file of its own. So the stored
 * template must carry the published URL, and the build must publish the
 * image even when no row showed it yet: otherwise the first tick after
 * Publish live puts the editor-only URL into the live page.
 *
 * End to end on the self-hosted publisher: real generator, real Postgres,
 * real plugin host, a format-2 fixture plugin.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  bootstrap,
  resetPluginHost,
  resetPluginHostSync,
  syncPluginHost,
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
import { digestBytes } from "@caelo-cms/static-generator";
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
  requestId: "t1893-page-data-media",
};
const PLUGIN = "t1893m-comments";
const SCHEMA = "plugin_t1893m_comments";
const SOURCE = "t1893m_approved";
const TPL_SLUG = "t1893m-tpl";
const MOD_SLUG = "t1893m-comments-mod";
// The build refuses a site without a page at the root.
const HOME_SLUG = "home";
const QUIET_SLUG = "t1893m-quiet";
const SHA = `18930000${"e".repeat(56)}`;
const FILE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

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

const comments = definePlugin({
  slug: PLUGIN,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  requestedCapabilities: ["list_sources"],
  operations: {},
  tables: TABLES,
  listSources: [
    declaredListSource.parse({
      name: SOURCE,
      label: "Approved comments",
      description: "The approved comments of this page, newest first.",
      from: {
        table: "comments",
        key: { page: "page_id" },
        where: { status: "approved" },
        order: [{ column: "created_at", dir: "desc" }],
        max: 10,
      },
      fields: { author: { column: "author", type: "text", label: "Author" } },
    }) as PluginDeclaredSource,
  ],
});

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot: string;
let homeId = "";
let quietId = "";
let pluginId = "";
let badgeSlug = "";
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

async function addComment(pageId: string, author: string, at: string): Promise<void> {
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
    const slugs = [HOME_SLUG, QUIET_SLUG];
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`DELETE FROM change_consumers WHERE name = 'page-data'`;
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM plugin_data_stale_pages`;
    await tx`UPDATE plugin_data_build_state SET last_tick_at = NULL, last_outcome = NULL, last_message = NULL WHERE id = 1`;
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug IN ${tx(slugs)})`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug IN ${tx(slugs)})`;
    await tx`DELETE FROM pages WHERE slug IN ${tx(slugs)}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug = ${MOD_SLUG})`;
    await tx`DELETE FROM modules WHERE slug = ${MOD_SLUG}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
    await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
    await tx`DELETE FROM media_assets WHERE sha256 = ${SHA}`;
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

/** Stage, pass its audit, Publish live. */
async function stageAndPublish(): Promise<void> {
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
  await ok("deploy.promote", {
    fromTarget: "staging",
    toTarget: "production",
    repoRoot: testRoot,
  });
}

const liveDir = () => join(testRoot, "output", "production", "current");

async function livePage(pageId: string): Promise<string> {
  const manifest = JSON.parse(await readFile(join(liveDir(), "routing-manifest.json"), "utf8")) as {
    pages: { pageId?: string; outputPath: string }[];
  };
  const page = manifest.pages.find((p) => p.pageId === pageId);
  if (!page) throw new Error(`page ${pageId} is not in the live routing manifest`);
  return readFile(join(liveDir(), page.outputPath), "utf8");
}

/** The image `src`s of a page's one region. */
function regionImageSources(html: string): string[] {
  const region = findSourceRegions(html)[0];
  if (!region) throw new Error("the page carries no region");
  return [...region.inner.matchAll(/<img[^>]*\ssrc="([^"]*)"/g)].map((m) => m[1] as string);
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
  testRoot = await mkdtemp(join(tmpdir(), "caelo-t1893m-"));
  prevSkipServeCheck = process.env.CAELO_SKIP_STAGING_SERVE_CHECK;
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  prevOutputRoot = process.env.CAELO_OUTPUT_ROOT;
  process.env.CAELO_OUTPUT_ROOT = testRoot;

  const report = await bootstrap({
    infra: { adapter, stagingAdapter: STAGING_ADAPTER, registry },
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

  // A library image whose stored file sits where the build's media pass reads it.
  const digest = await digestBytes(FILE_BYTES);
  const up = await ok<{ slug: string }>("media.upload", {
    sha256: SHA,
    originalName: "badge.png",
    name: "t1893m badge",
    mime: "image/png",
    sizeBytes: FILE_BYTES.byteLength,
    width: 64,
    height: 64,
    alt: "Badge",
    storageKey: `${SHA}/orig.png`,
    variants: [
      {
        variant: "orig",
        format: "png",
        width: 64,
        height: 64,
        sizeBytes: FILE_BYTES.byteLength,
        storageKey: `${SHA}/orig.png`,
        digest,
      },
    ],
  });
  badgeSlug = up.slug;
  const mediaRoot = resolve(testRoot, process.env.MEDIA_ROOT_DIR ?? "data/media");
  await mkdir(join(mediaRoot, SHA), { recursive: true });
  await writeFile(join(mediaRoot, SHA, "orig.png"), FILE_BYTES);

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
  const mod = await ok<{ moduleId: string }>("modules.create", {
    slug: MOD_SLUG,
    displayName: "Comments",
    html: `<section><h2>Comments</h2><ul>{{#${SOURCE}}}<li><img src="/_caelo/media/${badgeSlug}" alt="">{{author}}</li>{{/${SOURCE}}}</ul></section>`,
    fields: [],
  });
  // A write stores the image as a reference (`caelo:media/<id>`), which no
  // region holds: such a section renders in place. Module HTML from before
  // #724 keeps its literal URL (link-canonicalise.ts, grandfathering) and
  // reaches the region's template as written.
  await sqlSystem(
    (tx) => tx`
      UPDATE modules SET html = regexp_replace(html, 'caelo:media/[0-9a-f-]+', ${`/_caelo/media/${badgeSlug}`})
      WHERE id = ${mod.moduleId}::uuid`,
  );
  for (const [slug, title] of [
    [HOME_SLUG, "Post"],
    [QUIET_SLUG, "Quiet post"],
  ] as const) {
    const page = await ok<{ pageId: string }>("pages.create", { slug, title, templateId });
    await ok("pages.set_modules", {
      pageId: page.pageId,
      blocks: [{ blockName: "content", moduleIds: [mod.moduleId] }],
    });
    await ok("pages.update", { pageId: page.pageId, status: "published" });
    await ok("pages_seo.autofill", { pageId: page.pageId, metaDescription: `${title}.` });
    if (slug === HOME_SLUG) homeId = page.pageId;
    else quietId = page.pageId;
  }
  await addComment(homeId, "Ann", "2026-01-01T10:00:00Z");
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

describe("epic #1893 — site images inside page-data regions", () => {
  let published = "";

  it("Publish live ships the region's image at its published URL", async () => {
    await stageAndPublish();
    const srcs = regionImageSources(await livePage(homeId));
    expect(srcs).toHaveLength(1);
    published = srcs[0] as string;
    expect(published).toStartWith("/_assets/");
    // The region's template was stored with the published URL, not the
    // editor's: the re-render reads it.
    const stored = (await sqlSystem((tx) => tx`SELECT template FROM deploy_source_templates`)) as {
      template: string;
    }[];
    expect(stored.length).toBeGreaterThan(0);
    for (const t of stored) {
      expect(t.template).not.toContain("/_caelo/media/");
      expect(t.template).toContain(published);
    }
  });

  it("the plugin-data build renders the region again with the published URL", async () => {
    const before = await livePage(homeId);
    await addComment(homeId, "Ben", "2026-01-02T10:00:00Z");
    const r = await tick();
    expect(r.outcome).toBe("built");
    const after = await livePage(homeId);
    expect(after).not.toContain("/_caelo/media/");
    expect(regionImageSources(after)).toEqual([published, published]);
    // The image tag is the build's, byte for byte: one rule for both paths.
    const tag = (html: string) => /<img[^>]*>/.exec(findSourceRegions(html)[0]?.inner ?? "")?.[0];
    expect(tag(after)).toBe(tag(before));
  });

  it("an image no row showed at Publish live is published with the build", async () => {
    await addComment(quietId, "Cy", "2026-01-03T10:00:00Z");
    const r = await tick();
    expect(r.outcome).toBe("built");
    const html = await livePage(quietId);
    expect(html).not.toContain("/_caelo/media/");
    const srcs = regionImageSources(html);
    expect(srcs).toEqual([published]);
    const file = await stat(join(liveDir(), published));
    expect(file.isFile()).toBe(true);
  });
});
