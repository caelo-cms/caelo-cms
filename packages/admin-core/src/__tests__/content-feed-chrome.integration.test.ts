// SPDX-License-Identifier: MPL-2.0

/**
 * S3 (#1876, epic #1872) — slim delivery of page facts through real Stages
 * (the generator, the plugin host, the staged page store, real Postgres):
 *
 * - each layout placement's facts are one chrome part, stored once however
 *   many pages show it, and a whole page put back from its own facts and
 *   its parts reads as a whole-page read of the file the build wrote (a
 *   chrome text has no section anchor);
 * - a header change writes one new part and a reference per page: no
 *   page's own facts are written again, the replaced part goes with its
 *   set, the footer's part stays;
 * - a subscriber with `chrome: "pages"` gets those pages again whole and
 *   judges them anew (its findings follow the new header); one with
 *   `chrome: "items"` gets reference changes only;
 * - a change of one page's body reads that page only, and its parts are
 *   the ones the store holds.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  extractPageFacts,
  extractPageHtmlFacts,
  feedFindingsForAudit,
  feedStatuses,
  resetCollectionStores,
  resetPluginHost,
  resetPluginHostSync,
  runContentFeedPasses,
  siteHostsOf,
} from "@caelo-cms/plugin-host";
import {
  type ContentFeedArgs,
  definePlugin,
  type PageOutputFacts,
  type PluginAuditPageFacts,
  withWholePages,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { setDeployBridge } from "../ops/deploy.js";
import { registerAdminOps } from "../register.js";
import { inProcessJobLauncher } from "../reporting-jobs/in-process.js";
import { setInProcessJobLauncher } from "../reporting-jobs/launcher.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";
import { clearStagedPageStore } from "./fixtures/staged-page-store.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1876-chrome",
};
const BASE = "https://example.com";
const PFX = "t1876";
const WHOLE = `${PFX}-whole`;
const ITEMS = `${PFX}-items`;
const PAGES = [`${PFX}-a`, `${PFX}-b`, `${PFX}-c`];
const HOME = "home";
/**
 * The chunk boundary after the last of the four pages (one per batch): the
 * setup's, one per batch, the one after the batches and the final one.
 */
const STOP_AFTER_LAST_PAGE = 7;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let root = "";
let layoutId = "";
let headerId = "";
let footerId = "";
let bodyId = "";
const pageIds = new Map<string, string>();
const instances = new Map<string, string>();
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};
const wholeCalls: ContentFeedArgs[] = [];
const itemCalls: ContentFeedArgs[] = [];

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

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Review of #1952 — the store's maintained counts equal a recount. */
async function expectStoreAddsUp(): Promise<void> {
  const r = await execute(
    registry,
    adapter,
    { ...HUMAN, actorKind: "system" },
    "content_feed.check_store",
    {},
  );
  if (!r.ok) throw new Error(`content_feed.check_store failed: ${JSON.stringify(r.error)}`);
  expect(r.value).toMatchObject({ ok: true });
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM plugin_feed_deliveries`;
    await tx`DELETE FROM plugin_feed_findings`;
    await tx`DELETE FROM plugin_feed_states`;
    await clearStagedPageStore(tx);
    await tx`DELETE FROM stage_page_store`;
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM deploy_runs`;
    for (const slug of [...PAGES, HOME]) {
      await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug = ${slug})`;
      await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug = ${slug})`;
      await tx`DELETE FROM pages WHERE slug = ${slug}`;
    }
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM templates WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM layout_modules WHERE layout_id IN (SELECT id FROM layouts WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM layout_blocks WHERE layout_id IN (SELECT id FROM layouts WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM layouts WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${PFX}%`}`;
    for (const slug of [WHOLE, ITEMS]) {
      await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${slug}))`;
      await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${slug})`;
      await tx`DELETE FROM plugins WHERE slug = ${slug}`;
      await tx.unsafe(`DROP SCHEMA IF EXISTS plugin_${slug.replace(/-/g, "_")} CASCADE`);
    }
  });
}

