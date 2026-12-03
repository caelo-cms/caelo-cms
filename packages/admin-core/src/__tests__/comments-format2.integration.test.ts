// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 parts B+C — the shipped comments plugin in manifest format 2,
 * through the real loader, the real gateway paths, the real collect, a
 * real Stage and the plugin-data tick, on real Postgres:
 *
 * - the legacy step takes over a format-1 install: the comments waiting in
 *   the old public inbox (live and staging) move into the admin with their
 *   time and their database's environment, and the approved
 *   comments core kept (`plugin_legacy_rows`, from `comment_archive`)
 *   arrive with their dates and their import;
 * - a visitor's comment on the live and on the staging site lands outside
 *   with page, name and text only, the gateway can neither read it back nor
 *   set a status, and the admin collects it into the moderation queue with
 *   its environment (staging = test data);
 * - moderation writes the status; the copied module template shows the
 *   page's approved live comments after a Stage + Publish live, and an
 *   approval or a removal reaches the live page with the next plugin-data
 *   tick; a staging comment never shows, even approved;
 * - an import of kind `comments` lands in the same table, stamped, hidden
 *   until the Stage that releases it.
 *
 * The test page is the site root (slug `home`): the build refuses a site
 * without one.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import commentsPlugin from "@caelo-cms/plugin-comments";
import {
  bootstrap,
  loadedPlugins,
  makePluginContext,
  refusePublicCall,
  resetPluginHost,
  resetPluginHostSync,
  runDeclaredPublicOperation,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import { type PluginContextTier1, publicOperationOf } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, findSourceRegions } from "@caelo-cms/shared";
