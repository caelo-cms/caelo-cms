// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the legacy step keeps what visitors' rows were
 * (`legacy-history.ts`), on real Postgres, through the real loader.
 *
 * The fixture loads a format-2 test plugin, then puts its collect and both
 * tables back the way a format-1 install held them: the old public tables
 * as format 1 created them (its `timestamp` type, a list kept as jsonb,
 * columns only the team wrote, row security on the plugin), filled with
 * rows in the live and the staging database, no admin twin yet. The next
 * load is the update. What holds:
 *
 * - a collect table's rows reach the admin with their time, their team
 *   columns and the environment of their database, and leave the public
 *   databases; a value format 2 cannot hold is cleared, a row whose
 *   visitor value does not fit is dropped;
 * - a both table's rows reach the admin with their time and stay outside
 *   with their check values; the collect then keeps the copied time;
 * - a jsonb list column becomes the declared array type with its CHECK,
 *   its values converted where they fit;
 * - a load after a crash between the copy and the delete finishes the job
 *   without a duplicate, and a load after the move changes nothing.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { definePlugin, type PluginContextTier1, type PluginTables } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { bootstrap, loadedPlugins, resetPluginHost } from "../index.js";
import { collectSources, drainTable } from "./collect.js";

const actorId = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1893-history";
const SCHEMA = "plugin_t1893_history";

const TABLES = {
  inbox: {
    description: "What visitors sent.",
    columns: {
      name: "string",
      tags: { list: "string", max: 3, maxLength: 20 },
      status: "enum:open,done",
      reply_to: "uuid",
      sent_at: "timestamp",
    },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["name", "tags"] },
    team: { update: ["status"] },
    retention: { live: "forever" },
    dailyCap: 100,
  },
  members: {
    description: "Members.",
    columns: {
      email: "email",
      email_hash: "hash",
      levels: { list: "int", max: 3 },
      confirmed_at: "timestamp_nullable",
    },
    direction: { both: { within: "1h", checks: { email_hash: "row", confirmed_at: "row" } } },
    visitors: { insert: ["email", "email_hash", "levels"], update: ["confirmed_at"] },
    retention: { live: "forever" },
    dailyCap: 100,
  },
} as const satisfies PluginTables;

const DEFINITION = definePlugin<PluginContextTier1>({
  slug: SLUG,
  tier: 1,
  version: "2.0.0",
  manifestFormat: 2,
  schema: {},
  tables: TABLES,
  operations: { probe: async () => true },
});

const ID = {
  ann: "5d1f0c3a-8b2e-4c7d-9a61-189300000001",
  bo: "5d1f0c3a-8b2e-4c7d-9a61-189300000002",
  cy: "5d1f0c3a-8b2e-4c7d-9a61-189300000003",
  dee: "5d1f0c3a-8b2e-4c7d-9a61-189300000004",
  test: "5d1f0c3a-8b2e-4c7d-9a61-189300000005",
  kim: "5d1f0c3a-8b2e-4c7d-9a61-189300000006",
  lee: "5d1f0c3a-8b2e-4c7d-9a61-189300000007",
  sam: "5d1f0c3a-8b2e-4c7d-9a61-189300000008",
  again: "5d1f0c3a-8b2e-4c7d-9a61-189300000009",
};
const HASH = (n: number) => `${"b".repeat(60)}${String(n).padStart(4, "0")}`;

const ADMIN_URL = process.env.ADMIN_DATABASE_URL as string;
const LIVE_URL = process.env.PUBLIC_ADMIN_DATABASE_URL as string;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string;

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
const registry = new OperationRegistry();
let pluginId = "";

async function as<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(url);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (pluginId) await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

/** Load the plugin as the update does; `fails`: the load is expected to stop part way. */
async function load(opts: { readonly fails?: boolean } = {}): Promise<void> {
  resetPluginHost();
  const result = await bootstrap({
    infra: { adapter, stagingAdapter, registry },
    systemActorId: actorId,
    pluginsRoot: "/unused",
    testPlugins: [{ definition: DEFINITION }],
  });
  if (opts.fails) {
    expect(result.failed.map((f) => f.slug)).toEqual([SLUG]);
    return;
  }
  expect(result.failed).toEqual([]);
  pluginId = loadedPlugins.bySlug(SLUG)?.pluginId ?? "";
  expect(pluginId).not.toBe("");
}

