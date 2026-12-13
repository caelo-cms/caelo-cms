// SPDX-License-Identifier: MPL-2.0

/**
 * #1995 (epic #1872) — a chunked read orders by the column, never by the
 * text the select makes of it.
 *
 * `SELECT id::text AS id … WHERE id > $after ORDER BY id LIMIT n` sorts by
 * the output column: Postgres resolves an unqualified ORDER BY name (and an
 * ORDER BY position) to the select list first. The text of a uuid sorts
 * like the uuid, so the rows are right, but no index yields that order:
 * every chunk reads every row after the cursor and sorts them, and a walk
 * over n rows costs n²/chunk. The draft feed's full pass did that over
 * every content instance; at 50,000 pages (1.85 million instances) it ran
 * for hours instead of minutes (#1872 measurement, 2026-12-13). Ordered by
 * the qualified column (`ORDER BY t.id`), the same statement reads the
 * next chunk off the primary key.
 *
 * The rule, over the SQL templates of the workspace's source (each
 * template with the fragments nested in its `${…}` holes put back in
 * place): in a statement with a LIMIT, no ORDER BY whose first key is a
 * name the same SELECT defines as `<column>::text AS <name>` or
 * `CAST(<column> AS text) AS <name>`, or a position whose select item is
 * such a cast. An ORDER BY inside a call (an aggregate's, a window's
 * `OVER (…)`) orders something else and is left alone; so is a key with a
 * COLLATE clause, which says the text order is meant. A heuristic over
 * source text, not a SQL parser: it finds the shape where the SQL is
 * written as templates, not where it is assembled from strings.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

/**
 * The template literals of `source`, with their lines. Each `${…}` hole
 * becomes the text of the templates inside it (a nested `sql` fragment of
 * a condition), or `$x` when it holds none, so a statement reads whole.
 * Strings and comments outside templates are skipped.
 */
export function sqlTemplates(source: string): { line: number; text: string }[] {
  const n = source.length;
  const skipString = (from: number, quote: string): number => {
    for (let k = from + 1; k < n; k++) {
      const c = source[k];
      if (c === "\\") k++;
      else if (c === quote || c === "\n") return k + 1;
    }
    return n;
  };
  const skipComment = (from: number): number | null => {
    if (source[from] !== "/") return null;
    if (source[from + 1] === "/") {
      const end = source.indexOf("\n", from);
      return end < 0 ? n : end;
    }
    if (source[from + 1] === "*") {
      const end = source.indexOf("*/", from + 2);
      return end < 0 ? n : end + 2;
    }
    return null;
  };
  /** The hole from `from` to its closing brace: the templates in it, and where it ends. */
  const hole = (from: number): [string[], number] => {
    const nested: string[] = [];
    let depth = 0;
    let k = from;
    while (k < n) {
      const c = source[k] as string;
      const comment = skipComment(k);
      if (comment !== null) k = comment;
      else if (c === "`") {
        const [text, end] = template(k);
        nested.push(text);
        k = end;
      } else if (c === "'" || c === '"') k = skipString(k, c);
      else if (c === "{") {
        depth++;
        k++;
      } else if (c === "}") {
        if (depth === 0) return [nested, k + 1];
        depth--;
        k++;
      } else k++;
    }
    return [nested, n];
  };
  /** The template opened at `from`: its text, holes filled, and where it ends. */
  const template = (from: number): [string, number] => {
    let text = "";
    let k = from + 1;
    while (k < n) {
      const c = source[k] as string;
      if (c === "\\") {
        text += source.slice(k, k + 2);
        k += 2;
      } else if (c === "`") return [text, k + 1];
      else if (c === "$" && source[k + 1] === "{") {
        const [nested, end] = hole(k + 2);
        text += nested.length > 0 ? ` ${nested.join(" ")} ` : "$x";
        k = end;
      } else {
        text += c;
        k++;
      }
    }
    return [text, n];
  };
  const out: { line: number; text: string }[] = [];
  for (let i = 0; i < n; ) {
    const c = source[i] as string;
    const comment = skipComment(i);
    if (comment !== null) i = comment;
    else if (c === "'" || c === '"') i = skipString(i, c);
    else if (c === "`") {
      const [text, end] = template(i);
      out.push({ line: source.slice(0, i).split("\n").length, text });
      i = end;
    } else i++;
  }
  return out;
}

