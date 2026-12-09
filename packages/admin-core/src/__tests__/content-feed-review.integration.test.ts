// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the review fix round of PR #1845 (part X), on real Postgres:
 *
 *   X1  a Stage's commit never replaces what a full pass that ran, started
 *       or was asked for during its build delivered;
 *   X2  facts a failed Stage read are committed by the next Stage that
 *       builds the page unchanged;
 *   X3  the own rows a Stage's answers write are pending until it commits;
 *   X6  the needs of a chunk's several calls are merged and capped;
 *   X8  a failed Stage leaves no run state behind;
 *   X10 a page whose placement counts moved keeps them in the store;
 *   X11 run inputs that change during a pass bring one more pass;
 *   X12 asks during a pass coalesce, and the hold says when they repeat;
 *   X13 a release never waits for a plugin that no longer runs.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  applyStageRows,
  bootstrap,
  type FeedStatus,
  feedStageRunsInFlight,
  loadedPlugins,
  localBuildPluginServices,
  resetPluginHost,
  resetPluginHostSync,
  runContentFeedPasses,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import {
  type ContentFeedArgs,
  definePlugin,
  type PageOutputFacts,
  type PluginAuditFinding,
  type PluginAuditPageFacts,
  type PluginContextTier1,
  type PluginDefinition,
} from "@caelo-cms/plugin-sdk";
import {
  DatabaseAdapter,
  execute,
  OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { describeFeedWait, type ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { afterFailedStage } from "../collections/stage.js";
import { type ContentFeedCommit, commitContentFeedRun } from "../ops/content_feed_commit.js";
import { registerAdminOps } from "../register.js";
import { emptyAuditFacts } from "./fixtures/audit-facts.js";
import {
  clearStagedPageStore,
  seedStageRun,
  seedStoredPages,
} from "./fixtures/staged-page-store.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1845-review",
};
const SLUG = "t1845x-review";
const SCHEMA = `plugin_${SLUG.replace(/-/g, "_")}`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

/** What the plugin judges pages by beyond their facts (a vocabulary, say). */
let strict = false;
type Mode = "normal" | "needs-own" | "needs-pages";
let mode: Mode = "normal";
const calls: ContentFeedArgs[] = [];

/**
 * A plugin that keeps a note per page (own rows), finds `bad` titles, and
 * — when strict — titles with `strict` in them; its whole-site check
 * reads the notes.
 */
const reviewPlugin = (): PluginDefinition<PluginContextTier1> =>
  definePlugin<PluginContextTier1>({
    slug: SLUG,
    version: "1.0.0",
    tier: 1,
    manifestFormat: 2,
    tables: {
      notes: {
        description: "notes.",
        columns: { page_id: "uuid", title: "text" },
        direction: { adminOnly: { draft: true } },
        indexes: [["page_id"]],
      },
      glossary: {
        description: "glossary.",
        columns: { term: "text" },
        direction: { adminOnly: { draft: true } },
      },
    },
    config: {
      full_max: {
        type: "int",
        label: "Pages a module counts fully on",
        description: "Above this, a module counts differently (placement step).",
        effect: "rebuild",
        min: 1,
        max: 1000,
        default: 2,
      },
    },
    entityConfig: {
      page: {
        flagged: {
          type: "bool",
          label: "Flagged",
          description: "The page is flagged for the test check.",
          effect: "pages",
          default: false,
        },
      },
    },
    requestedCapabilities: ["page_output"],
    contentFeed: {
      operation: "feed",
      subscriptions: [
        {
          name: "pages",
          feed: "stage",
          items: "pages",
          details: ["output", "audit", "settings"],
          ownRows: [{ table: "notes", key: "page_id" }],
          placementSteps: { thresholds: ["full_max"] },
        },
      ],
      runInputs: { ownTables: ["glossary"] },
    },
    siteAuditOperation: "site_audit",
    operations: {
      seed: async (ctx, args) => {
        const a = args as { table: string; rows: Record<string, unknown>[] };
        return ctx.adminQuery?.insertMany(a.table, a.rows);
      },
      ask: async (ctx) => {
        await ctx.feed?.requestFullPass();
        return true;
      },
      feed: async (_ctx, args) => {
        const a = args as ContentFeedArgs;
        calls.push(a);
        if (mode === "needs-own" && a.pages.length > 0)
          return {
            needs: {
              ownRows: {
                notes: { column: "page_id", values: [(a.pages[0] as { pageId: string }).pageId] },
              },
            },
          };
        if (mode === "needs-pages" && a.pages.length > 0)
          return {
            needs: { pages: Array.from({ length: 150 }, () => crypto.randomUUID()) },
          };
        if (a.more) return undefined;
        const findings: (PluginAuditFinding & { pageId: string })[] = [];
        for (const p of a.pages) {
          const title = p.output?.title ?? "";
          if (title.includes("bad"))
            findings.push({
              pageId: p.pageId,
              rule: "bad-title",
              severity: "error",
              message: `Bad: ${title}.`,
            });
          if (p.settings?.page?.flagged === true)
            findings.push({
              pageId: p.pageId,
              rule: "flagged",
              severity: "error",
              message: `Flagged: ${title}.`,
            });
          if (strict && title.includes("strict"))
            findings.push({
              pageId: p.pageId,
              rule: "strict",
              severity: "error",
              message: `Strict: ${title}.`,
            });
        }
        const upsert = a.pages.map((p) => ({
          key: { page_id: p.pageId },
          values: { title: p.output?.title ?? "" },
        }));
        const remove = a.final ? a.removed.map((page_id) => ({ page_id })) : [];
        return {
          ...(findings.length > 0 ? { findings } : {}),
          ...(upsert.length > 0 || remove.length > 0
            ? { rows: { notes: { upsert, delete: remove } } }
            : {}),
        };
      },
      site_audit: async () => ({ findings: [] }),
    },
  });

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

async function op<T>(name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

const hex = (s: string) => createHash("sha256").update(s).digest("hex");

function factsOf(
  pageId: string,
  title: string,
  modules: readonly { moduleId: string; count: number }[] = [],
): PageOutputFacts {
  const body = {
    pageId,
    url: `https://example.com/${title}/`,
    path: `/${title}`,
    lang: "en",
    title,
    shortTitle: null,
    metaDescription: null,
    pageType: null,
    properties: {},
    terms: {},
    breadcrumb: [],
    noindex: false,
    notFoundPage: false,
    hasDeferredContent: false,
    truncated: false,
    modules: modules.map((m) => ({
      moduleId: m.moduleId,
      name: "m",
      kind: null,
      zone: "page",
      contentInstanceId: null,
      placementCount: m.count,
      contentPlacementCount: m.count,
    })),
    texts: [],
    links: [],
  };
  return { ...body, outputHash: hex(JSON.stringify(body)) } as unknown as PageOutputFacts;
}

const auditOf = (pageId: string, title: string): PluginAuditPageFacts =>
  emptyAuditFacts(pageId, `/${title}`, { title });

let ids: string[] = [];
let pluginId = "";

async function seedStore(titles: readonly string[]): Promise<void> {
  ids = titles.map(() => crypto.randomUUID()).sort();
  await sqlSystem(async (tx) => {
    await clearStagedPageStore(tx);
    await seedStoredPages(
      tx,
      await seedStageRun(tx, SYSTEM_ACTOR_ID),
      ids.map((id, i) => {
        const title = titles[i] as string;
        const f = factsOf(id, title);
        const audit = auditOf(id, title);
        return {
          pageId: id,
          sourceHash: hex(`html ${title}`),
          factsHash: f.outputHash,
          facts: f,
          auditHash: hex(JSON.stringify(audit)),
          audit,
        };
      }),
    );
    await tx`INSERT INTO stage_page_store (id, filled_run_id, parts_filled_run_id, page_count, module_counts) VALUES (true, (SELECT run_id FROM stage_pages ORDER BY page_id LIMIT 1), (SELECT run_id FROM stage_pages ORDER BY page_id LIMIT 1), ${ids.length}, '{}'::jsonb)
             ON CONFLICT (id) DO UPDATE SET page_count = EXCLUDED.page_count, module_counts = EXCLUDED.module_counts`;
  });
}

/** The plugin's notes on main: page id → title. */
async function notes(): Promise<Map<string, string>> {
  const rows = (await sqlSystem(async (tx) => {
    await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
    return tx.unsafe(
      `SELECT page_id::text AS page_id, title FROM ${SCHEMA}.notes
       WHERE caelo_deleted_at IS NULL AND caelo_chat_branch_id IS NULL`,
    );
  })) as { page_id: string; title: string }[];
  return new Map(rows.map((r) => [r.page_id, r.title] as const));
}

/** The plugin's stored findings: page id → rules. */
async function stored(): Promise<Map<string, string[]>> {
  const rows = (await sqlSystem(
    async (tx) => tx`SELECT page_id::text AS page_id, findings FROM plugin_feed_findings
                     WHERE plugin_id = ${pluginId}::uuid`,
  )) as { page_id: string; findings: { rule: string }[] }[];
  return new Map(rows.map((r) => [r.page_id, r.findings.map((f) => f.rule).sort()] as const));
}

/** The committed store's titles: page id → title. */
async function storeTitles(): Promise<Map<string, string>> {
  const rows = (await sqlSystem(
    async (tx) =>
      tx`SELECT f.page_id::text AS page_id, s.facts->>'title' AS title FROM stage_pages f
         JOIN stage_page_sets s ON s.run_id = f.run_id AND s.page_id = f.page_id`,
  )) as { page_id: string; title: string }[];
  return new Map(rows.map((r) => [r.page_id, r.title] as const));
}

async function statusOf(): Promise<FeedStatus> {
  const r = await op<{ plugins: FeedStatus[] }>("content_feed.status", {
    plugins: [{ pluginId, slug: SLUG }],
  });
  return r.plugins[0] as FeedStatus;
}

async function newRun(): Promise<string> {
  const runId = crypto.randomUUID();
  await sqlSystem(async (tx) => {
    await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
             SELECT ${runId}::uuid, t.id, ${SYSTEM_ACTOR_ID}::uuid, 'running', clock_timestamp()
             FROM deploy_targets t WHERE t.name = 'staging'`;
  });
  return runId;
}

interface StageRun {
  readonly runId: string;
  /** Ends the build and commits (or discards, `fails`). */
  finish(opts?: { readonly fails?: boolean }): Promise<ContentFeedCommit | null>;
}

/**
 * Opens a Stage over the store and delivers what it reads: `changed` pages
 * come with new titles (and each page's placements from `placements`);
 * `built` defaults to every page. The caller finishes it.
 */
async function openStage(
  changed: Readonly<Record<string, string>>,
  built: readonly string[] = ids,
  placements: Readonly<Record<string, readonly { moduleId: string; count: number }[]>> = {},
): Promise<StageRun> {
  const runId = await newRun();
  const committed = await storeTitles();
  const titleOf = (id: string) => changed[id] ?? (committed.get(id) as string);
  const offered = built.map((pageId) => ({
    pageId,
    htmlHash: hex(`html ${titleOf(pageId)}`),
    modules: (placements[pageId] ?? []).map((m) => [m.moduleId, m.count] as [string, number]),
  }));
  const needed = await localBuildPluginServices.feedStageNeeds(runId, offered, offered.length);
  await localBuildPluginServices.feedStageDeliver(
    runId,
    needed.map((pageId) => {
      const title = titleOf(pageId);
      const audit = auditOf(pageId, title);
      const modules = placements[pageId] ?? [];
      return {
        htmlHash: hex(`html ${title}`),
        facts: factsOf(pageId, title, modules),
        audit,
        auditHash: hex(JSON.stringify(audit)),
        chrome: { before: [], after: [] },
        placements: modules.map((m) => [m.moduleId, m.count] as [string, number]),
      };
    }),
    [],
  );
  return {
    runId,
    async finish(opts = {}) {
      const end = await localBuildPluginServices.feedStageFinish(runId, [...built], []);
      if (opts.fails) {
        await afterFailedStage({ adapter, registry }, SYS, runId);
        return null;
      }
      return adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
        commitContentFeedRun(tx, {
          runId,
          failed: end.failed,
          waiting: end.waiting.map((w) => w.pluginId),
          applyRows: applyStageRows,
        }),
      );
    },
  };
}

async function stage(
  changed: Readonly<Record<string, string>>,
  built: readonly string[] = ids,
  opts: { readonly fails?: boolean } = {},
): Promise<{ runId: string; commit: ContentFeedCommit | null }> {
  const s = await openStage(changed, built);
  return { runId: s.runId, commit: await s.finish(opts) };
}

const pass = (deadline = Date.now() + 120_000, now?: () => number) =>
  runContentFeedPasses({ deadline, ...(now ? { now } : {}) });

async function boot(definition: PluginDefinition<PluginContextTier1>): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
  const [row] = (await sqlSystem(
    async (tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`,
  )) as { id: string }[];
  pluginId = row?.id as string;
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    for (const t of [
      "plugin_feed_findings",
      "plugin_feed_findings_pending",
      "plugin_feed_delivery_pending",
      "plugin_feed_deliveries",
      "plugin_feed_rows_pending",
      "plugin_feed_run_plugins",
      "plugin_feed_states",
      "stage_page_sets",
      "stage_pages",
      "stage_page_store_pending",
      "stage_page_store",
    ])
      await tx.unsafe(`DELETE FROM ${t}`);
    await tx`DELETE FROM collection_releases WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    // The plugin's own writes are snapshotted under its actor.
    await tx`DELETE FROM plugin_row_snapshots WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM site_snapshots WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
  });
}

