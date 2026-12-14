// SPDX-License-Identifier: MPL-2.0

/**
 * #2001 — the key rows of a site whose pages share a big chrome: a few rows
 * per page, written a chunk of pages at a time.
 *
 * The first Stage after v0.12.33 wrote every page's read keys as rows in
 * one statement from the arrays (about 270 keys a page: 13.6 million rows
 * at 50,000 pages) and hit the statement timeout. Here, through the build
 * record's own writer (`writeRecordRows`, a transaction per chunk as the
 * generator commits them), with a statement trigger on every key table
 * that refuses any one statement writing more than a chunk of rows:
 *
 * - a first build of 1,000 pages of 270 keys (230 of them on every page),
 *   which writes its arrays chunk by chunk and its key rows when it ends,
 *   from the arrays in page order, stores the shared keys once and 40 own
 *   rows a page, never more than a chunk of rows in a statement;
 * - the readers of a key are exactly the pages whose array holds it (a
 *   shared key, an own key, and the negative control: a key no page reads);
 * - a Stage that changes no key writes no row; a key every page gains is
 *   one group, not a row per page;
 * - rows no writer kept are rebuilt from the arrays a chunk at a time.
 *
 * Integration tier against a throwaway Postgres (never the dev DB).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DatabaseAdapter, type TransactionRunner } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { dropKeyRowsOf, readersOf, rebuildKeyRows } from "./key-rows.js";
import { type RecordRow, writeRecordRows } from "./record-io.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "key-rows-2001",
};
const TARGET = "00000000-0000-4000-8000-000000002001";
const RUN = "00000000-0000-4000-8000-000000012001";
const PAGES = 1000;
const SHARED = 230;
const OWN = 40;
/** The most rows one statement may write to a key table (`key-rows.ts` KEY_ROWS_CHUNK). */
const STATEMENT_ROWS = 5000;
/** The generator's page batch: a chunk's rows commit in one transaction. */
const CHUNK = 200;

const KEY_TABLES = [
  "stage_page_dep_own_keys",
  "stage_page_dep_group_keys",
  "stage_page_dep_key_groups",
  "stage_page_dep_keys",
] as const;

let adapter: DatabaseAdapter;

async function raw<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await db.end();
  }
}

const pageId = (i: number) => `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`;
const shared = Array.from(
  { length: SHARED },
  (_, k) => `target:chrome-${String(k).padStart(3, "0")}`,
);
const own = (i: number) => [
  `page:${pageId(i)}`,
  ...Array.from({ length: OWN - 1 }, (_, k) => `instance:card-${i}-${k}`),
];
const depsOf = (i: number, extra: readonly string[] = []) =>
  [...shared, ...own(i), ...extra].sort();

function rowOf(i: number, deps: readonly string[]): RecordRow {
  return {
    pageId: pageId(i),
    faceDigest: `face-${i}`,
    linkDigest: `link-${i}`,
    setFace: {},
    built: true,
    files: [{ path: `p/${i}/index.html`, hash: `h${i}` }],
    deps,
    pageSets: null,
    clock: false,
    entries: {},
    observed: null,
  };
}

/**
 * Write every page's record a chunk at a time, each chunk in its own
 * transaction. `keyRows` false: as a build of every page over a target with
 * no key rows writes it (generate.ts), the key rows written once when it
 * ends, from the arrays in page order (admin-core `applyBuildRecord`).
 */
async function build(depsFor: (i: number) => readonly string[], keyRows = true): Promise<void> {
  for (let at = 0; at < PAGES; at += CHUNK) {
    const rows = Array.from({ length: Math.min(CHUNK, PAGES - at) }, (_, j) =>
      rowOf(at + j, depsFor(at + j)),
    );
    await adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
      writeRecordRows(
        tx,
        { runId: RUN, targetId: TARGET, fullBuild: true, keyRows, pages: PAGES },
        rows,
      ),
    );
  }
  if (!keyRows)
    await adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
      rebuildKeyRows(tx, "deps", TARGET),
    );
}

async function counts(): Promise<{ own: number; groupRows: number; groups: number }> {
  const [r] = (await raw(
    (tx) => tx`
      SELECT (SELECT count(*)::int FROM stage_page_dep_own_keys WHERE target_id = ${TARGET}::uuid) AS own,
             (SELECT count(*)::int FROM stage_page_dep_group_keys WHERE target_id = ${TARGET}::uuid) AS group_rows,
             (SELECT count(*)::int FROM stage_page_dep_key_groups WHERE target_id = ${TARGET}::uuid) AS groups`,
  )) as { own: number; group_rows: number; groups: number }[];
  return { own: r?.own ?? -1, groupRows: r?.group_rows ?? -1, groups: r?.groups ?? -1 };
}

