// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the bulk operations on a plugin's private storage, on real
 * Postgres: `readAll` pages past one read's 1000 rows inside one call,
 * `readByKeys` past 1000 values, `distinct`, `insertMany`, `upsertMany`
 * (insert, update and the fold of rows sharing a key, in a few statements)
 * and `deleteMany` (every row or none). A read by a column no index leads
 * is refused like `list`. The same calls work from a sandboxed plugin,
 * whose answers come back in pages that fit the child's line.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  definePlugin,
  type PluginContextTier1,
  type PluginManifest,
  type PluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { makePluginContext } from "./capabilities.js";
import type { HostAdminQuery } from "./host-admin-query.js";
import { bootstrap, loadedPlugins, resetPluginHost } from "./index.js";
import { runSandbox } from "./sandbox-runtime.js";

const actorId = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1843-bulk";
const OTHER = "t1843-bulk-other";
const TABLES = {
  items: {
    description: "Items.",
    columns: { page_id: "uuid", kind: "text", n: "int", note: "text", data: "jsonb" },
    direction: { adminOnly: { draft: true } },
    indexes: [["page_id"], ["kind"]],
  },
} satisfies PluginTables;
let adapter: DatabaseAdapter;
const registry = new OperationRegistry();
let q: HostAdminQuery;
let other: HostAdminQuery;
let ctx: PluginContextTier1;

async function rowsAs(slug: string): Promise<Record<string, unknown>[]> {
  const sql = new SQL(process.env.ADMIN_DATABASE_URL as string);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      const [p] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${slug}`) as {
        id: string;
      }[];
      if (!p) throw new Error(`no plugin row for ${slug}`);
      await tx`SELECT set_config('caelo.plugin_id', ${p.id}, true)`;
      return tx.unsafe(
        `SELECT * FROM "plugin_${slug.replace(/-/g, "_")}"."items" WHERE caelo_deleted_at IS NULL AND caelo_chat_branch_id IS NULL`,
      );
    })) as Record<string, unknown>[];
  } finally {
    await sql.end();
  }
}

beforeAll(async () => {
  if (!process.env.ADMIN_DATABASE_URL || !process.env.PUBLIC_ADMIN_DATABASE_URL)
    throw new Error("DB URLs required");
  // Plugin schemas outlive the per-file reset: start from empty tables.
  const sql = new SQL(process.env.ADMIN_DATABASE_URL);
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      for (const slug of [SLUG, OTHER])
        await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${slug.replace(/-/g, "_")}" CASCADE`);
    });
  } finally {
    await sql.end();
  }
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL,
  });
  const result = await bootstrap({
    infra: { adapter, registry },
    systemActorId: actorId,
    pluginsRoot: "/unused",
    testPlugins: [SLUG, OTHER].map((slug) => ({
      definition: definePlugin<PluginContextTier1>({
        slug,
        tier: 1,
        version: "1.0.0",
        manifestFormat: 2,
        tables: TABLES,
        requestedCapabilities: [],
        operations: { probe: async () => true },
      }),
    })),
  });
  expect(result.failed).toEqual([]);
  const handle = async (slug: string) => {
    const plugin = loadedPlugins.bySlug(slug);
    if (!plugin) throw new Error(`not loaded: ${slug}`);
    const c = (await makePluginContext({
      plugin,
      infra: { adapter, registry },
      invocation: { origin: "system", actorId },
    })) as PluginContextTier1;
    if (!c.adminQuery) throw new Error(`no adminQuery for ${slug}`);
    return { c, q: c.adminQuery as HostAdminQuery };
  };
  const mine = await handle(SLUG);
  ctx = mine.c;
  q = mine.q;
  other = (await handle(OTHER)).q;
});

afterAll(async () => {
  resetPluginHost();
  await adapter.close();
});

const pageIds = Array.from({ length: 2500 }, () => crypto.randomUUID());

