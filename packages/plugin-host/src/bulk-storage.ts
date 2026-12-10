// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — bulk operations on a plugin's private storage
 * (`plugin_storage.read_all`, `read_by_keys`, `distinct`, `insert_many`,
 * `upsert_many`, `delete_many`; SDK `ctx.adminQuery.readAll` …).
 *
 * The content feed stores a handler's answers with them, and every plugin
 * may call them, shipped or sandboxed alike. A plugin that read a table in
 * a loop of `list` calls of 1000 rows paid a transaction, the grant check
 * and a statement per page; on a busy small database that was minutes
 * (#1839). A bulk read pages inside one call; a bulk write is a few
 * statements however many rows.
 *
 * Branch semantics are those of the single operations (private-storage.ts):
 * on main a bulk write is one change, its rows in one snapshot header per
 * kind of write; on a chat branch every row takes its `pluginRow` lock and
 * its snapshot exactly as the single write would, so the bulk call changes
 * no rule a chat relies on. Reads overlay the caller's branch.
 *
 * An answer to a sandboxed plugin crosses a line of 1 MB: a read given
 * `maxBytes` stops there and returns where to go on (`next`), and the
 * sandbox's handle asks again. A shipped plugin's handle reads in one call.
 */

import { privateReadColumns } from "@caelo-cms/plugin-sandbox/schema";
import { BULK_KEYS_MAX, BULK_READ_MAX_ROWS, BULK_WRITE_MAX } from "@caelo-cms/plugin-sdk";
import {
  defineOperation,
  OperationAbortError,
  type OperationDefinition,
  type TransactionRunner,
  uuidArray,
} from "@caelo-cms/query-api";
import { type ExecutionContext, ok } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { loadBranchOverlay } from "./branch-overlay.js";
import { type ImportView, importedRowShownSql, importViewSchema } from "./import-rows.js";
import {
  listAccessOf,
  listIndexRefusal,
  readsByColumn,
  rememberedIndexLeadColumns,
} from "./index-coverage.js";
import { recordUpsertKey } from "./key-merge.js";
import {
  type ListPlan,
  overlayRowMatches,
  type PluginRowLocker,
  privateDelete,
  privateInsert,
  privateList,
  privateStorageRefusal,
  recordsRowSnapshots,
  sameValue,
} from "./private-storage.js";
import { privateUpsert, upsertKeyPlan } from "./private-upsert.js";
import { emitPluginRowSnapshots, type PluginRowOpKind, rowToState } from "./row-snapshots.js";
import {
  checkColumn,
  fail,
  IDENT_RE,
  listArrayType,
  undefinedValueProblem,
  upsertKeyOf,
  valueSql,
} from "./storage-columns.js";
import { lockStagedKeys } from "./upsert-key-locks.js";

export { BULK_KEYS_MAX, BULK_READ_MAX_ROWS, BULK_WRITE_MAX };

/** Rows per statement of a bulk read: one `list` page, and the key values one statement of `readByKeys` takes. */
export const BULK_READ_PAGE = 1000;
const PAGE = BULK_READ_PAGE;

/** The bulk operations' names, for the host broker. */
export const BULK_STORAGE_OPS = {
  readAll: "plugin_storage.read_all",
  readByKeys: "plugin_storage.read_by_keys",
  distinct: "plugin_storage.distinct",
  insertMany: "plugin_storage.insert_many",
  upsertMany: "plugin_storage.upsert_many",
  deleteMany: "plugin_storage.delete_many",
} as const;

const ident = z.string().regex(IDENT_RE);
const base = {
  schema: ident,
  table: ident,
  /** The table's declared columns → declared type, from the manifest. */
  columns: z.record(ident, z.string().min(1).max(200)),
  /** Epic #1893 — false for a table without a draft (storage-ops.ts `withDraftRule`). */
  draft: z.boolean().optional(),
};
/**
 * Epic #1893 — a read of a format-2 table: which imported rows it shows
 * (`importedRowShownSql`); rows no import wrote always.
 */
const readImports = { importView: importViewSchema.optional() };
const keyScalar = z.union([z.string().max(2000), z.number(), z.boolean()]);
/** A bulk read's filter: equality, `anyOf`, `since` / `before`; the host pages. */
const bulkFilter = z.record(z.string(), z.unknown()).optional();
/** Where a byte-bounded read goes on. */
const cursor = z
  .object({ chunk: z.number().int().min(0), afterId: z.string().uuid().nullable() })
  .strict();

type Target = {
  schema: string;
  table: string;
  columns: Readonly<Record<string, string>>;
  /** Epic #1893 — a read of a format-2 table: which imported rows it shows. */
  importView?: ImportView | undefined;
};

const col = (name: string) => sql.raw(`"${name}"`);
const tableSql = (t: Target) => sql.raw(`"${t.schema}"."${t.table}"`);

/** The SQL type a declared column holds (plugin-sandbox schema.ts), for casts of bound values. */
function sqlTypeOf(spec: string): string {
  // Epic #1893 — a list column holds an array, never text.
  const list = listArrayType(spec);
  if (list) return list;
  if (spec === "uuid" || spec.startsWith("ref:")) return "uuid";
  if (spec === "int") return "integer";
  if (spec === "bool") return "boolean";
  if (spec === "jsonb") return "jsonb";
  if (spec === "timestamp" || spec === "timestamp_nullable") return "timestamptz";
  return "text";
}

/** A value bound for its column, cast so it types without a target column (VALUES lists). */
function castValue(columns: Readonly<Record<string, string>>, column: string, value: unknown): SQL {
  return sql`CAST(${valueSql(columns, column, value)} AS ${sql.raw(sqlTypeOf(columns[column] as string))})`;
}

function refused(op: string, message: string): never {
  throw new OperationAbortError({ kind: "HandlerError", operation: op, message });
}

function pluginOf(ctx: ExecutionContext, op: string): string {
  if (ctx.actorKind !== "plugin" || !ctx.pluginId)
    refused(op, `${op}: only a plugin can use its own storage`);
  return ctx.pluginId;
}

/** A bulk read's filter as a list plan (no limit, order or cursor of its own). */
function bulkPlan(
  op: string,
  columns: Readonly<Record<string, string>>,
  filter: Readonly<Record<string, unknown>>,
): ListPlan {
  const parsed: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(filter)) {
    if (k === "limit" || k === "orderBy" || k === "orderDir" || k === "afterId")
      refused(
        op,
        `${op}: a bulk read takes no "${k}" — the host pages it; filter by columns, anyOf, since or before`,
      );
    if (k === "since" || k === "before" || k === "anyOf") {
      parsed[k] = v;
      continue;
    }
    const problem = checkColumn(op, columns, k) ?? undefinedValueProblem(op, "filter", k, v);
    if (problem) refused(op, problem);
    parsed[k] = v;
  }
  return {
    limit: PAGE,
    orderBy: "id",
    orderDir: "asc",
    since: typeof parsed.since === "string" ? parsed.since : null,
    before: typeof parsed.before === "string" ? parsed.before : null,
    afterId: null,
    equals: Object.entries(parsed).filter(
      ([k]) => k !== "since" && k !== "before" && k !== "anyOf",
    ),
    anyOf: parsed.anyOf
      ? Object.entries(parsed.anyOf as Record<string, unknown[]>).map(([k, values]) => {
          if (k !== "id") {
            const problem = checkColumn(op, columns, k);
            if (problem) refused(op, problem);
          }
          if (!Array.isArray(values) || values.length > PAGE)
            refused(op, `${op}: anyOf.${k} must be a list of at most ${PAGE} values`);
          return [k, values] as const;
        })
      : [],
  };
}

