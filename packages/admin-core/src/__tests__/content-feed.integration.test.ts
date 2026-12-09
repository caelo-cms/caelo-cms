// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the content feed on real Postgres, with the plugin host and the
 * `content_feed.*` operations:
 *
 * - a full pass delivers every page of the staged page store in chunks,
 *   each page with the plugin's own rows, the run inputs with every call,
 *   and stores the answers in bulk; a second pass delivers nothing;
 * - "needs more": a handler names another page, and the next call of the
 *   chunk brings it;
 * - adversarial: a handler that reads core content is refused with the next
 *   step; one that asks for everything, or asks twice, is refused; a pass
 *   interrupted (its time slice over, or its handler failing) goes on from
 *   its cursor and delivers nothing twice;
 * - a Stage delivers only the pages that changed to the plugins that are
 *   caught up, pending until the Stage commits; a plugin whose digest moved
 *   is left to its pass;
 * - the measurement: the core statements per chunk do not grow with the
 *   number of subscribed plugins; own rows cost one read per table and
 *   chunk, whatever the number of pages.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  applyStageRows,
  bootstrap,
  localBuildPluginServices,
  type PassSlice,
  registerPluginStorageOps,
  resetFeedStageRuns,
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
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import type { ToolContext } from "../ai/tools/dispatch.js";
import { getPluginTool } from "../ai/tools/operator-dashboard-tools.js";
import { commitContentFeedRun } from "../ops/content_feed_commit.js";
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
  requestId: "t1843-feed",
};
const OWN = "t1843-own";
const OUT = (n: number) => `t1843-out${n}`;
const SLUGS = [OWN, ...[1, 2, 3, 4].map(OUT)];

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

type Mode = "rows" | "needs" | "greedy" | "twice" | "core";
let mode: Mode = "rows";
/** The handler call (by count of calls with pages) that throws once, or null. */
let failOnPageCall: number | null = null;
let needPage = "";
const ownCalls: ContentFeedArgs[] = [];
const outCalls = new Map<string, number>();

const ownPlugin = definePlugin<PluginContextTier1>({
  slug: OWN,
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
  requestedCapabilities: ["page_output", "cms_admin"],
  contentFeed: {
    operation: "feed",
    subscriptions: [
      {
        name: "pages",
        feed: "stage",
        items: "pages",
        details: ["output"],
        ownRows: [{ table: "notes", key: "page_id" }],
      },
    ],
    runInputs: { ownTables: ["glossary"] },
  },
  operations: {
    seed: async (ctx, args) => {
      const a = args as { table: string; rows: Record<string, unknown>[] };
      return ctx.adminQuery?.insertMany(a.table, a.rows);
    },
    ask: async (ctx) => {
      await ctx.feed?.requestFullPass();
      return true;
    },
    feed: async (ctx, args) => {
      const a = args as ContentFeedArgs;
      ownCalls.push(a);
      if (a.pages.length > 0 && failOnPageCall !== null) {
        const n = ownCalls.filter((c) => c.pages.length > 0).length;
        if (n === failOnPageCall) {
          failOnPageCall = null;
          throw new Error("t1843: the handler fails once");
        }
      }
      if (mode === "core") await ctx.cms?.call("pages.list", {});
      if (mode === "greedy" && a.pages.length > 0)
        return {
          needs: { pages: Array.from({ length: 201 }, () => crypto.randomUUID()) },
        };
      if (mode === "twice" && a.pages.length > 0) return { needs: { pages: [needPage] } };
      if (mode === "twice" && a.more) return { needs: { pages: [needPage] } };
      if (mode === "needs" && a.pages.length > 0) return { needs: { pages: [needPage] } };
      const pages = a.more ? a.more.pages : a.pages;
      const upsert = pages.map((p) => ({
        key: { page_id: p.pageId },
        values: { title: p.output?.title ?? "" },
      }));
      const remove = a.final ? a.removed.map((page_id) => ({ page_id })) : [];
      if (upsert.length === 0 && remove.length === 0) return undefined;
      return {
        rows: {
          notes: {
            ...(upsert.length > 0 ? { upsert } : {}),
            ...(remove.length > 0 ? { delete: remove } : {}),
          },
        },
      };
    },
  },
});

