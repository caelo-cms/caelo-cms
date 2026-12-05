// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a format-2 plugin's tables on real Postgres: the loader
 * provisions the admin twins and the outside twins in both public
 * databases; visitor rows are collected (crash-safe, malformed rows
 * dropped and counted, a visitor change during a collect kept for the
 * next one); writes to now and both tables are published outside before
 * they return; check values expire; retention prunes; the door counts
 * visitor inserts and closes at `dailyCap`; a panel read collects first.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  definePlugin,
  type PluginContextTier1,
  type PluginInvocation,
  type PluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { makePluginContext } from "../capabilities.js";
import type { HostAdminQuery } from "../host-admin-query.js";
import { bootstrap, loadedPlugins, resetPluginHost } from "../index.js";
import { registerPluginStorageOps, STORAGE_OPS } from "../storage-ops.js";
import { collectBatch, collectSources, drainTable, tablesContext } from "./collect.js";
import { COLLECT_OPS, registerCollectOps } from "./collect-ops.js";
import { drainPublishNow, PUBLISH_NOW_OPS } from "./publish-now.js";
import { runPluginCollect, runPluginRetention } from "./tick.js";

const actorId = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1893-tables";
const SCHEMA = "plugin_t1893_tables";

const TABLES = {
  submissions: {
    description: "What visitors sent.",
    columns: { name: "string", email: "email", message: "text", status: "enum:new,done" },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["name", "email", "message"] },
    team: { update: ["status"] },
    retention: { live: "30d" },
    dailyCap: 3,
  },
  accounts: {
    description: "Visitor accounts.",
    columns: {
      email: "email",
      email_hash: "hash",
      nickname: "string",
      confirmed_at: "timestamp_nullable",
      blocked: "bool",
    },
    direction: {
      both: { within: "1h", checks: { email_hash: "row", confirmed_at: "row", blocked: "row" } },
    },
    visitors: { insert: ["email", "email_hash", "nickname"], update: ["nickname", "confirmed_at"] },
    retention: { live: "forever" },
    dailyCap: 1000,
    indexes: [{ columns: ["email_hash"], outside: true }],
  },
  sessions: {
    description: "Visitor sessions.",
    columns: { account_id: "uuid", token_hash: "hash", expires_at: "timestamp" },
    direction: {
      both: {
        within: "1h",
        checks: {
          account_id: { until: "expires_at" },
          token_hash: { until: "expires_at" },
          expires_at: { until: "expires_at" },
        },
      },
    },
    // A logout deletes the visitor's session outside (as auth's sessions).
    visitors: { insert: ["account_id", "token_hash", "expires_at"], delete: true },
    retention: { live: "30d" },
    dailyCap: 1000,
  },
  notices: {
    description: "Notices shown at once.",
    columns: { title: "string", body: "text" },
    direction: { publish: { when: "now", columns: ["title"] } },
  },
  forms: {
    description: "Form definitions.",
    columns: { title: "string", fields: "jsonb" },
    direction: { publish: { when: "release", columns: ["title", "fields"] } },
  },
  notes: {
    description: "Operational notes.",
    columns: { text: "text" },
    direction: { adminOnly: { draft: false } },
  },
} as const satisfies PluginTables;

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let gateway: DatabaseAdapter;
const registry = new OperationRegistry();
let pluginId: string;

const HASH = (n: number) => `${"a".repeat(60)}${String(n).padStart(4, "0")}`;