async function markAudited(runId: string): Promise<void> {
  await sqlSystem(async (tx) => {
    await tx`INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, finished_at)
             VALUES (${runId}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'passed', '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())`;
  });
}

async function stage(): Promise<string> {
  wholeCalls.length = 0;
  itemCalls.length = 0;
  const staged = await ok<{ runId: string }>("deploy.trigger", {
    targetName: "staging",
    repoRoot: root,
  });
  await markAudited(staged.runId);
  await expectStoreAddsUp();
  return staged.runId;
}

/**
 * #1883 — a Stage that stops at its chunk boundary `after`
 * (`CAELO_TEST_BUILD_STOP_AFTER`, one page per batch): its run, which the
 * next Stage continues, and how many of the pages it planned it built.
 */
async function stoppedStage(
  after: number,
): Promise<{ runId: string; built: number; planned: number }> {
  wholeCalls.length = 0;
  itemCalls.length = 0;
  const vars = { CAELO_PAGE_BATCH: "1", CAELO_TEST_BUILD_STOP_AFTER: String(after) };
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  let message = "";
  try {
    const r = await execute(registry, adapter, HUMAN, "deploy.trigger", {
      targetName: "staging",
      repoRoot: root,
    });
    if (r.ok) throw new Error("the Stage was to stop, but it ended");
    message = JSON.stringify(r.error);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const stop = /(\d+) of the (\d+) pages it planned were built/.exec(message);
  if (stop === null) throw new Error(`the Stage failed instead of stopping: ${message}`);
  const [run] = (await sqlSystem(
    (tx) => tx`SELECT id::text AS id FROM deploy_runs ORDER BY started_at DESC LIMIT 1`,
  )) as { id: string }[];
  return { runId: run?.id as string, built: Number(stop[1]), planned: Number(stop[2]) };
}

async function catchUp(): Promise<void> {
  wholeCalls.length = 0;
  itemCalls.length = 0;
  const slice = await runContentFeedPasses({ deadline: Date.now() + 120_000 });
  expect(slice.failed).toEqual({});
  await expectStoreAddsUp();
}

/** The built file of a page in the Stage `runId` wrote, and the page's path. */
async function builtFile(runId: string, slug: string): Promise<{ html: string; path: string }> {
  const [row] = (await sqlSystem(
    (tx) => tx`SELECT current_path FROM pages WHERE slug = ${slug} AND deleted_at IS NULL`,
  )) as { current_path: string }[];
  const path = row?.current_path ?? `/${slug}/`;
  const rel = path === "/" ? "index.html" : join(path.replace(/^\/|\/$/g, ""), "index.html");
  const any = (await readdir(root, { recursive: true })).find((f) => f.includes(runId));
  if (!any) throw new Error(`no built file in ${runId}`);
  const name = join(any.slice(0, any.indexOf(runId) + runId.length), rel);
  return { html: await readFile(join(root, name), "utf8"), path };
}

/** The store's chrome parts: hash → references. */
async function storedParts(): Promise<Map<string, number>> {
  const rows = (await sqlSystem((tx) => tx`SELECT hash, refs FROM stage_chrome_parts`)) as {
    hash: string;
    refs: number;
  }[];
  return new Map(rows.map((r) => [r.hash, r.refs]));
}

/** Per store row, the Stage whose facts set holds its own facts. */
async function factsRuns(): Promise<Map<string, string>> {
  const rows = (await sqlSystem(
    (tx) => tx`SELECT page_id::text AS page_id, run_id::text AS run_id FROM stage_pages`,
  )) as { page_id: string; run_id: string }[];
  return new Map(rows.map((r) => [r.page_id, r.run_id]));
}

const footerHtml =
  '<nav><a href="/t1876-a/">Footer A</a> <a href="https://other.org/x">Partner</a><img src="https://other.org/logo.png"></nav>';
const headerHtml = (label: string) =>
  `<div><h2 id="brand">Brand</h2><a href="/t1876-b/">${label}</a><a href="/">Home</a></div>`;

beforeAll(async () => {
  await wipe();
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, BASE));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "de"));
  root = await mkdtemp(join(tmpdir(), "caelo-t1876-"));
  for (const [k, v] of Object.entries({
    CAELO_SKIP_STAGING_SERVE_CHECK: "1",
    CAELO_OUTPUT_ROOT: root,
    CAELO_COLLECTIONS_STAGING_STORE: `file://${root}/collections-staging`,
    CAELO_COLLECTIONS_LIVE_STORE: `file://${root}/collections-live`,
  })) {
    envBefore[k] = process.env[k];
    process.env[k] = v;
  }
  resetCollectionStores();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  setInProcessJobLauncher((kind) => inProcessJobLauncher({ adapter, registry }, kind));

  layoutId = (
    await ok<{ layoutId: string }>("layouts.create", {
      slug: `${PFX}-layout`,
      displayName: "Chrome layout",
      // The layout's own markup shows a link of its own: a part of its own.
      html: '<!doctype html><html><head><title>L</title></head><body><a class="skip" href="/">Zur Startseite</a><header><caelo-slot name="header"></caelo-slot></header><main><caelo-slot name="content"></caelo-slot></main><footer><caelo-slot name="footer"></caelo-slot></footer></body></html>',
      css: "",
      blocks: [
        { name: "header", displayName: "Header", position: 0 },
        { name: "content", displayName: "Content", position: 1 },
        { name: "footer", displayName: "Footer", position: 2 },
      ],
    })
  ).layoutId;
  const { templateId } = await ok<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: "T",
    layoutId,
    html: `<!doctype html><html><head><title>T</title></head><body><div class="t"><caelo-slot name="content">_</caelo-slot></div></body></html>`,
    css: "",
  });
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const module = async (slug: string, html: string, fields: Record<string, unknown>[] = []) =>
    (
      await ok<{ moduleId: string }>("modules.create", {
        slug: `${PFX}-${slug}`,
        displayName: slug,
        html,
        fields,
      })
    ).moduleId;
  bodyId = await module("body", `<section id="text"><h1>{{title}}</h1><p>{{body}}</p></section>`, [
    { name: "title", kind: "text", label: "Title" },
    { name: "body", kind: "text", label: "Body" },
  ]);
  for (const slug of [...PAGES, HOME]) {
    const { pageId } = await ok<{ pageId: string }>("pages.create", {
      slug,
      title: slug,
      templateId,
    });
    pageIds.set(slug, pageId);
    await ok("pages.set_modules", {
      pageId,
      blocks: [{ blockName: "content", moduleIds: [bodyId] }],
    });
    const placed = (await sqlSystem(
      (tx) =>
        tx`SELECT content_instance_id::text AS id FROM page_modules WHERE page_id = ${pageId}::uuid`,
    )) as { id: string }[];
    instances.set(slug, placed[0]?.id as string);
    await ok("content_instances.set_values", {
      id: placed[0]?.id,
      values: { title: `Titel ${slug}`, body: `Text der Seite ${slug}.` },
    });
    await ok("pages.update", { pageId, status: "published" });
    await ok("pages_seo.autofill", { pageId, metaDescription: `About ${slug}.` });
  }

  // Live before the record began: each page keeps its date (pages.updated_at)
  // from Stage to Stage, as on an install, instead of the build's start.
  await sqlSystem(
    (tx) =>
      tx`UPDATE pages SET first_published_at = now() - interval '1 day' WHERE slug IN ${tx([...PAGES, HOME])}`,
  );
  // The chrome links to pages that exist now (an internal link must).
  headerId = await module("header", headerHtml("Preise"));
  footerId = await module("footer", footerHtml);
  await ok("layout_modules.set", { layoutId, blockName: "header", moduleIds: [headerId] });
  await ok("layout_modules.set", { layoutId, blockName: "footer", moduleIds: [footerId] });

  const subscriber = (slug: string, chrome: "pages" | "items", calls: ContentFeedArgs[]) => ({
    definition: definePlugin({
      slug,
      version: "0.1.0",
      tier: 1,
      manifestFormat: 2,
      tables: {},
      requestedCapabilities: ["page_output"],
      contentFeed: {
        operation: "feed",
        subscriptions: [
          {
            name: "pages",
            feed: "stage",
            items: "pages",
            details: chrome === "pages" ? ["output", "audit"] : ["output"],
            ...(chrome === "items" ? { chrome } : {}),
          },
        ],
      },
      operations: {
        feed: async (_ctx: unknown, args: unknown) => {
          const a = args as ContentFeedArgs;
          calls.push(a);
          if (chrome === "items") return {};
          // A rule over the whole page: its links, the header's among them.
          return {
            findings: withWholePages(a).pages.map((p) => ({
              pageId: p.pageId,
              rule: "link-count",
              severity: "info" as const,
              message: `${p.audit?.links.length} links, first: ${p.audit?.links[0]?.text}`,
            })),
          };
        },
      },
    }),
  });
  await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [subscriber(WHOLE, "pages", wholeCalls), subscriber(ITEMS, "items", itemCalls)],
  });
}, 120_000);