/** A plugin that subscribes to the pages' output and answers nothing. */
const outPlugin = (slug: string) =>
  definePlugin({
    slug,
    version: "1.0.0",
    tier: 1,
    manifestFormat: 2,
    tables: {},
    requestedCapabilities: ["page_output"],
    contentFeed: {
      operation: "feed",
      subscriptions: [{ name: "pages", feed: "stage", items: "pages", details: ["output"] }],
    },
    operations: {
      feed: async () => {
        outCalls.set(slug, (outCalls.get(slug) ?? 0) + 1);
        return undefined;
      },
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

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM plugin_feed_delivery_pending`;
    await tx`DELETE FROM plugin_feed_deliveries`;
    await tx`DELETE FROM plugin_feed_states`;
    await clearStagedPageStore(tx);
    await tx`DELETE FROM stage_page_store`;
    for (const slug of SLUGS) {
      await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${slug}))`;
      // The plugin's own writes are snapshotted under its actor.
      await tx`DELETE FROM plugin_row_snapshots WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${slug})`;
      await tx`DELETE FROM site_snapshots WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${slug}))`;
      await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${slug})`;
      await tx`DELETE FROM plugins WHERE slug = ${slug}`;
      await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${slug.replace(/-/g, "_")}" CASCADE`);
    }
  });
}

async function boot(definitions: readonly PluginDefinition<PluginContextTier1>[]): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: definitions.map((definition) => ({ definition })),
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
}

const hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** A page's facts as a Stage reads them (only what the handlers here look at). */
function factsOf(pageId: string, title: string): PageOutputFacts {
  const body = {
    pageId,
    url: `https://example.com/${title}/`,
    path: `/${title}`,
    lang: "de",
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
    modules: [],
    texts: [{ text: `Text of ${title}` }],
    links: [],
  };
  return { ...body, outputHash: hex(JSON.stringify(body)) } as unknown as PageOutputFacts;
}

/** A page's audit facts (#1843 wave 2: the store keeps them beside the output facts). */
function auditOf(pageId: string, title: string): PluginAuditPageFacts {
  return emptyAuditFacts(pageId, `/${title}`);
}

/** Fills the staged page store with `n` pages, as a Stage would (fixture SQL). Ids sorted. */
async function seedStore(n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => crypto.randomUUID()).sort();
  await sqlSystem(async (tx) => {
    await clearStagedPageStore(tx);
    await seedStoredPages(
      tx,
      await seedStageRun(tx, SYSTEM_ACTOR_ID),
      ids.map((id, i) => {
        const f = factsOf(id, `p${i}`);
        const audit = auditOf(id, `p${i}`);
        return {
          pageId: id,
          sourceHash: hex(`source ${id}`),
          factsHash: f.outputHash,
          facts: f,
          auditHash: hex(JSON.stringify(audit)),
          audit,
        };
      }),
    );
    await tx`INSERT INTO stage_page_store (id, filled_run_id, parts_filled_run_id, page_count, module_counts) VALUES (true, (SELECT run_id FROM stage_pages ORDER BY page_id LIMIT 1), (SELECT run_id FROM stage_pages ORDER BY page_id LIMIT 1), ${n}, '{}'::jsonb)
             ON CONFLICT (id) DO UPDATE SET page_count = EXCLUDED.page_count, module_counts = EXCLUDED.module_counts`;
  });
  return ids;
}

async function own<T>(operation: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    pluginSlug: OWN,
    operationName: operation,
    args,
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
  });
  if (!r.ok) throw new Error(`${operation}: ${r.error.message}`);
  return r.value as T;
}

