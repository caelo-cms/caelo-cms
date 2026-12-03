// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — what the host reads from a format-2 plugin's `tables`
 * (docs/plugin-tables.md): which tables a handle reaches, the column map
 * the storage operations bind values by, the Zod schema each column's
 * values must fit, and the projection a `publish release` table freezes.
 *
 * One place, so the admin's broker, the collect, the gateway's runs and
 * the release freeze all read a declaration the same way.
 */

import {
  checkColumns,
  columnKind,
  enumValues,
  MAIL_RECIPIENT_RE,
  MANIFEST_FORMAT,
  outsideTableColumns,
  type PluginTableDecl,
  type PluginTables,
  type TableColumnSpec,
  tableDirectionKind,
  tableHasEnvironment,
} from "@caelo-cms/plugin-sdk";
import {
  EMAIL_COLUMN_MAX,
  FIELDS_VALUE_MAX_BYTES,
  HASH_COLUMN_RE,
  LIST_COLUMN_DEFAULT_MAX_LENGTH,
  PLUGIN_TABLE_ENVIRONMENTS,
} from "@caelo-cms/shared/plugin-tables";
import { z } from "zod";

/** The part of a plugin definition this file reads. */
export interface TablesDeclaring {
  readonly manifestFormat?: number;
  readonly tables?: PluginTables;
}

/** The plugin's `tables` when it is a format-2 plugin, else null. */
export function format2Tables(def: TablesDeclaring): PluginTables | null {
  return def.manifestFormat === MANIFEST_FORMAT ? (def.tables ?? {}) : null;
}

/** The column type string the storage operations bind and cast a value by. */
export function storageColumnType(spec: TableColumnSpec): string {
  if (typeof spec === "string") return spec;
  // A form's answers are one JSON object; a list binds as one array.
  return "list" in spec ? `list:${spec.list}` : "jsonb";
}

/** The `environment` column's type in a column map. */
export const ENVIRONMENT_COLUMN_TYPE = `enum:${PLUGIN_TABLE_ENVIRONMENTS.join(",")}`;

/**
 * The columns `ctx.adminQuery` reaches on a table's admin twin: the
 * declared ones, `created_at` (a list's `since`/`before`, an import's
 * time) and `environment` on a table that has one. Host columns
 * (`caelo_*`) are never in it.
 */
export function adminColumnMap(decl: PluginTableDecl): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, spec] of Object.entries(decl.columns)) out[name] = storageColumnType(spec);
  out.created_at = "timestamp";
  if (tableHasEnvironment(decl)) out.environment = ENVIRONMENT_COLUMN_TYPE;
  return out;
}

/** Table → admin column map, for every table of a format-2 plugin. */
export function adminSchemaMapOf(tables: PluginTables): Record<string, Record<string, string>> {
  return Object.fromEntries(Object.entries(tables).map(([t, d]) => [t, adminColumnMap(d)]));
}

/**
 * The columns the gateway's `ctx.query` reaches on an outside twin: `id`
 * (a block finds an account by it; an insert never names it, the database
 * numbers the row) and those `outsideTableColumns` names. Tables without an
 * outside twin are absent.
 */
export function outsideSchemaMapOf(tables: PluginTables): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const [table, decl] of Object.entries(tables)) {
    const cols = outsideTableColumns(decl);
    if (cols.length === 0) continue;
    out[table] = {
      id: "uuid",
      ...Object.fromEntries(
        cols.map((c) => [c, storageColumnType(decl.columns[c] as TableColumnSpec)]),
      ),
    };
  }
  return out;
}

/**
 * The columns the visitor login may SELECT on an outside twin, as the
 * grants give them (plugin-sandbox tables-schema.ts): `id` and the checks
 * of a both table, `id` and the published columns of a publish-now table.
 * A collect table is never read outside.
 */
export function outsideReadableColumns(decl: PluginTableDecl): readonly string[] | null {
  const kind = tableDirectionKind(decl);
  if (kind === "both") return ["id", ...checkColumns(decl)];
  if (kind === "publish-now") return ["id", ...outsideTableColumns(decl)];
  return null;
}

/**
 * Epic #1893 — the release projection of a format-2 plugin: each
 * `publish release` table with its published columns. It takes the place
 * of format 1's `visitorProjection` in the freeze, the projection
 * triggers and the published reader.
 */