/** Refuses a read by a column no index leads (the `list` rule, docs/plugin-indexes.md). */
async function assertIndexed(
  op: string,
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  plan: ListPlan,
): Promise<void> {
  // Paging by id is the primary key's; the filter columns need their own.
  const access = { ...listAccessOf(plan), orderBy: null };
  if (!readsByColumn(access)) return;
  const unindexed = listIndexRefusal({
    label: op,
    zone: "tables",
    table: t.table,
    leads: await rememberedIndexLeadColumns(
      tx,
      ctx.pluginId as string,
      "private",
      t.schema,
      t.table,
    ),
    access,
  });
  if (unindexed) refused(op, unindexed);
}

/**
 * {@link pageThrough}'s answer when the byte budget was spent before it took
 * a row of its plan (the rows of an earlier plan filled it): resume the plan
 * where it started.
 */
const NOTHING_TAKEN = "\u0000";

/**
 * Reads every row of `plan` in pages of {@link PAGE} by id, starting after
 * `afterId`, until done, past `maxRows`, or past `maxBytes` (then `next`).
 */
async function pageThrough(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  plan: ListPlan,
  afterId: string | null,
  budget: { rows: Record<string, unknown>[]; bytes: number; readonly maxBytes: number | null },
  op: string,
): Promise<string | null> {
  let after = afterId;
  // The id of the last row this call took (a resume point inside `plan`).
  let lastTaken: string | null = null;
  for (;;) {
    const page = await privateList(tx, ctx, t, { ...plan, afterId: after });
    for (const row of page) {
      // The byte budget holds at a row boundary (#1843, Codex): a row that
      // would pass it ends this answer, and the next one starts with it. A
      // first row is always taken, so a read always moves on.
      const size = budget.maxBytes !== null ? Buffer.byteLength(JSON.stringify(row)) : 0;
      if (
        budget.maxBytes !== null &&
        budget.rows.length > 0 &&
        budget.bytes + size > budget.maxBytes
      )
        return lastTaken === null ? NOTHING_TAKEN : lastTaken;
      budget.rows.push(row);
      lastTaken = String(row.id).toLowerCase();
      if (budget.rows.length > BULK_READ_MAX_ROWS)
        refused(
          op,
          `${op}: more than ${BULK_READ_MAX_ROWS} rows of "${t.table}" match — read them by keys (readByKeys) or narrow the filter`,
        );
      budget.bytes += size;
    }
    if (page.length < PAGE) return null;
    after = String(page[page.length - 1]?.id).toLowerCase();
    if (budget.maxBytes !== null && budget.bytes >= budget.maxBytes) return after;
  }
}