import { SQL } from "bun";
import type { ToolContext } from "../ai/tools/dispatch.js";
import { insertModuleTemplateTool } from "../ai/tools/insert-module-template.js";
import { type PluginOperationRunner, pluginImportKind } from "../data-imports/kinds.js";
import { type DataImportDeps, runDataImport } from "../data-imports/run.js";
import { setDeployBridge } from "../ops/deploy.js";
import { runPluginDataBuildIfDue } from "../plugin-data/worker.js";
import { releaseProjectionForTests, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

setDefaultTimeout(120_000);

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_ADMIN_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
const PUBLIC_ROLE_URL = process.env.PUBLIC_DATABASE_URL;
const STAGING_ROLE_URL = process.env.PUBLIC_STAGING_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !STAGING_ADMIN_URL || !PUBLIC_ROLE_URL || !STAGING_ROLE_URL)
  throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1893-comments",
};
const SCHEMA = "plugin_comments";
const TPL_SLUG = "t1893-comments-tpl";
// The build refuses a site without a page at the root.
const PAGE_SLUG = "home";
/** The approved comments core kept in `comment_archive` (one from an import). */
const LEGACY_APPROVED = "1893c0aa-0000-4000-8000-000000000001";
const LEGACY_IMPORTED = "1893c0aa-0000-4000-8000-000000000002";
const LEGACY_IMPORT_ID = "1893c0aa-0000-4000-8000-0000000000ff";

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
let liveGateway: DatabaseAdapter;
let stagingGateway: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot = "";
let pageId = "";
let pluginId = "";
let moduleId = "";
let prevSkipServeCheck: string | undefined;
let prevOutputRoot: string | undefined;
let restoreSiteBaseUrl: (() => Promise<void>) | null = null;
let restoreSiteLanguage: (() => Promise<void>) | null = null;

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>, asPlugin = true): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (asPlugin && pluginId) await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}
const admin = <T>(fn: (tx: SQL) => Promise<T>) => onDb(ADMIN_URL as string, fn);

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** An operation of the plugin, as the Owner's panel calls it (it collects first). */
async function panel<T>(operationName: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "owner-panel", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "comments",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/**
 * A visitor's `submit` as the gateway of `env` runs it: the declared
 * contract, then the declared insert through the plugin's handle on that
 * gateway's own login (the HTTP layer is visitor-paths.integration.test.ts).
 */
async function visitorSubmit(
  env: "live" | "staging",
  body: Record<string, unknown>,
): Promise<unknown> {
  const plugin = loadedPlugins.bySlug("comments");
  const op = publicOperationOf(commentsPlugin.publicOperations, "submit");
  if (!plugin || !op) throw new Error("comments is not loaded");
  const checked = refusePublicCall(op, { enforced: false, proofVerified: false }, body);
  if (!checked.ok) throw new Error(`${checked.error.kind}: ${checked.error.message}`);
  const ctx = (await makePluginContext({
    plugin,
    infra: { adapter: env === "live" ? liveGateway : stagingGateway, registry },
    invocation: { origin: "visitor", actorId: "visitor" },
    publicOperation: op,
  })) as PluginContextTier1;
  return runDeclaredPublicOperation(
    op,
    ctx,
    checked.args,
    pluginId,
    undefined,
    commentsPlugin.tables,
  );
}

interface AdminComment {
  id: string;
  author_name: string;
  content: string;
  status: string | null;
  environment: string;
  submitted_at: Date;
  created_at: Date;
  parent_id: string | null;
  caelo_import_id: string | null;
}

async function adminComments(): Promise<AdminComment[]> {
  return admin(
    (tx) => tx`SELECT id::text AS id, author_name, content, status, environment, submitted_at,
                      created_at, parent_id::text AS parent_id, caelo_import_id::text AS caelo_import_id
               FROM plugin_comments.comments ORDER BY author_name`,
  );
}

async function outsideCount(url: string): Promise<number> {
  const rows = await onDb(url, (tx) => tx`SELECT count(*)::int AS n FROM plugin_comments.comments`);
  return (rows as { n: number }[])[0]?.n ?? -1;
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  for (const url of [PUBLIC_ADMIN_URL, STAGING_ADMIN_URL] as string[]) {
    await onDb(url, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`), false);
  }
  await onDb(
    ADMIN_URL as string,
    async (tx) => {
      await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await tx`DELETE FROM plugin_legacy_rows WHERE plugin_slug = 'comments'`;
      await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
      await tx`DELETE FROM change_consumers WHERE name = 'page-data'`;
      await tx`DELETE FROM quality_audit_runs`;
      await tx`DELETE FROM plugin_data_stale_pages`;
      await tx`UPDATE plugin_data_build_state SET visitor_event_watermark = 0, last_tick_at = NULL, last_outcome = NULL, last_message = NULL WHERE id = 1`;
      await tx`DELETE FROM projection_release_pointers`;
      await tx`DELETE FROM data_imports WHERE owner = 'comments'`;
      await tx`DELETE FROM deploy_runs`;
      await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug = ${PAGE_SLUG})`;
      await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug = ${PAGE_SLUG})`;
      await tx`DELETE FROM pages WHERE slug = ${PAGE_SLUG}`;
      await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE 'comments-comment-section%')`;
      await tx`DELETE FROM modules WHERE slug LIKE 'comments-comment-section%'`;
      await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
      await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
      await tx`DELETE FROM plugin_runtime WHERE plugin_slug = 'comments'`;
      await tx`DELETE FROM plugin_errors WHERE plugin_slug = 'comments'`;
      await tx`DELETE FROM audit_events WHERE actor_id IN (
        SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'comments'))`;
      await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'comments')`;
      await tx`DELETE FROM plugin_schema_migrations WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'comments')`;
      await tx`DELETE FROM plugins WHERE slug = 'comments'`;
    },
    false,
  );
}

/**
 * What a comments 1.x install left: the moderation inbox in both public
 * databases (comments waiting, with the team columns format 1 had), the
 * orphan `comment_meta`, and the approved comments core copied into
 * `plugin_legacy_rows` from `comment_archive`.
 */
async function seedFormatOne(): Promise<void> {
  for (const [url, rows] of [
    [
      PUBLIC_ADMIN_URL,
      [
        ["Olga", "Waiting since 1.x"],
        ["Otto", "Also waiting"],
      ],
    ],
    [STAGING_ADMIN_URL, [["Stan", "A staging test from 1.x"]]],
  ] as const) {
    await onDb(
      url,
      async (tx) => {
        await tx.unsafe(`CREATE SCHEMA "${SCHEMA}"`);
        // As format 1 created it: no created_at; its `timestamp` was NOT NULL DEFAULT now().
        await tx.unsafe(`
          CREATE TABLE "${SCHEMA}".comments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            page_id text, parent_id text, author_name text, content text,
            status text CHECK (status IN ('pending', 'approved', 'rejected', 'spam')),
            submitted_at timestamptz NOT NULL DEFAULT now());
          CREATE TABLE "${SCHEMA}".comment_meta (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            page_id text, count_approved integer, last_approved_at timestamptz);`);
        for (const [author, content] of rows)
          await tx`INSERT INTO ${tx(SCHEMA)}.comments (page_id, parent_id, author_name, content, status, submitted_at)
                   VALUES (${pageId}, '', ${author}, ${content}, 'pending', '2025-01-02T03:04:05Z')`;
      },
      false,
    );
  }
  await onDb(
    ADMIN_URL as string,
    async (tx) => {
      const legacy = (id: string, values: Record<string, unknown>) =>
        tx`INSERT INTO plugin_legacy_rows (id, plugin_slug, table_name, row_values)
           VALUES (${id}::uuid, 'comments', 'comments', (${JSON.stringify(values)}::text)::jsonb)`;
      await legacy(LEGACY_APPROVED, {
        page_id: pageId,
        author_name: "Ada",
        content: "Approved in 1.x",
        status: "approved",
        submitted_at: "2025-03-01T10:00:00Z",
        parent_id: null,
        created_at: "2025-03-02T10:00:00Z",
      });
      await legacy(LEGACY_IMPORTED, {
        page_id: pageId,
        author_name: "Imre",
        content: "Imported in 1.x",
        status: "approved",
        submitted_at: "2019-05-04T10:00:00Z",
        parent_id: LEGACY_APPROVED,
        created_at: "2019-05-04T10:00:00Z",
        caelo_import_id: LEGACY_IMPORT_ID,
      });
    },
    false,
  );
}

/** Stage, pass its audit, Publish live. */
async function stageAndPublish(): Promise<{ stagedId: string }> {
  const staged = await ok<{ runId: string }>("deploy.trigger", {
    targetName: "staging",
    repoRoot: testRoot,
  });
  await admin(
    (tx) => tx`
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, finished_at)
      VALUES (${staged.runId}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'passed',
              '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())`,
  );
  const promoted = await execute(registry, adapter, HUMAN, "deploy.promote", {
    fromTarget: "staging",
    toTarget: "production",
    repoRoot: testRoot,
  });
  if (!promoted.ok) {
    // Name what the Stage could not render, not only that Publish live refused.
    const report = await admin(
      (tx) => tx`SELECT render_report FROM deploy_runs WHERE id = ${staged.runId}::uuid`,
    );
    throw new Error(
      `deploy.promote failed: ${JSON.stringify(promoted.error)}; render report: ${JSON.stringify(report)}`,
    );
  }
  return { stagedId: staged.runId };
}

