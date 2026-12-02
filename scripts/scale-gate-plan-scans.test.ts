// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — `wholeScans` (scripts/scale-gate/plan-scans.ts) reads an
 * `auto_explain` log: which statement of which flow scans a table whole,
 * under which operation tags, how often, and whether its plan repeats the
 * scan per row.
 */

import { describe, expect, it } from "bun:test";
import { wholeScans } from "./scale-gate/plan-scans.ts";
import { FLOW_MARKER } from "./scale-gate/profile-flows.ts";

const entry = (tag: string, query: string, plan: readonly string[]): string =>
  [
    `@@${tag}@@ LOG:  duration: 0.412 ms  plan:`,
    `\tQuery Text: ${query}`,
    ...plan.map((l) => `\t${l}`),
  ].join("\n");

const marker = (flow: string): string =>
  entry("", `SELECT '${FLOW_MARKER}${flow}' AS flow`, [
    "Result  (cost=0.00..0.01 rows=1 width=32)",
  ]);

const perRow = entry(
  "caelo/pages.list",
  "SELECT p.id,\n\t  (SELECT array_agg(pt.item_id) FROM page_terms pt WHERE pt.page_id = p.id) FROM pages p",
  [
    "Seq Scan on pages p  (cost=0.00..3400.00 rows=362 width=48)",
    "  SubPlan 1",
    "    ->  Aggregate  (cost=9.37..9.38 rows=1 width=32)",
    "          ->  Seq Scan on page_terms pt  (cost=0.00..9.37 rows=1 width=16)",
    "                Filter: (page_id = p.id)",
  ],
);
const once = (tag: string) =>
  entry(tag, "SELECT count(*) FROM page_terms", [
    "Aggregate  (cost=9.80..9.81 rows=1 width=8)",
    "  ->  Seq Scan on page_terms  (cost=0.00..9.37 rows=187 width=0)",
  ]);
const byIndex = entry("caelo/pages.get", "SELECT 1 FROM page_terms WHERE page_id = $1", [
  "Index Only Scan using page_terms_pkey on page_terms  (cost=0.14..8.16 rows=1 width=4)",
]);

describe("wholeScans (#1853)", () => {
  const log = [
    once("caelo/boot"),
    marker("editor page load"),
    perRow,
    perRow,
    byIndex,
    once("caelo/lists.list"),
    once("caelo/pages.list"),
    marker("preview"),
    once("caelo/lists.list"),
    "@@caelo/x@@ LOG:  statement: SELECT 1",
  ].join("\n");

  it("names each statement that scans a table whole, per flow, with its tags and count", () => {
    const scans = wholeScans(log, ["page_terms"]);
    expect(scans.map((s) => [s.flow, s.count, s.tags, s.statement.slice(0, 31)])).toEqual([
      ["(before the first flow)", 1, ["caelo/boot"], "SELECT count(*) FROM page_terms"],
      ["editor page load", 2, ["caelo/pages.list"], "SELECT p.id, (SELECT array_agg("],
      [
        "editor page load",
        2,
        ["caelo/lists.list", "caelo/pages.list"],
        "SELECT count(*) FROM page_terms",
      ],
      ["preview", 1, ["caelo/lists.list"], "SELECT count(*) FROM page_terms"],
    ]);
  });

  it("says when the plan repeats the scan per row, and shows the scan's filter", () => {
    const [, subplan, plain] = wholeScans(log, ["page_terms"]);
    expect(subplan?.repeatedBy).toContain("SubPlan");
    expect(subplan?.scan).toContain("Filter: (page_id = p.id)");
    expect(plain?.repeatedBy).toBeUndefined();
  });

  it("finds a parallel sequential scan too", () => {
    const parallel = entry("caelo/content_instances.list", "SELECT * FROM content_instances", [
      "Gather  (cost=1000.00..52000.00 rows=168516 width=64)",
      "  Workers Planned: 2",
      "  ->  Parallel Seq Scan on content_instances  (cost=0.00..34000.00 rows=70215 width=64)",
    ]);
    const scans = wholeScans([marker("agent reads"), parallel].join("\n"), ["content_instances"]);
    expect(scans.map((s) => [s.flow, s.table, s.count, s.scan])).toEqual([
      [
        "agent reads",
        "content_instances",
        1,
        "->  Parallel Seq Scan on content_instances  (cost=0.00..34000.00 rows=70215 width=64)",
      ],
    ]);
  });

  it("looks only at the tables asked for, and never at an index scan", () => {
    expect(wholeScans(log, ["pages"]).map((s) => [s.flow, s.table, s.count])).toEqual([
      ["editor page load", "pages", 2],
    ]);
    expect(wholeScans(log, ["modules"])).toEqual([]);
  });
});