const readAll = defineOperation({
  name: BULK_STORAGE_OPS.readAll,
  // #1853 — reads only (a declared read opens read-only; Postgres refuses a write).
  readOnly: true,
  pluginAccess: "handle",
  readScope: "request",
  // Why plugin-only: the caller's plugin id scopes the RLS policy.
  actorScope: ["plugin"],
  database: "cms_admin",
  input: z
    .object({
      ...base,
      ...readImports,
      filter: bulkFilter,
      /** Where a byte-bounded read goes on (its previous answer's `next`). */
      afterId: z.string().uuid().nullable().optional(),
      /** Stop past this many bytes of rows and answer `next` (a sandboxed caller's line). */
      maxBytes: z
        .number()
        .int()
        .min(1024)
        .max(16 * 1024 * 1024)
        .optional(),
    })
    .strict(),
  output: z.object({
    rows: z.array(z.record(z.string(), z.unknown())),
    next: z.string().nullable(),
  }),
  handler: async (ctx, input, tx) => {
    const op = BULK_STORAGE_OPS.readAll;
    pluginOf(ctx, op);
    const denied = await privateStorageRefusal(tx, ctx, "read");
    if (denied) return fail(op, `${op}: ${denied}`);
    const plan = bulkPlan(op, input.columns, input.filter ?? {});
    await assertIndexed(op, tx, ctx, input, plan);
    const budget = { rows: [], bytes: 0, maxBytes: input.maxBytes ?? null };
    const next = await pageThrough(
      tx,
      ctx,
      input,
      plan,
      input.afterId?.toLowerCase() ?? null,
      budget,
      op,
    );
    return ok({ rows: budget.rows, next });
  },
});