async function readers(key: string): Promise<string[]> {
  const set = await adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
    readersOf(tx, "deps", TARGET, [key]),
  );
  return [...set].sort();
}

/** Rows written by this test's statements: the trigger's tally per table and operation. */
async function written(): Promise<{ table: string; op: string; most: number }[]> {
  return (await raw(
    (tx) => tx`SELECT table_name AS table, op, max(n)::int AS most FROM key_rows_2001_statements
               GROUP BY 1, 2 ORDER BY 1, 2`,
  )) as { table: string; op: string; most: number }[];
}

/** The tally of this test's statements, gone (also after a run that did not end). */
async function dropTally(tx: Bun.SQL): Promise<void> {
  for (const table of KEY_TABLES)
    await tx.unsafe(`
      DROP TRIGGER IF EXISTS key_rows_2001_ins ON ${table};
      DROP TRIGGER IF EXISTS key_rows_2001_del ON ${table};
    `);
  await tx.unsafe(`
    DROP FUNCTION IF EXISTS key_rows_2001_tally();
    DROP TABLE IF EXISTS key_rows_2001_statements;
  `);
}

/**
 * The test's target, its run, its record and key rows (cascade, and 1192's
 * trigger on deploy_targets, which deletes a target's rows in one statement:
 * no release deletes a deploy target).
 */
