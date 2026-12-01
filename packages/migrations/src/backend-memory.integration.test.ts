// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 — what a database connection holds, against what the
 * connection budget counts for it.
 *
 * The budget sizes every pool from the server's memory as well as from its
 * `max_connections` (`@caelo-cms/shared` pool-budget-memory.ts): a
 * db-f1-micro has 614 MB, and it swapped until sign-in timed out each time
 * more connections were open than that holds. What one connection holds is
 * a property of the schema: the relation and catalog caches of every table
 * it touched and a compiled body with its plans for every trigger it fired,
 * kept until the connection closes. So every migration that adds a table or
 * a trigger moves the numbers the budget stands on.
 *
 * These tests measure one connection's own memory contexts
 * (`pg_backend_memory_contexts`) as the role the services connect as, in a
 * transaction that is rolled back, and fail when the schema's share
 * outgrows the budget's estimate. Then the estimate is wrong, and with it
 * every pool size and instance count derived from it: raise the constant
 * in `BACKEND_MEMORY_MB`, run the pool-budget tests (they show what the
 * default db-f1-micro still holds) and update
 * docs/dev/connection-budget.md.
 *
 * Only the core schema (`public`) is measured, so the result does not
 * depend on which plugin schemas earlier test files left behind. The
 * prepared statements a pooled connection adds on top are not a property
 * of the schema; the doc has their measurement.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BACKEND_MEMORY_MB, installNamesFromEnv } from "@caelo-cms/shared";
import { SQL } from "bun";

const env = process.env;
const required = ["POSTGRES_USER", "POSTGRES_PORT"] as const;
const missing = required.filter((name) => !env[name]);
if (missing.length > 0) throw new Error(`${missing.join(", ")} required (see .env.example)`);

const names = installNamesFromEnv();

const superuserUrl = (db: string) => {
  const u = new URL(`postgres://localhost/${db}`);
  u.hostname = env.PGHOST ?? "localhost";
  u.port = env.POSTGRES_PORT as string;
  u.username = env.POSTGRES_USER as string;
  if (env.POSTGRES_PASSWORD) u.password = env.POSTGRES_PASSWORD;
  return u.toString();
};

type Tx = Parameters<Parameters<SQL["begin"]>[0]>[0];

const MB = 1024 * 1024;

/** Rolls back whatever `work` did: these tests only measure. */
class Rollback extends Error {}

/**
 * What a backend holds once it has done `work` and its transaction is
 * over: the sum of its memory contexts, in MB. That is what a pooled
 * connection keeps between requests; what a transaction needs while it
 * runs is gone by then.
 *
 * A connection of its own per measurement, because what a backend holds
 * only grows: a shared one would add up the tests before it. `work` runs as
 * the service role it sets and is rolled back, which also puts the
 * connection back to the superuser the view needs.
 */
async function heldAfter<T>(
  database: string,
  work: (tx: Tx) => Promise<T>,
): Promise<{ readonly mb: number; readonly result: T }> {
  const sql = new SQL(superuserUrl(database), { max: 1 });
  try {
    let result: T | undefined;
    await sql
      .begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        result = await work(tx);
        throw new Rollback();
      })
      .catch((e: unknown) => {
        if (!(e instanceof Rollback)) throw e;
      });
    const [row] = (await sql.unsafe(
      "SELECT sum(total_bytes)::bigint AS bytes FROM pg_backend_memory_contexts",
    )) as { bytes: string | number }[];
    return { mb: Number(row?.bytes ?? 0) / MB, result: result as T };
  } finally {
    await sql.end();
  }
}

/** Plan and run a read of every core table: its relation, indexes and policies are loaded. */
async function readEveryTable(tx: Tx, role: string): Promise<number> {
  await tx.unsafe(`SET ROLE ${role}`);
  const tables = (await tx.unsafe(`
    SELECT c.oid::regclass::text AS rel
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname = 'public' AND has_table_privilege(c.oid, 'SELECT')
  `)) as { rel: string }[];
  for (const t of tables) await tx.unsafe(`SELECT 1 FROM ${t.rel} LIMIT 1`);
  return tables.length;
}

/**
 * Fire every trigger of the core schema once, by statements that match
 * nothing (and an UPDATE of one row where a table has one), as
 * trigger-memory.integration.test.ts does.
 */