async function livePage(): Promise<string> {
  const dir = join(testRoot, "output", "production", "current");
  const manifest = JSON.parse(await readFile(join(dir, "routing-manifest.json"), "utf8")) as {
    pages: { pageId?: string; outputPath: string }[];
  };
  const page = manifest.pages.find((p) => p.pageId === pageId);
  if (!page) throw new Error("the home page is not in the live routing manifest");
  return readFile(join(dir, page.outputPath), "utf8");
}

/** The authors the live page's comments region shows, top to bottom. */
async function liveAuthors(): Promise<string[]> {
  const region = findSourceRegions(await livePage()).find((r) => r.source === "approved_comments");
  if (!region) throw new Error("no approved_comments region on the live page");
  return [...region.inner.matchAll(/<span class="comment-author">([^<]*)<\/span>/g)].map(
    (m) => m[1] as string,
  );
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
  staging = stagingPublicAdapter(STAGING_ADMIN_URL as string);
  liveGateway = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: PUBLIC_ROLE_URL as string,
    expectedRoles: { admin: null, public: ["public_role"] },
  });
  stagingGateway = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: STAGING_ROLE_URL as string,
    publicDatabase: "cms_public_staging",
    expectedRoles: { admin: null, public: ["public_staging_role"] },
  });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  testRoot = await mkdtemp(join(tmpdir(), "caelo-t1893-comments-"));
  prevSkipServeCheck = process.env.CAELO_SKIP_STAGING_SERVE_CHECK;
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  prevOutputRoot = process.env.CAELO_OUTPUT_ROOT;
  process.env.CAELO_OUTPUT_ROOT = testRoot;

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
  pageId = (
    await ok<{ pageId: string }>("pages.create", { slug: PAGE_SLUG, title: "Post", templateId })
  ).pageId;
  await ok("pages.update", { pageId, status: "published" });
  await ok("pages_seo.autofill", { pageId, metaDescription: "A post with comments." });

  await seedFormatOne();
  const report = await bootstrap({
    infra: { adapter, stagingAdapter: staging, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: commentsPlugin }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
  pluginId = loadedPlugins.bySlug("comments")?.pluginId ?? "";
  expect(pluginId).not.toBe("");
  await releaseProjectionForTests(adapter, staging);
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
  await staging.close();
  await liveGateway.close();
  await stagingGateway.close();
});

