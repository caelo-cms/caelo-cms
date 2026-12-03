// SPDX-License-Identifier: MPL-2.0

/**
 * #1333 / epic #1893 — ratings 2.0 (manifest format 2) through the real
 * loader, the gateway's logins, the collect, the worker, a Stage and the
 * plugin-data tick, on real Postgres:
 *
 * - the legacy step takes over a 1.x install: the old public averages are
 *   copied into the admin's `rating_aggregates` once and the public tables
 *   are dropped from both databases; the votes in the old inbox move into
 *   the admin with their time before the inbox becomes the outside twin;
 * - the visitor roles may only add a vote: no read, change or delete of a
 *   vote, and no average outside at all;
 * - the worker collects first and counts live votes only (a consented
 *   visitor's newest), so staging test votes never reach a live average;
 *   the panel lists them marked; an unchanged recount writes nothing;
 * - the copied module template shows the home page's rating after a Stage
 *   + Publish live, and a recount that changes it reaches the live page
 *   with the next plugin-data tick.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import {
  bootstrap,
  loadedPlugins,
  makePluginContext,
  pluginWorkerScheduler,
  refusePublicCall,
  resetPluginHost,
  resetPluginHostSync,
  runDeclaredPublicOperation,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import ratingsPlugin from "@caelo-cms/plugin-ratings";
import { type PluginContextTier1, publicOperationOf } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { type ExecutionContext, findSourceRegions } from "@caelo-cms/shared";
import { SQL } from "bun";
import type { ToolContext } from "../ai/tools/dispatch.js";
import { insertModuleTemplateTool } from "../ai/tools/insert-module-template.js";
import { setDeployBridge } from "../ops/deploy.js";
import { runPluginDataBuildIfDue } from "../plugin-data/worker.js";
import { releaseProjectionForTests, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

setDefaultTimeout(120_000);

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const PUBLIC_ROLE_URL = process.env.PUBLIC_DATABASE_URL;
const STAGING_ADMIN_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
const STAGING_ROLE_URL = process.env.PUBLIC_STAGING_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !PUBLIC_ROLE_URL || !STAGING_ADMIN_URL || !STAGING_ROLE_URL)
  throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1893-ratings",
};
const SLUGS = ["consent-manager", "ratings"];
const TPL_SLUG = "t1893-ratings-tpl";
const PAGE_SLUG = "home";
/** A page of the old site whose published average was not a page id: it cannot move. */
const NOT_A_PAGE = "page-a";

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
let liveGateway: DatabaseAdapter;
let registry: OperationRegistry;
let ratingsId = "";
let pageId = "";
let testRoot = "";
let prevSkipServeCheck: string | undefined;
let prevOutputRoot: string | undefined;
let restoreSiteBaseUrl: (() => Promise<void>) | null = null;
let restoreSiteLanguage: (() => Promise<void>) | null = null;

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>, asPlugin = true): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (asPlugin && ratingsId) await tx`SELECT set_config('caelo.plugin_id', ${ratingsId}, true)`;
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

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await onDb(
    ADMIN_URL as string,
    async (tx) => {
      await tx`DELETE FROM change_consumers WHERE name = 'page-data'`;
      await tx`DELETE FROM quality_audit_runs`;
      await tx`DELETE FROM plugin_data_stale_pages`;
      await tx`UPDATE plugin_data_build_state SET visitor_event_watermark = 0, last_tick_at = NULL, last_outcome = NULL, last_message = NULL WHERE id = 1`;
      await tx`DELETE FROM deploy_runs`;
      await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug = ${PAGE_SLUG})`;
      await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug = ${PAGE_SLUG})`;
      await tx`DELETE FROM pages WHERE slug = ${PAGE_SLUG}`;
      await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE 'ratings-page-rating%')`;
      await tx`DELETE FROM modules WHERE slug LIKE 'ratings-page-rating%'`;
      await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
      await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
      for (const s of SLUGS) {
        const schema = `plugin_${s.replace(/-/g, "_")}`;
        await tx`DELETE FROM plugin_runtime WHERE plugin_slug = ${s}`;
        await tx`DELETE FROM plugin_errors WHERE plugin_slug = ${s}`;
        await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${schema}`;
        await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s}))`;
        await tx`DELETE FROM site_snapshots WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s}))`;
        await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s})`;
        await tx`DELETE FROM plugin_schema_migrations WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${s})`;
        await tx`DELETE FROM plugins WHERE slug = ${s}`;
        await tx.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
    },
    false,
  );
  for (const url of [PUBLIC_ADMIN_URL, STAGING_ADMIN_URL] as string[]) {
    await onDb(
      url,
      async (tx) => {
        for (const s of SLUGS)
          await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${s.replace(/-/g, "_")}" CASCADE`);
      },
      false,
    );
  }
}