const IDENT = '"?[a-z_][a-z0-9_]*"?';
const COLUMN = String.raw`(?:${IDENT}\.)?${IDENT}`;
/** `<column>::text AS <name>` and `CAST(<column> AS text) AS <name>`: the name is group 1. */
const TEXT_ALIAS = new RegExp(
  String.raw`(?:\b${COLUMN}::text|\bCAST\(\s*${COLUMN}\s+AS\s+text\s*\))\s+AS\s+"?([a-z_][a-z0-9_]*)"?`,
  "gi",
);
/** A select item that is a text cast of a column. */
const TEXT_CAST_ITEM = new RegExp(
  String.raw`^\s*(?:${COLUMN}::text|CAST\(\s*${COLUMN}\s+AS\s+text\s*\))(?:\s+AS\s+${IDENT})?\s*$`,
  "i",
);

/** The innermost "(" open at `at`, or -1. */
function openParen(text: string, at: number): number {
  const stack: number[] = [];
  for (let k = 0; k < at; k++) {
    if (text[k] === "(") stack.push(k);
    else if (text[k] === ")") stack.pop();
  }
  return stack.at(-1) ?? -1;
}

/** The items of the select list of the SELECT at `select`, split at top-level commas. */
function selectItems(text: string, select: number): string[] {
  const head = text.slice(select).match(/^SELECT\s+(?:DISTINCT\s+(?:ON\s*\([^)]*\)\s*)?)?/i);
  const start = select + (head?.[0].length ?? 6);
  const items: string[] = [];
  let depth = 0;
  let last = start;
  let k = start;
  for (; k < text.length; k++) {
    const c = text[k];
    if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) break;
      depth--;
    } else if (depth === 0 && c === ",") {
      items.push(text.slice(last, k));
      last = k + 1;
    } else if (depth === 0 && /^\sFROM\b/i.test(text.slice(k, k + 6))) break;
  }
  items.push(text.slice(last, k));
  return items;
}