/** A fresh store of `titles`, the plugin caught up with it. */
async function fresh(titles: readonly string[]): Promise<void> {
  strict = false;
  mode = "normal";
  // The plugin starts over: no state, no deliveries, no rows.
  await sqlSystem(async (tx) => {
    for (const t of [
      "plugin_feed_findings",
      "plugin_feed_deliveries",
      "plugin_feed_states",
      "plugin_module_counts",
    ])
      await tx.unsafe(`DELETE FROM ${t} WHERE plugin_id = '${pluginId}'::uuid`);
    await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
    await tx.unsafe(`DELETE FROM ${SCHEMA}.notes`);
    await tx.unsafe(`DELETE FROM ${SCHEMA}.glossary`);
  });
  await seedStore(titles);
  const slice = await pass();
  expect(slice.finished).toEqual([SLUG]);
  expect((await statusOf()).state).toBe("caught_up");
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  await boot(reviewPlugin());
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

describe("a Stage counts only what it committed (#1845 review, X2 and X3)", () => {
  it("a page a failed Stage read first is committed by the next Stage that builds it unchanged", async () => {
    await fresh(["p0", "p1", "p2"]);
    const p1 = ids[1] as string;
    const added = crypto.randomUUID();
    // F reads a new page and a changed one, then fails.
    const f = await stage({ [added]: "new-bad", [p1]: "p1-bad" }, [...ids, added], {
      fails: true,
    });
    expect(f.commit).toBeNull();
    expect((await storeTitles()).has(added)).toBe(false);
    // S builds both exactly as F did.
    const s = await stage({ [added]: "new-bad", [p1]: "p1-bad" }, [...ids, added]);
    expect(s.commit?.failed).toEqual([]);
    ids = [...ids, added].sort();
    const r = await op<{ uncovered: number; findings: { pageId: string; rule: string }[] }>(
      "content_feed.audit_findings",
      { pluginId, deployRunId: s.runId, limit: 100 },
    );
    expect(r.uncovered).toBe(0);
    expect(r.findings.map((f) => f.pageId).sort()).toEqual([added, p1].sort());
    expect((await storeTitles()).get(added)).toBe("new-bad");
  });

  it("a failed Stage's rows never reach main: fixed, failed, undone, the error comes back", async () => {
    await fresh(["p0", "p1", "p2", "p3"]);
    const p2 = ids[2] as string;
    await stage({ [p2]: "p2-bad" });
    expect((await notes()).get(p2)).toBe("p2-bad");
    // A chat fixes it; that Stage fails.
    await stage({ [p2]: "p2-fixed" }, ids, { fails: true });
    expect((await notes()).get(p2)).toBe("p2-bad");
    // The chat is undone: the page is built as it was, and not delivered again.
    calls.length = 0;
    await stage({ [p2]: "p2-bad" });
    expect(calls.flatMap((c) => c.pages.map((p) => p.pageId))).not.toContain(p2);
    expect((await notes()).get(p2)).toBe("p2-bad");
  });

  it("a page removed in a failed Stage keeps its rows", async () => {
    const p3 = ids[3] as string;
    expect((await notes()).has(p3)).toBe(true);
    await stage(
      {},
      ids.filter((id) => id !== p3),
      { fails: true },
    );
    expect((await notes()).has(p3)).toBe(true);
    expect((await storeTitles()).has(p3)).toBe(true);
  });

  it("an older audit reads exactly what it read before while a newer Stage builds", async () => {
    const last = await stage({});
    const p0 = ids[0] as string;
    const before = {
      notes: await notes(),
      store: await storeTitles(),
      findings: await op("content_feed.audit_findings", {
        pluginId,
        deployRunId: last.runId,
        limit: 100,
      }),
    };
    const newer = await openStage({ [p0]: "p0-newer-bad" });
    expect(await notes()).toEqual(before.notes);
    expect(await storeTitles()).toEqual(before.store);
    expect(
      await op("content_feed.audit_findings", { pluginId, deployRunId: last.runId, limit: 100 }),
    ).toEqual(before.findings);
    await newer.finish();
    expect((await notes()).get(p0)).toBe("p0-newer-bad");
  });
});

describe("a Stage's commit does not replace a full pass that ran during its build (#1845 review, X1)", () => {
  it("a pass asked for while the Stage built: the Stage's pages come again", async () => {
    await fresh(["p0", "p1"]);
    const p0 = ids[0] as string;
    const s = await openStage({ [p0]: "p0-strict" });
    // What the plugin judges by changes; it asks for every page again, and
    // its pass runs (over the committed store) before the Stage commits.
    strict = true;
    const asked = await runPluginOperation({
      pluginSlug: SLUG,
      operationName: "ask",
      args: {},
      invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    });
    expect(asked.ok).toBe(true);
    expect((await pass()).finished).toEqual([SLUG]);
    const commit = await s.finish();
    // The run's deliveries were judged before the ask: they do not count.
    expect(commit?.voided).toEqual([pluginId]);
    expect(commit?.waiting).toEqual([pluginId]);
    expect(await statusOf()).toMatchObject({ state: "catching_up", reason: "stage" });
    expect((await stored()).get(p0)).toBeUndefined();
    expect((await pass()).finished).toEqual([SLUG]);
    expect((await stored()).get(p0)).toEqual(["strict"]);
    expect((await notes()).get(p0)).toBe("p0-strict");
  });

  it("a moved digest whose pass ended during the build", async () => {
    await fresh(["p0", "p1"]);
    const p1 = ids[1] as string;
    const s = await openStage({ [p1]: "p1-strict" });
    // What shapes the plugin's view of every page moves (its declaration,
    // as a new version's or new settings' would): its pass runs and ends.
    strict = true;
    const feed = loadedPlugins.byId(pluginId)?.definition.contentFeed as {
      subscriptions: { details?: string[] }[];
    };
    const sub = feed.subscriptions[0] as { details?: string[] };
    const details = sub.details;
    sub.details = ["audit", "output"];
    try {
      expect((await pass()).finished).toEqual([SLUG]);
      const commit = await s.finish();
      expect(commit?.voided).toEqual([pluginId]);
      expect((await pass()).finished).toEqual([SLUG]);
      expect((await stored()).get(p1)).toEqual(["strict"]);
    } finally {
      sub.details = details;
    }
  });
});

describe("a Stage's needs across the calls of a chunk (#1845 review, X6)", () => {
  it("merges own rows asked by every call, and caps the pages over the chunk", async () => {
    const titles = Array.from({ length: 250 }, (_, i) => `n${String(i).padStart(3, "0")}`);
    await fresh(titles);
    calls.length = 0;
    mode = "needs-own";
    const changed = Object.fromEntries(ids.map((id, i) => [id, `${titles[i]}-x`]));
    const s = await stage(changed);
    expect(s.commit?.failed).toEqual([]);
    const first = calls.filter((c) => c.pages.length > 0).map((c) => c.pages[0]?.pageId);
    expect(first.length).toBe(2);
    const more = calls.find((c) => c.more !== null);
    expect((more?.more?.ownRows.notes ?? []).map((r) => String(r.page_id)).sort()).toEqual(
      [...first].sort(),
    );
    mode = "needs-pages";
    const again = Object.fromEntries(ids.map((id, i) => [id, `${titles[i]}-y`]));
    const r = await stage(again);
    expect(r.commit?.failed[0]?.error).toContain("over the calls of one chunk");
    mode = "normal";
  });
});

describe("a failed Stage keeps no run state (#1845 review, X8)", () => {
  it("forgets the run when the build fails", async () => {
    await fresh(["p0"]);
    const s = await openStage({ [ids[0] as string]: "p0-changed" });
    expect(feedStageRunsInFlight()).toContain(s.runId);
    await afterFailedStage({ adapter, registry }, SYS, s.runId);
    expect(feedStageRunsInFlight()).not.toContain(s.runId);
  });
});

describe("placement counts reach the store (#1845 review, X10)", () => {
  it("a page whose counts moved, its HTML the same, keeps the counts this Stage built", async () => {
    await fresh(["p0", "p1"]);
    const [p0, p1] = ids as [string, string];
    const m = crypto.randomUUID();
    await stage({}, ids, {});
    const s = await openStage({}, ids, {
      [p0]: [{ moduleId: m, count: 3 }],
      [p1]: [{ moduleId: m, count: 3 }],
    });
    await s.finish();
    const rows = (await sqlSystem(
      async (tx) => tx`SELECT page_id::text AS page_id, placements FROM stage_pages`,
    )) as { page_id: string; placements: [string, number][] }[];
    for (const r of rows) expect(r.placements).toEqual([[m, 3]]);
  });
});

describe("the sweep reads the store one window at a time (#1845)", () => {
  it("compares a window per call, names what left the store at the last one", async () => {
    await fresh(["w0", "w1", "w2", "w3", "w4"]);
    const [w0, w1, , w3, w4] = ids as [string, string, string, string, string];
    const [state] = (await sqlSystem(
      async (tx) => tx`SELECT digest FROM plugin_feed_states WHERE plugin_id = ${pluginId}::uuid`,
    )) as { digest: string }[];
    type Sweep = { owed: string[]; stepsMoved: string[]; next: string | null; removed: string[] };
    const sweep = (after: string | null) =>
      op<Sweep>("content_feed.sweep", {
        pluginId,
        digest: state?.digest,
        after,
        window: 2,
      });
    // A page that left the store, a page a Stage changed after the walk.
    await sqlSystem(async (tx) => {
      await tx`DELETE FROM stage_pages WHERE page_id = ${w4}::uuid`;
      await tx`UPDATE stage_pages SET source_hash = ${hex("html w0 changed")} WHERE page_id = ${w0}::uuid`;
    });
    const first = await sweep(null);
    expect(first).toMatchObject({ owed: [w0], next: w1, removed: [] });
    const second = await sweep(w1);
    expect(second).toMatchObject({ owed: [], next: w3, removed: [] });
    // The last window is short: only it names the pages that left.
    const last = await sweep(w3);
    expect(last).toMatchObject({ owed: [], next: null, removed: [w4] });
  });
});

describe("full-pass asks and inputs (#1845 review, X11 and X12)", () => {
  it("asks while a pass runs do not restart it: they bring one more pass, and the hold says when they repeat", async () => {
    const titles = Array.from({ length: 150 }, (_, i) => `a${String(i).padStart(3, "0")}`);
    await fresh(titles);
    const ask = async () =>
      expect(
        (
          await runPluginOperation({
            pluginSlug: SLUG,
            operationName: "ask",
            args: {},
            invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
          })
        ).ok,
      ).toBe(true);
    /** One chunk of the pass, then the tick's slice ends. */
    const oneChunk = () => {
      let n = 0;
      return pass(1, () => (n++ === 0 ? 0 : 2));
    };
    await ask();
    calls.length = 0;
    await oneChunk();
    expect((await statusOf()).done).toBe(100);
    await ask();
    await ask();
    // Not restarted: it goes on from its cursor and ends.
    expect((await pass()).finished).toEqual([SLUG]);
    const walked = calls.flatMap((c) => c.pages.map((p) => p.pageId));
    expect(new Set(walked).size).toBe(walked.length);
    // The two asks made while it ran: one more pass.
    expect(await statusOf()).toMatchObject({ state: "catching_up", reason: "request" });
    await oneChunk();
    await ask();
    expect((await pass()).finished).toEqual([SLUG]);
    await oneChunk();
    await ask();
    const status = await statusOf();
    expect(status.askedInRow).toBeGreaterThanOrEqual(2);
    expect(describeFeedWait([status])).toContain("deactivate it in Settings → Plugins");
    expect((await pass()).finished).toEqual([SLUG]);
    expect((await pass()).finished).toEqual([SLUG]);
    expect((await statusOf()).state).toBe("caught_up");
  });

  it("a page whose settings change after the walk passed it comes again before the pass ends (Codex on #1845)", async () => {
    const titles = Array.from({ length: 150 }, (_, i) => `s${String(i).padStart(3, "0")}`);
    await fresh(titles);
    const p0 = ids[0] as string;
    await runPluginOperation({
      pluginSlug: SLUG,
      operationName: "ask",
      args: {},
      invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    });
    let n = 0;
    await pass(1, () => (n++ === 0 ? 0 : 2));
    expect((await statusOf()).done).toBe(100);
    await op("plugin_config.set_entities", {
      pluginSlug: SLUG,
      items: [{ kind: "page", id: p0, values: { flagged: true } }],
    });
    expect((await pass()).finished).toEqual([SLUG]);
    expect((await stored()).get(p0)).toEqual(["flagged"]);
    await op("plugin_config.set_entities", {
      pluginSlug: SLUG,
      items: [{ kind: "page", id: p0, values: { flagged: null } }],
    });
  });

  it("a page whose module changed step after the walk passed it comes again before the pass ends (Codex on #1845)", async () => {
    const titles = Array.from({ length: 150 }, (_, i) => `t${String(i).padStart(3, "0")}`);
    await fresh(titles);
    const [p0, p1] = ids as [string, string];
    const m = crypto.randomUUID();
    // On one page: the first step (full_max is 2).
    await (await openStage({}, ids, { [p0]: [{ moduleId: m, count: 1 }] })).finish();
    await runPluginOperation({
      pluginSlug: SLUG,
      operationName: "ask",
      args: {},
      invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    });
    let n = 0;
    await pass(1, () => (n++ === 0 ? 0 : 2));
    expect((await statusOf()).done).toBe(100);
    // A Stage while the plugin catches up places the module on two more
    // pages: the next step, the walked page's HTML the same. The Stage
    // leaves the catching-up plugin to its pass.
    const on3 = [{ moduleId: m, count: 3 }];
    await (await openStage({}, ids, { [p0]: on3, [p1]: on3 })).finish();
    calls.length = 0;
    expect((await pass()).finished).toEqual([SLUG]);
    const called = new Set(calls.flatMap((c) => c.pages.map((p) => p.pageId)));
    expect(called.has(p0)).toBe(true);
    expect(called.has(p1)).toBe(true);
    // Nothing else came again: the step check agrees with delivery on
    // every other page, the one with settings included.
    expect(called.size).toBe(2 + (150 - 100));
  });

  it("run inputs that change during a pass bring one more pass", async () => {
    const titles = Array.from({ length: 150 }, (_, i) => `g${String(i).padStart(3, "0")}`);
    await fresh(titles);
    await runPluginOperation({
      pluginSlug: SLUG,
      operationName: "ask",
      args: {},
      invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    });
    let n = 0;
    await pass(1, () => (n++ === 0 ? 0 : 2));
    const seeded = await runPluginOperation({
      pluginSlug: SLUG,
      operationName: "seed",
      args: { table: "glossary", rows: [{ term: "new term" }] },
      invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    });
    expect(seeded.ok).toBe(true);
    expect((await pass()).finished).toEqual([SLUG]);
    expect(await statusOf()).toMatchObject({ state: "catching_up", reason: "request" });
    expect((await pass()).finished).toEqual([SLUG]);
    expect((await statusOf()).state).toBe("caught_up");
  });
});

describe("whole tables are read only up to their allowance (#1845 review, X14)", () => {
  it("stops reading a run input table one row past what it may take", async () => {
    await fresh(["p0"]);
    const rows = Array.from({ length: 3000 }, (_, i) => ({ term: `${i}:${"x".repeat(200)}` }));
    for (let i = 0; i < rows.length; i += 1000) {
      const seeded = await runPluginOperation({
        pluginSlug: SLUG,
        operationName: "seed",
        args: { table: "glossary", rows: rows.slice(i, i + 1000) },
        invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
      });
      expect(seeded.ok).toBe(true);
    }
    // Count the rows the host's reads hand back.
    const found = registry.lookup("plugin_storage.read_all");
    if (!found.ok) throw new Error("plugin_storage.read_all is not registered");
    const readAll = found.value as unknown as {
      handler: (...a: unknown[]) => Promise<{ ok: boolean; value?: { rows: unknown[] } }>;
    };
    const handler = readAll.handler;
    let read = 0;
    readAll.handler = async (...a: unknown[]) => {
      const r = await handler(...a);
      if (r.ok) read += r.value?.rows.length ?? 0;
      return r;
    };
    try {
      await runPluginOperation({
        pluginSlug: SLUG,
        operationName: "ask",
        args: {},
        invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
      });
      const slice = await pass();
      expect(slice.failed[SLUG]).toContain("takes more than the 262144 bytes");
    } finally {
      readAll.handler = handler;
    }
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(2000);
  });
});

describe("a release waits only for a plugin that runs (#1845 review, X13)", () => {
  it("the backstop ends the wait of a plugin that was deactivated", async () => {
    await fresh(["p0"]);
    const runId = await newRun();
    await sqlSystem(
      async (tx) => tx`INSERT INTO collection_releases (run_id, plugin_id, collection, state)
                       VALUES (${runId}::uuid, ${pluginId}::uuid, 'pages', 'waiting')`,
    );
    // Still active: it waits, and the backstop wrote nothing, so the
    // gateway's plugin section is not marked stale (#1845's flow budget:
    // an UPDATE of no row fired the trigger and every tick republished).
    const marks = async () =>
      Number(
        (
          (await sqlSystem(
            async (tx) =>
              tx`SELECT count(*)::int AS n FROM public_projection_outbox WHERE section = 'plugins'`,
          )) as { n: number }[]
        )[0]?.n,
      );
    const before = await marks();
    await op("collections.unstarted_runs", { limit: 10 });
    expect(await marks()).toBe(before);
    const state = async () =>
      (
        (await sqlSystem(
          async (tx) =>
            tx`SELECT state, error FROM collection_releases WHERE run_id = ${runId}::uuid`,
        )) as { state: string; error: string | null }[]
      )[0];
    expect((await state())?.state).toBe("waiting");
    resetPluginHost();
    resetPluginHostSync();
    await op("collections.unstarted_runs", { limit: 10 });
    expect(await state()).toMatchObject({ state: "failed" });
    expect((await state())?.error).toContain("deactivated");
    await boot(reviewPlugin());
  });
});

/**
 * Review of #1883 — a Stage that continues a stopped one keeps the pages it
 * built without offering them as new: what the stopped run delivered is
 * taken over (`content_feed.adopt_runs`) and commits with the Stage that
 * ends the build; what a Stage that is not continued left is discarded.
 */
describe("a Stage that continues a stopped one keeps what it delivered (review of #1883)", () => {
  async function stagingTarget(): Promise<string> {
    const rows = (await sqlSystem(
      async (tx) => tx`SELECT id::text AS id FROM deploy_targets WHERE name = 'staging'`,
    )) as { id: string }[];
    return (rows[0] as { id: string }).id;
  }

  /** Stop `runId` as a build that ended its chunk does: failed, its deliveries kept. */
  async function stopped(runId: string): Promise<void> {
    await sqlSystem(async (tx) => {
      await tx`UPDATE deploy_runs SET status = 'failed', finished_at = clock_timestamp()
               WHERE id = ${runId}::uuid`;
    });
    await afterFailedStage({ adapter, registry }, SYS, runId, { stopped: true });
  }

  /** Offer `built` with `titles` (the committed one otherwise) for run `runId`; the pages it must read. */
  async function offer(
    runId: string,
    titles: Readonly<Record<string, string>>,
    built: readonly string[] = ids,
  ): Promise<string[]> {
    const committed = await storeTitles();
    return localBuildPluginServices.feedStageNeeds(
      runId,
      built.map((pageId) => ({
        pageId,
        htmlHash: hex(`html ${titles[pageId] ?? committed.get(pageId)}`),
        modules: [],
      })),
      built.length,
    );
  }

  async function commit(runId: string, built: readonly string[] = ids) {
    const end = await localBuildPluginServices.feedStageFinish(runId, [...built], []);
    return adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
      commitContentFeedRun(tx, {
        runId,
        failed: end.failed,
        waiting: end.waiting.map((w) => w.pluginId),
        applyRows: applyStageRows,
      }),
    );
  }

  async function pendingOf(runId: string): Promise<{ facts: number; deliveries: number }> {
    const [row] = (await sqlSystem(
      async (tx) => tx`SELECT
        (SELECT count(*)::int FROM stage_page_sets WHERE run_id = ${runId}::uuid) AS facts,
        (SELECT count(*)::int FROM plugin_feed_delivery_pending WHERE run_id = ${runId}::uuid) AS deliveries`,
    )) as { facts: number; deliveries: number }[];
    return row as { facts: number; deliveries: number };
  }

  it("offers the stopped run's pages without reading them again, and commits its deliveries", async () => {
    await fresh(["p0", "p1", "p2"]);
    const [, p1, p2] = ids as [string, string, string];
    const target = await stagingTarget();
    const x = await openStage({ [p1]: "p1-x", [p2]: "p2-x" });
    await stopped(x.runId);
    expect(await pendingOf(x.runId)).toEqual({ facts: 2, deliveries: 2 });

    const y = await newRun();
    await localBuildPluginServices.feedStageAdopt(y, target, [x.runId]);
    expect(await pendingOf(x.runId)).toEqual({ facts: 0, deliveries: 0 });
    expect(await offer(y, { [p1]: "p1-x", [p2]: "p2-x" })).toEqual([]);
    const done = await commit(y);
    expect(done.failed).toEqual([]);
    expect((await storeTitles()).get(p1)).toBe("p1-x");
    expect((await notes()).get(p2)).toBe("p2-x");
  });

  it("reads a kept page again when it changed after the stopped run delivered it", async () => {
    await fresh(["p0", "p1"]);
    const [, p1] = ids as [string, string];
    const target = await stagingTarget();
    const x = await openStage({ [p1]: "p1-x" });
    await stopped(x.runId);
    const y = await newRun();
    await localBuildPluginServices.feedStageAdopt(y, target, [x.runId]);
    expect(await offer(y, { [p1]: "p1-y" })).toEqual([p1]);
  });

  it("removes a page the stopped run delivered that the continuing build no longer builds", async () => {
    await fresh(["p0", "p1", "p2"]);
    const [p0, p1, p2] = ids as [string, string, string];
    const target = await stagingTarget();
    const added = crypto.randomUUID();
    const x = await openStage({ [added]: "new-x" }, [...ids, added]);
    await stopped(x.runId);
    const y = await newRun();
    await localBuildPluginServices.feedStageAdopt(y, target, [x.runId]);
    expect(await offer(y, {}, [p0, p1, p2])).toEqual([]);
    await commit(y, [p0, p1, p2]);
    expect((await storeTitles()).has(added)).toBe(false);
    const delivered = (await sqlSystem(
      async (tx) => tx`SELECT item_id::text AS id FROM plugin_feed_deliveries
                       WHERE plugin_id = ${pluginId}::uuid AND item_id = ${added}::uuid`,
    )) as unknown[];
    expect(delivered).toEqual([]);
  });

  it("discards what a stopped Stage left when the next one does not continue it", async () => {
    await fresh(["p0", "p1"]);
    const [, p1] = ids as [string, string];
    const target = await stagingTarget();
    const x = await openStage({ [p1]: "p1-x" });
    await stopped(x.runId);
    const y = await newRun();
    await localBuildPluginServices.feedStageAdopt(y, target, []);
    expect(await pendingOf(x.runId)).toEqual({ facts: 0, deliveries: 0 });
    expect(await pendingOf(y)).toEqual({ facts: 0, deliveries: 0 });
    expect(await offer(y, { [p1]: "p1-x" })).toEqual([p1]);
  });

  it("a page read again over a set it took over keeps the facts that set holds (merge of #1952)", async () => {
    await fresh(["p0", "p1"]);
    const [, p1] = ids as [string, string];
    const target = await stagingTarget();
    const x = await openStage({ [p1]: "p1-x" });
    await stopped(x.runId);
    // The plugin's state moved since: its deliveries are not taken over,
    // so it needs p1 again, whose taken-over set carries facts the store
    // does not hold.
    await sqlSystem(async (tx) => {
      await tx`UPDATE plugin_feed_run_plugins SET digest = ${"f".repeat(64)} WHERE run_id = ${x.runId}::uuid`;
    });
    const y = await newRun();
    await localBuildPluginServices.feedStageAdopt(y, target, [x.runId]);
    expect(await offer(y, { [p1]: "p1-x" })).toEqual([p1]);
    const audit = auditOf(p1, "p1-x");
    await localBuildPluginServices.feedStageDeliver(
      y,
      [
        {
          htmlHash: hex("html p1-x"),
          facts: factsOf(p1, "p1-x", []),
          audit,
          auditHash: hex(JSON.stringify(audit)),
          chrome: { before: [], after: [] },
          placements: [],
        },
      ],
      [],
    );
    // A row without facts would name facts only the taken-over set held,
    // and the commit would refuse it.
    const done = await commit(y);
    expect(done.failed).toEqual([]);
    expect((await storeTitles()).get(p1)).toBe("p1-x");
    expect((await notes()).get(p1)).toBe("p1-x");
  });

  it("takes over nothing a plugin received under a state that moved since", async () => {
    await fresh(["p0", "p1"]);
    const [, p1] = ids as [string, string];
    const target = await stagingTarget();
    const x = await openStage({ [p1]: "p1-x" });
    await stopped(x.runId);
    await sqlSystem(async (tx) => {
      await tx`UPDATE plugin_feed_run_plugins SET digest = ${"f".repeat(64)} WHERE run_id = ${x.runId}::uuid`;
    });
    const y = await newRun();
    await localBuildPluginServices.feedStageAdopt(y, target, [x.runId]);
    // The facts are the page's, whatever the plugin: they are taken over.
    expect(await pendingOf(y)).toEqual({ facts: 1, deliveries: 0 });
  });
});