/** What ratings 1.x left in a public database: its vote inbox and its published averages. */
async function seedFormatOne(): Promise<void> {
  const seeds: [string, [string | null, number][], [string, number, number, number][]][] = [
    [
      PUBLIC_ADMIN_URL as string,
      [
        ["old-visitor", 2],
        [null, 4],
      ],
      [
        [pageId, 7, 31, 443],
        [NOT_A_PAGE, 2, 6, 300],
      ],
    ],
    [STAGING_ADMIN_URL as string, [[null, 1]], [[pageId, 1, 1, 100]]],
  ];
  for (const [url, votes, published] of seeds) {
    await onDb(
      url,
      async (tx) => {
        await tx.unsafe("CREATE SCHEMA plugin_ratings");
        await tx.unsafe(`
          CREATE TABLE plugin_ratings.ratings (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            page_id text, visitor_id text, score integer, created_at timestamptz DEFAULT now());
          CREATE TABLE plugin_ratings.rating_aggregates (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            page_id text, count integer, sum integer, average integer, updated_at timestamptz DEFAULT now());`);
        for (const [visitor, score] of votes)
          await tx`INSERT INTO plugin_ratings.ratings (page_id, visitor_id, score)
                   VALUES (${pageId}, ${visitor}, ${score})`;
        for (const [page, count, sum, average] of published)
          await tx`INSERT INTO plugin_ratings.rating_aggregates (page_id, count, sum, average)
                   VALUES (${page}, ${count}, ${sum}, ${average})`;
      },
      false,
    );
  }
}

/** Add a vote the way a (possibly compromised) gateway can: as its visitor role. */
async function voteAsVisitor(url: string, visitorId: string | null, score: number): Promise<void> {
  const conn = new SQL(url);
  try {
    await conn.begin(async (tx) => {
      await tx`SELECT set_config('caelo.plugin_id', ${ratingsId}, true)`;
      await tx`INSERT INTO plugin_ratings.ratings (page_id, visitor_id, score)
               VALUES (${pageId}::uuid, ${visitorId}, ${score})`;
    });
  } finally {
    await conn.end();
  }
}

interface AggregateRow {
  page_id: string;
  count: number;
  sum: number;
  average: number;
  half_stars: number | null;
}

async function aggregates(): Promise<AggregateRow[]> {
  return admin(
    (tx) => tx`SELECT page_id::text AS page_id, count, sum, average, half_stars
               FROM plugin_ratings.rating_aggregates ORDER BY page_id`,
  );
}

async function refresh(): Promise<void> {
  const worker = pluginWorkerScheduler
    .list()
    .find((w) => w.pluginSlug === "ratings" && w.workerName === "refresh_aggregates");
  if (!worker) throw new Error("the ratings worker is not registered with the scheduler");
  await worker.run();
}

async function tableExists(url: string, table: string): Promise<boolean> {
  const rows = await onDb(
    url,
    (tx) => tx`SELECT to_regclass(${`plugin_ratings.${table}`}) IS NOT NULL AS present`,
    false,
  );
  return (rows as { present: boolean }[])[0]?.present ?? false;
}

