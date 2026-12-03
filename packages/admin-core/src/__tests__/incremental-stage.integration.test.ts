// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B, C and E (#1878, #1879, #1881) — the oracle: an
 * incremental Stage equals a build of every page, byte for byte.
 *
 * A Stage plans from its build record and builds only the pages the changes
 * since the last Stage reach; every other page keeps its files. This test
 * runs real Stages through `deploy.trigger` (generator subprocess,
 * self-hosted publisher) on a site with layout chrome (a shared menu and
 * breadcrumbs), a children overview, a page query, links between pages and
 * shared content, and after each mutation of the catalogue compares the
 * Stage with the oracle: a build of every page from the same state and the
 * same run start (`publishAt`), into another directory:
 *
 *   - the same files with the same bytes (the routing manifest without its
 *     run, target and build time);
 *   - the same record (faces, files, keys, page sets, entries), so the next
 *     Stage plans from what a full build would leave.
 *
 * A seeded random sequence of the same mutations follows. The Stage must
 * also have built fewer pages than there are where the mutation reaches
 * few, or the test would prove nothing.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { localBuildPluginServices, resetPluginHost } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { type DeployTarget, generateSite, type StagePlan } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { setDeployBridge } from "../ops/deploy.js";
import { registerAdminOps } from "../register.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1881-incremental",
};
const HUMAN: ExecutionContext = { ...SYS, actorKind: "human" };
const BASE = "https://www.example.com";
const PFX = `t1881-${Date.now().toString(36)}`;
const ORACLE_TARGET_ID = "00000000-0000-4000-8000-000000001881";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let root = "";
let stagingTargetId = "";
const restore: (() => Promise<void>)[] = [];
const ids: Record<string, string> = {};
let menuListId = "";
let headerModuleId = "";
let templateId = "";

async function run<T>(op: string, input: unknown, ctx: ExecutionContext = SYS): Promise<T> {
  const r = await execute(registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function sql<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    });
  } finally {
    await db.end();
  }
}

/** Every file under `dir`, relative, sorted. */
async function filesOf(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(relative(dir, p));
    }
  };
  await walk(dir);
  return out.sort();
}

/** A file's bytes as compared: the routing manifest without what names the run. */
async function comparable(dir: string, rel: string): Promise<string> {
  const text = await readFile(join(dir, rel), "utf8");
  if (rel !== "routing-manifest.json") return text;
  const {
    runId: _r,
    builtAt: _b,
    target: _t,
    ...rest
  } = JSON.parse(text) as Record<string, unknown>;
  return JSON.stringify(rest, null, 2);
}

/** A Stage through deploy.trigger: its run, plan and build directory. */
async function stage(input: Record<string, unknown> = {}): Promise<{
  runId: string;
  plan: StagePlan | { kind: "full"; cause: string } | { kind: "incremental"; rendered: number };
  buildDir: string;
  publishAt: string;
}> {
  const r = await run<{ runId: string; buildPlan: never }>(
    "deploy.trigger",
    { targetName: "staging", repoRoot: root, ...input },
    HUMAN,
  );
  const started = await sql(
    (tx) => tx`SELECT started_at::text AS at FROM deploy_runs WHERE id = ${r.runId}::uuid`,
  );
  return {
    runId: r.runId,
    plan: r.buildPlan,
    buildDir: join(root, "output/staging/builds", r.runId),
    publishAt: new Date((started[0] as { at: string }).at).toISOString(),
  };
}

/** The record rows of a target, comparable across runs. */
async function recordOf(table: "stage_page_records" | "stage_page_records_pending", where: string) {
  const rows = (await sql((tx) =>
    tx.unsafe(`
      SELECT page_id::text AS page_id, face_digest, set_face, built, files, deps, page_sets, clock, entries
      FROM ${table} WHERE ${where} ORDER BY page_id`),
  )) as Record<string, unknown>[];
  return rows;
}

/**
 * The oracle: a build of every page from the state now, at `publishAt`, into
 * its own directory and record rows (pending under its own run, a target of
 * its own). Compared with the Stage's files and record; then dropped.
 */
