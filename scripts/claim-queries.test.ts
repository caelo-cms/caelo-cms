// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1830 — a query that takes up to n rows with a row lock picks them
 * once (docs/dev/claim-queries.md).
 *
 * `WHERE id IN (SELECT id … LIMIT n FOR UPDATE SKIP LOCKED)` can take every
 * waiting row: Postgres may run the subquery once per outer row, and each
 * run skips the rows the statement already changed. The same holds for the
 * subquery in `FROM`, `USING`, `= ANY (…)` or `EXISTS (…)`. Whether it
 * happens depends on the plan, so no test of one statement finds every
 * case; this scan refuses the shape.
 *
 * A subquery with both a `LIMIT` and a row lock (`FOR UPDATE`, `FOR NO KEY
 * UPDATE`, `FOR SHARE`, `FOR KEY SHARE`; the lock may sit in a subquery of
 * its own inside the limited one) passes in two places only:
 * - `name AS MATERIALIZED (…)`: a CTE, computed once;
 * - after a comparison operator (`id = (…)`): a scalar subquery, run once.
 * A statement that is itself the limited, locking `SELECT` is not a
 * subquery and passes.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SCANNED_DIRS = ["packages", "apps", "scripts"];
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "coverage", "__tests__"]);

const ROW_LOCK = /\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)\b/g;

/**
 * `text` without comments, line breaks kept so that line numbers hold. A
 * comment may name the refused shape; only statements count.
 */
function withoutComments(text: string): string {
  const blank = (comment: string) => comment.replace(/[^\n]/g, " ");
  return text
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(
      /(^|\s)(\/\/|--\s)[^\n]*/g,
      (all, lead: string) => lead + blank(all.slice(lead.length)),
    );
}

/** Index of the `{` that opens the block closed at `close`, or -1. */
function blockStart(text: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (text[i] === "}") depth++;
    else if (text[i] === "{" && --depth === 0) return i;
  }
  return -1;
}

/** Index of the `}` that closes the block opened at `open`, or the text's end. */
function blockEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i;
  }
  return text.length;
}

/**
 * Index of the `(` that encloses position `from`, or -1 when `from` is at
 * the top level of its statement (the template literal or the SQL statement
 * ends first). `${…}` parts of a template are skipped.
 */
function enclosingOpen(text: string, from: number): number {
  let depth = 0;
  for (let i = from - 1; i >= 0; i--) {
    const c = text[i];
    if (c === "}") {
      const open = blockStart(text, i);
      if (open < 0) return -1;
      i = open;
    } else if (c === ")") depth++;
    else if (c === "(") {
      if (depth === 0) return i;
      depth--;
    } else if ((c === "`" || c === ";") && depth === 0) return -1;
  }
  return -1;
}

/** The text of the parentheses opened at `open`, without what nested parentheses and `${…}` hold. */
function ownLevel(text: string, open: number): string {
  let depth = 0;
  let own = "";
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "$" && text[i + 1] === "{") {
      i = blockEnd(text, i + 1);
      own += " ";
    } else if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) break;
      depth--;
    } else if (c === "`" && depth === 0) break;
    else if (depth === 0) own += c;
  }
  return own;
}

/** A limited, row-locking subquery in a place where Postgres may run it more than once. */
interface ClaimQueryFinding {
  /** 1-based line of the row lock. */
  readonly line: number;
  /** The three words before the subquery, e.g. `WHERE id IN`. */
  readonly before: string;
}

/**
 * The limited, row-locking subqueries of `source` (TypeScript or SQL) that
 * are neither a `MATERIALIZED` CTE nor a scalar subquery.
 */
function findRescannableClaims(source: string): ClaimQueryFinding[] {
  const text = withoutComments(source);
  const findings: ClaimQueryFinding[] = [];
  for (const lock of text.matchAll(ROW_LOCK)) {
    let at = lock.index;
    for (;;) {
      const open = enclosingOpen(text, at);
      if (open < 0) break;
      const before = text.slice(0, open).trimEnd();
      // Computed once: nothing outside can run the pick again.
      if (/\bAS\s+MATERIALIZED$/.test(before) || /[=<>]$/.test(before)) break;
      const own = ownLevel(text, open);
      if (/^\s*(?:SELECT|WITH)\b/.test(own) && /\bLIMIT\b/.test(own)) {
        findings.push({
          line: text.slice(0, lock.index).split("\n").length,
          before: before.split(/\s+/).slice(-3).join(" "),
        });
        break;
      }
      at = open;
    }
  }
  return findings;
}

function isScanned(path: string): boolean {
  if (!/\.(ts|svelte|sql)$/.test(path) || path.endsWith(".d.ts")) return false;
  return !/\.(test|bench|browser)\.ts$/.test(path);
}

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name) || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (isScanned(path)) out.push(path);
  }
  return out;
}

const lines = (source: string) => findRescannableClaims(source).map((f) => f.line);