afterAll(async () => {
  await wipe();
  for (const r of restore.reverse()) await r();
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setInProcessJobLauncher(null);
  await adapter.close();
  await rm(root, { recursive: true, force: true });
});

describe("slim delivery of page facts (S3, #1876)", () => {
  let first = "";

  it("stores each layout part once, and a page put back whole reads as its file does", async () => {
    first = await stage();
    // Newly active: the full pass delivers every page from the store.
    await catchUp();
    const parts = await storedParts();
    // The skip link of the layout's markup, the header, the footer: three
    // parts, each named by every page.
    expect([...parts.values()]).toEqual([4, 4, 4]);
    const delivered = withWholePagesOf(wholeCalls);
    expect(delivered.size).toBe(4);
    const hosts = siteHostsOf([BASE]);
    for (const slug of [...PAGES, HOME]) {
      const pageId = pageIds.get(slug) as string;
      const got = delivered.get(pageId) as { output: PageOutputFacts; audit: PluginAuditPageFacts };
      const { html, path } = await builtFile(first, slug);
      const url = new URL(path, BASE).toString();
      const old = extractPageHtmlFacts({
        pageId,
        path,
        url,
        html,
        composed: [
          { moduleId: headerId, zone: "layout", contentInstanceId: null },
          { moduleId: footerId, zone: "layout", contentInstanceId: null },
          { moduleId: bodyId, zone: "page", contentInstanceId: instances.get(slug) as string },
        ],
        siteOrigins: new Set([BASE]),
      });
      // The texts and links as a whole-page read of the file gives them,
      // but that a chrome text has no section anchor.
      const bodyTexts = new Set(got.output.texts.filter((t) => t.moduleId === bodyId));
      expect(
        got.output.texts.map((t) => ({ ...t, anchor: bodyTexts.has(t) ? t.anchor : null })),
      ).toEqual(old.texts.map((t) => ({ ...t, anchor: t.moduleId === bodyId ? t.anchor : null })));
      expect(got.output.links.map(({ targetPageId: _t, ...l }) => l)).toEqual(old.links);
      const audit = extractPageFacts({ pageId, path, url, html }, hosts, "no-sitemap");
      for (const key of ["links", "texts", "headings", "images", "title", "lang"] as const)
        expect(got.audit[key]).toEqual(audit[key]);
    }
  }, 120_000);

  it("a header change writes one new part and a reference per page, never a page's own facts", async () => {
    const before = await storedParts();
    const runsBefore = await factsRuns();
    await ok("modules.update", { moduleId: headerId, html: headerHtml("Angebote") });
    await stage();
    const after = await storedParts();
    // One part replaced (the header), the skip link's and the footer's kept.
    expect([...after.values()]).toEqual([4, 4, 4]);
    expect([...after.keys()].filter((h) => before.has(h)).length).toBe(2);
    // Every page's own facts stay where the first Stage wrote them.
    expect(await factsRuns()).toEqual(runsBefore);
    const sets = (await sqlSystem(
      (tx) => tx`SELECT count(*)::int AS n FROM stage_chrome_part_sets`,
    )) as { n: number }[];
    expect(sets[0]?.n).toBe(3);
    // `chrome: "pages"`: every page again, whole, judged anew.
    const whole = withWholePagesOf(wholeCalls);
    expect(whole.size).toBe(4);
    for (const p of whole.values()) expect(p.output.links.map((l) => l.text)).toContain("Angebote");
    const findings = (await sqlSystem(
      (tx) => tx`SELECT f.findings FROM plugin_feed_findings f JOIN plugins p ON p.id = f.plugin_id
                 WHERE p.slug = ${WHOLE}`,
    )) as { findings: { message: string }[] }[];
    expect(findings.length).toBe(4);
    for (const f of findings) expect(f.findings[0]?.message).toBe("5 links, first: Zur Startseite");
    // `chrome: "items"`: reference changes, no page.
    expect(itemCalls.flatMap((c) => c.pages)).toEqual([]);
    const changes = itemCalls.flatMap((c) => c.chromeChanges);
    expect(changes.map((c) => c.pageId).sort()).toEqual([...pageIds.values()].sort());
    for (const c of itemCalls)
      for (const ch of c.chromeChanges)
        for (const hash of [...ch.chrome.before, ...ch.chrome.after])
          expect(c.chrome[hash]?.output).toBeDefined();
  }, 120_000);

  it("a change of one page's body reads that page only", async () => {
    const runsBefore = await factsRuns();
    const parts = await storedParts();
    await ok("content_instances.set_values", {
      id: instances.get(PAGES[0] as string),
      values: { title: "Neuer Titel", body: "Neuer Text." },
    });
    const run = await stage();
    expect(wholeCalls.flatMap((c) => c.pages.map((p) => p.pageId))).toEqual([
      pageIds.get(PAGES[0] as string),
    ]);
    expect(itemCalls.flatMap((c) => c.pages.map((p) => p.pageId))).toEqual([
      pageIds.get(PAGES[0] as string),
    ]);
    expect(itemCalls.flatMap((c) => c.chromeChanges)).toEqual([]);
    const runs = await factsRuns();
    for (const [pageId, r] of runs)
      expect(r).toBe(pageId === pageIds.get(PAGES[0] as string) ? run : runsBefore.get(pageId));
    expect(await storedParts()).toEqual(parts);
  }, 120_000);

  it("a Stage that continues a stopped one keeps the chrome parts it wrote and reads no page again (merge of #1952 into #1883)", async () => {
    const before = await storedParts();
    const runsBefore = await factsRuns();
    await ok("modules.update", { moduleId: headerId, html: headerHtml("Leistungen") });
    // Stopped at its last boundary: every page built, its rows and its
    // feed state written, the build not ended.
    const stopped = await stoppedStage(STOP_AFTER_LAST_PAGE);
    expect({ built: stopped.built, planned: stopped.planned }).toEqual({ built: 4, planned: 4 });
    const header = (
      (await sqlSystem(
        (tx) => tx`SELECT hash FROM stage_chrome_part_sets WHERE run_id = ${stopped.runId}::uuid`,
      )) as { hash: string }[]
    ).map((r) => r.hash);
    // The new header: the one part the store did not hold.
    expect(header.length).toBe(1);
    expect(before.has(header[0] as string)).toBe(false);
    expect(withWholePagesOf(wholeCalls).size).toBe(4);

    const run = await stage();
    // Nothing read or delivered again: the stopped run's pages, facts and
    // deliveries are the continuing run's.
    expect(wholeCalls.flatMap((c) => c.pages.map((p) => p.pageId))).toEqual([]);
    expect(itemCalls.flatMap((c) => c.pages.map((p) => p.pageId))).toEqual([]);
    expect(itemCalls.flatMap((c) => c.chromeChanges)).toEqual([]);
    // The part it wrote is the store's, in the continuing run's set (the
    // commit fails on a part its run did not write), the replaced one gone.
    const after = await storedParts();
    expect([...after.values()]).toEqual([4, 4, 4]);
    expect(after.has(header[0] as string)).toBe(true);
    const owner = (await sqlSystem(
      (tx) =>
        tx`SELECT run_id::text AS run_id FROM stage_chrome_parts WHERE hash = ${header[0] as string}`,
    )) as { run_id: string }[];
    expect(owner.map((r) => r.run_id)).toEqual([run]);
    const sets = (await sqlSystem(
      (tx) =>
        tx`SELECT run_id::text AS run_id, count(*)::int AS n FROM stage_chrome_part_sets GROUP BY run_id`,
    )) as { run_id: string; n: number }[];
    expect(sets.reduce((n, r) => n + r.n, 0)).toBe(3);
    expect(sets.some((r) => r.run_id === stopped.runId)).toBe(false);
    // Every page's own facts stay where they were.
    expect(await factsRuns()).toEqual(runsBefore);
  }, 180_000);
});