const readByKeys = defineOperation({
  name: BULK_STORAGE_OPS.readByKeys,
  readOnly: true,
  pluginAccess: "handle",
  readScope: "request",
  // Why plugin-only: see read_all.
  actorScope: ["plugin"],
  database: "cms_admin",
  input: z
    .object({
      ...base,
      ...readImports,
      column: ident,
      values: z.array(keyScalar).max(BULK_KEYS_MAX),
      /** Where a byte-bounded read goes on (its previous answer's `next`). */
      cursor: cursor.optional(),
      maxBytes: z
        .number()
        .int()
        .min(1024)
        .max(16 * 1024 * 1024)
        .optional(),
    })
    .strict(),
  output: z.object({
    rows: z.array(z.record(z.string(), z.unknown())),
    next: cursor.nullable(),
  }),
  handler: async (ctx, input, tx) => {
    const op = BULK_STORAGE_OPS.readByKeys;
    pluginOf(ctx, op);
    const denied = await privateStorageRefusal(tx, ctx, "read");
    if (denied) return fail(op, `${op}: ${denied}`);
    if (input.column !== "id") {
      const problem = checkColumn(op, input.columns, input.column);
      if (problem) return fail(op, problem);
      if (input.columns[input.column] === "jsonb")
        return fail(op, `${op}: the jsonb column "${input.column}" names no row by its value`);
    }
    const values = [...new Set(input.values)];
    const budget = { rows: [], bytes: 0, maxBytes: input.maxBytes ?? null };
    const start = input.cursor ?? { chunk: 0, afterId: null };
    for (let chunk = start.chunk; chunk * PAGE < values.length; chunk++) {
      const plan: ListPlan = {
        ...bulkPlan(op, input.columns, {}),
        anyOf: [[input.column, values.slice(chunk * PAGE, (chunk + 1) * PAGE)]],
      };
      if (chunk === start.chunk) await assertIndexed(op, tx, ctx, input, plan);
      const after = chunk === start.chunk ? start.afterId : null;
      const next = await pageThrough(tx, ctx, input, plan, after, budget, op);
      if (next !== null)
        return ok({
          rows: budget.rows,
          next: { chunk, afterId: next === NOTHING_TAKEN ? after : next },
        });
      if (budget.maxBytes !== null && budget.bytes >= budget.maxBytes)
        return ok({ rows: budget.rows, next: { chunk: chunk + 1, afterId: null } });
    }
    return ok({ rows: budget.rows, next: null });
  },
});

/** Distinct values one call returns at most: past it the caller reads by keys. */
const DISTINCT_MAX = 10_000;

const distinct = defineOperation({
  name: BULK_STORAGE_OPS.distinct,
  readOnly: true,
  pluginAccess: "handle",
  readScope: "request",
  // Why plugin-only: see read_all.
  actorScope: ["plugin"],
  database: "cms_admin",
  input: z.object({ ...base, ...readImports, column: ident, filter: bulkFilter }).strict(),
  output: z.object({ values: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])) }),
  handler: async (ctx, input, tx) => {
    const op = BULK_STORAGE_OPS.distinct;
    const pluginId = pluginOf(ctx, op);
    const denied = await privateStorageRefusal(tx, ctx, "read");
    if (denied) return fail(op, `${op}: ${denied}`);
    const problem = checkColumn(op, input.columns, input.column);
    if (problem) return fail(op, problem);
    if (input.columns[input.column] === "jsonb")
      return fail(op, `${op}: the jsonb column "${input.column}" has no distinct values to list`);
    const plan = bulkPlan(op, input.columns, input.filter ?? {});
    await assertIndexed(op, tx, ctx, input, plan);
    const overlay = ctx.chatBranchId
      ? await loadBranchOverlay(tx, {
          pluginId,
          table: input.table,
          chatBranchId: ctx.chatBranchId,
        })
      : new Map();
    const wheres: SQL[] = [
      sql`t."caelo_deleted_at" IS NULL`,
      sql`t."caelo_chat_branch_id" IS NULL`,
    ];
    if (overlay.size > 0) wheres.push(sql`t.id <> ALL(${uuidArray([...overlay.keys()])})`);
    if (input.importView) wheres.push(importedRowShownSql("t", input.importView));
    if (plan.since !== null) wheres.push(sql`t."created_at" > ${plan.since}`);
    if (plan.before !== null) wheres.push(sql`t."created_at" < ${plan.before}`);
    for (const [k, v] of plan.equals)
      wheres.push(v === null ? sql`t.${col(k)} IS NULL` : sql`t.${col(k)} = ${v}`);
    for (const [k, list] of plan.anyOf)
      wheres.push(
        list.length === 0
          ? sql`FALSE`
          : // caelo:bounded-list bulkPlan caps one column at PAGE (1000) values, bound as scalars
            sql`t.${col(k)} IN (${sql.join(
              list.map((v) => sql`${v}`),
              sql`, `,
            )})`,
      );
    const rows = (await tx.execute(sql`
      SELECT DISTINCT t.${col(input.column)} AS v FROM ${tableSql(input)} t
      WHERE ${sql.join(wheres, sql` AND `)} LIMIT ${DISTINCT_MAX + 1}
    `)) as unknown as { v: string | number | boolean | null }[];
    const values = rows.map((r) => r.v);
    for (const state of overlay.values()) {
      // The same filter as the SQL half above, the created_at window
      // included (Codex on #1845).
      if (state.deletedAt !== null || !overlayRowMatches(state.values, plan)) continue;
      const v = (state.values[input.column] ?? null) as string | number | boolean | null;
      if (!values.some((x) => sameValue(x, v) || (x === null && v === null))) values.push(v);
    }
    if (values.length > DISTINCT_MAX)
      return fail(
        op,
        `${op}: "${input.column}" holds more than ${DISTINCT_MAX} distinct values — read the rows by keys (readByKeys) or narrow the filter`,
      );
    return ok({ values });
  },
});

