// SPDX-License-Identifier: MPL-2.0

/**
 * #1995 (epic #1872) — a chunked read orders by the column, never by the text the
 * select gives the column's name.
 *
 * `SELECT id::text AS id … WHERE id > $after ORDER BY id LIMIT n` sorts by
 * the output column: Postgres resolves an unqualified ORDER BY name to the
 * select list first. The text of a uuid sorts like the uuid, so the rows
 * are right, but no index yields that order: every chunk reads every row
 * after the cursor and sorts them, and a walk over n rows costs n²/chunk.
 * The draft feed's full pass did that over every content instance; at
 * 50,000 pages (1.85 million instances) it ran for hours instead of
 * minutes (#1872 measurement, 2026-12-13). Ordered by the qualified
 * column (`ORDER BY t.id`), the same statement reads the next chunk off
 * the primary key.
 *
 * The rule, over every SQL template in the workspace's source: in a
 * statement with a LIMIT, no ORDER BY whose first key is an unqualified
 * name that its SELECT gives as `<column>::text AS <that name>`. A
 * statement that needs the text order says so with a COLLATE clause,
 * which this check does not flag.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

/**
 * The places in `source` that order a chunked read by a text alias, with
 * their lines: in a SQL template with a LIMIT, an ORDER BY whose first key
 * is an unqualified name that the same SELECT, before it, gives as
 * `<column>::text AS <that name>`.
 */
export function textOrderedChunks(source: string): { line: number; name: string }[] {
  const out: { line: number; name: string }[] = [];
  for (const m of source.matchAll(/`([^`]*)`/gs)) {
    const q = m[1] ?? "";
    if (!/\bLIMIT\b/i.test(q)) continue;
    const aliases = [
      ...q.matchAll(
        /(?:\b[a-z_][a-z0-9_]*\.)?"?([a-z_][a-z0-9_]*)"?::text\s+AS\s+"?([a-z_][a-z0-9_]*)"?/gi,
      ),
    ].filter((a) => a[1] === a[2]);
    for (const order of q.matchAll(
      /\bORDER\s+BY\s+"?([a-z_][a-z0-9_]*)"?(?![a-z0-9_."(]|\s+COLLATE)/gi,
    )) {
      const name = order[1];
      const at = order.index ?? 0;
      // The alias of the same SELECT: before this ORDER BY, no SELECT between.
      const same = aliases.some(
        (a) => a[2] === name && (a.index ?? 0) < at && !/\bSELECT\b/i.test(q.slice(a.index, at)),
      );
      if (same) out.push({ line: source.slice(0, m.index).split("\n").length, name: name ?? "" });
    }
  }
  return out;
}

describe("chunked reads order by the column (#1995)", () => {
  it("finds the shape, and leaves a qualified or collated order alone", () => {
    expect(
      textOrderedChunks(
        "sql`SELECT id::text AS id FROM t WHERE id > ${a}::uuid ORDER BY id LIMIT ${n}`",
      ),
    ).toEqual([{ line: 1, name: "id" }]);
    expect(
      textOrderedChunks(
        "sql`SELECT t.id::text AS id FROM t WHERE t.id > ${a}::uuid ORDER BY t.id LIMIT ${n}`",
      ),
    ).toEqual([]);
    expect(
      textOrderedChunks(
        'sql`SELECT word, page_id::text AS page_id FROM c ORDER BY word COLLATE "C", page_id LIMIT 5`',
      ),
    ).toEqual([]);
    // No LIMIT: one read of the whole set, sorted once.
    expect(textOrderedChunks("sql`SELECT id::text AS id FROM t ORDER BY id`")).toEqual([]);
  });

  it("holds for the workspace's source", () => {
    const files = Bun.spawnSync(["git", "ls-files", "packages", "apps"], { cwd: ROOT })
      .stdout.toString()
      .split("\n")
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.includes("__tests__"));
    const found: string[] = [];
    for (const f of files) {
      for (const hit of textOrderedChunks(readFileSync(resolve(ROOT, f), "utf8"))) {
        found.push(`${f}:${hit.line} orders by the text alias "${hit.name}"`);
      }
    }
    expect(found).toEqual([]);
  });
});