async function fireEveryTrigger(tx: Tx, role: string): Promise<number> {
  await tx.unsafe(`SET ROLE ${role}`);
  const tables = (await tx.unsafe(`
    SELECT c.oid::regclass::text AS rel, count(*)::int AS triggers,
           (SELECT quote_ident(a.attname) FROM pg_attribute a
             WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
               AND a.attgenerated = '' AND a.attidentity = ''
             ORDER BY a.attnum LIMIT 1) AS col
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND c.relkind = 'r' AND n.nspname = 'public'
     GROUP BY c.oid
  `)) as { rel: string; triggers: number; col: string }[];
  for (const t of tables) {
    // Savepoints: a statement a table refuses must not end the measurement.
    for (const statement of [
      `UPDATE ${t.rel} SET ${t.col} = ${t.col} WHERE ctid = (SELECT ctid FROM ${t.rel} LIMIT 1)`,
      `UPDATE ${t.rel} SET ${t.col} = ${t.col} WHERE false`,
      `DELETE FROM ${t.rel} WHERE false`,
      `INSERT INTO ${t.rel} SELECT * FROM ${t.rel} WHERE false`,
    ]) {
      await tx.savepoint((sp) => sp.unsafe(statement)).catch(() => undefined);
    }
  }
  return tables.reduce((n, t) => n + t.triggers, 0);
}

/** The assertion, shaped so a failure prints the measurement next to its budget. */
function expectWithin(measuredMb: number, budgetMb: number, constant: string): void {
  const measured = Number(measuredMb.toFixed(2));
  expect({ measuredMb: measured, budgetMb, constant, withinBudget: measured <= budgetMb }).toEqual({
    measuredMb: measured,
    budgetMb,
    constant,
    withinBudget: true,
  });
}

let admin: SQL;

beforeAll(() => {
  admin = new SQL(superuserUrl(names.databases.admin), { max: 1 });
});

afterAll(async () => {
  await admin.end();
});

describe("#1772 — what a connection holds stays within the connection budget's estimate", () => {
  it("measures a schema of the size the budget was measured for", async () => {
    const [row] = (await admin.unsafe(`
      SELECT (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE c.relkind = 'r' AND n.nspname = 'public')::int AS tables,
             (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE NOT t.tgisinternal AND n.nspname = 'public')::int AS triggers
    `)) as { tables: number; triggers: number }[];
    // 210 tables and 333 triggers at migration 0950.
    expect(row?.tables).toBeGreaterThan(200);
    expect(row?.triggers).toBeGreaterThan(300);
  });

  it("a connection that ran nothing: BACKEND_MEMORY_MB.idle", async () => {
    const { mb } = await heldAfter(names.databases.admin, async (tx) => {
      await tx.unsafe(`SET ROLE ${names.roles.admin}`);
    });
    expectWithin(mb, BACKEND_MEMORY_MB.idle, "idle");
  });

  it("a cms_admin connection that read every table once: BACKEND_MEMORY_MB.schemaWork", async () => {
    const { mb, result: tables } = await heldAfter(names.databases.admin, (tx) =>
      readEveryTable(tx, names.roles.admin),
    );
    expect(tables).toBeGreaterThan(200);
    expectWithin(mb, BACKEND_MEMORY_MB.schemaWork, "schemaWork");
  });

  it("a cms_admin connection that also fired every trigger leaves room in BACKEND_MEMORY_MB.adminPool", async () => {
    const { mb, result: triggers } = await heldAfter(names.databases.admin, async (tx) => {
      await readEveryTable(tx, names.roles.admin);
      return fireEveryTrigger(tx, names.roles.admin);
    });
    expect(triggers).toBeGreaterThan(300);
    // The estimate is the average of a pooled connection, which adds its
    // prepared statements to this. The schema's share alone must stay
    // below it, or no pooled connection can be at the estimate.
    expectWithin(mb, BACKEND_MEMORY_MB.adminPool, "adminPool");
  });

  it("a gateway's connection on cms_public: BACKEND_MEMORY_MB.gateway", async () => {
    const { mb } = await heldAfter(names.databases.public, (tx) =>
      readEveryTable(tx, names.roles.public),
    );
    expectWithin(mb, BACKEND_MEMORY_MB.gateway, "gateway");
  });

  it("the admin's connection on cms_public: BACKEND_MEMORY_MB.small", async () => {
    const { mb } = await heldAfter(names.databases.public, (tx) =>
      readEveryTable(tx, names.roles.admin),
    );
    expectWithin(mb, BACKEND_MEMORY_MB.small, "small");
  });
});
