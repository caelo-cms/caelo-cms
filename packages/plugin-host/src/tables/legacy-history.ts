// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the legacy step keeps what visitors' rows were
 * (docs/plugin-tables.md, "Legacy data"). It runs at every load, in each
 * public database, after the admin DDL (the admin twins must exist) and
 * BEFORE the outside DDL, which drops every column visitors do not write
 * and gives every row a new `created_at`. It does nothing once done.
 *
 * - **Which tables.** A collect or both table whose old table of the same
 *   name is still in format-1 shape: it exists and has no `caelo_claim`,
 *   the column the outside DDL adds to every collect and both twin.
 * - **Copy.** Each old row goes straight into the admin twin by its id
 *   (`ON CONFLICT DO NOTHING`), never through the collect, whose window
 *   would date a months-old row to the day of the update:
 *   - `created_at` is the row's time: its `created_at`, or, where format 1
 *     gave the table none, its one `timestamp` column (format 1 created it
 *     `timestamptz NOT NULL DEFAULT now()`: the time it wrote the row, as
 *     forms' and comments' `submitted_at`). A time in the future is the
 *     copy's time; so is the time of a row whose table has no such column.
 *   - Every declared column the old table has, also those visitors never
 *     wrote: forms' `status`, comments' `submitted_at` and `parent_id`.
 *   - `environment` is the database the row came from: the staging
 *     database's rows stay test data, as the collect marks them.
 * - **Untrusted values (#635).** Every value is checked against its
 *   declared column, as the collect checks it (`tableValueProblem`). A row
 *   whose visitor or check value does not fit is not copied and is
 *   counted: a collect table's is dropped, as the collect drops it; a
 *   both table's stays outside for the collect. A value of a column
 *   visitors never wrote that format 2 cannot hold is cleared and
 *   counted: NULL, or the row's time for a required `timestamp`. That is
 *   how an old status `new` or `pending` arrives (format 2 reads NULL as
 *   new) and an old empty `parent_id`. A column the old table lacks gets
 *   the same value.
 * - **Outside.** A collect table's rows are deleted from the old table once
 *   the admin holds them (the dropped ones too), so the outside DDL alters
 *   an empty table. A both table's rows stay: they hold the check values
 *   the gateway reads. The outside DDL marks them pending, and the collect
 *   then brings in only what visitors may change, keeping the copied time.
 *   The core blocks' double-opt-in table is rehashed before this copy
 *   (`block-legacy.ts`), so the admin holds the hash the gateway reads.
 * - **List columns.** A declared list column whose column is still jsonb
 *   (format 1 had no lists, consent's `granted`) is converted in place on
 *   every outside twin, also one the outside DDL already altered: a new
 *   column with the declared CHECK (`outsideColumnDef`), filled from the
 *   jsonb array where every element and the whole list fit, the old
 *   column dropped. The outside DDL never changes a column's type, and the
 *   gateway binds the declared array type.
 *
 * A row is deleted outside only after the admin holds it, and the copy is
 * by id, so a load that stopped part way is finished by the next one
 * without duplicates; each conversion is one transaction.
 */

import {
  listColumnCheck,
  listColumnSqlType,
  outsideColumnDef,
} from "@caelo-cms/plugin-sandbox/tables-schema";
import {
  columnKind,
  type ListColumnSpec,
  outsideTableColumns,
  type PluginTableDecl,
  type PluginTables,
  tableDirectionKind,
  tableHasOutsideTwin,
} from "@caelo-cms/plugin-sdk";
import {
  defineOperation,
  type OperationDefinition,
  type OperationRegistry,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { LIST_COLUMN_MAX_ITEMS } from "@caelo-cms/shared/plugin-tables";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { type CollectSource, collectSources, pluginTablesSchema } from "./collect.js";
import { columnAcceptsNull, tableValueProblem } from "./definition.js";
import {
  isCollectedTable,
  LEGACY_BATCH_ROWS,
  LEGACY_OPS,
  type LegacyInfra,
  legacyColumnTypes,
  runLegacyOp,
} from "./legacy.js";
import { col, fqTable, pluginSchemaIdent, tableIdent } from "./sql.js";

const SYSTEM_ONLY = ["system"] as const;
const UUID = z.string().uuid();
const untrustedTime = z
  .string()
  .max(64)
  .refine((s) => !Number.isNaN(Date.parse(s)));
/** At most this many columns of one table in one call (as the collect's operations bound them). */
const MAX_TABLE_COLUMNS = 64;
/** The column a list conversion moves the old values to while it fills the new one. */
const CONVERSION_COLUMN = "caelo_list_conversion";

/** One outside twin as the scan found it. */
const scannedTable = z
  .object({
    table: tableIdent,
    /** It exists and has no `caelo_claim`: the outside DDL has not altered it yet. */
    formatOne: z.boolean(),
    /** The column holding the row's time, or null (see the file comment). */
    timeColumn: tableIdent.nullable(),
    /** Declared list columns still stored as jsonb. */
    jsonbLists: z.array(tableIdent),
  })
  .strict();
type ScannedTable = z.infer<typeof scannedTable>;

const scanOp = defineOperation({
  name: "plugin_tables.legacy_history_scan",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      tables: z
        .array(
          z
            .object({ table: tableIdent, lists: z.array(tableIdent).max(MAX_TABLE_COLUMNS) })
            .strict(),
        )
        .max(32),
    })
    .strict(),
  output: z.object({ tables: z.array(scannedTable) }),
  handler: async (_ctx, input, tx) => {
    if (input.tables.length === 0) return ok({ tables: [] });
    const columns = (await tx.execute(sql`
      SELECT table_name, column_name, data_type, is_nullable, column_default
        FROM information_schema.columns
       WHERE table_schema = ${input.schema}
         AND table_name = ANY(${textArray(input.tables.map((t) => t.table))})
    `)) as unknown as {
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }[];
    const tables: ScannedTable[] = [];
    for (const { table, lists } of input.tables) {
      const own = columns.filter((c) => c.table_name === table);
      if (own.length === 0) continue;
      // Format 1's `timestamp` type: the time the row was written.
      const written = own.filter(
        (c) =>
          c.data_type === "timestamp with time zone" &&
          c.is_nullable === "NO" &&
          c.column_default === "now()",
      );
      const timeColumn = own.some((c) => c.column_name === "created_at")
        ? "created_at"
        : written.length === 1
          ? (written[0]?.column_name ?? null)
          : null;
      tables.push({
        table,
        formatOne: !own.some((c) => c.column_name === "caelo_claim"),
        timeColumn,
        jsonbLists: lists.filter((l) =>
          own.some((c) => c.column_name === l && c.data_type === "jsonb"),
        ),
      });
    }
    return ok({ tables });
  },
});

const releaseOp = defineOperation({
  name: "plugin_tables.legacy_history_release",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      /** Rows of the old collect table the admin holds now, or dropped. */
      ids: z.array(z.string().uuid()).max(LEGACY_BATCH_ROWS),
    })
    .strict(),
  output: z.object({ deleted: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    if (input.ids.length === 0) return ok({ deleted: 0 });
    const gone = (await tx.execute(sql`
      DELETE FROM ${fqTable(input.schema, input.table)} WHERE id = ANY(${uuidArray(input.ids)}) RETURNING id
    `)) as unknown as unknown[];
    return ok({ deleted: gone.length });
  },
});