/** A row's JSON from its declared columns (never `to_jsonb(t)`, see private-storage.ts). */
function declaredRowJson(columns: Readonly<Record<string, string>>): SQL {
  const names = privateReadColumns(columns);
  const chunks: SQL[] = [];
  for (let i = 0; i < names.length; i += 40) {
    const pairs = names.slice(i, i + 40).map((n) => sql`${n}::text, t.${col(n)}`);
    chunks.push(sql`jsonb_build_object(${sql.join(pairs, sql`, `)})`);
  }
  return sql.join(chunks, sql` || `);
}

/** One snapshot header per kind of write, its rows in one insert. */
async function snapshotMany(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  opKind: PluginRowOpKind,
  rows: readonly { id: string; row: Record<string, unknown> }[],
): Promise<void> {
  // Epic #1893 — a table without a draft records no snapshot.
  if (!recordsRowSnapshots(ctx)) return;
  await emitPluginRowSnapshots(tx, {
    pluginId: ctx.pluginId as string,
    schema: t.schema,
    table: t.table,
    actorId: ctx.snapshotActorId ?? ctx.actorId,
    opKind,
    chatBranchId: ctx.chatBranchId ?? null,
    chatTaskId: ctx.chatTaskId ?? null,
    rows: rows.map((r) => ({ rowId: r.id, state: rowToState(r.row) })),
  });
}

/** Checks one row's columns for a write; returns the problem, or null. */
function rowProblem(
  op: string,
  columns: Readonly<Record<string, string>>,
  data: Readonly<Record<string, unknown>>,
): string | null {
  for (const [k, v] of Object.entries(data)) {
    const problem = checkColumn(op, columns, k) ?? undefinedValueProblem(op, "data", k, v);
    if (problem) return problem;
  }
  if (Object.keys(data).length === 0) return `${op}: a row must hold at least one declared column`;
  return null;
}

/** Inserts rows on main in one statement; returns their ids and states. */
async function insertRows(
  tx: TransactionRunner,
  t: Target,
  rows: readonly Readonly<Record<string, unknown>>[],
): Promise<{ id: string; row: Record<string, unknown> }[]> {
  const names = [...new Set(rows.flatMap((r) => Object.keys(r)))].sort();
  const values = rows.map(
    (r) =>
      sql`(${sql.join(
        names.map((n) => (n in r ? valueSql(t.columns, n, r[n]) : sql.raw("DEFAULT"))),
        sql`, `,
      )})`,
  );
  return (await tx.execute(sql`
    INSERT INTO ${tableSql(t)} AS t (${sql.raw(names.map((n) => `"${n}"`).join(", "))})
    VALUES ${sql.join(values, sql`, `)}
    RETURNING t.id::text AS id, to_jsonb(t) AS row
  `)) as unknown as { id: string; row: Record<string, unknown> }[];
}