describe("a store no Stage of this release filled (review of #1952)", () => {
  const deliveries = async () =>
    (
      (await sqlSystem((tx) => tx`SELECT count(*)::int AS n FROM plugin_feed_deliveries`)) as {
        n: number;
      }[]
    )[0]?.n;
  const states = async () =>
    Object.fromEntries((await feedStatuses()).map((s) => [s.slug, s.state]));

  it("holds the audit and every pass until a Stage of this release fills it again", async () => {
    const [{ run }] = (await sqlSystem(
      (tx) => tx`SELECT parts_filled_run_id::text AS run FROM stage_page_store`,
    )) as { run: string }[];
    expect(await states()).toEqual({ [WHOLE]: "caught_up", [ITEMS]: "caught_up" });
    const delivered = await deliveries();

    // After the upgrade, before this release's first Stage.
    await sqlSystem((tx) => tx`UPDATE stage_page_store SET parts_filled_run_id = NULL`);
    expect(await states()).toEqual({ [WHOLE]: "waiting_for_stage", [ITEMS]: "waiting_for_stage" });
    const audit = await feedFindingsForAudit(WHOLE, run, 100);
    expect(audit.state).toBe("missing");
    expect(JSON.stringify(audit)).toContain("Stage again");

    // After a rollback whose v0.12.28 Stage committed (only filled_run_id moves).
    const rollback = (
      (await sqlSystem(
        (tx) => tx`
          INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
          SELECT id, ${SYSTEM_ACTOR_ID}::uuid, 'succeeded', now(), now() FROM deploy_targets
          WHERE name = 'staging' RETURNING id::text AS id`,
      )) as { id: string }[]
    )[0]?.id as string;
    await sqlSystem(
      (tx) =>
        tx`UPDATE stage_page_store SET parts_filled_run_id = ${run}::uuid, filled_run_id = ${rollback}::uuid`,
    );
    expect(await states()).toEqual({ [WHOLE]: "waiting_for_stage", [ITEMS]: "waiting_for_stage" });
    expect((await feedFindingsForAudit(WHOLE, run, 100)).state).toBe("missing");
    // A pass that comes due waits for the Stage: it sweeps no page as removed.
    await sqlSystem(
      (tx) =>
        tx`UPDATE plugin_feed_states SET pass_requested_at = now()
           WHERE plugin_id = (SELECT id FROM plugins WHERE slug = ${WHOLE})`,
    );
    wholeCalls.length = 0;
    const slice = await runContentFeedPasses({ deadline: Date.now() + 60_000 });
    expect(slice.waitingForStage).toBe(true);
    expect(wholeCalls).toEqual([]);
    expect(await deliveries()).toBe(delivered);

    // This release's next Stage fills the store; the pass catches up.
    await stage();
    await catchUp();
    expect(await states()).toEqual({ [WHOLE]: "caught_up", [ITEMS]: "caught_up" });
  }, 180_000);
});

/** Each page a subscriber was given in `calls`, put back whole. */
function withWholePagesOf(
  calls: readonly ContentFeedArgs[],
): Map<string, { output: PageOutputFacts; audit: PluginAuditPageFacts }> {
  const out = new Map<string, { output: PageOutputFacts; audit: PluginAuditPageFacts }>();
  for (const c of calls)
    for (const p of withWholePages(c).pages)
      out.set(p.pageId, {
        output: p.output as PageOutputFacts,
        audit: p.audit as PluginAuditPageFacts,
      });
  return out;
}
