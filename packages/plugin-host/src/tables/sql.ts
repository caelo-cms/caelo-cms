// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the SQL pieces the table operations share: a quoted table
 * name, the SQL type of a column type string, and the column list of a
 * `jsonb_to_recordset` read.
 *
 * Rows travel as ONE jsonb parameter and are unpacked with
 * `jsonb_to_recordset`, never as one bind per value: a batch of 1000 rows
 * of 64 columns would pass the 65,535 parameters a statement may carry.
 * Every identifier is checked against {@link IDENT_RE} and every type
 * comes from a fixed list, so nothing a plugin declares reaches SQL
 * unchecked.
 */

import { sql } from "drizzle-orm";
import { z } from "zod";
import { IDENT_RE } from "../storage-columns.js";

/** A safe identifier (lowercase, underscore, ≤63 characters). */
export const tableIdent = z.string().regex(IDENT_RE);

/** A plugin schema name: `plugin_<slug with underscores>`. */
export const pluginSchemaIdent = z.string().regex(/^plugin_[a-z][a-z0-9_]{0,55}$/);

/** A column type string as the storage operations know it (`storageColumnType`). */
export const columnTypeString = z
  .string()
  .regex(
    /^(uuid|string|text|int|bool|timestamp|timestamp_nullable|email|hash|jsonb|enum:[A-Za-z0-9_.,-]{1,4200}|ref:[a-z_][a-z0-9_]{0,62}(:cascade)?|list:(string|int|uuid|email))$/,
  );

/** Column → type string, as the operations take it. */
export const columnTypes = z.record(tableIdent, columnTypeString);

/** `"schema"."table"` for SQL; both names already checked. */
export function fqTable(schema: string, table: string) {
  if (!IDENT_RE.test(schema) || !IDENT_RE.test(table))
    throw new Error(`plugin tables: refusing table "${schema}"."${table}"`);
  return sql.raw(`"${schema}"."${table}"`);
}

/** A quoted column name, checked. */
export function col(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`plugin tables: refusing column "${name}"`);
  return `"${name}"`;
}

/** The SQL type a column type string is stored as. */
export function sqlTypeOf(type: string): string {
  if (type === "uuid" || type.startsWith("ref:")) return "uuid";
  if (type === "int") return "integer";
  if (type === "bool") return "boolean";
  if (type === "timestamp" || type === "timestamp_nullable") return "timestamptz";
  if (type === "jsonb") return "jsonb";
  if (type === "list:int") return "integer[]";
  if (type === "list:uuid") return "uuid[]";
  if (type === "list:string" || type === "list:email") return "text[]";
  if (
    type === "string" ||
    type === "text" ||
    type === "email" ||
    type === "hash" ||
    type.startsWith("enum:")
  )
    return "text";
  throw new Error(`plugin tables: no SQL type for column type "${type}"`);
}

/**
 * The column definition list of a `jsonb_to_recordset(...) AS r(...)`:
 * `id uuid` first, then `extra` (host columns with their SQL types), then
 * every column of `types`.
 */
export function recordsetColumns(
  types: Readonly<Record<string, string>>,
  extra: ReadonlyArray<readonly [string, string]> = [],
) {
  const defs = [
    `"id" uuid`,
    ...extra.map(([name, type]) => `${col(name)} ${type}`),
    ...Object.entries(types).map(([name, type]) => `${col(name)} ${sqlTypeOf(type)}`),
  ];
  return sql.raw(defs.join(", "));
}

/** `"a", "b", "c"` for SQL. */
export function columnList(names: readonly string[]) {
  return sql.raw(names.map(col).join(", "));
}