describe("comments 2.0 takes over a 1.x install (epic #1893 legacy step)", () => {
  it("drains the approved comments core kept, with their dates, parent and import", async () => {
    const left = await admin(
      (tx) => tx`SELECT count(*)::int AS n FROM plugin_legacy_rows WHERE plugin_slug = 'comments'`,
    );
    expect((left as { n: number }[])[0]?.n).toBe(0);
    const rows = await adminComments();
    const ada = rows.find((r) => r.id === LEGACY_APPROVED);
    expect(ada).toMatchObject({ author_name: "Ada", status: "approved", environment: "live" });
    expect(ada?.submitted_at.toISOString()).toBe("2025-03-01T10:00:00.000Z");
    expect(ada?.created_at.toISOString()).toBe("2025-03-02T10:00:00.000Z");
    const imre = rows.find((r) => r.id === LEGACY_IMPORTED);
    expect(imre).toMatchObject({
      status: "approved",
      parent_id: LEGACY_APPROVED,
      caelo_import_id: LEGACY_IMPORT_ID,
    });
  });

  it("moves the comments that waited in the old inbox, live and staging, as waiting, with their time", async () => {
    const { comments } = await panel<{ comments: { author_name: string; environment: string }[] }>(
      "list_pending",
      {},
    );
    expect(
      comments.map((c) => [c.author_name, c.environment]).sort((a, b) => a[0].localeCompare(b[0])),
    ).toEqual([
      ["Olga", "live"],
      ["Otto", "live"],
      ["Stan", "staging"],
    ]);
    const olga = (await adminComments()).find((r) => r.author_name === "Olga");
    // The legacy step copies them before the outside DDL drops the team's
    // columns: the time format 1 wrote them, a waiting status (empty in
    // format 2) and no parent (format 1's empty one).
    expect(olga).toMatchObject({ content: "Waiting since 1.x", status: null, parent_id: null });
    expect(olga?.submitted_at.toISOString()).toBe("2025-01-02T03:04:05.000Z");
    expect(olga?.created_at.toISOString()).toBe("2025-01-02T03:04:05.000Z");
    expect(await outsideCount(PUBLIC_ADMIN_URL as string)).toBe(0);
    expect(await outsideCount(STAGING_ADMIN_URL as string)).toBe(0);
    // The old outside table keeps only what visitors write.
    const cols = await onDb(
      PUBLIC_ADMIN_URL as string,
      (tx) => tx`SELECT column_name FROM information_schema.columns
                 WHERE table_schema = ${SCHEMA} AND table_name = 'comments' ORDER BY column_name`,
    );
    const names = (cols as { column_name: string }[]).map((c) => c.column_name);
    expect(names).toEqual(expect.arrayContaining(["author_name", "content", "page_id"]));
    for (const gone of ["status", "submitted_at", "parent_id"]) expect(names).not.toContain(gone);
  });
});