describe("findRescannableClaims", () => {
  it("refuses a limited, locking subquery in IN, = ANY, EXISTS, FROM and USING", () => {
    for (const where of [
      "UPDATE t SET a = 1 WHERE id IN (",
      "UPDATE t SET a = 1 WHERE id = ANY (",
      "UPDATE t SET a = 1 WHERE EXISTS (",
      "UPDATE t SET a = 1 FROM (",
      "DELETE FROM t USING (",
    ]) {
      expect(
        lines(`${where}SELECT id FROM t ORDER BY id LIMIT 5 FOR UPDATE SKIP LOCKED) s`),
      ).toEqual([1]);
    }
  });

  it("refuses every kind of row lock, before or after the LIMIT", () => {
    for (const tail of [
      "LIMIT 5 FOR UPDATE",
      "LIMIT 5 FOR NO KEY UPDATE SKIP LOCKED",
      "LIMIT 5 FOR SHARE",
      "LIMIT 5 FOR KEY SHARE NOWAIT",
      "FOR UPDATE SKIP LOCKED LIMIT 5",
    ]) {
      expect(lines(`DELETE FROM t WHERE id IN (SELECT id FROM t ${tail})`)).toEqual([1]);
    }
  });

  it("refuses a CTE that does not say MATERIALIZED", () => {
    const cte = "SELECT id FROM t LIMIT 5 FOR UPDATE SKIP LOCKED";
    expect(lines(`WITH picked AS (${cte}) UPDATE t SET a = 1 FROM picked`)).toEqual([1]);
    expect(lines(`WITH picked AS MATERIALIZED (${cte}) UPDATE t SET a = 1 FROM picked`)).toEqual(
      [],
    );
  });

  it("refuses a lock in a subquery of its own inside the limited one", () => {
    const sqlText = `UPDATE t SET a = 1 WHERE id IN (
      SELECT s.id FROM (SELECT id FROM t FOR UPDATE SKIP LOCKED) s
      LIMIT 5)`;
    expect(lines(sqlText)).toEqual([2]);
  });

  it("reads through the placeholders of a template literal", () => {
    const ts = [
      "await tx.execute(sql`",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
      "  UPDATE t SET until = now() + make_interval(mins => ${LEASE})",
      "  WHERE id IN (",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
      "    SELECT id FROM t WHERE ${cond ? sql`a = ${a}` : sql`true`}",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
      "    ORDER BY id LIMIT ${input.limit} FOR UPDATE SKIP LOCKED",
      "  )`);",
    ].join("\n");
    expect(findRescannableClaims(ts)).toEqual([{ line: 5, before: "WHERE id IN" }]);
  });

  it("passes a scalar subquery, the statement itself, and a subquery without limit or lock", () => {
    for (const ok of [
      "UPDATE t SET a = 1 WHERE id = (SELECT id FROM t ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)",
      "UPDATE t SET a = 1 WHERE (k, id) = (SELECT k, id FROM t LIMIT 1 FOR UPDATE SKIP LOCKED)",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: TypeScript source under test
      "await tx.execute(sql`SELECT id FROM t ORDER BY id LIMIT ${n} FOR UPDATE OF t SKIP LOCKED`)",
      "SELECT 1;\nSELECT id FROM t WHERE a = (1) LIMIT 5 FOR UPDATE;",
      "UPDATE t SET a = 1 WHERE id IN (SELECT id FROM t WHERE b FOR UPDATE SKIP LOCKED)",
      "DELETE FROM t WHERE id IN (SELECT id FROM t ORDER BY id LIMIT 5)",
    ]) {
      expect(lines(ok)).toEqual([]);
    }
  });

  it("ignores comments that name the shape", () => {
    const ts = [
      "// as an `IN (SELECT … LIMIT n FOR UPDATE …)` the limit does not hold",
      "/* WHERE id IN (SELECT id FROM t LIMIT 5 FOR UPDATE) */",
      "sql`SELECT 1 -- IN (SELECT id FROM t LIMIT 5 FOR UPDATE)`",
    ].join("\n");
    expect(lines(ts)).toEqual([]);
  });
});

describe("claim queries (#1830)", () => {
  it("no limited, row-locking subquery sits where Postgres may run it more than once", () => {
    const found = SCANNED_DIRS.flatMap((dir) => sources(resolve(REPO_ROOT, dir))).flatMap((path) =>
      findRescannableClaims(readFileSync(path, "utf8")).map(
        (f) => `${relative(REPO_ROOT, path)}:${f.line} (after "${f.before}")`,
      ),
    );
    if (found.length > 0) {
      throw new Error(
        `A subquery with LIMIT and a row lock can take more rows than its limit here:\n  ${found.join("\n  ")}\nPick the rows in a CTE marked AS MATERIALIZED and join it to the write (docs/dev/claim-queries.md).`,
      );
    }
    expect(found).toEqual([]);
  });
});