/** A declared list column's type, as the SDK checks it (`tableColumnSpec`). */
const listSpec = z
  .object({
    list: z.enum(["string", "int", "uuid", "email"]),
    max: z.number().int().min(1).max(LIST_COLUMN_MAX_ITEMS),
    maxLength: z.number().int().min(1).max(2000).optional(),
  })
  .strict();

const UUID_SQL_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/**
 * SQL over one jsonb element `e`: whether it fits the list's element type,
 * and its value as that type. The value is NULL where it does not fit, so
 * no cast can fail; the caller only keeps a list whose elements all fit.
 */
function elementSql(list: ListColumnSpec["list"]): { fits: string; value: string } {
  const text = `(e #>> '{}')`;
  if (list === "string" || list === "email")
    return { fits: `jsonb_typeof(e) = 'string'`, value: text };
  if (list === "uuid") {
    const fits = `CASE WHEN jsonb_typeof(e) = 'string' THEN ${text} ~* '${UUID_SQL_PATTERN}' ELSE false END`;
    return { fits, value: `CASE WHEN ${fits} THEN ${text}::uuid END` };
  }
  const n = `${text}::numeric`;
  const fits = `CASE WHEN jsonb_typeof(e) = 'number' THEN ${n} = trunc(${n}) AND ${n} BETWEEN -2147483648 AND 2147483647 ELSE false END`;
  return { fits, value: `CASE WHEN ${fits} THEN ${n}::integer END` };
}

/**
 * SQL: an old jsonb value (`t.caelo_list_conversion`) as the declared list,
 * or NULL when it is no array, an element does not fit or the list breaks
 * the column's CHECK. Each CASE decides before the next part runs, so a
 * scalar or object never reaches `jsonb_array_elements`.
 */
function convertedListSql(spec: ListColumnSpec): string {
  const src = `t.${col(CONVERSION_COLUMN)}`;
  const element = elementSql(spec.list);
  const type = listColumnSqlType(spec);
  return [
    `CASE WHEN jsonb_typeof(${src}) IS DISTINCT FROM 'array' THEN NULL`,
    `     WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(${src}) AS x(e) WHERE NOT (${element.fits})) THEN NULL`,
    `     ELSE (SELECT CASE WHEN (${listColumnCheck("s.a", spec)}) IS NOT FALSE THEN s.a END`,
    `             FROM (SELECT ARRAY(SELECT ${element.value} FROM jsonb_array_elements(${src}) WITH ORDINALITY AS x(e, n) ORDER BY n)::${type} AS a) AS s)`,
    "END",
  ].join("\n");
}