describe("a visitor's comment, live and staging (epic #1893)", () => {
  it("lands outside with page, name and text, and the admin collects it with its environment", async () => {
    for (const env of ["live", "staging"] as const) {
      const r = await visitorSubmit(env, {
        pageId,
        authorName: `Vera ${env}`,
        content: `Written on ${env}`,
      });
      expect(r).toMatchObject({ status: "pending" });
    }
    expect(await outsideCount(PUBLIC_ADMIN_URL as string)).toBe(1);
    expect(await outsideCount(STAGING_ADMIN_URL as string)).toBe(1);
    const live = await panel<{ comments: { author_name: string }[] }>("list_pending", {
      environment: "live",
    });
    expect(live.comments.map((c) => c.author_name)).toContain("Vera live");
    expect(live.comments.map((c) => c.author_name)).not.toContain("Vera staging");
    const test = await panel<{ comments: { author_name: string; environment: string }[] }>(
      "list_pending",
      { environment: "staging" },
    );
    expect(test.comments.map((c) => c.author_name).sort()).toEqual(["Stan", "Vera staging"]);
    expect(test.comments.every((c) => c.environment === "staging")).toBe(true);
    expect(await outsideCount(PUBLIC_ADMIN_URL as string)).toBe(0);
  });

  it("the gateway's login cannot read a comment back or set its status", async () => {
    for (const url of [PUBLIC_ROLE_URL, STAGING_ROLE_URL] as string[]) {
      const conn = new SQL(url);
      try {
        for (const stmt of [
          "SELECT content FROM plugin_comments.comments",
          `INSERT INTO plugin_comments.comments (page_id, author_name, content, status) VALUES ('${pageId}', 'x', 'y', 'approved')`,
          "UPDATE plugin_comments.comments SET content = 'x'",
          "DELETE FROM plugin_comments.comments",
        ]) {
          await expect(
            conn.begin(async (tx) => {
              await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
              await tx.unsafe(stmt);
            }),
          ).rejects.toThrow(/permission denied|does not exist/);
        }
      } finally {
        await conn.end();
      }
    }
  });

  it("refuses a status or a parent in the visitor's call", async () => {
    for (const extra of [{ status: "approved" }, { parentId: LEGACY_APPROVED }]) {
      await expect(
        visitorSubmit("live", { pageId, authorName: "Eve", content: "x", ...extra }),
      ).rejects.toThrow(/InvalidInput/);
    }
  });
});