const insertMany = (locker: PluginRowLocker | undefined) =>
  defineOperation({
    name: BULK_STORAGE_OPS.insertMany,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: see read_all.
    actorScope: ["plugin"],
    database: "cms_admin",
    input: z
      .object({
        ...base,
        rows: z.array(z.record(z.string(), z.unknown())).max(BULK_WRITE_MAX),
        /** Epic #1893 — the import whose apply call writes these rows (tables/imports.ts). */
        importId: z.string().uuid().optional(),
      })
      .strict(),
    output: z.object({ ids: z.array(z.string()) }),
    handler: async (ctx, input, tx) => {
      const op = BULK_STORAGE_OPS.insertMany;
      pluginOf(ctx, op);
      const denied = await privateStorageRefusal(tx, ctx);
      if (denied) return fail(op, `${op}: ${denied}`);
      for (const row of input.rows) {
        const problem = rowProblem(op, input.columns, row);
        if (problem) return fail(op, problem);
      }
      if (input.rows.length === 0) return ok({ ids: [] });
      if (ctx.chatBranchId) {
        // From a chat each row is a branch insert of its own (its lock, its snapshot).
        const ids: string[] = [];
        for (const row of input.rows) {
          const cols = Object.keys(row);
          const r = await privateInsert(
            tx,
            ctx,
            input,
            cols,
            cols.map((c) => valueSql(input.columns, c, row[c])),
            locker,
            op,
          );
          if (!r.ok) refused(op, r.message);
          ids.push(r.value.id);
        }
        return ok({ ids });
      }
      const inserted = await insertRows(tx, input, input.rows);
      await snapshotMany(tx, ctx, input, "plugin_storage.insert", inserted);
      return ok({ ids: inserted.map((r) => r.id) });
    },
  });

const deleteMany = (locker: PluginRowLocker | undefined) =>
  defineOperation({
    name: BULK_STORAGE_OPS.deleteMany,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: see read_all.
    actorScope: ["plugin"],
    database: "cms_admin",
    input: z
      .object({
        ...base,
        ids: z
          .array(z.string().uuid())
          .max(BULK_WRITE_MAX)
          .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
      })
      .strict(),
    output: z.object({ deleted: z.number().int() }),
    handler: async (ctx, input, tx) => {
      const op = BULK_STORAGE_OPS.deleteMany;
      pluginOf(ctx, op);
      const denied = await privateStorageRefusal(tx, ctx);
      if (denied) return fail(op, `${op}: ${denied}`);
      if (input.ids.length === 0) return ok({ deleted: 0 });
      if (ctx.chatBranchId) {
        for (const id of [...input.ids].sort()) {
          const r = await privateDelete(tx, ctx, input, id, locker, op);
          if (!r.ok) refused(op, r.message);
        }
        return ok({ deleted: input.ids.length });
      }
      return ok({ deleted: await softDelete(tx, ctx, input, input.ids, op) });
    },
  });

/** Soft-deletes main-line rows, every one or none, with one snapshot header. */
async function softDelete(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  ids: readonly string[],
  op: string,
): Promise<number> {
  const rows = (await tx.execute(sql`
    UPDATE ${tableSql(t)} AS t
    SET "caelo_deleted_at" = now(), "caelo_version" = t."caelo_version" + 1, "caelo_updated_at" = now()
    WHERE t.id = ANY(${uuidArray([...ids])}) AND t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL
    RETURNING t.id::text AS id, to_jsonb(t) AS row
  `)) as unknown as { id: string; row: Record<string, unknown> }[];
  if (rows.length !== ids.length) {
    const found = new Set(rows.map((r) => r.id));
    const missing = ids.filter((id) => !found.has(id));
    refused(
      op,
      `${op}: rows ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""} not found (or already deleted) — nothing was deleted; read the table for current ids and send the call again without them`,
    );
  }
  await snapshotMany(tx, ctx, t, "plugin_storage.delete", rows);
  return rows.length;
}

/** One entry of an `upsert_many`: its key in its columns' spelling and its values. */
interface UpsertEntry {
  readonly key: Record<string, string | number | boolean>;
  readonly values: Readonly<Record<string, unknown>>;
}