/** The plugin's own rows, read as the plugin (RLS). */
async function notes(): Promise<{ page_id: string; title: string }[]> {
  return sqlSystem(async (tx) => {
    const [p] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${OWN}`) as {
      id: string;
    }[];
    await tx`SELECT set_config('caelo.plugin_id', ${p?.id ?? ""}, true)`;
    return (await tx.unsafe(
      `SELECT page_id::text AS page_id, title FROM plugin_t1843_own.notes WHERE caelo_deleted_at IS NULL`,
    )) as { page_id: string; title: string }[];
  });
}

async function status(): Promise<
  { slug: string; state: string; done: number; total: number; error: string | null }[]
> {
  const plugins = await sqlSystem(
    async (tx) =>
      (await tx`SELECT id::text AS "pluginId", slug FROM plugins WHERE slug LIKE 't1843-%' ORDER BY slug`) as {
        pluginId: string;
        slug: string;
      }[],
  );
  const r = await execute(registry, adapter, SYS, "content_feed.status", { plugins });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return (r.value as { plugins: never[] }).plugins;
}

const pass = (deadline = Date.now() + 120_000, now?: () => number): Promise<PassSlice> =>
  runContentFeedPasses({ deadline, ...(now ? { now } : {}) });

const pagesOf = (calls: readonly ContentFeedArgs[]) => calls.flatMap((c) => c.pages);

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

describe("the full pass (#1843)", () => {
  let ids: string[] = [];

  it("waits while no Stage filled the staged page store", async () => {
    await boot([ownPlugin]);
    const slice = await pass();
    expect(slice.waitingForStage).toBe(true);
    expect(ownCalls).toEqual([]);
    expect((await status()).find((s) => s.slug === OWN)?.state).toBe("waiting_for_stage");
  });

  it("delivers every page in chunks, with its own rows and the run inputs, and stores the answers in bulk", async () => {
    ids = await seedStore(250);
    await own("seed", { table: "glossary", rows: [{ term: "Preis" }, { term: "Paket" }] });
    await own("seed", {
      table: "notes",
      rows: (ids.slice(0, 3) as string[]).map((page_id) => ({ page_id, title: "old" })),
    });
    ownCalls.length = 0;
    const slice = await pass();
    expect(slice.failed).toEqual({});
    expect(slice.finished).toEqual([OWN]);
    const withPages = ownCalls.filter((c) => c.pages.length > 0);
    // 250 pages in chunks of 100: three calls, never more than 200 pages each.
    expect(withPages.map((c) => c.pages.length)).toEqual([100, 100, 50]);
    expect(pagesOf(ownCalls).map((p) => p.pageId)).toEqual(ids);
    expect(withPages.every((c) => c.runId === null && c.pass?.reason === "new")).toBe(true);
    expect(withPages.at(-1)?.pass?.done).toBe(200);
    // The run inputs come with every call, read once.
    expect(
      ownCalls.every(
        (c) =>
          JSON.stringify(c.run.ownTables.glossary?.map((g) => g.term).sort()) ===
          JSON.stringify(["Paket", "Preis"]),
      ),
    ).toBe(true);
    // Each page comes with its own rows.
    const first = pagesOf(ownCalls)[0];
    expect(first?.ownRows.notes?.map((r) => r.title)).toEqual(["old"]);
    expect(pagesOf(ownCalls)[10]?.ownRows.notes).toEqual([]);
    expect(ownCalls.at(-1)?.final).toBe(true);
    const rows = await notes();
    expect(rows).toHaveLength(250);
    expect(rows.find((r) => r.page_id === ids[0])?.title).toBe("p0");
    expect((await status()).find((s) => s.slug === OWN)).toMatchObject({
      state: "caught_up",
      done: 250,
    });
    // The AI reads it in the plugin's detail.
    const detail = await getPluginTool.handler({ ...SYS, actorKind: "ai" }, { slug: OWN }, {
      adapter,
      registry,
    } as ToolContext);
    expect(detail.ok && detail.content).toContain("content feed: caught up");
  });

  it("delivers nothing again to a plugin that is caught up", async () => {
    ownCalls.length = 0;
    const slice = await pass();
    expect(slice.delivered).toEqual({});
    expect(ownCalls).toEqual([]);
  });

  it("brings what a handler names in needs on the next call of the chunk", async () => {
    mode = "needs";
    needPage = ids[200] as string;
    await own("ask", {});
    ownCalls.length = 0;
    try {
      const slice = await pass();
      expect(slice.failed).toEqual({});
      expect(slice.finished).toEqual([OWN]);
    } finally {
      mode = "rows";
    }
    const more = ownCalls.filter((c) => c.more !== null);
    // One round per chunk that asked.
    expect(more).toHaveLength(3);
    expect(more[0]?.pass?.reason).toBe("request");
    expect(more[0]?.more?.pages.map((p) => [p.pageId, p.output?.title])).toEqual([
      [ids[200], "p200"],
    ]);
    expect(more[0]?.more?.pages[0]?.ownRows.notes?.map((r) => r.title)).toEqual(["p200"]);
  });

  it("refuses a handler that reads core content, with the next step", async () => {
    mode = "core";
    await own("ask", {});
    let slice: PassSlice;
    try {
      slice = await pass();
    } finally {
      mode = "rows";
    }
    expect(slice.failed[OWN]).toContain("reads no core content itself");
    expect(slice.failed[OWN]).toContain("needs");
    const s = (await status()).find((x) => x.slug === OWN);
    expect(s).toMatchObject({ state: "failed", done: 0 });
    expect(s?.error).toContain("subscription");
  });

  it("refuses a handler that asks for everything, or asks twice", async () => {
    mode = "greedy";
    try {
      expect((await pass()).failed[OWN]).toContain("at most 200 come per chunk");
      mode = "twice";
      needPage = ids[5] as string;
      expect((await pass()).failed[OWN]).toContain("asked for more twice");
    } finally {
      mode = "rows";
    }
  });

  it("goes on from its cursor when its time slice ends, delivering nothing twice", async () => {
    ownCalls.length = 0;
    let checks = 0;
    // The clock allows one chunk, then the slice is over.
    const cut = await pass(1, () => (checks++ === 0 ? 0 : Number.MAX_SAFE_INTEGER));
    expect(cut.failed).toEqual({});
    expect(cut.finished).toEqual([]);
    expect((await status()).find((s) => s.slug === OWN)).toMatchObject({
      state: "catching_up",
      done: 100,
    });
    const before = pagesOf(ownCalls).map((p) => p.pageId);
    expect(before).toEqual(ids.slice(0, 100));
    ownCalls.length = 0;
    const rest = await pass();
    expect(rest.finished).toEqual([OWN]);
    expect(pagesOf(ownCalls).map((p) => p.pageId)).toEqual(ids.slice(100));
  });

  it("keeps its cursor when its handler fails, and the next run goes on from it", async () => {
    await own("ask", {});
    ownCalls.length = 0;
    failOnPageCall = 2;
    const failed = await pass();
    expect(failed.failed[OWN]).toContain("fails once");
    expect((await status()).find((s) => s.slug === OWN)).toMatchObject({
      state: "failed",
      done: 100,
    });
    ownCalls.length = 0;
    const resumed = await pass();
    expect(resumed.failed).toEqual({});
    expect(resumed.finished).toEqual([OWN]);
    expect(pagesOf(ownCalls).map((p) => p.pageId)).toEqual(ids.slice(100));
  });

  it("sweeps what changed after the walk passed it, and drops what left the store", async () => {
    await own("ask", {});
    let checks = 0;
    await pass(1, () => (checks++ === 0 ? 0 : Number.MAX_SAFE_INTEGER));
    // A Stage changed a page the walk already passed and took another away.
    const changed = ids[0] as string;
    const gone = ids[1] as string;
    await sqlSystem(async (tx) => {
      const f = factsOf(changed, "p0-new");
      await tx`UPDATE stage_pages SET source_hash = ${hex("changed")}, facts_hash = ${f.outputHash}
               WHERE page_id = ${changed}::uuid`;
      await tx`UPDATE stage_page_sets s SET source_hash = ${hex("changed")}, facts_hash = ${f.outputHash},
               facts = ${JSON.stringify(f)}::text::jsonb FROM stage_pages f
               WHERE f.page_id = ${changed}::uuid AND s.run_id = f.run_id AND s.page_id = f.page_id`;
      await tx`DELETE FROM stage_pages WHERE page_id = ${gone}::uuid`;
    });
    ownCalls.length = 0;
    const slice = await pass();
    expect(slice.finished).toEqual([OWN]);
    const delivered = pagesOf(ownCalls).map((p) => p.pageId);
    expect(delivered.filter((id) => id === changed)).toHaveLength(1);
    expect(delivered.at(-1)).toBe(changed);
    expect(ownCalls.at(-1)?.removed).toEqual([gone]);
    const rows = await notes();
    expect(rows.find((r) => r.page_id === changed)?.title).toBe("p0-new");
    expect(rows.find((r) => r.page_id === gone)).toBeUndefined();
  });
  it("reports a page as gone when a Stage removes it before a requested pass reaches it", async () => {
    // Caught up; then the plugin asks for every page again.
    await pass();
    await sqlSystem(
      (tx) => tx`UPDATE plugin_feed_states SET pass_requested_at = now()
                 WHERE plugin_id = (SELECT id FROM plugins WHERE slug = ${OWN})`,
    );
    let checks = 0;
    await pass(1, () => (checks++ === 0 ? 0 : Number.MAX_SAFE_INTEGER));
    // A Stage takes away a page the walk has not reached.
    const remaining = await sqlSystem(
      async (tx) =>
        (await tx`SELECT page_id::text AS id FROM stage_pages ORDER BY page_id DESC LIMIT 1`) as {
          id: string;
        }[],
    );
    const gone = remaining[0]?.id as string;
    await sqlSystem((tx) => tx`DELETE FROM stage_pages WHERE page_id = ${gone}::uuid`);
    ownCalls.length = 0;
    const slice = await pass();
    expect(slice.finished).toEqual([OWN]);
    expect(pagesOf(ownCalls).map((p) => p.pageId)).not.toContain(gone);
    expect(ownCalls.at(-1)?.removed).toContain(gone);
  });
});

describe("the content feed at a Stage (#1843)", () => {
  it("delivers only the changed pages to a caught-up plugin, pending until the Stage commits", async () => {
    const services = localBuildPluginServices;
    const store = await sqlSystem(
      async (tx) =>
        (await tx`SELECT page_id::text AS id, source_hash FROM stage_pages ORDER BY page_id`) as {
          id: string;
          source_hash: string;
        }[],
    );
    const runId = crypto.randomUUID();
    await sqlSystem(async (tx) => {
      await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
               SELECT ${runId}::uuid, t.id, ${SYSTEM_ACTOR_ID}::uuid, 'running', now()
               FROM deploy_targets t WHERE t.name = 'staging'`;
    });
    try {
      const changed = store[3]?.id as string;
      const offered = store.map((p) => ({
        pageId: p.id,
        htmlHash: p.id === changed ? hex("edited") : p.source_hash,
        modules: [] as [string, number][],
      }));
      ownCalls.length = 0;
      const needed = await services.feedStageNeeds(runId, offered, offered.length);
      expect(needed).toEqual([changed]);
      await services.feedStageDeliver(
        runId,
        [
          {
            htmlHash: hex("edited"),
            facts: factsOf(changed, "p3-edited"),
            audit: auditOf(changed, "p3-edited"),
            auditHash: hex("p3-edited audit"),
            chrome: { before: [], after: [] },
            placements: [],
          },
        ],
        [],
      );
      expect(pagesOf(ownCalls).map((p) => p.pageId)).toEqual([changed]);
      expect(ownCalls.every((c) => c.runId === runId && c.pass === null)).toBe(true);
      const finish = await services.feedStageFinish(
        runId,
        offered.map((p) => p.pageId),
        [],
      );
      expect(finish.failed).toEqual([]);
      expect(ownCalls.at(-1)?.final).toBe(true);
      // The store holds the Stage's facts; the delivery is pending until the commit.
      const pending = await sqlSystem(
        async (tx) =>
          (await tx`SELECT count(*)::int AS n FROM plugin_feed_delivery_pending WHERE run_id = ${runId}::uuid AND NOT removed`) as {
            n: number;
          }[],
      );
      expect(pending[0]?.n).toBe(1);
      await adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
        commitContentFeedRun(tx, { runId, failed: [], applyRows: applyStageRows }),
      );
      // Committed: the same offer needs nothing.
      const next = crypto.randomUUID();
      await sqlSystem(async (tx) => {
        await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
                 SELECT ${next}::uuid, t.id, ${SYSTEM_ACTOR_ID}::uuid, 'running', now()
                 FROM deploy_targets t WHERE t.name = 'staging'`;
      });
      const again = await services.feedStageNeeds(
        next,
        offered.map((p) => (p.pageId === changed ? { ...p, htmlHash: hex("edited") } : p)),
        offered.length,
      );
      expect(again).toEqual([]);
      resetFeedStageRuns();
      await sqlSystem(async (tx) => tx`DELETE FROM deploy_runs WHERE id = ${next}::uuid`);
    } finally {
      // Ended, not deleted: the store names this Stage as the one that
      // filled it (stage_page_store.filled_run_id, whose foreign key would
      // clear it), and a store whose filling Stage is unknown is not read.
      await sqlSystem(
        async (tx) =>
          tx`UPDATE deploy_runs SET status = 'succeeded', finished_at = now() WHERE id = ${runId}::uuid`,
      );
    }
  });

  it("leaves a plugin whose digest moved to its pass, and the Stage refuses nothing", async () => {
    await boot([ownPlugin, outPlugin(OUT(1))]);
    const store = await sqlSystem(
      async (tx) =>
        (await tx`SELECT page_id::text AS id, source_hash FROM stage_pages ORDER BY page_id`) as {
          id: string;
          source_hash: string;
        }[],
    );
    const runId = crypto.randomUUID();
    await sqlSystem(async (tx) => {
      await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
               SELECT ${runId}::uuid, t.id, ${SYSTEM_ACTOR_ID}::uuid, 'running', now()
               FROM deploy_targets t WHERE t.name = 'staging'`;
    });
    try {
      outCalls.clear();
      const needed = await localBuildPluginServices.feedStageNeeds(
        runId,
        store.map((p) => ({ pageId: p.id, htmlHash: p.source_hash, modules: [] })),
        store.length,
      );
      // The new plugin is not caught up: no page is read for it at this Stage.
      expect(needed).toEqual([]);
      await localBuildPluginServices.feedStageFinish(
        runId,
        store.map((p) => p.id),
        [],
      );
      expect(outCalls.get(OUT(1)) ?? 0).toBe(0);
      expect((await status()).find((s) => s.slug === OUT(1))?.state).toBe("catching_up");
      const slice = await pass();
      expect(slice.finished).toEqual([OUT(1)]);
    } finally {
      await sqlSystem(async (tx) => tx`DELETE FROM deploy_runs WHERE id = ${runId}::uuid`);
    }
  });
});