describe("moderation, page data and the module template (epic #1893)", () => {
  const idOf = async (author: string) => {
    const row = (await adminComments()).find((r) => r.author_name === author);
    if (!row) throw new Error(`no comment by ${author}`);
    return row.id;
  };

  it("writes the team's decisions on the collected rows", async () => {
    await panel("moderate", { commentId: await idOf("Olga"), decision: "approved" });
    const bulk = await panel<{ updated: number; failed: unknown[] }>("bulk_moderate", {
      commentIds: [await idOf("Otto"), await idOf("Vera staging"), crypto.randomUUID()],
      decision: "approved",
    });
    expect(bulk.updated).toBe(2);
    expect(bulk.failed).toHaveLength(1);
    const rows = await adminComments();
    expect(rows.find((r) => r.author_name === "Olga")?.status).toBe("approved");
    expect(rows.find((r) => r.author_name === "Vera live")?.status).toBeNull();
  });

  it("copies the template onto the home page and shows its approved live comments after Publish live", async () => {
    const r = await insertModuleTemplateTool.handler(
      HUMAN,
      {
        plugin: "comments",
        template: "comment-section",
        displayName: "Comments",
        target: "page",
        targetRef: pageId,
        blockName: "content",
        position: "bottom",
        values: { heading: "Kommentare" },
      },
      { registry, adapter } as unknown as ToolContext,
    );
    expect(r.ok).toBe(true);
    moduleId = (r.value as { moduleId: string }).moduleId;
    // FIXME(epic #1893): core renders a declared source's date field as
    // plain text, so `{{submitted_at.formatted}}` is `field-path-unknown`
    // and the Stage refuses the page (shared/src/lists/resolve.ts
    // `pluginEntries` uses `untypedValue`, not `dateValue`). Until core
    // formats it, the copy shows the ISO date; the todo below pins it.
    await ok("modules.update", {
      moduleId,
      html: (commentsPlugin.moduleTemplates?.[0]?.html ?? "").replace(
        "{{submitted_at.formatted}}",
        "{{submitted_at}}",
      ),
    });
    await stageAndPublish();
    const html = await livePage();
    expect(html).toContain(">Kommentare</h2>");
    expect(html).toContain(`data-page-id="${pageId}"`);
    // Approved and live only, newest first: Ada keeps her March 2025 date,
    // Otto and Olga their January one from the old inbox, Imre 2019. Imre
    // came with an import this install does not know, so no release shows
    // it; Vera's staging comment, approved, never shows.
    const authors = await liveAuthors();
    expect(new Set(authors)).toEqual(new Set(["Otto", "Olga", "Ada"]));
    expect(authors[0]).toBe("Ada");
    expect(html).toContain('datetime="2025-03-01T10:00:00.000Z"');
    expect(html).not.toContain("Vera staging");
    expect(html).not.toContain("Vera live");
    expect(html).not.toContain("Imre");
    // The first drain marks the live region pages once; nothing new to publish.
    const first = await tick();
    expect(first.outcome === "unchanged" || first.outcome === "built").toBe(true);
  });

  it.todo(
    "shows each comment's date in the site language ({{submitted_at.formatted}}) — blocked by core: a declared source's date field has no .formatted",
  );

  it("an approval reaches the live page with the next tick, and so does a removal", async () => {
    await panel("moderate", { commentId: await idOf("Vera live"), decision: "approved" });
    expect((await tick()).outcome).toBe("built");
    expect(await liveAuthors()).toContain("Vera live");
    await panel("moderate", { commentId: await idOf("Olga"), decision: "spam" });
    expect((await tick()).outcome).toBe("built");
    const authors = await liveAuthors();
    expect(authors).not.toContain("Olga");
    expect(authors).toContain("Vera live");
  });

  it("an imported comment lands in the same table, stamped, and shows only once a Stage released it", async () => {
    const decl = commentsPlugin.imports?.[0];
    if (!decl) throw new Error("no import kind");
    const deps: DataImportDeps = {
      registry,
      adapter,
      storage: () => undefined as never,
      kinds: () => [
        pluginImportKind(
          "comments",
          decl,
          (opts) => runPluginOperation(opts) as ReturnType<PluginOperationRunner>,
        ),
      ],
    };
    const run = await runDataImport(
      deps,
      { ctx: HUMAN, invocation: { origin: "owner-panel", actorId: HUMAN.actorId } },
      {
        kind: "comments",
        sourceLabel: "wordpress",
        rows: [
          {
            sourceKey: "wp:1",
            page: pageId,
            authorName: "Wendy",
            content: "From the old blog",
            submittedAt: "2018-02-03T04:05:06Z",
          },
          {
            sourceKey: "wp:2",
            page: pageId,
            authorName: "Bad",
            content: "<b>markup</b>",
            submittedAt: "2018-02-03T04:05:06Z",
          },
        ],
      },
    );
    if (!run.ok) throw new Error(run.message);
    expect(run.report.counts.imported).toBe(1);
    const wendy = (await adminComments()).find((r) => r.author_name === "Wendy");
    expect(wendy).toMatchObject({ status: "approved", caelo_import_id: run.report.importId });
    expect(wendy?.submitted_at.toISOString()).toBe("2018-02-03T04:05:06.000Z");
    // Not released yet: the plugin-data tick does not show it on the live page.
    await tick();
    expect(await liveAuthors()).not.toContain("Wendy");
    await stageAndPublish();
    expect(await liveAuthors()).toContain("Wendy");
    expect((await liveAuthors()).at(-1)).toBe("Wendy");
  });
});