/** The row policy format 1 gave every public table (plugin-sandbox `pluginScopePolicy`). */
function rowSecurity(table: string): string {
  const scope = `caelo_setting_is('caelo.plugin_id', '${pluginId}')`;
  return `ALTER TABLE "${SCHEMA}"."${table}" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "${SCHEMA}"."${table}" FORCE ROW LEVEL SECURITY;
    CREATE POLICY "${SCHEMA}_${table}_plugin_scope" ON "${SCHEMA}"."${table}"
      USING (${scope}) WITH CHECK (${scope});`;
}

/**
 * What a format-1 install held: no admin twin of the two tables, and the
 * old public tables as the format-1 schema emitter created them (its
 * `timestamp` is `timestamptz NOT NULL DEFAULT now()`, its enum a CHECK,
 * a list was jsonb), in both public databases. The provisioning digests
 * go, as an update brings new DDL.
 */
async function rewindToFormatOne(): Promise<void> {
  await as(ADMIN_URL, async (tx) => {
    await tx.unsafe(`DROP TABLE IF EXISTS "${SCHEMA}".inbox, "${SCHEMA}".members`);
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
  });
  for (const url of [LIVE_URL, STAGING_URL])
    await as(url, async (tx) => {
      await tx.unsafe(`DROP TABLE IF EXISTS "${SCHEMA}".inbox, "${SCHEMA}".members`);
      await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
      await tx.unsafe(`
        CREATE TABLE "${SCHEMA}".inbox (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          name text,
          tags jsonb,
          status text CHECK (status IN ('new', 'open', 'done')),
          reply_to text,
          note text,
          sent_at timestamptz NOT NULL DEFAULT now()
        );
        ${rowSecurity("inbox")}
        CREATE TABLE "${SCHEMA}".members (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          email text,
          email_hash text,
          levels jsonb,
          confirmed_at timestamptz,
          created_at timestamptz NOT NULL DEFAULT now()
        );
        ${rowSecurity("members")}`);
    });
}

interface AdminInbox {
  id: string;
  name: string;
  tags: string[] | null;
  status: string | null;
  reply_to: string | null;
  sent_at: Date;
  created_at: Date;
  environment: string;
}

const adminInbox = () =>
  as(
    ADMIN_URL,
    (tx) => tx`SELECT id::text AS id, name, tags, status, reply_to::text AS reply_to, sent_at,
                      created_at, environment FROM ${tx(SCHEMA)}.inbox ORDER BY name`,
  ) as Promise<AdminInbox[]>;

beforeAll(async () => {
  for (const url of [ADMIN_URL, LIVE_URL, STAGING_URL])
    await as(url, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: LIVE_URL });
  stagingAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: STAGING_URL,
    publicDatabase: "cms_public_staging",
    expectedRoles: { admin: null, public: ["admin_role"] },
  });
  await load();
  await rewindToFormatOne();
  await as(LIVE_URL, async (tx) => {
    await tx.unsafe(`
      INSERT INTO "${SCHEMA}".inbox (id, name, tags, status, reply_to, note, sent_at) VALUES
        ('${ID.ann}', 'Ann', '["a","b"]', 'done', '${ID.bo}', 'kept by nobody', '2025-02-03T04:05:06Z'),
        ('${ID.bo}', 'Bo', '[]', 'new', '', NULL, '2025-02-01T00:00:00Z'),
        ('${ID.cy}', 'Cy', '{"x":1}', 'open', NULL, NULL, '2025-02-02T00:00:00Z'),
        ('${ID.dee}', 'Dee', '["d"]', 'open', NULL, NULL, now() + interval '2 days');
      INSERT INTO "${SCHEMA}".members (id, email, email_hash, levels, confirmed_at, created_at) VALUES
        ('${ID.kim}', 'kim@example.com', '${HASH(1)}', '[1,2]', '2025-05-05T00:00:00Z', '2025-01-01T00:00:00Z'),
        ('${ID.lee}', 'lee@example.com', '${HASH(2)}', '[1.5]', NULL, '2025-01-02T00:00:00Z');`);
  });
  await as(STAGING_URL, async (tx) => {
    await tx.unsafe(`
      INSERT INTO "${SCHEMA}".inbox (id, name, tags, status, sent_at) VALUES
        ('${ID.test}', 'Test', '["t"]', 'open', '2025-03-01T00:00:00Z');
      INSERT INTO "${SCHEMA}".members (id, email, email_hash, levels, created_at) VALUES
        ('${ID.sam}', 'sam@example.com', '${HASH(3)}', '[3]', '2025-04-01T00:00:00Z');`);
  });
  // The update.
  await load();
});