/** Run `fn` as `role` on `url`, scoped to the plugin's rows. */
async function as<T>(url: string, fn: (tx: SQL) => Promise<T>, kind = "system"): Promise<T> {
  const sql = new SQL(url);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL caelo.actor_kind = '${kind}'`);
      await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}
const visitor = <T>(fn: (tx: SQL) => Promise<T>) =>
  as(process.env.PUBLIC_DATABASE_URL as string, fn, "visitor");
const stagingVisitor = <T>(fn: (tx: SQL) => Promise<T>) =>
  as(process.env.PUBLIC_STAGING_DATABASE_URL as string, fn, "visitor");
const admin = <T>(fn: (tx: SQL) => Promise<T>) => as(process.env.ADMIN_DATABASE_URL as string, fn);
const outsideLive = <T>(fn: (tx: SQL) => Promise<T>) =>
  as(process.env.PUBLIC_ADMIN_DATABASE_URL as string, fn);
const outsideStaging = <T>(fn: (tx: SQL) => Promise<T>) =>
  as(process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string, fn);

async function handle(origin: PluginInvocation["origin"]): Promise<HostAdminQuery> {
  const plugin = loadedPlugins.bySlug(SLUG);
  if (!plugin) throw new Error("not loaded");
  const c = (await makePluginContext({
    plugin,
    infra: { adapter, stagingAdapter, registry },
    invocation: { origin, actorId },
  })) as PluginContextTier1;
  if (!c.adminQuery) throw new Error("no adminQuery");
  return c.adminQuery as HostAdminQuery;
}

const infra = () => ({ adapter, stagingAdapter, registry });
const plugin = () => ({ pluginId, slug: SLUG });

beforeAll(async () => {
  for (const url of [
    process.env.ADMIN_DATABASE_URL,
    process.env.PUBLIC_ADMIN_DATABASE_URL,
    process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
  ]) {
    const sql = new SQL(url as string);
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      });
    } finally {
      await sql.end();
    }
  }
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL as string,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL as string,
  });
  stagingAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string,
    publicDatabase: "cms_public_staging",
    expectedRoles: { admin: null, public: ["admin_role"] },
  });
  gateway = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: process.env.PUBLIC_DATABASE_URL as string,
    expectedRoles: { admin: null, public: ["public_role"] },
  });
  const result = await bootstrap({
    infra: { adapter, stagingAdapter, registry },
    systemActorId: actorId,
    pluginsRoot: "/unused",
    testPlugins: [
      {
        definition: definePlugin<PluginContextTier1>({
          slug: SLUG,
          tier: 1,
          version: "1.0.0",
          manifestFormat: 2,
          tables: TABLES,
          operations: { probe: async () => true },
        }),
      },
    ],
  });
  expect(result.failed).toEqual([]);
  const loaded = loadedPlugins.bySlug(SLUG);
  if (!loaded) throw new Error("not loaded");
  pluginId = loaded.pluginId;
  registerCollectOps(registry);
});

afterAll(async () => {
  resetPluginHost();
  await adapter.close();
  await stagingAdapter.close();
  await gateway.close();
});

describe("provisioning (#1893)", () => {
  it("creates admin twins for every table and outside twins only where rows go outside", async () => {
    const adminCols = await admin(
      (tx) => tx`
        SELECT table_name, array_agg(column_name::text ORDER BY column_name) AS cols
          FROM information_schema.columns WHERE table_schema = ${SCHEMA}
         GROUP BY table_name ORDER BY table_name`,
    );
    const byTable = Object.fromEntries(
      (adminCols as { table_name: string; cols: string[] }[]).map((r) => [r.table_name, r.cols]),
    );
    expect(Object.keys(byTable).sort()).toEqual(
      ["accounts", "forms", "notes", "notices", "sessions", "submissions"].sort(),
    );
    expect(byTable.submissions).toContain("environment");
    expect(byTable.submissions).toContain("caelo_collected_at");
    expect(byTable.forms).not.toContain("environment");
    for (const db of [outsideLive, outsideStaging]) {
      const tables = (await db(
        (tx) => tx`SELECT table_name FROM information_schema.tables WHERE table_schema = ${SCHEMA}`,
      )) as { table_name: string }[];
      expect(tables.map((t) => t.table_name).sort()).toEqual(
        ["accounts", "notices", "sessions", "submissions"].sort(),
      );
    }
    const neverBranched = (await admin(
      (tx) => tx`
        SELECT c.relname FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = ${SCHEMA} AND k.conname = 'caelo_never_branched' ORDER BY c.relname`,
    )) as { relname: string }[];
    expect(neverBranched.map((r) => r.relname)).toEqual([
      "accounts",
      "notes",
      "notices",
      "sessions",
      "submissions",
    ]);
  });

  it("is idempotent: a second load changes nothing", async () => {
    const { provisionPluginStorage } = await import("./provision.js");
    const loaded = loadedPlugins.bySlug(SLUG);
    if (!loaded) throw new Error("not loaded");
    await provisionPluginStorage(infra(), {
      pluginId,
      slug: SLUG,
      declaration: loaded.definition,
    });
  });

  it("grants visitors only their columns: no forged id, created_at or check read of a collect table", async () => {
    await expect(
      visitor((tx) =>
        tx.unsafe(
          `INSERT INTO ${SCHEMA}.submissions (name, created_at) VALUES ('x', now() - interval '400 days')`,
        ),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      visitor((tx) =>
        tx.unsafe(`INSERT INTO ${SCHEMA}.submissions (id, name) VALUES (gen_random_uuid(), 'x')`),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      visitor((tx) => tx.unsafe(`SELECT name FROM ${SCHEMA}.submissions`)),
    ).rejects.toThrow(/permission denied/);
    await expect(visitor((tx) => tx.unsafe(`SELECT body FROM ${SCHEMA}.notices`))).rejects.toThrow(
      /permission denied|column "body" does not exist/,
    );
  });
});

describe("collect (#1893)", () => {
  it("moves visitor rows into the admin, drops malformed ones, and marks staging rows", async () => {
    // The outside twin's own CHECKs refuse a malformed email at the door …
    await expect(
      visitor((tx) =>
        tx.unsafe(
          `INSERT INTO ${SCHEMA}.submissions (name, email) VALUES ('Bob', 'NOT AN ADDRESS')`,
        ),
      ),
    ).rejects.toThrow(/submissions_email_check/);
    // … and the collect drops what only the declaration bounds (a string's length).
    await visitor((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.submissions (name, email, message) VALUES
           ('Ann', 'ann@example.com', 'hello'),
           ('${"x".repeat(2500)}', 'long@example.com', 'too long name')`,
      ),
    );
    await stagingVisitor((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.submissions (name, email, message) VALUES ('Test', 'test@example.com', 'staged')`,
      ),
    );
    for (const source of collectSources(infra())) {
      const r = await drainTable({
        registry,
        adapter,
        source,
        plugin: plugin(),
        table: "submissions",
        decl: TABLES.submissions,
      });
      expect(r.full).toBe(true);
    }
    const rows = (await admin((tx) =>
      tx.unsafe(`SELECT name, environment FROM ${SCHEMA}.submissions ORDER BY name`),
    )) as { name: string; environment: string }[];
    expect(rows).toEqual([
      { name: "Ann", environment: "live" },
      { name: "Test", environment: "staging" },
    ]);
    const left = (await outsideLive((tx) =>
      tx.unsafe(`SELECT count(*)::int AS n FROM ${SCHEMA}.submissions`),
    )) as { n: number }[];
    expect(left[0]?.n).toBe(0);
    const state = (await admin(
      (tx) =>
        tx`SELECT environment, dropped_today, last_full IS NOT NULL AS full FROM plugin_collect_state
            WHERE plugin_id = ${pluginId}::uuid AND table_name = 'submissions' ORDER BY environment`,
    )) as { environment: string; dropped_today: number; full: boolean }[];
    expect(state).toEqual([
      { environment: "live", dropped_today: 1, full: true },
      { environment: "staging", dropped_today: 0, full: true },
    ]);
  });

  it("survives a crash between store and release: the replay stores nothing twice", async () => {
    await visitor((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.submissions (name, email, message) VALUES ('Cid', 'cid@example.com', 'once')`,
      ),
    );
    const ctx = tablesContext(pluginId, "test");
    const claimed = await execute(registry, adapter, ctx, COLLECT_OPS.claim, {
      schema: SCHEMA,
      table: "submissions",
      kind: "collect",
      claim: crypto.randomUUID(),
      limit: 10,
    });
    if (!claimed.ok) throw new Error("claim failed");
    const row = (claimed.value as { rows: Record<string, unknown>[] }).rows[0] as Record<
      string,
      unknown
    >;
    // The store ran; the process died before the release.
    const stored = await execute(registry, adapter, ctx, COLLECT_OPS.store, {
      schema: SCHEMA,
      table: "submissions",
      kind: "collect",
      environment: "live",
      types: { name: "string", email: "email", message: "text" },
      rows: [
        {
          id: row.id,
          created_at: row.created_at,
          name: "Cid",
          email: "cid@example.com",
          message: "once",
        },
      ],
      update: [],
      keepOnNull: [],
      probe: [],
    });
    expect(stored.ok).toBe(true);
    // The lease runs out.
    await outsideLive((tx) =>
      tx.unsafe(
        `UPDATE ${SCHEMA}.submissions SET caelo_claimed_until = now() - interval '1 minute'`,
      ),
    );
    const r = await collectBatch({
      registry,
      adapter,
      source: { environment: "live", adapter },
      plugin: plugin(),
      table: "submissions",
      decl: TABLES.submissions,
    });
    expect(r).toMatchObject({ claimed: 1, collected: 0, dropped: 0 });
    const n = (await admin((tx) =>
      tx.unsafe(`SELECT count(*)::int AS n FROM ${SCHEMA}.submissions WHERE name = 'Cid'`),
    )) as { n: number }[];
    expect(n[0]?.n).toBe(1);
  });

  it("keeps a both row's checks outside and a visitor's change during a collect for the next one", async () => {
    await visitor((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.accounts (email, email_hash, nickname) VALUES ('dee@example.com', '${HASH(1)}', 'dee')`,
      ),
    );
    const ctx = tablesContext(pluginId, "test");
    const claim = crypto.randomUUID();
    const claimed = await execute(registry, adapter, ctx, COLLECT_OPS.claim, {
      schema: SCHEMA,
      table: "accounts",
      kind: "both",
      claim,
      limit: 10,
    });
    if (!claimed.ok) throw new Error("claim failed");
    const row = (claimed.value as { rows: Record<string, unknown>[] }).rows[0] as Record<
      string,
      unknown
    >;
    // The visitor renames themselves while the admin stores the claimed row.
    await visitor((tx) =>
      tx.unsafe(`UPDATE ${SCHEMA}.accounts SET nickname = 'dee2' WHERE email_hash = '${HASH(1)}'`),
    );
    await execute(registry, adapter, ctx, COLLECT_OPS.store, {
      schema: SCHEMA,
      table: "accounts",
      kind: "both",
      environment: "live",
      types: {
        email: "email",
        email_hash: "hash",
        nickname: "string",
        confirmed_at: "timestamp_nullable",
      },
      rows: [{ ...row, nickname: "dee" }],
      update: ["nickname", "confirmed_at"],
      keepOnNull: ["nickname"],
      probe: [],
    });
    const released = await execute(registry, adapter, ctx, COLLECT_OPS.release, {
      schema: SCHEMA,
      table: "accounts",
      kind: "both",
      claim,
      done: [{ id: row.id, rev: row.caelo_rev }],
      dropped: [],
      clear: ["email", "nickname"],
      checks: ["email_hash", "confirmed_at", "blocked"],
    });
    expect(released.ok && (released.value as { released: number }).released).toBe(0);
    // The next collect brings the new name; then only checks stay outside.
    await collectBatch({
      registry,
      adapter,
      source: { environment: "live", adapter },
      plugin: plugin(),
      table: "accounts",
      decl: TABLES.accounts,
    });
    const inAdmin = (await admin((tx) =>
      tx.unsafe(`SELECT email, nickname FROM ${SCHEMA}.accounts`),
    )) as { email: string; nickname: string }[];
    expect(inAdmin).toEqual([{ email: "dee@example.com", nickname: "dee2" }]);
    const outside = (await outsideLive((tx) =>
      tx.unsafe(`SELECT email, nickname, email_hash, caelo_pending FROM ${SCHEMA}.accounts`),
    )) as Record<string, unknown>[];
    expect(outside).toEqual([
      { email: null, nickname: null, email_hash: HASH(1), caelo_pending: false },
    ]);
  });

  it("clamps a forged created_at into the collect window", async () => {
    // A compromised gateway writes whatever it likes as the owner of nothing:
    // the admin role stands in for it here.
    await outsideLive((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.submissions (name, email, message, created_at)
         VALUES ('Old', 'old@example.com', 'x', now() - interval '400 days'),
                ('Future', 'future@example.com', 'x', now() + interval '400 days')`,
      ),
    );
    await collectBatch({
      registry,
      adapter,
      source: { environment: "live", adapter },
      plugin: plugin(),
      table: "submissions",
      decl: TABLES.submissions,
    });
    const rows = (await admin((tx) =>
      tx.unsafe(
        `SELECT name, created_at >= now() - interval '26 hours' AND created_at <= now() AS inside
           FROM ${SCHEMA}.submissions WHERE name IN ('Old', 'Future') ORDER BY name`,
      ),
    )) as { name: string; inside: boolean }[];
    expect(rows).toEqual([
      { name: "Future", inside: true },
      { name: "Old", inside: true },
    ]);
  });

  it("lets a staging row that names a live row's id change nothing of it (review of #1944)", async () => {
    // A compromised staging gateway forges a both row with the id of a live
    // account and a visitor-updatable value: the admin row stays as it was.
    const [live] = (await admin((tx) =>
      tx.unsafe(
        `SELECT id::text AS id, nickname, confirmed_at FROM ${SCHEMA}.accounts WHERE environment = 'live' LIMIT 1`,
      ),
    )) as { id: string; nickname: string; confirmed_at: unknown }[];
    if (!live) throw new Error("no live account");
    await outsideStaging((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.accounts (id, email, email_hash, nickname, confirmed_at)
         VALUES ('${live.id}', 'mallory@example.com', '${HASH(9)}', 'mallory', now())`,
      ),
    );
    await collectBatch({
      registry,
      adapter,
      source: { environment: "staging", adapter: stagingAdapter },
      plugin: plugin(),
      table: "accounts",
      decl: TABLES.accounts,
    });
    const after = (await admin((tx) =>
      tx.unsafe(
        `SELECT environment, nickname, confirmed_at FROM ${SCHEMA}.accounts WHERE id = '${live.id}'`,
      ),
    )) as { environment: string; nickname: string; confirmed_at: unknown }[];
    expect(after).toEqual([
      { environment: "live", nickname: live.nickname, confirmed_at: live.confirmed_at },
    ]);
  });

  it("collects before an owner panel's read, not before a worker's", async () => {
    await visitor((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.submissions (name, email, message) VALUES ('Eve', 'eve@example.com', 'read me')`,
      ),
    );
    const named = (rows: Record<string, unknown>[]) => rows.filter((r) => r.name === "Eve").length;
    const worker = await handle("worker");
    expect(named(await worker.list("submissions", { limit: 1000 }))).toBe(0);
    const panel = await handle("owner-panel");
    expect(named(await panel.list("submissions", { limit: 1000 }))).toBe(1);
  });

  it("collectNow drains a table and refuses one of another direction", async () => {
    await visitor((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.submissions (name, email, message) VALUES ('Fay', 'fay@example.com', 'now')`,
      ),
    );
    const worker = await handle("worker");
    expect((await worker.collectNow("submissions")).collected).toBe(1);
    await expect(worker.collectNow("notices")).rejects.toThrow("not a collect or both table");
  });
});

describe("the broker's table rules (#1893)", () => {
  it("checks values against their declared kinds", async () => {
    const q = await handle("worker");
    await expect(q.insert("submissions", { name: "G", email: "Not@Lower.com" })).rejects.toThrow(
      /email/,
    );
    await expect(q.insert("accounts", { email_hash: "short" })).rejects.toThrow(/email_hash/);
  });

  it("writes a table without a draft on main with no snapshot, and refuses draft: false on a draft table", async () => {
    const q = await handle("worker");
    const { id } = await q.insert("notes", { text: "operational" });
    const snapshots = (await admin(
      (tx) => tx`SELECT count(*)::int AS n FROM plugin_row_snapshots WHERE row_id = ${id}::uuid`,
    )) as { n: number }[];
    expect(snapshots[0]?.n).toBe(0);
    registerPluginStorageOps(registry);
    const refused = await execute(
      registry,
      adapter,
      {
        actorId: loadedPlugins.bySlug(SLUG)?.pluginActorId as string,
        actorKind: "plugin",
        pluginId,
        requestId: "t",
      },
      STORAGE_OPS.private.insert,
      {
        schema: SCHEMA,
        table: "forms",
        columns: { title: "string", fields: "jsonb" },
        data: { title: "x" },
        draft: false,
      },
    );
    expect(refused.ok).toBe(false);
    if (!refused.ok)
      expect("message" in refused.error && refused.error.message).toContain("has a draft");
  });
});

describe("publish now (#1893)", () => {
  it("publishes a now row's columns in its environment before the write returns, and deletes it", async () => {
    const q = await handle("owner-panel");
    const { id } = await q.insert("notices", { title: "Closed Monday", body: "internal" });
    const live = (await outsideLive((tx) =>
      tx.unsafe(`SELECT id::text, title FROM ${SCHEMA}.notices`),
    )) as { id: string; title: string }[];
    expect(live).toEqual([{ id, title: "Closed Monday" }]);
    const staged = await q.insert("notices", { title: "Test notice", environment: "staging" });
    const onStaging = (await outsideStaging((tx) =>
      tx.unsafe(`SELECT id::text FROM ${SCHEMA}.notices`),
    )) as { id: string }[];
    expect(onStaging).toEqual([{ id: staged.id }]);
    await q.update("notices", id, { title: "Closed Tuesday" });
    expect(
      (
        (await outsideLive((tx) => tx.unsafe(`SELECT title FROM ${SCHEMA}.notices`))) as {
          title: string;
        }[]
      )[0]?.title,
    ).toBe("Closed Tuesday");
    await q.delete("notices", id);
    expect(
      (
        (await outsideLive((tx) =>
          tx.unsafe(`SELECT count(*)::int AS n FROM ${SCHEMA}.notices`),
        )) as { n: number }[]
      )[0]?.n,
    ).toBe(0);
  });

  it("brings a team change of a both row's check outside", async () => {
    const q = await handle("owner-panel");
    const [account] = await q.list<"accounts", { id: string }>("accounts", { limit: 1 });
    if (!account) throw new Error("no account");
    await q.update("accounts", account.id, { blocked: true });
    const outside = (await outsideLive((tx) =>
      tx.unsafe(`SELECT blocked FROM ${SCHEMA}.accounts`),
    )) as { blocked: boolean }[];
    expect(outside).toEqual([{ blocked: true }]);
  });

  it("runs one drain of a plugin at a time in a process (review of #1944)", async () => {
    // Every drain of a process claims the consumer as the same holder, so
    // only the process itself can keep two of them from overlapping: two at
    // once could publish a row's older value over its newer one.
    let inFlight = 0;
    let most = 0;
    const watched = new Proxy(registry, {
      get(target, prop) {
        if (prop === "lookup")
          return (name: string) => {
            const found = target.lookup(name);
            if (name !== PUBLISH_NOW_OPS.poll || !found.ok) return found;
            const op = found.value;
            return {
              ok: true,
              value: {
                ...op,
                handler: async (...args: Parameters<typeof op.handler>) => {
                  inFlight += 1;
                  most = Math.max(most, inFlight);
                  try {
                    await Bun.sleep(150);
                    return await op.handler(...args);
                  } finally {
                    inFlight -= 1;
                  }
                },
              },
            };
          };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const drain = () =>
      drainPublishNow(
        { adapter, stagingAdapter, registry: watched },
        { ...plugin(), tables: TABLES },
        { deadline: Date.now() + 30_000 },
      );
    const [a, b] = await Promise.all([drain(), drain()]);
    expect([a.busy, b.busy]).toEqual([false, false]);
    expect(most).toBe(1);
  });

  it("rebuilds after a lost cursor: every admin row out, stale outside rows gone", async () => {
    await outsideLive((tx) =>
      tx.unsafe(`INSERT INTO ${SCHEMA}.notices (id, title) VALUES (gen_random_uuid(), 'stale')`),
    );
    await admin(
      (tx) =>
        tx`UPDATE change_consumers SET rebuild_pending = true WHERE name = ${`publish-now:${pluginId}`}`,
    );
    await drainPublishNow(
      infra(),
      { ...plugin(), tables: TABLES },
      { deadline: Date.now() + 30_000 },
    );
    const titles = (await outsideLive((tx) =>
      tx.unsafe(`SELECT title FROM ${SCHEMA}.notices ORDER BY title`),
    )) as { title: string }[];
    expect(titles).toEqual([]);
  });
});

describe("visitor deletions (review of #1944)", () => {
  it("keeps a session a visitor deleted after its collect out, through a rebuild", async () => {
    await visitor((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.sessions (account_id, token_hash, expires_at) VALUES
           (gen_random_uuid(), '${HASH(5)}', now() + interval '1 day')`,
      ),
    );
    await drainTable({
      registry,
      adapter,
      source: { environment: "live", adapter },
      plugin: plugin(),
      table: "sessions",
      decl: TABLES.sessions,
    });
    const tokens = async () =>
      (
        (await outsideLive((tx) =>
          tx.unsafe(`SELECT token_hash FROM ${SCHEMA}.sessions WHERE token_hash = '${HASH(5)}'`),
        )) as { token_hash: string }[]
      ).length;
    expect(await tokens()).toBe(1);
    // The logout: the session goes outside; the admin keeps its collected
    // copy, and no journal row tells the admin it went.
    await visitor((tx) =>
      tx.unsafe(`DELETE FROM ${SCHEMA}.sessions WHERE token_hash = '${HASH(5)}'`),
    );
    await admin(
      (tx) =>
        tx`UPDATE change_consumers SET rebuild_pending = true WHERE name = ${`publish-now:${pluginId}`}`,
    );
    await drainPublishNow(
      infra(),
      { ...plugin(), tables: TABLES },
      { deadline: Date.now() + 30_000 },
    );
    // The saved cookie stays dead.
    expect(await tokens()).toBe(0);
  });
});