async function forget(tx: Bun.SQL): Promise<void> {
  await tx`DELETE FROM deploy_runs WHERE target_id = ${TARGET}::uuid`;
  await tx`DELETE FROM deploy_targets WHERE id = ${TARGET}::uuid`;
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  await raw(async (tx) => {
    await dropTally(tx);
    await forget(tx);
    await tx`INSERT INTO deploy_targets (id, name, env, out_dir)
             VALUES (${TARGET}::uuid, 'key-rows-2001', 'staging', '/tmp/key-rows-2001')`;
    await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status)
             VALUES (${RUN}::uuid, ${TARGET}::uuid, ${SYS.actorId}::uuid, 'running')`;
    // Every statement's row count on the key tables, for this test's target
    // only (another test's rows are not counted), and a refusal past a chunk.
    await tx.unsafe(`
      CREATE TABLE IF NOT EXISTS key_rows_2001_statements (table_name text, op text, n int);
      CREATE OR REPLACE FUNCTION key_rows_2001_tally() RETURNS trigger LANGUAGE plpgsql AS $fn$
      DECLARE n int;
      BEGIN
        IF TG_OP = 'DELETE' THEN
          SELECT count(*) INTO n FROM old_rows WHERE target_id = '${TARGET}'::uuid;
        ELSE
          SELECT count(*) INTO n FROM new_rows WHERE target_id = '${TARGET}'::uuid;
        END IF;
        IF n > 0 THEN
          INSERT INTO key_rows_2001_statements VALUES (TG_TABLE_NAME, TG_OP, n);
        END IF;
        IF n > ${STATEMENT_ROWS} THEN
          RAISE EXCEPTION 'one statement wrote % rows of %', n, TG_TABLE_NAME;
        END IF;
        RETURN NULL;
      END $fn$;
    `);
    for (const table of KEY_TABLES) {
      await tx.unsafe(`
        DROP TRIGGER IF EXISTS key_rows_2001_ins ON ${table};
        CREATE TRIGGER key_rows_2001_ins AFTER INSERT ON ${table}
          REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION key_rows_2001_tally();
        DROP TRIGGER IF EXISTS key_rows_2001_del ON ${table};
        CREATE TRIGGER key_rows_2001_del AFTER DELETE ON ${table}
          REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION key_rows_2001_tally();
      `);
    }
  });
});

afterAll(async () => {
  await raw(async (tx) => {
    await dropTally(tx);
    await forget(tx);
  });
  await adapter.close();
});

describe("#2001 — the key rows of a big chrome: a few rows per page, a chunk at a time", () => {
  it("a first build of 1,000 pages of 270 keys stores the shared keys once, never a whole site in a statement", async () => {
    await build((i) => depsOf(i), false);
    const c = await counts();
    // The 40 own keys of each page as rows, the 230 shared keys once per
    // group (a write of a chunk proposes one): about 40,000 rows, where one
    // row per key and page is 270,000.
    expect(c.own).toBe(PAGES * OWN);
    expect(c.groups).toBeGreaterThanOrEqual(1);
    expect(c.groupRows).toBe(c.groups * SHARED);
    expect(c.groups).toBeLessThanOrEqual(PAGES / CHUNK);
    for (const w of await written()) expect(w.most).toBeLessThanOrEqual(STATEMENT_ROWS);
    // 1192's table is no longer written.
    expect((await written()).filter((w) => w.table === "stage_page_dep_keys")).toEqual([]);
  }, 120_000);

  it("the readers of a key are exactly the pages whose array holds it", async () => {
    expect(await readers(shared[17] as string)).toEqual(
      Array.from({ length: PAGES }, (_, i) => pageId(i)).sort(),
    );
    expect(await readers("instance:card-421-7")).toEqual([pageId(421)]);
    // The negative control: a key no page reads has no reader.
    expect(await readers("instance:card-421-99")).toEqual([]);
    expect(await readers("target:chrome-999")).toEqual([]);
  }, 60_000);

  it("a build that changes no key writes no row; a key every page gains is one group", async () => {
    await raw((tx) => tx`TRUNCATE key_rows_2001_statements`);
    await build((i) => depsOf(i));
    expect(await written()).toEqual([]);
    // A menu entry every page shows: one new group, the own rows stay.
    await build((i) => depsOf(i, ["target:chrome-new"]));
    const c = await counts();
    expect(c.own).toBe(PAGES * OWN);
    const own = (await written()).filter((w) => w.table === "stage_page_dep_own_keys");
    expect(own).toEqual([]);
    expect(await readers("target:chrome-new")).toHaveLength(PAGES);
    // The group the pages left is gone with the last page that named it.
    expect(c.groupRows).toBe(c.groups * (SHARED + 1));
  }, 120_000);

  it("a page whose own keys change writes only those; a page that leaves the record drops its rows", async () => {
    await raw((tx) => tx`TRUNCATE key_rows_2001_statements`);
    await adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
      writeRecordRows(tx, { runId: RUN, targetId: TARGET, fullBuild: false, keyRows: true }, [
        rowOf(5, depsOf(5, ["target:chrome-new", "instance:extra-5"])),
        { pageId: pageId(6), removed: true },
      ]),
    );
    expect(await written()).toEqual([
      { table: "stage_page_dep_own_keys", op: "DELETE", most: OWN },
      { table: "stage_page_dep_own_keys", op: "INSERT", most: 1 },
    ]);
    expect(await readers("instance:extra-5")).toEqual([pageId(5)]);
    expect(await readers(`page:${pageId(6)}`)).toEqual([]);
    expect(await readers("target:chrome-new")).toHaveLength(PAGES - 1);
  }, 60_000);

  it("review of #2002 — a page that loses a key of its group is no longer that key's reader; every other page still is", async () => {
    const lost = shared[10] as string;
    const write = (deps: readonly string[]) =>
      adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
        writeRecordRows(tx, { runId: RUN, targetId: TARGET, fullBuild: false, keyRows: true }, [
          rowOf(7, deps),
        ]),
      );
    const everyPageBut = (...gone: number[]) =>
      Array.from({ length: PAGES }, (_, i) => i)
        .filter((i) => !gone.includes(i))
        .map(pageId)
        .sort();
    await write(depsOf(7, ["target:chrome-new"]).filter((k) => k !== lost));
    expect(await readers(lost)).toEqual(everyPageBut(6, 7));
    // Its other shared keys still reach it, from wherever they sit now.
    expect(await readers(shared[11] as string)).toEqual(everyPageBut(6));
    expect(await readers("target:chrome-new")).toEqual(everyPageBut(6));
    // The page takes the key again: back among its readers.
    await write(depsOf(7, ["target:chrome-new"]));
    expect(await readers(lost)).toEqual(everyPageBut(6));
  }, 60_000);

  it("rows nobody kept are written anew from the arrays, a chunk at a time", async () => {
    await raw(async (tx) => {
      await tx`TRUNCATE key_rows_2001_statements`;
      // Drift: a lost own row and a stale one.
      await tx`DELETE FROM stage_page_dep_own_keys
               WHERE target_id = ${TARGET}::uuid AND key = 'instance:card-421-7'`;
      await tx`INSERT INTO stage_page_dep_own_keys (target_id, key, page_id)
               VALUES (${TARGET}::uuid, 'instance:stale', ${pageId(421)}::uuid)`;
      await tx`TRUNCATE key_rows_2001_statements`;
    });
    expect(await readers("instance:card-421-7")).toEqual([]);
    await adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
      rebuildKeyRows(tx, "deps", TARGET),
    );
    expect(await readers("instance:card-421-7")).toEqual([pageId(421)]);
    expect(await readers("instance:stale")).toEqual([]);
    expect(await readers("target:chrome-new")).toHaveLength(PAGES - 1);
    for (const w of await written()) expect(w.most).toBeLessThanOrEqual(STATEMENT_ROWS);
    const c = await counts();
    expect(c.own).toBe((PAGES - 1) * OWN + 1);
    // The arrays and the rows agree: every array key is read through the rows.
    const [d] = (await raw(
      (tx) => tx`
        WITH expected AS (SELECT a.page_id, k.key FROM stage_page_deps a
                            CROSS JOIN LATERAL unnest(a.deps) AS k(key) WHERE a.target_id = ${TARGET}::uuid),
             maintained AS (SELECT page_id, key::text FROM stage_page_dep_own_keys WHERE target_id = ${TARGET}::uuid
                            UNION
                            SELECT a.page_id, g.key::text FROM stage_page_deps a
                              JOIN stage_page_dep_group_keys g ON g.target_id = a.target_id AND g.hash = a.key_group
                             WHERE a.target_id = ${TARGET}::uuid)
        SELECT (SELECT count(*)::int FROM (SELECT * FROM expected EXCEPT SELECT * FROM maintained) x) AS missing,
               (SELECT count(*)::int FROM (SELECT * FROM maintained EXCEPT SELECT * FROM expected) x) AS extra`,
    )) as { missing: number; extra: number }[];
    expect(d).toEqual({ missing: 0, extra: 0 });
  }, 120_000);

  it("pages that leave the record together drop their own rows a bounded statement at a time", async () => {
    // As a full build drops the pages of the runs it does not keep, and a
    // check the pages that left its scope: every page at once.
    await raw((tx) => tx`TRUNCATE key_rows_2001_statements`);
    await adapter.withAdminTransaction(SYS, async (tx: TransactionRunner) => {
      const gone = (await tx.execute(sql`
        DELETE FROM stage_page_deps WHERE target_id = ${TARGET}::uuid
        RETURNING page_id::text AS page_id, key_group
      `)) as unknown as { page_id: string; key_group: string | null }[];
      expect(gone).toHaveLength(PAGES - 1);
      await dropKeyRowsOf(tx, "deps", TARGET, gone);
    });
    expect(await counts()).toEqual({ own: 0, groupRows: 0, groups: 0 });
    const own = (await written()).filter((w) => w.table === "stage_page_dep_own_keys");
    expect(own.map((w) => w.op)).toEqual(["DELETE"]);
    for (const w of await written()) expect(w.most).toBeLessThanOrEqual(STATEMENT_ROWS);
  }, 60_000);

  it("review of #2002 — many groups no page names any more go a bounded statement at a time", async () => {
    // 25 groups of 270 keys, each named by one page: 6,750 group rows, more
    // than one statement may delete.
    const GROUPS = 25;
    await raw(async (tx) => {
      for (let g = 0; g < GROUPS; g++) {
        const keys = Array.from({ length: SHARED + OWN }, (_, k) => `target:group-${g}-${k}`);
        const hash = new Bun.CryptoHasher("sha256").update(`group-${g}`).digest("hex");
        await tx`INSERT INTO stage_page_dep_key_groups (target_id, hash, keys)
                 VALUES (${TARGET}::uuid, ${hash}, ${keys}::text[])`;
        await tx`INSERT INTO stage_page_dep_group_keys (target_id, key, hash)
                 SELECT ${TARGET}::uuid, k, ${hash} FROM unnest(${keys}::text[]) AS k`;
        await tx`INSERT INTO stage_page_deps (target_id, page_id, deps, key_group)
                 VALUES (${TARGET}::uuid, ${pageId(5000 + g)}::uuid, ${keys}::text[], ${hash})`;
      }
      await tx`TRUNCATE key_rows_2001_statements`;
    });
    expect((await counts()).groupRows).toBe(GROUPS * (SHARED + OWN));
    await adapter.withAdminTransaction(SYS, async (tx: TransactionRunner) => {
      const gone = (await tx.execute(sql`
        DELETE FROM stage_page_deps WHERE target_id = ${TARGET}::uuid
        RETURNING page_id::text AS page_id, key_group
      `)) as unknown as { page_id: string; key_group: string | null }[];
      expect(gone).toHaveLength(GROUPS);
      await dropKeyRowsOf(tx, "deps", TARGET, gone);
    });
    expect(await counts()).toEqual({ own: 0, groupRows: 0, groups: 0 });
    const deleted = (await written()).filter((w) => w.table === "stage_page_dep_group_keys");
    expect(deleted.map((w) => w.op)).toEqual(["DELETE"]);
    for (const w of await written()) expect(w.most).toBeLessThanOrEqual(STATEMENT_ROWS);
  }, 60_000);
});
