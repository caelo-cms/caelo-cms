// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — the checks Caelo runs on what a source's operation answers,
 * before a row reaches the table (docs/plugin-external-sources.md).
 *
 * The answer is derived from a document on another website, so it is
 * untrusted in the same way a visitor's row is: every row must name only
 * the table's declared columns, every value must fit its column, the key
 * must name exactly one row, and the result may not be larger than the
 * source declared. One problem refuses the whole result: a table that is
 * kept equal to a document is never half of it.
 */

import {
  columnKind,
  EXTERNAL_SOURCE_ANSWER_MAX_BYTES,
  externalSourceAnswer,
  type PluginExternalSource,
  type PluginTableDecl,
  type TableColumnSpec,
} from "@caelo-cms/plugin-sdk";
import { storageColumnType, tableValueProblem } from "../tables/definition.js";

/** Problems named before the check stops: enough to fix the reader, short enough to read. */
export const SOURCE_ROW_PROBLEMS_MAX = 5;

/** A checked result: every row with every declared column, ready for the sync. */
export interface CheckedSourceRows {
  readonly ok: true;
  /** The table's declared columns → storage type. */
  readonly columns: Record<string, string>;
  readonly rows: Record<string, unknown>[];
}

/** Why a result was refused. */
export interface RefusedSourceRows {
  readonly ok: false;
  readonly problems: string[];
}

/** A value from the document inside a message: one line, bounded. */
function quoted(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  let line = "";
  for (const ch of text ?? "undefined") {
    const code = ch.codePointAt(0) ?? 0;
    line += code < 32 || code === 127 ? " " : ch;
    if (line.length > 80) break;
  }
  return JSON.stringify(line.length > 80 ? `${line.slice(0, 80)}…` : line);
}

/**
 * Check a source operation's answer against the table the source fills.
 *
 * A row may leave out a column that can be empty (it is stored as NULL);
 * a `timestamp` column cannot, so every row names it. A uuid key is
 * lowercased, as Postgres prints it.
 *
 * @param answer what the plugin's operation returned (untrusted)
 */
export function checkSourceRows(
  source: Pick<PluginExternalSource, "fills" | "key" | "maxRows" | "operation">,
  decl: PluginTableDecl,
  answer: unknown,
): CheckedSourceRows | RefusedSourceRows {
  const refuse = (...problems: string[]): RefusedSourceRows => ({ ok: false, problems });
  const parsed = externalSourceAnswer.safeParse(answer);
  if (!parsed.success)
    return refuse(
      `the operation "${source.operation}" must return { rows: [...] }, one object per row of "${source.fills}"`,
    );
  const given = parsed.data.rows;
  if (given.length > source.maxRows)
    return refuse(
      `the result has ${given.length} rows, more than the source's maxRows (${source.maxRows})`,
    );
  if (Buffer.byteLength(JSON.stringify(given)) > EXTERNAL_SOURCE_ANSWER_MAX_BYTES)
    return refuse(
      `the result is larger than ${EXTERNAL_SOURCE_ANSWER_MAX_BYTES} bytes as JSON, the most a source's rows may take`,
    );
  const names = Object.keys(decl.columns);
  const spec = (name: string) => decl.columns[name] as TableColumnSpec;
  const required = names.filter((n) => columnKind(spec(n)) === "timestamp");
  const keyKind = columnKind(spec(source.key));
  const problems: string[] = [];
  const seen = new Map<string, number>();
  const rows: Record<string, unknown>[] = [];
  for (const [i, row] of given.entries()) {
    if (problems.length >= SOURCE_ROW_PROBLEMS_MAX) break;
    const unknown = Object.keys(row).find((c) => !(c in decl.columns));
    if (unknown !== undefined) {
      problems.push(`row ${i}: ${quoted(unknown)} is not a column of "${source.fills}"`);
      continue;
    }
    const missing = required.find((c) => row[c] === undefined || row[c] === null);
    if (missing !== undefined) {
      problems.push(
        `row ${i}: "${missing}" is a timestamp column, which every row names (declare it timestamp_nullable if an entry may have none)`,
      );
      continue;
    }
    const value = tableValueProblem(source.fills, decl, row);
    if (value !== null) {
      problems.push(`row ${i}: ${value}`);
      continue;
    }
    const raw = row[source.key];
    if (raw === undefined || raw === null || raw === "") {
      problems.push(`row ${i}: the key "${source.key}" is empty; every row needs its own`);
      continue;
    }
    const key = keyKind === "uuid" ? String(raw).toLowerCase() : raw;
    const name = String(key);
    const first = seen.get(name);
    if (first !== undefined) {
      problems.push(`rows ${first} and ${i} have the same key ${quoted(key)}; a key names one row`);
      continue;
    }
    seen.set(name, i);
    const full: Record<string, unknown> = {};
    for (const n of names) full[n] = row[n] === undefined ? null : row[n];
    full[source.key] = key;
    rows.push(full);
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    columns: Object.fromEntries(names.map((n) => [n, storageColumnType(spec(n))])),
    rows,
  };
}