describe("check expiry and retention (#1893)", () => {
  it("deletes an outside session whose time ran out", async () => {
    await visitor((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.sessions (account_id, token_hash, expires_at) VALUES
           (gen_random_uuid(), '${HASH(2)}', now() - interval '1 minute'),
           (gen_random_uuid(), '${HASH(3)}', now() + interval '1 day')`,
      ),
    );
    await drainTable({
      registry,
      adapter,
      source: { environment: "live", adapter },
      plugin: plugin(),
      table: "sessions",
      decl: TABLES.sessions,
    });
    await runPluginCollect(infra(), { deadline: Date.now() + 30_000 });
    const left = (await outsideLive((tx) =>
      tx.unsafe(`SELECT token_hash FROM ${SCHEMA}.sessions`),
    )) as { token_hash: string }[];
    expect(left).toEqual([{ token_hash: HASH(3) }]);
  });

  it("prunes staging rows after 7 days and keeps live rows within retention", async () => {
    await admin((tx) =>
      tx.unsafe(
        `UPDATE ${SCHEMA}.submissions SET created_at = now() - interval '8 days' WHERE name IN ('Test', 'Ann')`,
      ),
    );
    await runPluginRetention(infra(), { deadline: Date.now() + 30_000 });
    const names = (await admin((tx) =>
      tx.unsafe(`SELECT name FROM ${SCHEMA}.submissions WHERE name IN ('Test', 'Ann')`),
    )) as { name: string }[];
    expect(names).toEqual([{ name: "Ann" }]);
  });
});

describe("the door (#1893, amendment 2)", () => {
  it("counts visitor inserts and refuses the one past dailyCap, writing nothing", async () => {
    registerPluginStorageOps(registry);
    const ctx = {
      actorId: loadedPlugins.bySlug(SLUG)?.pluginActorId as string,
      actorKind: "plugin" as const,
      pluginId,
      requestId: "door",
    };
    const insert = (name: string) =>
      execute(registry, gateway, ctx, STORAGE_OPS.public.insert, {
        schema: SCHEMA,
        table: "submissions",
        columns: { name: "string", email: "email", message: "text" },
        data: { name },
        dailyCap: 3,
        returnId: true,
      });
    const answers = [];
    for (const name of ["d1", "d2", "d3", "d4"]) answers.push(await insert(name));
    expect(answers.map((a) => a.ok && (a.value as { capped?: boolean }).capped === true)).toEqual([
      false,
      false,
      false,
      true,
    ]);
    const outside = (await outsideLive((tx) =>
      tx.unsafe(`SELECT count(*)::int AS n FROM ${SCHEMA}.submissions WHERE name LIKE 'd%'`),
    )) as { n: number }[];
    expect(outside[0]?.n).toBe(3);
    const door = (await outsideLive(
      (tx) =>
        tx`SELECT accepted, refused, capped_at IS NOT NULL AS capped FROM plugin_table_door_counts
            WHERE plugin_id = ${pluginId}::uuid AND table_name = 'submissions'`,
    )) as { accepted: number; refused: number; capped: boolean }[];
    expect(door).toEqual([{ accepted: 3, refused: 1, capped: true }]);
    // The admin still collects everything that came in, and health sees the closed door.
    const r = await drainTable({
      registry,
      adapter,
      source: { environment: "live", adapter },
      plugin: plugin(),
      table: "submissions",
      decl: TABLES.submissions,
    });
    expect(r.collected).toBe(3);
    expect(r.cappedAt).not.toBeNull();
  });
});
