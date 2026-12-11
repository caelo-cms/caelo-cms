// SPDX-License-Identifier: MPL-2.0

/**
 * #1964 — the keys as rows: what a page's array of read keys holds, one row
 * per key, so the readers of a changed key are an equality join a btree
 * serves under row security (`docs/dev/build-record.md`, "Readers of
 * changed keys"). Two tables keep them, each beside the arrays it is
 * derived from:
 *
 * - `stage_page_dep_keys` beside `stage_page_deps.deps` (the build record);
 * - `stage_reference_keys` beside `stage_reference_pages.keys` (the
 *   reference check, admin-core `reference-records.ts`).
 *
 * A write of the arrays reads the arrays it replaces first, and the rows
 * follow the difference: a page whose keys stayed writes no row. The
 * difference is computed here, not in SQL: an anti-join over the arrays
 * unnested inside one statement was planned from default row estimates
 * (a nested loop over two function scans, quadratic in the keys of a
 * chunk). The rows themselves are written and deleted through parameter
 * arrays, under a custom plan, so the planner sees how many there are and
 * walks the primary key for a few.
 */

import {
  executeWithCustomPlan,
  type TransactionRunner,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";

/** The tables of keys as rows, each with the arrays it is derived from. */
const SOURCES = {
  stage_page_dep_keys: { arrays: "stage_page_deps", column: "deps" },
  stage_reference_keys: { arrays: "stage_reference_pages", column: "keys" },
} as const;

/** A table of keys as rows. */
export type KeyRowsTable = keyof typeof SOURCES;

/** One row of such a table: the page reads the key. */
export interface KeyRow {
  readonly pageId: string;
  readonly key: string;
}

/** The rows a write gains and loses. */
export interface KeyRowsDiff {
  readonly adds: readonly KeyRow[];
  readonly drops: readonly KeyRow[];
}

/** Rows per statement: each array parameter stays small. */
const KEY_ROWS_CHUNK = 5000;

/**
 * The arrays the rows of `table` derive from, of `pageIds` as they are now
 * (a page without one is left out). Read before a write replaces them.
 */
export async function keyArraysOf(
  tx: TransactionRunner,
  table: KeyRowsTable,
  targetId: string,
  pageIds: readonly string[],
): Promise<Map<string, readonly string[]>> {
  const out = new Map<string, readonly string[]>();
  if (pageIds.length === 0) return out;
  const { arrays, column } = SOURCES[table];
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id, ${sql.raw(column)} AS keys FROM ${sql.raw(arrays)}
    WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(pageIds)})
  `)) as unknown as { page_id: string; keys: string[] }[];
  for (const r of rows) out.set(r.page_id, r.keys);
  return out;
}

/**
 * The rows that change when the arrays of pages go from `before` to
 * `after` (null or absent: the page holds no array any more).
 */
export function keyRowsDiff(
  before: ReadonlyMap<string, readonly string[]>,
  after: ReadonlyMap<string, readonly string[] | null>,
): KeyRowsDiff {
  const adds: KeyRow[] = [];
  const drops: KeyRow[] = [];
  for (const [pageId, keys] of after) {
    const was = new Set(before.get(pageId) ?? []);
    const now = new Set(keys ?? []);
    for (const key of now) if (!was.has(key)) adds.push({ pageId, key });
    for (const key of was) if (!now.has(key)) drops.push({ pageId, key });
  }
  return { adds, drops };
}

/**
 * Write a difference to `table`: its lost rows deleted, its gained rows
 * inserted in the index's order (neighbouring inserts share its pages). An
 * insert of a row that exists already is skipped: the rows then held what
 * the arrays did not, and now hold both.
 */
export async function applyKeyRows(
  tx: TransactionRunner,
  table: KeyRowsTable,
  targetId: string,
  diff: KeyRowsDiff,
): Promise<void> {
  const name = sql.raw(table);
  for (let at = 0; at < diff.drops.length; at += KEY_ROWS_CHUNK) {
    const slice = diff.drops.slice(at, at + KEY_ROWS_CHUNK);
    await executeWithCustomPlan(
      tx,
      sql`
        DELETE FROM ${name} k
        USING unnest(${textArray(slice.map((r) => r.key))}, ${uuidArray(slice.map((r) => r.pageId))})
          AS x(key, page_id)
        WHERE k.target_id = ${targetId}::uuid AND k.key = x.key AND k.page_id = x.page_id
      `,
    );
  }
  const adds = [...diff.adds].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : 0,
  );
  for (let at = 0; at < adds.length; at += KEY_ROWS_CHUNK) {
    const slice = adds.slice(at, at + KEY_ROWS_CHUNK);
    await executeWithCustomPlan(
      tx,
      sql`
        INSERT INTO ${name} (target_id, key, page_id)
        SELECT ${targetId}::uuid, x.key, x.page_id
        FROM unnest(${textArray(slice.map((r) => r.key))}, ${uuidArray(slice.map((r) => r.pageId))})
          AS x(key, page_id)
        ON CONFLICT DO NOTHING
      `,
    );
  }
}

/**
 * Whether the target holds any row of `table`. A build of every page that
 * starts without any (a target's first Stage) writes them once in bulk when
 * it ends ({@link rebuildKeyRows}): one sorted insert into an empty index
 * costs about half the buffers a row of the inserts chunk by chunk.
 */
export async function hasKeyRows(
  tx: TransactionRunner,
  table: KeyRowsTable,
  targetId: string,
): Promise<boolean> {
  const rows = (await tx.execute(sql`
    SELECT EXISTS (SELECT 1 FROM ${sql.raw(table)} WHERE target_id = ${targetId}::uuid) AS has
  `)) as unknown as { has: boolean }[];
  return rows[0]?.has === true;
}

/**
 * Write the target's rows of `table` anew from their arrays: the
 * rebuild-from-source (CLAUDE.md §2), run when a writer since did not keep
 * them.
 */
export async function rebuildKeyRows(
  tx: TransactionRunner,
  table: KeyRowsTable,
  targetId: string,
): Promise<void> {
  const { arrays, column } = SOURCES[table];
  await tx.execute(sql`DELETE FROM ${sql.raw(table)} WHERE target_id = ${targetId}::uuid`);
  // Into the target's emptied range: distinct, in the index's order, and
  // without the conflict check an insert into existing rows needs (5.6
  // buffers a row without it, 9.1 with it, at 362 pages).
  await tx.execute(sql`
    INSERT INTO ${sql.raw(table)} (target_id, key, page_id)
    SELECT DISTINCT a.target_id, k.key, a.page_id
    FROM ${sql.raw(arrays)} a CROSS JOIN LATERAL unnest(a.${sql.raw(column)}) AS k(key)
    WHERE a.target_id = ${targetId}::uuid
    ORDER BY 2, 3
  `);
}
