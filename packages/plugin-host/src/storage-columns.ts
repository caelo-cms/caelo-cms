// SPDX-License-Identifier: MPL-2.0

/**
 * The column rules every plugin storage operation applies
 * (storage-ops.ts, bulk-storage.ts): which identifiers may reach SQL,
 * which columns a plugin may touch, how a value binds for its column's
 * type, and how an upsert key is spelled.
 */

import { err } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

/** Identifiers interpolated into SQL: lowercase, underscore, ≤63 chars. */
export const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
/** Host-owned columns start with it; a plugin never reads or writes one. */
export const HOST_COLUMN_PREFIX = "caelo_";
/** Key columns one upsert takes at most: an index holds at most four. */
export const UPSERT_KEY_MAX = 4;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A refusal of a storage operation, as its result. */
export function fail(operation: string, message: string) {
  return err({ kind: "HandlerError" as const, operation, message });
}

/** A column the caller may touch: declared, a safe identifier, not host-owned. */
export function checkColumn(
  operation: string,
  columns: Readonly<Record<string, string>>,
  column: string,
): string | null {
  if (!IDENT_RE.test(column)) return `${operation}: refusing column "${column}"`;
  if (column.startsWith(HOST_COLUMN_PREFIX))
    return `${operation}: column "${column}" is host-owned and cannot be read or written by a plugin`;
  if (!(column in columns)) return `${operation}: column "${column}" is not declared`;
  return null;
}

/** A value bound for its declared column (a jsonb object travels as one parameter). */
export function valueSql(
  columns: Readonly<Record<string, string>>,
  column: string,
  value: unknown,
) {
  // A jsonb object/array must travel as ONE parameter: bound straight
  // into the template drizzle expands an array into a SQL tuple.
  const type = columns[column];
  if (type === "jsonb" && value !== null && typeof value === "object") {
    return sql`${sql.param(value)}`;
  }
  // Epic #1893 — a list column (`list:<element>`) binds its array as one
  // JSON parameter, unpacked into the column's array type.
  const element = type ? LIST_ELEMENT_TYPES[type] : undefined;
  if (element && Array.isArray(value)) {
    return sql`ARRAY(SELECT jsonb_array_elements_text((${JSON.stringify(value)}::text)::jsonb))::${sql.raw(element)}[]`;
  }
  return sql`${value}`;
}

/**
 * The SQL array type a list column type (`list:<element>`) stores, or
 * null for any other type: a cast of a bound list names it, since a
 * VALUES list has no target column to take the type from.
 */
export function listArrayType(type: string): string | null {
  const element = LIST_ELEMENT_TYPES[type];
  return element ? `${element}[]` : null;
}

/** The SQL element type of each list column type (plugin-host tables/definition.ts). */
const LIST_ELEMENT_TYPES: Readonly<Record<string, string>> = {
  "list:string": "text",
  "list:email": "text",
  "list:int": "integer",
  "list:uuid": "uuid",
};

/**
 * #644 — an `undefined` value is refused, never bound. Drizzle renders an
 * undefined template value as nothing at all, so `{ page_id: undefined }`
 * became `t."page_id" =  LIMIT 1`: a syntax error far from the caller
 * whose argument was missing. Fail at the boundary and name the column.
 */
export function undefinedValueProblem(
  op: string,
  where: "filter" | "data" | "patch",
  column: string,
  value: unknown,
): string | null {
  return value === undefined
    ? `${op}: ${where} value for column "${column}" is undefined — the caller's value is missing; pass a value (or null explicitly), or leave the key out`
    : null;
}

/**
 * #1659 — one key value in the one spelling its column stores, or the
 * reason it is refused. Two spellings of one value (`"01"` and `1` for an
 * int, an upper- and a lowercase uuid) would take two locks and miss each
 * other's pending row, so a key takes only the column's own type, and a
 * uuid is lowercased as Postgres prints it. A timestamp or jsonb column
 * names no row by equality and cannot be part of a key.
 */
export function keyValueOf(
  op: string,
  column: string,
  spec: string,
  v: unknown,
): string | number | boolean | { problem: string } {
  const refuse = (what: string) => ({
    problem: `${op}: key value for column "${column}" is ${v === null ? "null" : JSON.stringify(v)} — the ${spec} column takes ${what} as a key`,
  });
  if (spec === "uuid" || spec.startsWith("ref:")) {
    return typeof v === "string" && UUID_RE.test(v) ? v.toLowerCase() : refuse("a uuid string");
  }
  if (spec === "int") return Number.isInteger(v) ? (v as number) : refuse("an integer");
  if (spec === "bool") return typeof v === "boolean" ? v : refuse("true or false");
  if (
    spec === "string" ||
    spec === "text" ||
    spec === "email" ||
    spec === "hash" ||
    spec.startsWith("enum:")
  ) {
    return typeof v === "string" ? v : refuse("a string");
  }
  return { problem: `${op}: the ${spec} column "${column}" cannot be part of a key` };
}

/**
 * #1659 — the key of an upsert, or the reason the call is refused: 1–4
 * declared key columns, each value in its column's spelling
 * ({@link keyValueOf}), and values on other declared columns.
 */
export function upsertKeyOf(
  op: string,
  columns: Readonly<Record<string, string>>,
  rawKey: Readonly<Record<string, unknown>>,
  values: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> | string {
  const entries = Object.entries(rawKey);
  if (entries.length === 0 || entries.length > UPSERT_KEY_MAX) {
    return `${op}: key must name 1..${UPSERT_KEY_MAX} columns`;
  }
  const key: Record<string, string | number | boolean> = {};
  // A table may declare `id`, but it is the row's primary key: an update
  // never writes it (patchFragments), and neither does an upsert.
  const noId = `${op}: "id" is the row's primary key, which an upsert never writes — name the row by its other columns in key, and leave id out of key and values`;
  for (const [k, v] of entries) {
    if (k === "id") return noId;
    const problem = checkColumn(op, columns, k);
    if (problem) return problem;
    const value = keyValueOf(op, k, columns[k] as string, v);
    if (typeof value === "object") return value.problem;
    key[k] = value;
  }
  for (const [k, v] of Object.entries(values)) {
    if (k === "id") return noId;
    const problem = checkColumn(op, columns, k) ?? undefinedValueProblem(op, "data", k, v);
    if (problem) return problem;
    if (k in key) return `${op}: column "${k}" is in the key — values cannot change it`;
  }
  return key;
}