describe("bulk writes in private storage (#1843)", () => {
  it("inserts up to 1000 rows in one call, in order, and refuses more", async () => {
    for (let i = 0; i < pageIds.length; i += 1000) {
      const rows = pageIds.slice(i, i + 1000).map((page_id, j) => ({
        page_id,
        kind: (i + j) % 3 === 0 ? "a" : "b",
        n: i + j,
        data: { at: i + j },
      }));
      const { ids } = await q.insertMany("items", rows);
      expect(ids).toHaveLength(rows.length);
    }
    expect(await rowsAs(SLUG)).toHaveLength(2500);
    await expect(
      q.insertMany(
        "items",
        Array.from({ length: 1001 }, () => ({ kind: "x" })),
      ),
    ).rejects.toThrow("at most 1000 rows per call");
    await expect(q.insertMany("items", [{ nope: 1 }])).rejects.toThrow('column "nope"');
  });

  it("reads every row in one call past one read's 1000, and by keys past 1000 values", async () => {
    const all = await q.readAll<string, { page_id: string; n: number }>("items");
    expect(all).toHaveLength(2500);
    expect(new Set(all.map((r) => r.page_id)).size).toBe(2500);
    const as = await q.readAll<string, { kind: string }>("items", { kind: "a" });
    expect(as.length).toBe(834);
    expect(as.every((r) => r.kind === "a")).toBe(true);
    const some = await q.readByKeys<string, { page_id: string }>(
      "items",
      "page_id",
      pageIds.slice(0, 1500),
    );
    expect(new Set(some.map((r) => r.page_id))).toEqual(new Set(pageIds.slice(0, 1500)));
    // Another plugin's handle sees none of these rows (RLS).
    expect(await other.readAll("items")).toEqual([]);
  });

  it("pages a byte-bounded read and goes on where it stopped", async () => {
    const seen: unknown[] = [];
    let after: string | null = null;
    let pages = 0;
    for (;;) {
      const page: { rows: unknown[]; next: string | null } = await q.readAllPage(
        "items",
        undefined,
        after,
        64 * 1024,
      );
      seen.push(...page.rows);
      // The budget holds at a row boundary, also for a page shorter than
      // the store's 1,000 (Codex on #1845).
      expect(Buffer.byteLength(JSON.stringify(page.rows))).toBeLessThanOrEqual(64 * 1024 + 4096);
      pages++;
      if (page.next === null) break;
      after = page.next;
    }
    expect(pages).toBeGreaterThan(1);
    expect(seen).toHaveLength(2500);
    expect(new Set(seen.map((r) => (r as { id: string }).id)).size).toBe(2500);
    // By keys too, across the chunks of 1,000 keys.
    const byKeys: unknown[] = [];
    let cursor: { chunk: number; afterId: string | null } | null = null;
    for (;;) {
      const page: {
        rows: unknown[];
        next: { chunk: number; afterId: string | null } | null;
      } = await q.readByKeysPage("items", "page_id", pageIds, cursor, 64 * 1024);
      expect(Buffer.byteLength(JSON.stringify(page.rows))).toBeLessThanOrEqual(64 * 1024 + 4096);
      byKeys.push(...page.rows);
      if (page.next === null) break;
      cursor = page.next;
    }
    expect(new Set(byKeys.map((r) => (r as { id: string }).id)).size).toBe(byKeys.length);
    expect(byKeys.length).toBe(2500);
  });

  it("lists the distinct values of a column", async () => {
    expect((await q.distinct("items", "kind")).sort()).toEqual(["a", "b"]);
    expect(await q.distinct("items", "kind", { page_id: pageIds[0] })).toEqual(["a"]);
  });

  it("refuses a read by a column no index leads, as list does", async () => {
    await expect(q.readAll("items", { note: "x" })).rejects.toThrow(/index/);
    await expect(q.readByKeys("items", "note", ["x"])).rejects.toThrow(/index/);
  });

  it("upserts many keys in one call: inserts the new, updates the known, folds duplicates", async () => {
    const dup = crypto.randomUUID();
    await q.insertMany("items", [
      { page_id: dup, kind: "dup", n: 1 },
      { page_id: dup, kind: "dup", n: 2 },
    ]);
    const fresh = crypto.randomUUID();
    const r = await q.upsertMany("items", [
      { key: { page_id: pageIds[0] as string }, values: { note: "updated" } },
      { key: { page_id: dup }, values: { note: "folded" } },
      { key: { page_id: fresh }, values: { note: "new", kind: "c" } },
      // A key named twice: its last values win.
      { key: { page_id: fresh }, values: { note: "newer", kind: "c" } },
    ]);
    expect(r.map((x) => x.created)).toEqual([false, false, true, true]);
    expect(r[2]?.id).toBe(r[3]?.id as string);
    const rows = await rowsAs(SLUG);
    expect(rows.filter((x) => x.page_id === dup)).toHaveLength(1);
    expect(rows.find((x) => x.page_id === dup)?.note).toBe("folded");
    expect(rows.find((x) => x.page_id === pageIds[0])?.note).toBe("updated");
    expect(rows.find((x) => x.page_id === fresh)?.note).toBe("newer");
    // keep: an existing row stays as it is.
    await q.upsertMany("items", [{ key: { page_id: fresh }, values: { note: "kept?" } }], {
      ifExists: "keep",
    });
    expect((await rowsAs(SLUG)).find((x) => x.page_id === fresh)?.note).toBe("newer");
    await expect(
      q.upsertMany("items", [
        { key: { page_id: fresh }, values: {} },
        { key: { kind: "c" }, values: {} },
      ]),
    ).rejects.toThrow("every row names the same key columns");
  });

  it("deletes many rows by id: every one or none, and names the missing", async () => {
    const rows = await q.readByKeys<string, { id: string }>("items", "kind", ["c"]);
    const missing = crypto.randomUUID();
    await expect(q.deleteMany("items", [...rows.map((r) => r.id), missing])).rejects.toThrow(
      missing,
    );
    expect(await q.readByKeys("items", "kind", ["c"])).toHaveLength(rows.length);
    await q.deleteMany(
      "items",
      rows.map((r) => r.id),
    );
    expect(await q.readByKeys("items", "kind", ["c"])).toEqual([]);
  });

  it("records one snapshot header per kind of bulk write on main", async () => {
    const sql = new SQL(process.env.ADMIN_DATABASE_URL as string);
    try {
      const headers = (await sql.begin(async (tx) => {
        await tx`SET LOCAL caelo.actor_kind = 'system'`;
        return tx`SELECT op_kind, description FROM site_snapshots
                  WHERE description LIKE ${`%plugin_${SLUG.replace(/-/g, "_")}.items (%`}
                  ORDER BY created_at`;
      })) as { op_kind: string; description: string }[];
      // Three insertMany calls of 1000, 1000 and 500 rows: three headers, not 2500.
      expect(headers.filter((h) => h.op_kind === "plugin_storage.insert").length).toBeLessThan(10);
      expect(headers.some((h) => h.description.includes("(1000 rows)"))).toBe(true);
    } finally {
      await sql.end();
    }
  });
});

describe("bulk storage from a sandboxed plugin (#1843)", () => {
  const manifest: PluginManifest = {
    slug: SLUG,
    version: "1.0.0",
    tier: 2,
    manifestFormat: 2,
    tables: TABLES,
    operations: ["run"],
  } as PluginManifest;

  it("reads all, by keys and distinct, and writes in bulk, through the broker", async () => {
    const value = await runSandbox({
      source: `import { definePlugin } from "@caelo-cms/plugin-sdk";
        export default definePlugin({slug:"${SLUG}",version:"1.0.0",tier:2,manifestFormat:2,tables:{},
          operations:{run:async(ctx,args)=>{
            const all = await ctx.adminQuery.readAll("items");
            const keyed = await ctx.adminQuery.readByKeys("items", "page_id", args.keys);
            const kinds = await ctx.adminQuery.distinct("items", "kind");
            const ins = await ctx.adminQuery.insertMany("items", [{ kind: "sandbox", n: 1 }, { kind: "sandbox", n: 2 }]);
            const up = await ctx.adminQuery.upsertMany("items", [{ key: { page_id: args.keys[0] }, values: { note: "from the sandbox" } }]);
            await ctx.adminQuery.deleteMany("items", ins.ids);
            return { all: all.length, keyed: keyed.length, kinds: kinds.sort(), inserted: ins.ids.length, created: up[0].created };
          }}});`,
      manifest,
      operation: "run",
      args: { keys: pageIds.slice(0, 1200) },
      context: ctx,
      authorize: async () => {},
    });
    // 2500 rows of about 200 bytes each pass the child's 1 MB line only in pages.
    expect(value).toEqual({
      all: 2501,
      keyed: 1200,
      kinds: ["a", "b", "dup"],
      inserted: 2,
      created: false,
    });
    expect((await rowsAs(SLUG)).find((x) => x.page_id === pageIds[0])?.note).toBe(
      "from the sandbox",
    );
  }, 60_000);
});
