// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — which statements read a table whole, and in which flow.
 *
 * Reads a Postgres log written with `auto_explain` logging every plan
 * (`auto_explain.log_min_duration = 0`, `log_nested_statements = on`,
 * text format, `log_line_prefix = '@@%a@@ '` so each entry carries the
 * operation's tag) while `profile-flows.ts` ran, and lists every statement
 * whose plan scans one of `--tables` sequentially: per flow, how often it
 * ran, under which operation tags, and its scan line.
 *
 *   bun scripts/scale-gate/plan-scans.ts --log postgres.log \
 *     --tables content_instance_snapshots,plugin_row_snapshots,content_instances
 *
 * `pg_stat_user_tables` counts such scans but cannot say who made them;
 * `pg_stat_statements` knows statements but not their plans. The planner
 * of another install may choose differently for the same statement: take
 * the statement texts printed here to it and ask for `EXPLAIN` there.
 */

import { FLOW_MARKER } from "./profile-flows.ts";

/** One statement that scanned a table whole, within one flow. */
export interface WholeScan {
  readonly flow: string;
  readonly table: string;
  /** The statement's text, whitespace collapsed. */
  readonly statement: string;
  readonly count: number;
  /** The operation tags (`application_name`) it ran under. */
  readonly tags: readonly string[];
  /** The scan node's line of the first plan seen, with its filter if any. */
  readonly scan: string;
  /**
   * The node the scan sits under, when that node runs it again per row (a
   * nested loop's inner side, a subplan): then one statement is many
   * scans, and `pg_stat_user_tables.seq_scan` counts each.
   */
  readonly repeatedBy?: string;
}

const ENTRY = /^@@(.*?)@@ LOG: {2}duration: [0-9.]+ ms {2}plan:/;

/**
 * Parse the log text. An entry is its `LOG: duration … plan:` line and the
 * tab-indented lines after it: the query text first, then the plan.
 */
export function wholeScans(log: string, tables: readonly string[]): WholeScan[] {
  const found = new Map<string, { scan: WholeScan; tags: Set<string>; count: number }>();
  const scanOf = new RegExp(
    `Seq Scan on (${tables.map((t) => t.replace(/\W/g, "")).join("|")})\\b`,
  );
  let flow = "(before the first flow)";
  const lines = log.split("\n");
  let i = 0;
  while (i < lines.length) {
    const head = ENTRY.exec(lines[i] ?? "");
    if (!head) {
      i += 1;
      continue;
    }
    const tag = head[1] ?? "";
    const body: string[] = [];
    i += 1;
    while (i < lines.length && (lines[i] ?? "").startsWith("\t")) {
      body.push((lines[i] ?? "").slice(1));
      i += 1;
    }
    // The plan starts at the first line that is not part of the query text:
    // the query text follows "Query Text: " and may span lines, the plan's
    // root node is the first line with a cost.
    const planAt = body.findIndex((l, n) => n > 0 && /\(cost=[0-9.]+\.\.[0-9.]+ rows=/.test(l));
    const query = body
      .slice(0, planAt < 0 ? body.length : planAt)
      .join(" ")
      .replace(/^Query Text: /, "")
      .replace(/\s+/g, " ")
      .trim();
    const marker = query.indexOf(FLOW_MARKER);
    if (marker >= 0) {
      flow = query.slice(marker + FLOW_MARKER.length).replace(/' AS flow.*$/, "");
      continue;
    }
    if (planAt < 0) continue;
    const plan = body.slice(planAt);
    for (let n = 0; n < plan.length; n += 1) {
      const m = scanOf.exec(plan[n] ?? "");
      if (!m) continue;
      const table = m[1] ?? "";
      const filter = (plan[n + 1] ?? "").trim();
      const repeatedBy = rescannedUnder(plan, n);
      const key = `${flow}\n${table}\n${query}`;
      const entry = found.get(key);
      if (entry) {
        entry.count += 1;
        entry.tags.add(tag);
      } else {
        found.set(key, {
          count: 1,
          tags: new Set([tag]),
          scan: {
            flow,
            table,
            statement: query,
            count: 0,
            tags: [],
            scan: `${(plan[n] ?? "").trim()}${filter.startsWith("Filter:") ? ` ${filter}` : ""}`,
            ...(repeatedBy ? { repeatedBy } : {}),
          },
        });
      }
    }
  }
  return [...found.values()]
    .map((e) => ({ ...e.scan, count: e.count, tags: [...e.tags].sort() }))
    .sort((a, b) => a.flow.localeCompare(b.flow) || b.count - a.count);
}

/** Indentation of a plan line (its node's depth). */
function depth(line: string): number {
  return line.length - line.trimStart().length;
}

/**
 * The ancestor that runs the node at `at` once per row: a SubPlan it sits
 * in, or a nested loop whose inner (second) child it is or sits under.
 */
function rescannedUnder(plan: readonly string[], at: number): string | undefined {
  let child = at;
  for (let n = at - 1; n >= 0; n -= 1) {
    const line = plan[n] ?? "";
    if (depth(line) >= depth(plan[child] ?? "")) continue;
    if (/SubPlan \d+/.test(line)) return line.trim();
    if (/Nested Loop/.test(line)) {
      // The inner side is the loop's second child: another child line at
      // the child's depth lies between the loop and it.
      const d = depth(plan[child] ?? "");
      const earlierSibling = plan
        .slice(n + 1, child)
        .some((l) => depth(l) === d && l.trimStart().startsWith("->"));
      if (earlierSibling) return line.trim().replace(/\s+\(cost.*$/, "");
    }
    child = n;
  }
  return undefined;
}

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.main) {
  const logPath = arg("--log");
  const tables = (arg("--tables") ?? "").split(",").filter(Boolean);
  if (!logPath || tables.length === 0) throw new Error("--log <postgres log> --tables a,b,c");
  const scans = wholeScans(await Bun.file(logPath).text(), tables);
  let flow = "";
  for (const s of scans) {
    if (s.flow !== flow) {
      flow = s.flow;
      console.log(`\n## ${flow}`);
    }
    console.log(
      `x${s.count} ${s.table} [${s.tags.join(", ")}]${s.repeatedBy ? ` — once per row of: ${s.repeatedBy}` : ""}\n    ${s.scan.slice(0, 220)}\n    ${s.statement.slice(0, 600)}`,
    );
  }
  const out = arg("--out");
  if (out) await Bun.write(out, JSON.stringify(scans, null, 2));
  console.log(`\n${scans.length} statement(s) scan ${tables.join(", ")} whole`);
  process.exit(0);
}