const convertOp = defineOperation({
  name: "plugin_tables.legacy_list_convert",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      columns: z
        .array(z.object({ name: tableIdent, spec: listSpec }).strict())
        .min(1)
        .max(MAX_TABLE_COLUMNS),
    })
    .strict(),
  output: z.object({ converted: z.array(z.string()) }),
  handler: async (_ctx, input, tx) => {
    const t = fqTable(input.schema, input.table);
    const converted: string[] = [];
    for (const { name, spec } of input.columns) {
      // Checked again in this transaction: another instance may have converted it.
      const found = (await tx.execute(sql`
        SELECT data_type FROM information_schema.columns
         WHERE table_schema = ${input.schema} AND table_name = ${input.table} AND column_name = ${name}
      `)) as unknown as { data_type: string }[];
      if (found[0]?.data_type !== "jsonb") continue;
      await tx.execute(
        sql`ALTER TABLE ${t} RENAME COLUMN ${sql.raw(col(name))} TO ${sql.raw(col(CONVERSION_COLUMN))}`,
      );
      await tx.execute(sql`ALTER TABLE ${t} ADD COLUMN ${sql.raw(outsideColumnDef(name, spec))}`);
      // Every row, no filter: the conversion's value decides per row. The
      // admin role owns the table, so a both twin's pending trigger keeps
      // the rows' state.
      await tx.execute(
        sql`UPDATE ${t} AS t SET ${sql.raw(col(name))} = ${sql.raw(convertedListSql(spec))}`,
      );
      await tx.execute(sql`ALTER TABLE ${t} DROP COLUMN ${sql.raw(col(CONVERSION_COLUMN))}`);
      converted.push(name);
    }
    return ok({ converted });
  },
});

/** Register the history copy's own operations; idempotent. */
function registerLegacyHistoryOps(registry: OperationRegistry): void {
  for (const op of [scanOp, releaseOp, convertOp]) {
    if (!registry.has(op.name)) registry.register(op as OperationDefinition<unknown, unknown>);
  }
}

/** One old row as the admin twin takes it (see the file comment). */
export interface HistoryRow {
  readonly id: string;
  /** The row to insert, or null: a visitor or check value does not fit (dropped). */
  readonly row: Record<string, unknown> | null;
  /** Values of columns visitors never wrote that format 2 cannot hold, cleared. */
  readonly cleared: number;
}

/**
 * Parse one row of an old public table for the admin twin: its id, its
 * time from `timeColumn` (at most `now`), every declared column. Null for
 * a row without a uuid id, which the format-1 primary key rules out.
 */
export function historyRow(
  table: string,
  decl: PluginTableDecl,
  raw: Readonly<Record<string, unknown>>,
  timeColumn: string | null,
  now: Date,
): HistoryRow | null {
  const id = UUID.safeParse(raw.id);
  if (!id.success) return null;
  const time = timeColumn === null ? null : untrustedTime.safeParse(raw[timeColumn]);
  const createdAt = new Date(
    time?.success ? Math.min(Date.parse(time.data), now.getTime()) : now.getTime(),
  ).toISOString();
  const outside = new Set(outsideTableColumns(decl));
  const row: Record<string, unknown> = { id: id.data, created_at: createdAt };
  const empty = (spec: PluginTableDecl["columns"][string]) =>
    columnAcceptsNull(spec) ? null : createdAt;
  let cleared = 0;
  for (const [column, spec] of Object.entries(decl.columns)) {
    if (!(column in raw)) {
      row[column] = empty(spec);
      continue;
    }
    const value = raw[column] ?? null;
    if (tableValueProblem(table, decl, { [column]: value }) === null) {
      row[column] = value;
      continue;
    }
    if (outside.has(column)) return { id: id.data, row: null, cleared: 0 };
    cleared++;
    row[column] = empty(spec);
  }
  return { id: id.data, row, cleared };
}

/** What the history copy did over every public database, per table. */
export interface LegacyHistoryReport {
  /** Rows the admin twin took. */
  readonly copied: Readonly<Record<string, number>>;
  /** A collect table's rows whose visitor value did not fit: deleted outside, as the collect drops them. */
  readonly dropped: Readonly<Record<string, number>>;
  /** A both table's rows whose visitor or check value did not fit: left outside for the collect. */
  readonly left: Readonly<Record<string, number>>;
  /** Values of columns visitors never wrote that format 2 cannot hold, cleared. */
  readonly cleared: Readonly<Record<string, number>>;
  /** `<environment>:<table>.<column>`: list columns converted from jsonb. */
  readonly converted: readonly string[];
}

