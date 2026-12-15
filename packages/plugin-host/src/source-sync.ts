// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — `plugin_storage.sync_rows`: make one table of a plugin equal to
 * the rows an external source's document stands for
 * (docs/plugin-external-sources.md).
 *
 * The call carries the whole result. In ONE transaction the operation
 * compares it with the table's main-line rows by the source's key column
 * and writes only the difference: rows with a new key are inserted, rows
 * whose values differ are updated, and in `mirror` mode rows whose key the
 * result no longer names are removed. A row whose values are the same is
 * not touched, so its version, its change-journal entry and whatever is
 * derived from it stay as they were.
 *
 * The comparison is typed and runs in SQL (`IS DISTINCT FROM` on the
 * columns' own types), so two spellings of one timestamp or one JSON
 * object are one value. Rows travel as one jsonb parameter per chunk
 * (tables/sql.ts), never as one bind per value.
 *
 * A result that would remove a large part of the table is HELD: with
 * `allowShrink: false` the operation writes nothing when the result is
 * empty, or when it would remove more than half of at least
 * {@link EXTERNAL_SOURCE_HOLD_MIN_ROWS} stored rows, and answers
 * `held: true` with the counts a person decides on. The hold and the write
 * share the transaction and the table's sync lock, so the counts a person
 * sees are the counts of the state that was compared.
 *
 * Only the host calls it, for a table a source of the plugin `fills`
 * (external-sources/apply.ts); every other write to such a table is
 * refused by the storage handle. Like every main-line storage write it
 * records row snapshots on a table with a draft and none on a table
 * without one (storage-ops.ts `withDraftRule`).
 */

import {
  EXTERNAL_SOURCE_HOLD_MIN_ROWS,
  EXTERNAL_SOURCE_HOLD_SHARE,
  EXTERNAL_SOURCE_MAX_ROWS,
  EXTERNAL_SOURCE_MODES,
} from "@caelo-cms/plugin-sdk";
import {
  defineOperation,
  OperationAbortError,
  type OperationDefinition,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { type ExecutionContext, ok } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { listAccessOf, listIndexRefusal, rememberedIndexLeadColumns } from "./index-coverage.js";
import { privateStorageRefusal, recordsRowSnapshots } from "./private-storage.js";
import { upsertKeyPlan } from "./private-upsert.js";
import { emitPluginRowSnapshots, type PluginRowOpKind, rowToState } from "./row-snapshots.js";
import { checkColumn, fail, IDENT_RE } from "./storage-columns.js";
import { col, columnTypes, fqTable, recordsetColumns, sqlTypeOf } from "./tables/sql.js";

/** The operation's name, for the host broker. */
export const SOURCE_SYNC_OP = "plugin_storage.sync_rows";

/** Rows one statement of the sync compares or writes. */
export const SOURCE_SYNC_CHUNK_ROWS = 500;

/** Keys of removed rows the answer names, so a person sees what a held result would remove. */
export const SOURCE_SYNC_SAMPLE_KEYS = 10;

const ident = z.string().regex(IDENT_RE);

const input = z
  .object({
    schema: ident,
    table: ident,
    /** The table's declared columns → storage type; every row names each of them. */
    columns: columnTypes,
    /** False for a table without a draft (storage-ops.ts `withDraftRule`). */
    draft: z.boolean().optional(),
    /** The column that names a row across results. */
    key: ident,
    /** The whole result, checked by the caller: one object per row, every declared column present. */
    rows: z.array(z.record(z.string(), z.unknown())).max(EXTERNAL_SOURCE_MAX_ROWS),
    mode: z.enum(EXTERNAL_SOURCE_MODES),
    /** True once a person confirmed a held result: it is applied whatever it removes. */
    allowShrink: z.boolean(),
    /** True: compare only, write nothing, and answer what a run would do. */
    dryRun: z.boolean(),
  })
  .strict();

const output = z.object({
  /** Main-line rows of the table before the call. */
  stored: z.number().int(),
  /** Rows of the result. */
  result: z.number().int(),
  inserted: z.number().int(),
  updated: z.number().int(),
  /** Rows whose key the result no longer names (`mirror`). */
  removed: z.number().int(),
  /** Further rows of a key that already has one, removed in every mode. */
  duplicates: z.number().int(),
  /** The first keys of the removed rows, in key order. */
  removedKeys: z.array(z.string()),
  /** True: the result was held and nothing was written. */
  held: z.boolean(),
  /** True: the table was changed by this call. */
  applied: z.boolean(),
});

/** What a sync did, or would do. */
export type SourceSyncResult = z.infer<typeof output>;

type Target = z.infer<typeof input>;

function refused(message: string): never {
  throw new OperationAbortError({
    kind: "HandlerError",
    operation: SOURCE_SYNC_OP,
    message: `${SOURCE_SYNC_OP}: ${message}`,
  });
}

/** A main-line row that is not deleted: what a sync compares with and writes. */
const live = (alias: string) =>
  sql.raw(`${alias}."caelo_deleted_at" IS NULL AND ${alias}."caelo_chat_branch_id" IS NULL`);

/** The result's rows of one chunk as a typed recordset `r`. */
function recordset(t: Target, chunk: readonly Record<string, unknown>[]): SQL {
  return sql`jsonb_to_recordset((${JSON.stringify(chunk)}::text)::jsonb) AS r(${recordsetColumns(t.columns)})`;
}

/** `(t.a, t.b) IS DISTINCT FROM (r.a, r.b)` over the columns that are not the key. */
function differs(t: Target): SQL {
  const names = Object.keys(t.columns).filter((c) => c !== t.key);
  if (names.length === 0) return sql.raw("FALSE");
  const side = (alias: string) => names.map((n) => `${alias}.${col(n)}`).join(", ");
  return sql.raw(`(ROW(${side("t")}) IS DISTINCT FROM ROW(${side("r")}))`);
}

function chunksOf<T>(rows: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += SOURCE_SYNC_CHUNK_ROWS)
    out.push(rows.slice(i, i + SOURCE_SYNC_CHUNK_ROWS));
  return out;
}

/**
 * The rows a sync removes, as conditions on a row `t`: in `mirror` mode
 * those whose key the result does not name (`gone`; a NULL key names
 * nothing), and in every mode the further rows of a key that has more than
 * one (`duplicate`; the lowest id stays). Two rows of one key can come from
 * a site revert that brings a removed row back after its key was inserted
 * again.
 *
 * `keys` opens the statement that uses them: the result's keys as ONE array
 * parameter of the key column's type, however often `gone` is named.
 */
function removable(t: Target): { keys: SQL; gone: SQL; duplicate: SQL } {
  const k = sql.raw(col(t.key));
  const table = fqTable(t.schema, t.table);
  const values = JSON.stringify(t.mode === "mirror" ? t.rows.map((r) => r[t.key]) : []);
  const type = sql.raw(sqlTypeOf(t.columns[t.key] as string));
  return {
    keys: sql`WITH result_keys AS MATERIALIZED (
      SELECT u.v FROM unnest(ARRAY(SELECT jsonb_array_elements_text((${values}::text)::jsonb))::${type}[]) AS u(v))`,
    gone:
      t.mode === "mirror"
        ? sql`NOT EXISTS (SELECT 1 FROM result_keys rk WHERE rk.v = t.${k})`
        : sql.raw("FALSE"),
    duplicate: sql`EXISTS (SELECT 1 FROM ${table} d WHERE d.${k} = t.${k} AND d.id < t.id AND ${live("d")})`,
  };
}

async function snapshot(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  opKind: PluginRowOpKind,
  rows: readonly { id: string; row: Record<string, unknown> }[],
): Promise<void> {
  if (rows.length === 0 || !recordsRowSnapshots(ctx)) return;
  await emitPluginRowSnapshots(tx, {
    pluginId: ctx.pluginId as string,
    schema: t.schema,
    table: t.table,
    actorId: ctx.snapshotActorId ?? ctx.actorId,
    opKind,
    chatBranchId: null,
    chatTaskId: null,
    rows: rows.map((r) => ({ rowId: r.id, state: rowToState(r.row) })),
  });
}

/** What the result would change, without writing. */
async function plan(
  tx: TransactionRunner,
  t: Target,
): Promise<Omit<SourceSyncResult, "held" | "applied">> {
  const table = fqTable(t.schema, t.table);
  const k = sql.raw(col(t.key));
  let inserted = 0;
  let updated = 0;
  for (const chunk of chunksOf(t.rows)) {
    const counts = (await tx.execute(sql`
      SELECT count(*) FILTER (WHERE t.id IS NULL)::int AS inserted,
             count(*) FILTER (WHERE t.id IS NOT NULL AND ${differs(t)})::int AS updated
        FROM ${recordset(t, chunk)}
        LEFT JOIN ${table} t ON t.${k} = r.${k} AND ${live("t")}
    `)) as unknown as { inserted: number; updated: number }[];
    inserted += counts[0]?.inserted ?? 0;
    updated += counts[0]?.updated ?? 0;
  }
  const { keys, gone, duplicate } = removable(t);
  const totals = (await tx.execute(sql`
    ${keys}
    SELECT count(*)::int AS stored,
           count(*) FILTER (WHERE ${gone})::int AS removed,
           count(*) FILTER (WHERE NOT (${gone}) AND ${duplicate})::int AS duplicates
      FROM ${table} t
     WHERE ${live("t")}
  `)) as unknown as { stored: number; removed: number; duplicates: number }[];
  const removed = totals[0]?.removed ?? 0;
  const sample =
    removed === 0
      ? []
      : ((await tx.execute(sql`
          ${keys}
          SELECT t.${k}::text AS key FROM ${table} t
           WHERE ${live("t")} AND ${gone}
           ORDER BY t.${k} NULLS FIRST
           LIMIT ${SOURCE_SYNC_SAMPLE_KEYS}
        `)) as unknown as { key: string | null }[]);
  return {
    stored: totals[0]?.stored ?? 0,
    result: t.rows.length,
    inserted,
    updated,
    removed,
    duplicates: totals[0]?.duplicates ?? 0,
    removedKeys: sample.map((r) => r.key ?? "(no key)"),
  };
}

/** Writes the difference; the caller holds the table's sync lock. */
async function apply(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
): Promise<Pick<SourceSyncResult, "inserted" | "updated" | "removed" | "duplicates">> {
  const table = fqTable(t.schema, t.table);
  const k = sql.raw(col(t.key));
  const names = Object.keys(t.columns);
  const snapshots = recordsRowSnapshots(ctx);
  // A row's state only where a snapshot keeps it: a table without a draft records none.
  const returning = snapshots
    ? sql.raw(`t.id::text AS id, to_jsonb(t) AS row`)
    : sql.raw(`t.id::text AS id`);
  type Written = { id: string; row: Record<string, unknown> };
  const sets = names
    .filter((n) => n !== t.key)
    .map((n) => `${col(n)} = r.${col(n)}`)
    .join(", ");
  // One snapshot header per kind of write for the whole sync, not one per
  // chunk: a source that changes every hour must not grow the history by
  // a header per 500 rows.
  const changedRows: Written[] = [];
  const addedRows: Written[] = [];
  for (const chunk of chunksOf(t.rows)) {
    if (sets !== "") {
      const changed = (await tx.execute(sql`
        UPDATE ${table} AS t
           SET ${sql.raw(sets)}, "caelo_version" = t."caelo_version" + 1, "caelo_updated_at" = now()
          FROM ${recordset(t, chunk)}
         WHERE t.${k} = r.${k} AND ${live("t")} AND ${differs(t)}
        RETURNING ${returning}
      `)) as unknown as Written[];
      changedRows.push(...changed);
    }
    const added = (await tx.execute(sql`
      INSERT INTO ${table} AS t (${sql.raw(names.map(col).join(", "))})
      SELECT ${sql.raw(names.map((n) => `r.${col(n)}`).join(", "))}
        FROM ${recordset(t, chunk)}
       WHERE NOT EXISTS (SELECT 1 FROM ${table} e WHERE e.${k} = r.${k} AND ${live("e")})
      RETURNING ${returning}
    `)) as unknown as Written[];
    addedRows.push(...added);
  }
  await snapshot(tx, ctx, t, "plugin_storage.update", changedRows);
  await snapshot(tx, ctx, t, "plugin_storage.insert", addedRows);
  const { keys, gone, duplicate } = removable(t);
  const deleted = (await tx.execute(sql`
    ${keys}
    UPDATE ${table} AS t
       SET "caelo_deleted_at" = now(), "caelo_version" = t."caelo_version" + 1, "caelo_updated_at" = now()
     WHERE ${live("t")} AND (${gone} OR ${duplicate})
    RETURNING ${returning}, (${gone}) AS gone
  `)) as unknown as (Written & { gone: boolean })[];
  await snapshot(tx, ctx, t, "plugin_storage.delete", deleted);
  const removed = deleted.filter((r) => r.gone).length;
  return {
    inserted: addedRows.length,
    updated: changedRows.length,
    removed,
    duplicates: deleted.length - removed,
  };
}

/** Whether a result that removes `removed` of `stored` rows waits for a person. */
export function sourceResultHeld(counts: {
  readonly stored: number;
  readonly result: number;
  readonly removed: number;
}): boolean {
  if (counts.removed === 0) return false;
  if (counts.result === 0) return true;
  return (
    counts.stored >= EXTERNAL_SOURCE_HOLD_MIN_ROWS &&
    counts.removed > counts.stored * EXTERNAL_SOURCE_HOLD_SHARE
  );
}

const syncRows = defineOperation({
  name: SOURCE_SYNC_OP,
  pluginAccess: "handle",
  // The call carries the table's whole new content and reads the rows it
  // compares them with: its work is the size of its own input.
  readScope: "request",
  // Why plugin-only: the caller's plugin id scopes the tables' row security;
  // the host makes the call as the plugin, for a table one of its sources fills.
  actorScope: ["plugin"],
  database: "cms_admin",
  input,
  output,
  handler: async (ctx, t, tx) => {
    if (ctx.actorKind !== "plugin" || !ctx.pluginId)
      return fail(SOURCE_SYNC_OP, `${SOURCE_SYNC_OP}: only a plugin's own table is synced`);
    if (ctx.chatBranchId) refused("a source writes the main line, never a chat's branch");
    const denied = await privateStorageRefusal(tx, ctx, t.dryRun ? "read" : "write");
    if (denied) return fail(SOURCE_SYNC_OP, `${SOURCE_SYNC_OP}: ${denied}`);
    const plain: Record<string, string> = t.columns;
    for (const name of [...Object.keys(t.columns), t.key]) {
      const problem = checkColumn(SOURCE_SYNC_OP, plain, name);
      if (problem) return fail(SOURCE_SYNC_OP, problem);
    }
    const declared = Object.keys(t.columns).sort().join(",");
    const seen = new Set<string>();
    for (const [i, row] of t.rows.entries()) {
      if (Object.keys(row).sort().join(",") !== declared)
        return fail(
          SOURCE_SYNC_OP,
          `${SOURCE_SYNC_OP}: row ${i} does not name exactly the table's declared columns`,
        );
      if (row[t.key] === null || row[t.key] === undefined)
        return fail(
          SOURCE_SYNC_OP,
          `${SOURCE_SYNC_OP}: row ${i} has no value for the key "${t.key}"`,
        );
      const name = String(row[t.key]);
      if (seen.has(name))
        return fail(
          SOURCE_SYNC_OP,
          `${SOURCE_SYNC_OP}: the key ${JSON.stringify(name)} names two rows`,
        );
      seen.add(name);
    }
    // Every stored row is found by the key: the rule of `upsert`.
    const unindexed = listIndexRefusal({
      label: SOURCE_SYNC_OP,
      zone: "tables",
      table: t.table,
      leads: await rememberedIndexLeadColumns(tx, ctx.pluginId, "private", t.schema, t.table),
      access: listAccessOf(upsertKeyPlan({ [t.key]: "" })),
    });
    if (unindexed) return fail(SOURCE_SYNC_OP, unindexed);
    // One sync of a table at a time: two at once would both find a key
    // missing and insert it twice. A dry run writes nothing and waits for none.
    if (!t.dryRun)
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`caelo:plugin-source-table:${ctx.pluginId}:${t.table}`}, 0))`,
      );
    const planned = await plan(tx, t);
    const held = !t.allowShrink && sourceResultHeld(planned);
    if (t.dryRun || held) return ok({ ...planned, held, applied: false });
    const nothing = planned.inserted + planned.updated + planned.removed + planned.duplicates === 0;
    if (nothing) return ok({ ...planned, held: false, applied: false });
    const written = await apply(tx, ctx, t);
    return ok({ ...planned, ...written, held: false, applied: true });
  },
});

/** The sync operation, for registerPluginStorageOps. */
export function makeSourceSyncOp(): OperationDefinition<unknown, unknown> {
  return syncRows as unknown as OperationDefinition<unknown, unknown>;
}