async function stageAndPublish(): Promise<void> {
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
}

/** The rating region of the live home page. */
async function liveRating(): Promise<string> {
  const dir = join(testRoot, "output", "production", "current");
  const manifest = JSON.parse(await readFile(join(dir, "routing-manifest.json"), "utf8")) as {
    pages: { pageId?: string; outputPath: string }[];
  };
  const page = manifest.pages.find((p) => p.pageId === pageId);
  if (!page) throw new Error("the home page is not in the live routing manifest");
  const html = await readFile(join(dir, page.outputPath), "utf8");
  const region = findSourceRegions(html).find((r) => r.source === "rating_summary");
  if (!region) throw new Error("no rating_summary region on the live page");
  return region.inner;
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
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  testRoot = await mkdtemp(join(tmpdir(), "caelo-t1893-ratings-"));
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
    await ok<{ pageId: string }>("pages.create", {
      slug: PAGE_SLUG,
      title: "Recipe",
      templateId,
    })
  ).pageId;
  await ok("pages.update", { pageId, status: "published" });
  await ok("pages_seo.autofill", { pageId, metaDescription: "A recipe with a rating." });

  await seedFormatOne();
  const boot = await bootstrap({
    infra: { adapter, registry, stagingAdapter: staging },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: consentPlugin }, { definition: ratingsPlugin }],
  });
  expect(boot.failed).toEqual([]);
  await syncPluginHost(true);
  ratingsId = loadedPlugins.bySlug("ratings")?.pluginId ?? "";
  expect(ratingsId).not.toBe("");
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
});

describe("ratings 2.0 takes over a 1.x install (epic #1893 legacy step)", () => {
  it("copies the published averages into the admin once and drops the public tables", async () => {
    // The row whose page is no page id does not fit the format-2 table.
    expect(await aggregates()).toEqual([
      { page_id: pageId, count: 7, sum: 31, average: 443, half_stars: null },
    ]);
    for (const url of [PUBLIC_ADMIN_URL, STAGING_ADMIN_URL] as string[])
      expect(await tableExists(url, "rating_aggregates")).toBe(false);
    // The vote inbox stays where it is: it is the collect table's outside twin now.
    expect(await tableExists(PUBLIC_ADMIN_URL as string, "ratings")).toBe(true);
  });
});