/** The name of a key, its values in key-column order. */
const keyName = (columns: readonly string[], key: Readonly<Record<string, unknown>>) =>
  JSON.stringify(columns.map((c) => key[c]));

/**
 * The main-line upsert of many keys of one table (see `privateUpsert` for
 * the single one): locks, then one read of every key's rows, an update of
 * each key's first row, a delete of the others, an insert of the keys with
 * none. Statements per kind of write, not per key.
 */
async function upsertOnMain(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: Target,
  keyColumns: readonly string[],
  entries: readonly UpsertEntry[],
  ifExists: "update" | "keep",
  op: string,
): Promise<Map<string, { id: string; created: boolean }>> {
  const pluginId = ctx.pluginId as string;
  await lockStagedKeys(
    tx,
    entries.map((e) => ({ table: { pluginId, schema: t.schema, table: t.table }, key: e.key })),
  );
  await recordUpsertKey(tx, pluginId, t.table, [...keyColumns]);
  const keyRows = entries.map(
    (e) =>
      sql`(${sql.join(
        keyColumns.map((c) => castValue(t.columns, c, e.key[c])),
        sql`, `,
      )})`,
  );
  const joinOn = sql.join(
    keyColumns.map((c) => sql`t.${col(c)} = k.${col(c)}`),
    sql` AND `,
  );
  const found = (await tx.execute(sql`
    SELECT ${declaredRowJson(t.columns)} AS row FROM ${tableSql(t)} t
    JOIN (VALUES ${sql.join(keyRows, sql`, `)}) AS k(${sql.raw(keyColumns.map((c) => `"${c}"`).join(", "))})
      ON ${joinOn}
    WHERE t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL
  `)) as unknown as { row: Record<string, unknown> }[];
  const rowsOf = new Map<string, string[]>();
  for (const { row } of found) {
    const values = rowToState(row).values;
    const name = keyName(keyColumns, values);
    const list = rowsOf.get(name) ?? [];
    list.push(String(values.id).toLowerCase());
    rowsOf.set(name, list);
  }
  const out = new Map<string, { id: string; created: boolean }>();
  const toInsert: UpsertEntry[] = [];
  const extras: string[] = [];
  const updates: { id: string; values: Readonly<Record<string, unknown>> }[] = [];
  for (const e of entries) {
    const name = keyName(keyColumns, e.key);
    const ids = (rowsOf.get(name) ?? []).sort();
    const keeper = ids[0];
    if (keeper === undefined) {
      toInsert.push(e);
      continue;
    }
    out.set(name, { id: keeper, created: false });
    if (ifExists === "keep") continue;
    extras.push(...ids.slice(1));
    if (Object.keys(e.values).length > 0) updates.push({ id: keeper, values: e.values });
  }
  // Updates grouped by the columns they set: one statement per shape.
  const shapes = new Map<string, typeof updates>();
  for (const u of updates) {
    const shape = Object.keys(u.values).sort().join(",");
    shapes.set(shape, [...(shapes.get(shape) ?? []), u]);
  }
  for (const [shape, group] of shapes) {
    const names = shape.split(",");
    const rows = group.map(
      (u) =>
        sql`(${sql.join(
          [sql`${u.id}::uuid`, ...names.map((n) => castValue(t.columns, n, u.values[n]))],
          sql`, `,
        )})`,
    );
    const updated = (await tx.execute(sql`
      UPDATE ${tableSql(t)} AS t
      SET ${sql.join(
        [
          ...names.map((n) => sql`${col(n)} = x.${col(n)}`),
          sql`"caelo_version" = t."caelo_version" + 1`,
          sql`"caelo_updated_at" = now()`,
        ],
        sql`, `,
      )}
      FROM (VALUES ${sql.join(rows, sql`, `)}) AS x(id, ${sql.raw(names.map((n) => `"${n}"`).join(", "))})
      WHERE t.id = x.id AND t."caelo_deleted_at" IS NULL AND t."caelo_chat_branch_id" IS NULL
      RETURNING t.id::text AS id, to_jsonb(t) AS row
    `)) as unknown as { id: string; row: Record<string, unknown> }[];
    await snapshotMany(tx, ctx, t, "plugin_storage.update", updated);
  }
  if (extras.length > 0) await softDelete(tx, ctx, t, extras, op);
  if (toInsert.length > 0) {
    const inserted = await insertRows(
      tx,
      t,
      toInsert.map((e) => ({ ...e.values, ...e.key })),
    );
    await snapshotMany(tx, ctx, t, "plugin_storage.insert", inserted);
    for (const [i, e] of toInsert.entries())
      out.set(keyName(keyColumns, e.key), {
        id: (inserted[i] as { id: string }).id,
        created: true,
      });
  }
  return out;
}