describe("the cost of a chunk (#1843 measurement)", () => {
  /** Statements and op calls per op, counted at the op handlers' transaction. */
  function countStatements(prefixes: readonly string[]) {
    const counts = new Map<string, { calls: number; statements: number }>();
    const restore: (() => void)[] = [];
    for (const name of registry.names()) {
      if (!prefixes.some((p) => name.startsWith(p))) continue;
      const found = registry.lookup(name);
      if (!found.ok) continue;
      const op = found.value as {
        handler: (c: unknown, i: unknown, tx: TransactionRunner) => unknown;
      };
      const original = op.handler;
      op.handler = (c, i, tx) => {
        // A pass step's forms differ in when they run: count them apart.
        const kind = (i as { kind?: unknown } | null)?.kind;
        const key = typeof kind === "string" ? `${name}:${kind}` : name;
        const entry = counts.get(key) ?? { calls: 0, statements: 0 };
        entry.calls++;
        counts.set(key, entry);
        const counted = new Proxy(tx, {
          get(target, key, receiver) {
            if (key === "execute")
              return (...args: unknown[]) => {
                entry.statements++;
                return (target.execute as (...a: unknown[]) => unknown)(...args);
              };
            return Reflect.get(target, key, receiver);
          },
        });
        return original(c, i, counted);
      };
      restore.push(() => {
        op.handler = original;
      });
    }
    return {
      counts,
      total: (prefix: string) =>
        [...counts.entries()]
          .filter(([n]) => n.startsWith(prefix))
          .reduce(
            (a, [, v]) => ({ calls: a.calls + v.calls, statements: a.statements + v.statements }),
            {
              calls: 0,
              statements: 0,
            },
          ),
      restore: () => {
        for (const r of restore) r();
      },
    };
  }

  /** One full pass of `plugins` over a store of 300 pages (3 chunks), counted. */
  async function measure(plugins: readonly PluginDefinition<PluginContextTier1>[]) {
    await wipe();
    await boot(plugins);
    await seedStore(300);
    // The storage ops register on first use; the meter wraps what is registered.
    registerPluginStorageOps(registry);
    const meter = countStatements(["content_feed.", "plugin_storage.", "plugin_config."]);
    outCalls.clear();
    try {
      const slice = await pass();
      expect(slice.failed).toEqual({});
      expect(slice.finished.length).toBe(plugins.length);
    } finally {
      meter.restore();
    }
    const per = (n: number) => Math.round((n / 3) * 100) / 100;
    const core = meter.total("content_feed.");
    const own = meter.total("plugin_storage.");
    return {
      plugins: plugins.length,
      coreStatements: core.statements,
      coreOpCalls: core.calls,
      ownStatements: own.statements,
      ownOpCalls: own.calls,
      perChunk: { coreStatements: per(core.statements), ownOpCalls: per(own.calls) },
      handlerCalls: [...outCalls.values()].reduce((a, b) => a + b, 0),
      byOp: Object.fromEntries(meter.counts),
    };
  }

  it("the core statements per chunk do not grow with the number of subscribed plugins", async () => {
    const one = await measure([outPlugin(OUT(1))]);
    const two = await measure([outPlugin(OUT(1)), outPlugin(OUT(2))]);
    const four = await measure([1, 2, 3, 4].map((n) => outPlugin(OUT(n))));
    /** Statements of the ops that run once per chunk for every plugin together. */
    const sum = (m: typeof one, ops: readonly string[]) =>
      ops.reduce(
        (a, n) => a + ((m.byOp[n] as { statements: number } | undefined)?.statements ?? 0),
        0,
      );
    const CHUNK = ["content_feed.read", "content_feed.record", "content_feed.pass_step:progress"];
    const START = ["content_feed.ensure_passes", "content_feed.store"];
    const END = ["content_feed.sweep", "content_feed.pass_step:finish"];
    console.log(
      "[t1843 measurement] 300 pages, 3 chunks of 100 | plugins | chunk statements (per chunk) | pass start | per plugin at its end | own-storage op calls | handler calls",
    );
    for (const m of [one, two, four])
      console.log(
        `[t1843 measurement] ${m.plugins} | ${sum(m, CHUNK)} (${Math.round((sum(m, CHUNK) / 3) * 100) / 100}) | ${sum(m, START)} | ${sum(m, END) / m.plugins} | ${m.ownOpCalls} | ${m.handlerCalls}`,
      );
    // Every chunk's reads and writes cover every plugin together.
    expect(sum(two, CHUNK)).toBe(sum(one, CHUNK));
    expect(sum(four, CHUNK)).toBe(sum(one, CHUNK));
    for (const op of CHUNK)
      expect((four.byOp[op] as { calls: number }).calls).toBe(
        (one.byOp[op] as { calls: number }).calls,
      );
    // What a plugin's pass costs at its end is the same for each plugin.
    expect(sum(four, END)).toBe(4 * sum(one, END));
    // Output-only plugins read none of their own storage.
    expect(four.ownOpCalls).toBe(0);
    // One handler call per plugin and chunk, plus its final call.
    expect(four.handlerCalls).toBe(4 * (3 + 1));
  }, 120_000);

  it("own rows cost one read per table and chunk, whatever the number of pages", async () => {
    const m = await measure([ownPlugin]);
    console.log(
      `[t1843 measurement] own rows: plugin_storage.read_by_keys calls ${JSON.stringify(m.byOp["plugin_storage.read_by_keys"])}, upsert_many calls ${JSON.stringify(m.byOp["plugin_storage.upsert_many"])}`,
    );
    // Three chunks of 100 pages: three reads of its own rows, three bulk writes.
    expect((m.byOp["plugin_storage.read_by_keys"] as { calls: number }).calls).toBe(3);
    expect((m.byOp["plugin_storage.upsert_many"] as { calls: number }).calls).toBe(3);
    // The run inputs: one host-paged read, once per run.
    expect((m.byOp["plugin_storage.read_all"] as { calls: number }).calls).toBe(1);
  }, 120_000);
});