/** The names (or positions) a chunked read in `text` orders by as text, in order. */
export function textOrderedKeys(text: string): string[] {
  if (!/\bLIMIT\b/i.test(text)) return [];
  const aliases = [...text.matchAll(TEXT_ALIAS)].map((a) => ({
    name: (a[1] ?? "").toLowerCase(),
    at: a.index ?? 0,
  }));
  const found: string[] = [];
  for (const order of text.matchAll(
    /\bORDER\s+BY\s+(?:"?([a-z_][a-z0-9_]*)"?(?![a-z0-9_."(]|\s+COLLATE)|(\d+)\b)/gi,
  )) {
    const at = order.index ?? 0;
    // An ORDER BY inside a call orders its arguments (an aggregate, a window).
    const paren = openParen(text, at);
    if (paren >= 0 && !/^\(\s*(?:SELECT|WITH)\b/i.test(text.slice(paren))) continue;
    // The SELECT it belongs to: the last one before it at the same depth.
    let select = -1;
    for (const s of text.slice(0, at).matchAll(/\bSELECT\b/gi)) {
      const p = s.index ?? 0;
      if (openParen(text, p) === paren) select = p;
    }
    if (select < 0) continue;
    if (!/\bLIMIT\b/i.test(text.slice(at))) continue;
    const name = order[1]?.toLowerCase();
    if (name !== undefined) {
      if (aliases.some((a) => a.name === name && a.at > select && a.at < at)) found.push(name);
    } else {
      const item = selectItems(text, select)[Number(order[2]) - 1];
      if (item !== undefined && TEXT_CAST_ITEM.test(item)) found.push(order[2] as string);
    }
  }
  return found;
}

/** The places in `source` that order a chunked read by a text cast, with their lines. */
export function textOrderedChunks(source: string): { line: number; name: string }[] {
  return sqlTemplates(source).flatMap((t) =>
    textOrderedKeys(t.text).map((name) => ({ line: t.line, name })),
  );
}

describe("chunked reads order by the column (#1995)", () => {
  const flagged = (sql: string) => textOrderedKeys(sql);

  it("finds the shape, and leaves a qualified or collated order alone", () => {
    expect(flagged("SELECT id::text AS id FROM t WHERE id > $1 ORDER BY id LIMIT $2")).toEqual([
      "id",
    ]);
    expect(
      flagged("SELECT t.id::text AS id FROM t WHERE t.id > $1 ORDER BY t.id LIMIT $2"),
    ).toEqual([]);
    expect(
      flagged(
        'SELECT word, page_id::text AS page_id FROM c ORDER BY word COLLATE "C", page_id LIMIT 5',
      ),
    ).toEqual([]);
    // No LIMIT: one read of the whole set, sorted once.
    expect(flagged("SELECT id::text AS id FROM t ORDER BY id")).toEqual([]);
  });

  it("finds another alias, a CAST, a position and a LIMIT from a variable", () => {
    expect(flagged("SELECT id::text AS key FROM t WHERE id > $1 ORDER BY key LIMIT $x")).toEqual([
      "key",
    ]);
    expect(
      flagged("SELECT CAST(id AS text) AS id, n FROM t WHERE id > $1 ORDER BY id LIMIT 100"),
    ).toEqual(["id"]);
    expect(flagged("SELECT p.id::text, p.slug FROM pages p ORDER BY 1 LIMIT 50")).toEqual(["1"]);
    expect(flagged("SELECT p.slug, p.id::text FROM pages p ORDER BY 1 LIMIT 50")).toEqual([]);
  });

  it("leaves an aggregate's and a window's ORDER BY alone, and reads a subquery's own", () => {
    expect(
      flagged(
        "SELECT id::text AS id, row_number() OVER (ORDER BY id) AS n, array_agg(x ORDER BY id) FROM t GROUP BY id LIMIT 5",
      ),
    ).toEqual([]);
    expect(
      flagged("SELECT * FROM (SELECT id::text AS id FROM t WHERE id > $1 ORDER BY id LIMIT 10) s"),
    ).toEqual(["id"]);
  });

  it("reads a statement whole, with the fragments nested in its holes", () => {
    // Holes are written `#{…}` and become `${…}` below, so these stay plain strings.
    const source = [
      "const rows = await tx.execute(sql`",
      "  SELECT row_id::text AS row_id FROM items",
      "  WHERE import_id = #{id}::uuid",
      "    #{after ? sql`AND row_id > #{after}::uuid` : sql``}",
      "  ORDER BY row_id LIMIT #{PAGE}",
      "`);",
      "// a comment with a ` backtick and an apostrophe's quote",
      "const other = sql`SELECT 1`;",
    ]
      .join("\n")
      .replaceAll("#{", "$" + "{");
    expect(textOrderedChunks(source)).toEqual([{ line: 1, name: "row_id" }]);
    expect(sqlTemplates(source).map((t) => t.line)).toEqual([1, 8]);
  });

  it("holds for the workspace's source", () => {
    const files = Bun.spawnSync(["git", "ls-files", "packages", "apps"], { cwd: ROOT })
      .stdout.toString()
      .split("\n")
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.includes("__tests__"));
    const found: string[] = [];
    for (const f of files) {
      for (const hit of textOrderedChunks(readFileSync(resolve(ROOT, f), "utf8"))) {
        found.push(`${f}:${hit.line} orders by the text cast "${hit.name}"`);
      }
    }
    expect(found).toEqual([]);
  });
});