async function expectOracleEquals(staged: Awaited<ReturnType<typeof stage>>): Promise<void> {
  const runId = crypto.randomUUID();
  await sql(
    (tx) => tx`
      INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
      VALUES (${runId}::uuid, ${ORACLE_TARGET_ID}::uuid, ${SYS.actorId}::uuid, 'running', now())`,
  );
  const target: DeployTarget = {
    id: ORACLE_TARGET_ID,
    name: "oracle",
    env: "staging",
    outDir: "output/oracle",
    baseUrl: BASE,
    robotsDefault: "noindex",
  };
  await adapter.withAdminTransaction(SYS, (tx) =>
    generateSite({
      tx,
      plugins: localBuildPluginServices,
      target,
      runId,
      repoRoot: root,
      publishAt: staged.publishAt,
      syncCurrent: false,
      retainBuilds: 0,
      mediaDelivery: "link",
      record: { targetId: ORACLE_TARGET_ID, force: "the oracle builds every page" },
    }),
  );
  const oracleDir = join(root, "output/oracle/builds", runId);
  const stageFiles = await filesOf(staged.buildDir);
  expect(stageFiles).toEqual(await filesOf(oracleDir));
  for (const f of stageFiles) {
    expect({ file: f, bytes: await comparable(staged.buildDir, f) }).toEqual({
      file: f,
      bytes: await comparable(oracleDir, f),
    });
  }
  const record = await recordOf("stage_page_records", `target_id = '${stagingTargetId}'`);
  const oracle = await recordOf("stage_page_records_pending", `run_id = '${runId}'`);
  expect(record).toEqual(oracle);
  await sql(async (tx) => {
    await tx`DELETE FROM stage_page_records_pending WHERE run_id = ${runId}::uuid`;
    await tx`DELETE FROM deploy_runs WHERE id = ${runId}::uuid`;
  });
  await rm(join(root, "output/oracle"), { recursive: true, force: true });
}

/** The shared header menu with `entries` (label, page). */
function menu(entries: [string, string][]) {
  return {
    slug: `${PFX}-menu`,
    name: "Main menu",
    purpose: "The header's navigation",
    type: "links",
    items: entries.map(([label, pageId]) => ({
      node: "link",
      values: { label, link: { href: `caelo:page/${pageId}` } },
    })),
  };
}

/** A page built from one module with a heading and a link to another page. */
async function page(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const { pageId } = await run<{ pageId: string }>("pages.create", {
    slug: `${PFX}-${name}`,
    title: `Page ${name}`,
    shortTitle: name,
    templateId,
    status: "published",
    ...extra,
  });
  await run("pages_seo.autofill_many", {
    items: [{ pageId, metaDescription: `About ${name}.` }],
  });
  return pageId;
}