describe("votes are collected, averages live in the admin (#1333, epic #1893)", () => {
  for (const [label, url] of [
    ["live", PUBLIC_ROLE_URL],
    ["staging", STAGING_ROLE_URL],
  ] as const) {
    it(`${label}: the visitor role can add a vote and nothing else`, async () => {
      await voteAsVisitor(url as string, null, 3);
      const conn = new SQL(url as string);
      try {
        for (const stmt of [
          "SELECT * FROM plugin_ratings.ratings",
          "UPDATE plugin_ratings.ratings SET score = 5",
          "DELETE FROM plugin_ratings.ratings",
          "SELECT * FROM plugin_ratings.rating_aggregates",
          `INSERT INTO plugin_ratings.rating_aggregates (page_id, count, sum, average) VALUES ('${pageId}', 1000, 5000, 500)`,
        ]) {
          await expect(
            conn.begin(async (tx) => {
              await tx`SELECT set_config('caelo.plugin_id', ${ratingsId}, true)`;
              await tx.unsafe(stmt);
            }),
          ).rejects.toThrow(/permission denied|does not exist/);
        }
      } finally {
        await conn.end();
      }
    });
  }

  it("the declared submit adds an anonymous vote through the gateway's login", async () => {
    const op = publicOperationOf(ratingsPlugin.publicOperations, "submit");
    const plugin = loadedPlugins.bySlug("ratings");
    if (!op || !plugin) throw new Error("ratings is not loaded");
    const checked = refusePublicCall(
      op,
      { enforced: false, proofVerified: false },
      { pageId, score: 5 },
    );
    if (!checked.ok) throw new Error(checked.error.message);
    const ctx = (await makePluginContext({
      plugin,
      infra: { adapter: liveGateway, registry },
      invocation: { origin: "visitor", actorId: "visitor" },
      publicOperation: op,
    })) as PluginContextTier1;
    const r = await runDeclaredPublicOperation(
      op,
      ctx,
      checked.args,
      ratingsId,
      undefined,
      ratingsPlugin.tables,
    );
    expect(r).toMatchObject({ recorded: true });
  });

  it("the worker counts live votes only, the newest per consented visitor, and the panel marks test votes", async () => {
    await voteAsVisitor(PUBLIC_ROLE_URL as string, "visitor-1", 2);
    await voteAsVisitor(PUBLIC_ROLE_URL as string, "visitor-1", 4); // replaces 2
    // A test vote on the staging site, on the same page.
    await voteAsVisitor(STAGING_ROLE_URL as string, null, 1);
    await refresh();
    // Live: the two 1.x votes (2 from old-visitor, 4 anonymous), the probe
    // 3, the declared 5 and visitor-1's newest 4; nothing is imported.
    expect(await aggregates()).toEqual([
      { page_id: pageId, count: 5, sum: 18, average: 360, half_stars: 7 },
    ]);
    const kept = (await admin(
      // A deleted vote is soft-deleted in the admin twin (caelo_deleted_at).
      (tx) => tx`SELECT score FROM plugin_ratings.ratings
                 WHERE environment = 'live' AND visitor_id = 'visitor-1' AND caelo_deleted_at IS NULL`,
    )) as { score: number }[];
    expect(kept.map((s) => s.score)).toEqual([4]);
    const votes = await runPluginOperation({
      invocation: { origin: "owner-panel", actorId: SYSTEM_ACTOR_ID },
      pluginSlug: "ratings",
      operationName: "list_votes",
      args: { environment: "staging" },
    });
    if (!votes.ok) throw new Error(votes.error.message);
    const rows = (votes.value as { votes: { environment: string }[] }).votes;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.every((v) => v.environment === "staging")).toBe(true);
  });

  it("an unchanged recount writes nothing", async () => {
    const stamp = () =>
      admin((tx) => tx`SELECT updated_at FROM plugin_ratings.rating_aggregates`) as Promise<
        { updated_at: Date }[]
      >;
    const before = await stamp();
    const r = await runPluginOperation({
      invocation: { origin: "owner-panel", actorId: SYSTEM_ACTOR_ID },
      pluginSlug: "ratings",
      operationName: "_refresh",
      args: {},
    });
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value).toMatchObject({ refreshed: 0, removed: 0 });
    expect(await stamp()).toEqual(before);
  });
});

describe("the rating on the page (epic #1893)", () => {
  it("shows the home page's rating after Stage + Publish live, and a changed recount with the next tick", async () => {
    const r = await insertModuleTemplateTool.handler(
      HUMAN,
      {
        plugin: "ratings",
        template: "page-rating",
        displayName: "Rating",
        target: "page",
        targetRef: pageId,
        blockName: "content",
        position: "bottom",
        values: { decimal_separator: ",", votes_label: "Stimmen" },
      },
      { registry, adapter } as unknown as ToolContext,
    );
    expect(r.ok).toBe(true);
    await stageAndPublish();
    const first = await liveRating();
    expect(first).toContain('data-half-stars="7"');
    expect(first).toContain(">3,6</span>");
    expect(first).toContain("(5 Stimmen)");
    const drained = await tick();
    expect(drained.outcome === "unchanged" || drained.outcome === "built").toBe(true);

    await voteAsVisitor(PUBLIC_ROLE_URL as string, null, 5);
    await refresh();
    expect((await tick()).outcome).toBe("built");
    const next = await liveRating();
    expect(next).toContain(">3,8</span>");
    expect(next).toContain("(6 Stimmen)");
    expect(next).toContain('data-half-stars="8"');
  });
});