const upsertMany = (locker: PluginRowLocker | undefined) =>
  defineOperation({
    name: BULK_STORAGE_OPS.upsertMany,
    pluginAccess: "handle",
    readScope: "request",
    // Why plugin-only: see read_all.
    actorScope: ["plugin"],
    database: "cms_admin",
    input: z
      .object({
        ...base,
        rows: z
          .array(
            z
              .object({
                key: z.record(z.string(), z.unknown()),
                values: z.record(z.string(), z.unknown()),
              })
              .strict(),
          )
          .max(BULK_WRITE_MAX),
        ifExists: z.enum(["update", "keep"]),
      })
      .strict(),
    output: z.object({ rows: z.array(z.object({ id: z.string(), created: z.boolean() })) }),
    handler: async (ctx, input, tx) => {
      const op = BULK_STORAGE_OPS.upsertMany;
      const pluginId = pluginOf(ctx, op);
      const denied = await privateStorageRefusal(tx, ctx);
      if (denied) return fail(op, `${op}: ${denied}`);
      if (input.rows.length === 0) return ok({ rows: [] });
      const entries: UpsertEntry[] = [];
      let keyColumns: string[] | null = null;
      for (const r of input.rows) {
        const key = upsertKeyOf(op, input.columns, r.key, r.values);
        if (typeof key === "string") return fail(op, key);
        const columns = Object.keys(key).sort();
        if (keyColumns === null) keyColumns = columns;
        else if (columns.join(",") !== keyColumns.join(","))
          return fail(
            op,
            `${op}: every row names the same key columns (${keyColumns.join(", ")}); this one names ${columns.join(", ")} — send rows of another key in a call of their own`,
          );
        entries.push({ key, values: r.values });
      }
      const columns = keyColumns as string[];
      // The index rule of `upsert`: a key column must lead a declared index.
      const unindexed = listIndexRefusal({
        label: op,
        zone: "tables",
        table: input.table,
        leads: await rememberedIndexLeadColumns(tx, pluginId, "private", input.schema, input.table),
        access: listAccessOf(upsertKeyPlan(entries[0]?.key ?? {})),
      });
      if (unindexed) return fail(op, unindexed);
      // A key named twice: its last values win, and both rows answer its row.
      const last = new Map<string, UpsertEntry>();
      for (const e of entries) last.set(keyName(columns, e.key), e);
      let byKey: Map<string, { id: string; created: boolean }>;
      if (ctx.chatBranchId) {
        // From a chat each key is an upsert of its own (its locks, its snapshots).
        byKey = new Map();
        for (const [name, e] of [...last.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
          const r = await privateUpsert(
            tx,
            ctx,
            input,
            {
              key: e.key,
              values: e.values,
              bind: (column, value) => valueSql(input.columns, column, value),
              ifExists: input.ifExists,
            },
            locker,
            op,
          );
          if (!r.ok) refused(op, r.message);
          byKey.set(name, r.value);
        }
      } else {
        byKey = await upsertOnMain(tx, ctx, input, columns, [...last.values()], input.ifExists, op);
      }
      return ok({
        rows: entries.map(
          (e) => byKey.get(keyName(columns, e.key)) as { id: string; created: boolean },
        ),
      });
    },
  });

/** The bulk operations, for registerPluginStorageOps. */
export function makeBulkStorageOps(
  locker: PluginRowLocker | undefined,
): OperationDefinition<unknown, unknown>[] {
  return [
    readAll,
    readByKeys,
    distinct,
    insertMany(locker),
    upsertMany(locker),
    deleteMany(locker),
  ] as unknown as OperationDefinition<unknown, unknown>[];
}