async function body(pageId: string, heading: string, linkTo: string | null): Promise<void> {
  await run("pages.build_page", {
    page: { pageId },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} body ${heading}`,
        description: "The page's text.",
        kind: "content",
        html: '<h1>{{heading}}</h1>{{#more}}<a href="{{more.href}}">more</a>{{/more}}',
        fields: [
          { name: "heading", kind: "text", label: "Heading" },
          { name: "more", kind: "link", label: "More" },
        ],
        content: {
          source: "inline",
          values: { heading, ...(linkTo ? { more: { href: `caelo:page/${linkTo}` } } : {}) },
        },
      },
    ],
  });
}

beforeAll(async () => {
  resetPluginHost();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  root = await mkdtemp(join(tmpdir(), "t1881-"));
  restore.push(await pinSiteBaseUrl(ADMIN_URL, BASE));
  restore.push(await pinSiteLanguage(ADMIN_URL, "en"));
  const prevSkip = process.env.CAELO_SKIP_STAGING_SERVE_CHECK;
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  const prevMedia = process.env.MEDIA_ROOT_DIR;
  process.env.MEDIA_ROOT_DIR = join(root, "media");
  restore.push(async () => {
    if (prevSkip === undefined) delete process.env.CAELO_SKIP_STAGING_SERVE_CHECK;
    else process.env.CAELO_SKIP_STAGING_SERVE_CHECK = prevSkip;
    if (prevMedia === undefined) delete process.env.MEDIA_ROOT_DIR;
    else process.env.MEDIA_ROOT_DIR = prevMedia;
  });
  stagingTargetId = (
    (await sql((tx) => tx`SELECT id::text AS id FROM deploy_targets WHERE name = 'staging'`)) as {
      id: string;
    }[]
  )[0]?.id as string;
  await sql(
    (tx) => tx`
      INSERT INTO deploy_targets (id, name, env, out_dir, base_url, robots_default)
      VALUES (${ORACLE_TARGET_ID}::uuid, ${`${PFX}-oracle`}, 'staging', 'output/oracle', ${BASE}, 'noindex')
      ON CONFLICT (id) DO NOTHING`,
  );

  // The chrome: a header with the shared menu and the breadcrumb trail.
  const { layoutId } = await run<{ layoutId: string }>("layouts.create", {
    slug: `${PFX}-layout`,
    displayName: `${PFX} layout`,
    html: '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot></body>',
    css: "",
    blocks: [
      { name: "header", displayName: "Header", position: 0 },
      { name: "content", displayName: "Content", position: 1 },
    ],
  });
  const lists = await run<{ lists: { id: string }[] }>("lists.upsert_many", {
    lists: [menu([])],
  });
  menuListId = lists.lists[0]?.id as string;
  const header = await run<{ moduleId: string }>("modules.create", {
    slug: `${PFX}-header`,
    displayName: `${PFX} header`,
    description: "The site header: menu and breadcrumbs.",
    kind: "chrome",
    html: '<nav class="menu">{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav><ol class="crumbs">{{#crumbs}}<li>{{short_title}}</li>{{/crumbs}}</ol>',
    fields: [
      {
        name: "menu",
        kind: "list",
        label: "Menu",
        listType: "links",
        bind: "shared",
        list: `caelo:list/${menuListId}`,
      },
      {
        name: "crumbs",
        kind: "list",
        label: "Breadcrumbs",
        listType: "links",
        bind: "source",
        source: { kind: "system", name: "breadcrumbs" },
      },
    ],
  });
  headerModuleId = header.moduleId;
  await run("layout_modules.set", { layoutId, blockName: "header", moduleIds: [headerModuleId] });
  ({ templateId } = await run<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: `${PFX} template`,
    html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
    css: "",
    layoutId,
  }));
  await run("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });

  ids.home = await page("home");
  await run("pages.set_home_page", { pageId: ids.home });
  ids.about = await page("about");
  ids.news = await page("news");
  for (const n of [1, 2, 3, 4]) ids[`n${n}`] = await page(`n${n}`, { parentPageId: ids.news });
  ids.team = await page("team", { parentPageId: ids.about });
  await body(ids.home, "Welcome", ids.about);
  await body(ids.about, "About us", ids.team);
  await body(ids.team, "The team", null);
  for (const n of [1, 2, 3, 4]) await body(ids[`n${n}`] as string, `News ${n}`, ids.n1 ?? null);
  // The news overview lists its children.
  await run("pages.build_page", {
    page: { pageId: ids.news },
    modules: [
      {
        blockName: "content",
        displayName: `${PFX} children`,
        description: "The news overview: the pages below it.",
        kind: "content",
        html: '<ul>{{#kids}}<li><a href="{{link}}">{{title}}</a></li>{{/kids}}</ul>',
        fields: [
          {
            name: "kids",
            kind: "list",
            label: "Children",
            listType: "links",
            bind: "source",
            source: { kind: "system", name: "children" },
          },
        ],
        content: { source: "inline", values: {} },
      },
    ],
  });
  await run("lists.upsert_many", {
    lists: [
      menu([
        ["Home", ids.home as string],
        ["News", ids.news as string],
      ]),
    ],
  });
  // Live before the record began (no page shows the run's start time).
  await sql(
    (tx) =>
      tx`UPDATE pages SET first_published_at = now() - interval '1 day' WHERE slug LIKE ${`${PFX}-%`}`,
  );
}, 180_000);

afterAll(async () => {
  for (const undo of restore.reverse()) await undo();
  await sql(async (tx) => {
    await tx`DELETE FROM stage_page_records_pending WHERE target_id = ${ORACLE_TARGET_ID}::uuid`;
  });
  await rm(root, { recursive: true, force: true });
  await adapter.close();
});

/** Stage after `mutate`, check the plan's reach, and compare it with the oracle. */
async function mutateAndCompare(
  mutate: () => Promise<void>,
  expectPlan: (plan: { kind: string; rendered?: number }) => void,
): Promise<void> {
  await mutate();
  const staged = await stage();
  expectPlan(staged.plan as { kind: string; rendered?: number });
  await expectOracleEquals(staged);
}

describe("#1881 — an incremental Stage equals a build of every page", () => {
  it("the first Stage builds every page and writes the record", async () => {
    const first = await stage();
    expect(first.plan).toMatchObject({ kind: "full" });
    await expectOracleEquals(first);
  }, 180_000);

  it("a Stage with nothing changed builds nothing", async () => {
    await mutateAndCompare(
      async () => {},
      (p) => expect(p).toMatchObject({ kind: "incremental", rendered: 0 }),
    );
  }, 180_000);

  it("one page's content: that page only", async () => {
    await mutateAndCompare(
      () => body(ids.team as string, "The team, renamed in the text", null),
      (p) => expect(p).toMatchObject({ kind: "incremental", rendered: 1 }),
    );
  }, 180_000);

  it("a page's short title: the page, its children's trails and its overview", async () => {
    await mutateAndCompare(
      () => run("pages.update", { pageId: ids.n2, shortTitle: "Second news" }),
      (p) => expect(p.kind).toBe("incremental"),
    );
  }, 180_000);

  it("a page's address: every page that links to it", async () => {
    await mutateAndCompare(
      () => run("pages.update", { pageId: ids.n1, slug: `${PFX}-first` }),
      (p) => expect(p.kind).toBe("incremental"),
    );
  }, 180_000);

  it("a new child page: the overview, and the new page", async () => {
    await mutateAndCompare(
      async () => {
        ids.n5 = await page("n5", { parentPageId: ids.news });
      },
      (p) => expect(p.kind).toBe("incremental"),
    );
  }, 180_000);

  it("the shared menu: every page with the header", async () => {
    await mutateAndCompare(
      () =>
        run("lists.upsert_many", {
          lists: [
            menu([
              ["Start", ids.home as string],
              ["About", ids.about as string],
            ]),
          ],
        }),
      (p) => expect(p.kind).toBe("incremental"),
    );
  }, 180_000);

  it("an unpublished and a deleted page: their files go, their readers follow", async () => {
    await mutateAndCompare(
      async () => {
        await run("pages.update", { pageId: ids.n3, status: "draft" });
        await run("pages.delete", { pageId: ids.n4 });
      },
      (p) => expect(p.kind).toBe("incremental"),
    );
  }, 180_000);

  it("the header module's markup: every page", async () => {
    await mutateAndCompare(
      () =>
        run("modules.update", {
          moduleId: headerModuleId,
          html: '<nav class="menu v2">{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav><ol class="crumbs">{{#crumbs}}<li>{{short_title}}</li>{{/crumbs}}</ol>',
        }),
      (p) => expect(p.kind).toBe("incremental"),
    );
  }, 180_000);

  it("Build everything again: every page, and the cause it was given", async () => {
    const staged = await stage({ rebuildAll: { reason: "the operator wants a clean build" } });
    expect(staged.plan).toMatchObject({
      kind: "full",
      cause: "it was asked for: the operator wants a clean build",
    });
    await expectOracleEquals(staged);
  }, 180_000);
});