export function releaseProjectionOf(tables: PluginTables): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [table, decl] of Object.entries(tables)) {
    const d = decl.direction;
    if ("publish" in d && d.publish.when === "release") out[table] = [...d.publish.columns];
  }
  return out;
}

/**
 * The projection the release freezes for a plugin definition of either
 * format: `visitorProjection` in format 1, the `publish release` tables
 * in format 2.
 */
export function visitorProjectionOf(def: {
  readonly manifestFormat?: number;
  readonly tables?: PluginTables;
  readonly visitorProjection?: Readonly<Record<string, readonly string[]>>;
}): Readonly<Record<string, readonly string[]>> {
  const tables = format2Tables(def);
  return tables ? releaseProjectionOf(tables) : (def.visitorProjection ?? {});
}

// ---------------------------------------------------------------------------
// Values.
// ---------------------------------------------------------------------------

const UUID = z.string().uuid();
const TIMESTAMP = z.union([
  z.string().refine((s) => !Number.isNaN(Date.parse(s)), { message: "not a timestamp" }),
  z.date(),
]);
const STRING_MAX = 2000;
const TEXT_MAX = 64 * 1024;

/** An email column's value: a mail recipient, lowercase, at most 254 characters. */
const EMAIL = z
  .string()
  .max(EMAIL_COLUMN_MAX)
  .refine((s) => s === s.toLowerCase() && MAIL_RECIPIENT_RE.test(s), {
    message: "not a lowercase e-mail address",
  });

/**
 * The Zod schema one declared column's non-null value must fit. The
 * database checks the same bounds (tables-schema.ts); this one names the
 * column in its message and runs before the write, also on rows the
 * collect reads from the public side, which are untrusted.
 */
export function columnValueSchema(spec: TableColumnSpec): z.ZodType<unknown> {
  const kind = columnKind(spec);
  switch (kind) {
    case "uuid":
    case "ref":
      return UUID;
    case "string":
      return z.string().max(STRING_MAX);
    case "text":
      return z.string().max(TEXT_MAX);
    case "int":
      return z.number().int().min(-2147483648).max(2147483647);
    case "bool":
      return z.boolean();
    case "timestamp":
    case "timestamp_nullable":
      return TIMESTAMP;
    case "email":
      return EMAIL;
    case "hash":
      return z.string().regex(HASH_COLUMN_RE);
    case "jsonb":
      return z.unknown();
    case "enum":
      return z.enum(enumValues(spec as `enum:${string}`) as [string, ...string[]]);
    case "list": {
      const list = spec as Extract<TableColumnSpec, { list: string }>;
      const element =
        list.list === "int"
          ? z.number().int()
          : list.list === "uuid"
            ? UUID
            : list.list === "email"
              ? EMAIL
              : z.string().max(list.maxLength ?? LIST_COLUMN_DEFAULT_MAX_LENGTH);
      return z.array(element).max(list.max);
    }
    case "fields":
      return z
        .record(z.string().max(120), z.unknown())
        .refine((v) => Buffer.byteLength(JSON.stringify(v), "utf8") <= FIELDS_VALUE_MAX_BYTES, {
          message: `larger than ${FIELDS_VALUE_MAX_BYTES} bytes`,
        });
  }
}

/** Whether a column may hold NULL on the admin twin (only `timestamp` is required there). */
export function columnAcceptsNull(spec: TableColumnSpec): boolean {
  return columnKind(spec) !== "timestamp";
}

/**
 * The first value of `values` that does not fit its declared column, as
 * a message naming the table and column, or null. Columns `values` does
 * not name are not checked; a column the declaration lacks is the
 * caller's to refuse.
 */
export function tableValueProblem(
  table: string,
  decl: PluginTableDecl,
  values: Readonly<Record<string, unknown>>,
): string | null {
  for (const [column, value] of Object.entries(values)) {
    const spec = decl.columns[column];
    if (spec === undefined) continue;
    if (value === null) {
      if (columnAcceptsNull(spec)) continue;
      return `${table}.${column} may not be null`;
    }
    const parsed = columnValueSchema(spec).safeParse(value);
    if (!parsed.success)
      return `${table}.${column}: ${parsed.error.issues[0]?.message ?? "the value does not fit the column"}`;
  }
  return null;
}
