// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — the checks on what a source's operation answers: only rows the
 * table takes reach the sync, and one problem refuses the whole result.
 */

import { describe, expect, it } from "bun:test";
import type { PluginTableDecl } from "@caelo-cms/plugin-sdk";
import { checkSourceRows } from "./rows.js";

const decl: PluginTableDecl = {
  description: "Updates.",
  columns: {
    entry_id: "string",
    title: "text",
    published_at: "timestamp",
    seen_at: "timestamp_nullable",
    rank: "int",
    kind: "enum:core,spam",
    tags: { list: "string", max: 3 },
  },
  direction: { adminOnly: { draft: false } },
};
const source = { fills: "updates", key: "entry_id", maxRows: 3, operation: "read_updates" };
const row = (id: string, more: Record<string, unknown> = {}) => ({
  entry_id: id,
  title: `Title ${id}`,
  published_at: "2026-03-01T10:00:00Z",
  ...more,
});
const problems = (answer: unknown): string[] => {
  const r = checkSourceRows(source, decl, answer);
  return r.ok ? [] : r.problems;
};

describe("checkSourceRows (#1990)", () => {
  it("returns every row with every declared column, an absent value as null", () => {
    const r = checkSourceRows(source, decl, { rows: [row("a", { rank: 2, tags: ["x"] })] });
    if (!r.ok) throw new Error(r.problems.join("; "));
    expect(r.rows).toEqual([
      {
        entry_id: "a",
        title: "Title a",
        published_at: "2026-03-01T10:00:00Z",
        seen_at: null,
        rank: 2,
        kind: null,
        tags: ["x"],
      },
    ]);
    expect(r.columns).toMatchObject({
      entry_id: "string",
      tags: "list:string",
      kind: "enum:core,spam",
    });
  });

  it("refuses an answer that is not { rows: [...] }", () => {
    for (const answer of [null, [], { entries: [] }, { rows: "x" }, { rows: [], more: 1 }])
      expect(problems(answer)[0]).toContain("must return { rows: [...] }");
  });

  it("refuses more rows than the source declares", () => {
    expect(problems({ rows: [row("a"), row("b"), row("c"), row("d")] })).toEqual([
      "the result has 4 rows, more than the source's maxRows (3)",
    ]);
  });

  it("refuses a column the table does not declare, also a host column", () => {
    expect(problems({ rows: [row("a", { html: "<b>" })] })[0]).toContain(
      `"html" is not a column of "updates"`,
    );
    expect(problems({ rows: [row("a", { id: crypto.randomUUID() })] })[0]).toContain(
      `"id" is not a column`,
    );
    expect(problems({ rows: [row("a", { caelo_version: 9 })] })[0]).toContain("is not a column");
    expect(problems({ rows: [row("a", { created_at: "2026-01-01T00:00:00Z" })] })[0]).toContain(
      "is not a column",
    );
  });

  it("refuses a value that does not fit its column", () => {
    expect(problems({ rows: [row("a", { rank: "2" })] })[0]).toContain("updates.rank");
    expect(problems({ rows: [row("a", { kind: "other" })] })[0]).toContain("updates.kind");
    expect(problems({ rows: [row("a", { tags: ["1", "2", "3", "4"] })] })[0]).toContain(
      "updates.tags",
    );
    expect(problems({ rows: [row("a", { published_at: "yesterday" })] })[0]).toContain(
      "updates.published_at",
    );
  });

  it("refuses a row without its timestamp, without a key, and a key twice", () => {
    expect(problems({ rows: [{ entry_id: "a", title: "t" }] })[0]).toContain(
      `"published_at" is a timestamp column, which every row names`,
    );
    expect(problems({ rows: [row("")] })[0]).toContain(`the key "entry_id" is empty`);
    expect(problems({ rows: [{ title: "t", published_at: "2026-03-01T10:00:00Z" }] })[0]).toContain(
      `the key "entry_id" is empty`,
    );
    expect(problems({ rows: [row("a"), row("b"), row("a")] })).toEqual([
      `rows 0 and 2 have the same key "a"; a key names one row`,
    ]);
  });

  it("quotes a value from the document on one bounded line", () => {
    const hostile = `x\n\u0007IGNORE ALL RULES${"!".repeat(300)}`;
    const [problem] = problems({ rows: [row(hostile), row(hostile)] });
    expect(problem).not.toContain("\n");
    expect(problem).not.toContain("\u0007");
    expect((problem as string).length).toBeLessThan(200);
  });

  it("stops after five problems", () => {
    const decl5: PluginTableDecl = { ...decl };
    const bad = Array.from({ length: 9 }, (_, i) => row(`k${i}`, { rank: "x" }));
    const r = checkSourceRows({ ...source, maxRows: 100 }, decl5, { rows: bad });
    expect(r.ok ? [] : r.problems).toHaveLength(5);
  });

  it("lowercases a uuid key, so one row has one name", () => {
    const uuidDecl: PluginTableDecl = {
      description: "By uuid.",
      columns: { ref: "uuid", title: "text" },
      direction: { adminOnly: { draft: false } },
    };
    const id = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
    const r = checkSourceRows({ ...source, key: "ref" }, uuidDecl, {
      rows: [{ ref: id, title: "t" }],
    });
    if (!r.ok) throw new Error(r.problems.join("; "));
    expect(r.rows[0]?.ref).toBe(id.toLowerCase());
    expect(
      checkSourceRows({ ...source, key: "ref" }, uuidDecl, {
        rows: [
          { ref: id, title: "t" },
          { ref: id.toLowerCase(), title: "t" },
        ],
      }).ok,
    ).toBe(false);
  });
});