type Counts = Record<string, number>;

function add(into: Counts, table: string, n: number): void {
  if (n > 0) into[table] = (into[table] ?? 0) + n;
}

/** The declared list columns of a table's outside twin. */
function outsideListColumns(decl: PluginTableDecl): string[] {
  return outsideTableColumns(decl).filter(
    (c) => columnKind(decl.columns[c] as PluginTableDecl["columns"][string]) === "list",
  );
}

/** Copy one old collect or both table of one public database into its admin twin. */
async function copyTable(
  infra: LegacyInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  source: CollectSource,
  found: ScannedTable,
  decl: PluginTableDecl,
  report: { copied: Counts; dropped: Counts; left: Counts; cleared: Counts },
): Promise<void> {
  const schema = pluginTablesSchema(plugin.slug);
  const table = found.table;
  const deletes = tableDirectionKind(decl) === "collect";
  let afterId: string | null = null;
  for (;;) {
    const page: { rows: Record<string, unknown>[] } = await runLegacyOp(
      infra,
      source.adapter,
      plugin.pluginId,
      LEGACY_OPS.readPublic,
      { schema, table, afterId },
    );
    if (page.rows.length === 0) break;
    const now = new Date();
    const good: Record<string, unknown>[] = [];
    const ids: string[] = [];
    for (const raw of page.rows) {
      const parsed = historyRow(table, decl, raw, found.timeColumn, now);
      if (parsed === null) continue;
      ids.push(parsed.id);
      if (parsed.row === null) {
        add(deletes ? report.dropped : report.left, table, 1);
        continue;
      }
      good.push(parsed.row);
      add(report.cleared, table, parsed.cleared);
    }
    const stored = await runLegacyOp<{ inserted: number }>(
      infra,
      infra.adapter,
      plugin.pluginId,
      LEGACY_OPS.insert,
      {
        schema,
        table,
        types: legacyColumnTypes(decl),
        rows: good,
        environment: source.environment,
        collected: true,
        consumed: [],
        slug: plugin.slug,
      },
    );
    add(report.copied, table, stored.inserted);
    // Only now that the admin holds them: a crash before leaves them to copy again.
    if (deletes)
      await runLegacyOp(infra, source.adapter, plugin.pluginId, releaseOp.name, {
        schema,
        table,
        ids,
      });
    const last = page.rows.at(-1)?.id;
    afterId = typeof last === "string" ? last : null;
    if (afterId === null || page.rows.length < LEGACY_BATCH_ROWS) break;
  }
}

/**
 * The legacy step's history copy and list conversion (see the file
 * comment), in every public database this process reaches. Run after the
 * admin DDL and before the outside DDL.
 */
export async function keepLegacyHistory(
  infra: LegacyInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  tables: PluginTables,
): Promise<LegacyHistoryReport> {
  registerLegacyHistoryOps(infra.registry);
  const report = { copied: {}, dropped: {}, left: {}, cleared: {}, converted: [] as string[] };
  const outside = Object.entries(tables).filter(([, decl]) => tableHasOutsideTwin(decl));
  if (outside.length === 0) return report;
  const schema = pluginTablesSchema(plugin.slug);
  for (const source of collectSources(infra)) {
    const scanned = await runLegacyOp<{ tables: ScannedTable[] }>(
      infra,
      source.adapter,
      plugin.pluginId,
      scanOp.name,
      {
        schema,
        tables: outside.map(([table, decl]) => ({ table, lists: outsideListColumns(decl) })),
      },
    );
    for (const found of scanned.tables) {
      const decl = tables[found.table] as PluginTableDecl;
      if (found.formatOne && isCollectedTable(decl))
        await copyTable(infra, plugin, source, found, decl, report);
      if (found.jsonbLists.length === 0) continue;
      const done = await runLegacyOp<{ converted: string[] }>(
        infra,
        source.adapter,
        plugin.pluginId,
        convertOp.name,
        {
          schema,
          table: found.table,
          columns: found.jsonbLists.map((name) => ({ name, spec: decl.columns[name] })),
        },
      );
      report.converted.push(
        ...done.converted.map((c) => `${source.environment}:${found.table}.${c}`),
      );
    }
  }
  for (const [table, n] of Object.entries(report.dropped))
    console.warn(
      `[plugin-host] ${plugin.slug}: ${n} format-1 rows of ${table} hold a visitor value its format-2 table refuses and were dropped, as the collect drops such rows`,
    );
  for (const [table, n] of Object.entries(report.left))
    console.warn(
      `[plugin-host] ${plugin.slug}: ${n} format-1 rows of ${table} hold a value its format-2 table refuses and stay outside for the collect`,
    );
  return report;
}