afterAll(async () => {
  resetPluginHost();
  for (const url of [ADMIN_URL, LIVE_URL, STAGING_URL])
    await as(url, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
  await adapter.close();
  await stagingAdapter.close();
});

describe("a collect table's format-1 rows (#1893 legacy step)", () => {
  it("reach the admin with their time, their team columns and their database's environment", async () => {
    const rows = await adminInbox();
    expect(rows.map((r) => r.name)).toEqual(["Ann", "Bo", "Dee", "Test"]);
    const [ann, bo, dee, test] = rows;
    expect(ann).toMatchObject({
      tags: ["a", "b"],
      status: "done",
      reply_to: ID.bo,
      environment: "live",
    });
    expect(ann?.created_at.toISOString()).toBe("2025-02-03T04:05:06.000Z");
    expect(ann?.sent_at.toISOString()).toBe("2025-02-03T04:05:06.000Z");
    // Format 1's `new` and an empty reference: format 2 cannot hold them, NULL reads as new.
    expect(bo).toMatchObject({ tags: [], status: null, reply_to: null, environment: "live" });
    expect(bo?.created_at.toISOString()).toBe("2025-02-01T00:00:00.000Z");
    // A time in the future is the copy's time.
    expect(dee?.created_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect(test).toMatchObject({ status: "open", environment: "staging" });
    expect(test?.created_at.toISOString()).toBe("2025-03-01T00:00:00.000Z");
  });

  it("drops the row whose visitor value does not fit, and leaves the public tables empty", async () => {
    expect((await adminInbox()).some((r) => r.id === ID.cy)).toBe(false);
    for (const url of [LIVE_URL, STAGING_URL]) {
      const left = (await as(url, (tx) =>
        tx.unsafe(`SELECT count(*)::int AS n FROM "${SCHEMA}".inbox`),
      )) as { n: number }[];
      expect(left[0]?.n).toBe(0);
      const cols = (await as(
        url,
        (tx) => tx`SELECT column_name, data_type FROM information_schema.columns
                   WHERE table_schema = ${SCHEMA} AND table_name = 'inbox' ORDER BY column_name`,
      )) as { column_name: string; data_type: string }[];
      // Only what visitors write stays outside, the list as the declared array.
      expect(cols.filter((c) => !c.column_name.startsWith("caelo_"))).toEqual([
        { column_name: "created_at", data_type: "timestamp with time zone" },
        { column_name: "id", data_type: "uuid" },
        { column_name: "name", data_type: "text" },
        { column_name: "tags", data_type: "ARRAY" },
      ]);
    }
  });
});

describe("a both table's format-1 rows (#1893 legacy step)", () => {
  it("reach the admin with their time and stay outside with their check values", async () => {
    const admin = (await as(
      ADMIN_URL,
      (tx) => tx`SELECT id::text AS id, email, levels, created_at, environment
                 FROM ${tx(SCHEMA)}.members ORDER BY email`,
    )) as { id: string; email: string; levels: number[]; created_at: Date; environment: string }[];
    // Lee's levels are no integers: left for the collect, which drops what does not fit.
    expect(admin.map((r) => [r.email, r.levels, r.environment])).toEqual([
      ["kim@example.com", [1, 2], "live"],
      ["sam@example.com", [3], "staging"],
    ]);
    expect(admin[0]?.created_at.toISOString()).toBe("2025-01-01T00:00:00.000Z");
    const outside = (await as(
      LIVE_URL,
      (tx) => tx`SELECT id::text AS id, email_hash, levels, caelo_pending
                 FROM ${tx(SCHEMA)}.members ORDER BY id`,
    )) as { id: string; email_hash: string; levels: number[] | null; caelo_pending: boolean }[];
    expect(outside).toEqual([
      { id: ID.kim, email_hash: HASH(1), levels: [1, 2], caelo_pending: true },
      { id: ID.lee, email_hash: HASH(2), levels: null, caelo_pending: true },
    ]);
  });

  it("the collect then keeps the copied time and clears what only visitors wrote", async () => {
    for (const source of collectSources({ adapter, stagingAdapter }))
      await drainTable({
        registry,
        adapter,
        source,
        plugin: { pluginId, slug: SLUG },
        table: "members",
        decl: TABLES.members,
      });
    const admin = (await as(
      ADMIN_URL,
      (tx) => tx`SELECT email, created_at FROM ${tx(SCHEMA)}.members ORDER BY email`,
    )) as { email: string; created_at: Date }[];
    expect(admin.map((r) => r.email)).toEqual([
      "kim@example.com",
      "lee@example.com",
      "sam@example.com",
    ]);
    expect(admin[0]?.created_at.toISOString()).toBe("2025-01-01T00:00:00.000Z");
    expect(admin[2]?.created_at.toISOString()).toBe("2025-04-01T00:00:00.000Z");
    const outside = (await as(
      LIVE_URL,
      (tx) => tx`SELECT email, email_hash, caelo_pending FROM ${tx(SCHEMA)}.members
                 WHERE id = ${ID.kim}::uuid`,
    )) as { email: string | null; email_hash: string; caelo_pending: boolean }[];
    expect(outside).toEqual([{ email: null, email_hash: HASH(1), caelo_pending: false }]);
  });
});

describe("a jsonb list column (#1893 legacy step)", () => {
  it("becomes the declared array type with the CHECK a new install has, in both databases", async () => {
    for (const url of [LIVE_URL, STAGING_URL]) {
      const checks = (await as(
        url,
        (tx) => tx`SELECT c.relname AS table_name, pg_get_constraintdef(k.oid) AS def
                   FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = ${SCHEMA} AND k.contype = 'c'
                    AND pg_get_constraintdef(k.oid) LIKE '%cardinality%' ORDER BY c.relname`,
      )) as { table_name: string; def: string }[];
      expect(checks.map((c) => c.table_name)).toEqual(["inbox", "members"]);
      expect(checks[0]?.def).toContain("cardinality(tags) <= 3");
      expect(checks[1]?.def).toContain("cardinality(levels) <= 3");
    }
    // A visitor's new row binds the array as the gateway does.
    await as(LIVE_URL, (tx) =>
      tx.unsafe(`INSERT INTO "${SCHEMA}".inbox (name, tags) VALUES ('New', ARRAY['n']::text[])`),
    );
  });
});

describe("a load after the move, and after a crash (#1893 legacy step)", () => {
  it("a later load copies nothing: a visitor row of the altered table waits for the collect", async () => {
    const before = await adminInbox();
    await load();
    expect(await adminInbox()).toEqual(before);
    const outside = (await as(LIVE_URL, (tx) => tx`SELECT name FROM ${tx(SCHEMA)}.inbox`)) as {
      name: string;
    }[];
    expect(outside).toEqual([{ name: "New" }]);
  });

  it("a load that stopped between the copy and the delete is finished by the next one, once", async () => {
    await rewindToFormatOne();
    await as(LIVE_URL, (tx) =>
      tx.unsafe(`
        INSERT INTO "${SCHEMA}".inbox (id, name, tags, status, sent_at)
          VALUES ('${ID.again}', 'Again', '["g"]', 'done', '2025-06-01T00:00:00Z');
        CREATE FUNCTION "${SCHEMA}".t1893_stop() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'the process stopped here'; END $$;
        CREATE TRIGGER t1893_stop BEFORE DELETE ON "${SCHEMA}".inbox
          FOR EACH STATEMENT EXECUTE FUNCTION "${SCHEMA}".t1893_stop();`),
    );
    await load({ fails: true });
    // The admin holds the copy; the old table still has the row.
    expect((await adminInbox()).map((r) => r.id)).toEqual([ID.again]);
    await as(LIVE_URL, (tx) =>
      tx.unsafe(`DROP TRIGGER t1893_stop ON "${SCHEMA}".inbox;
                 DROP FUNCTION "${SCHEMA}".t1893_stop();`),
    );
    await load();
    const rows = await adminInbox();
    expect(rows.map((r) => [r.id, r.status, r.created_at.toISOString()])).toEqual([
      [ID.again, "done", "2025-06-01T00:00:00.000Z"],
    ]);
    const left = (await as(LIVE_URL, (tx) =>
      tx.unsafe(`SELECT count(*)::int AS n FROM "${SCHEMA}".inbox`),
    )) as { n: number }[];
    expect(left[0]?.n).toBe(0);
  });
});
