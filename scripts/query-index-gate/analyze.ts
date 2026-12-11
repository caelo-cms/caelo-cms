// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1293 — the query index gate's analyzer (docs/dev/query-index-gate.md).
 *
 * Input: the stream-filtered auto_explain log of an integration run
 * (`seqscan-filter.ts`): one entry per distinct plan that contains a Seq
 * Scan and ran inside a Database Adapter transaction, headed by its
 * `caelo/<holder>` tag. The run uses `enable_seqscan=off`, so the planner
 * takes any index that can serve a predicate, even on a three-row test
 * table: a Seq Scan that still filters means no index serves that filter.
 *
 * Every filtered Seq Scan becomes a {@link ScanFinding} keyed by (operation,
 * relation, normalised filter). Filter terms that only read session
 * settings (`current_setting(...)`: the RLS policies and the branch
 * identity) are dropped — they are on every scan of a policy table and say
 * nothing about the operation's own predicate. A scan with nothing left is
 * an unfiltered read and is not gated.
 *
 * Postgres's own referential-integrity statements (a parent delete checking
 * or cascading into a child: `SELECT 1 FROM ONLY … FOR KEY SHARE`,
 * `UPDATE ONLY … SET … = NULL`, `DELETE FROM ONLY …`) are classified `fk`:
 * a foreign key without a usable index. Core tables leave those to the
 * schema lint (`scripts/fk-index-lint.integration.test.ts`, which sees every
 * FK whether a test deletes its parent or not); plugin tables are created at
 * activation, outside the migrated schema the lint reads, so the gate keeps
 * theirs.
 *
 * Each finding must match an {@link ALLOWED} entry (a reasoned exemption);
 * an entry that matched nothing in the run is stale and fails the gate too,
 * so the list only ever describes the code as it is.
 */

import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ALLOWED, type GateRule } from "./allowlist.js";
import { CHILD_NODE, TRUNCATED_MARK } from "./seqscan-filter.js";

/** One plan of the filtered log. */
export interface PlanEntry {
  /** The adapter holder the plan ran under (operation name or holder label). */
  readonly holder: string;
  /** First line of the statement text, for samples and RI classification. */
  readonly query: string;
  /** The plan lines (Query Text excluded). */
  readonly lines: readonly string[];
}

/** One Seq Scan of an entry, with the op's own filter. */
export interface ScanFinding {
  readonly op: string;
  /** Schema-qualified relation (`public.pages`, `plugin_forms.forms`). */
  readonly relation: string;
  /** Normalised filter: constants and parameters as `?`, RLS terms dropped. */
  readonly filter: string;
  readonly kind: "filter" | "fk";
  /**
   * `index`: a whole index walked for its order, the filter checked per row
   * (advisory). `bitmap`: a Bitmap Heap Scan over a Bitmap Index Scan with
   * no Index Cond (a partial index read whole, #1853): a whole read like a
   * Seq Scan, gated.
   */
  readonly scan: "seq" | "index" | "bitmap";
  readonly sample: string;
}

const TAG = /^@@caelo\/(.*?)(?:#[0-9a-f]{8})?@@ /;

/** Split the filtered log into its plan entries. */
export function parsePlanLog(text: string): PlanEntry[] {
  const out: PlanEntry[] = [];
  for (const chunk of text.split("\n@@END")) {
    const lines = chunk.replace(/^\n+/, "").split("\n");
    const head = lines[0] ?? "";
    const tag = head.match(TAG);
    if (!tag) continue;
    const qIndex = lines.findIndex((l) => /^\s*Query Text:/.test(l));
    let query = qIndex >= 0 ? (lines[qIndex] ?? "").replace(/^\s*Query Text:/, "").trim() : "";
    // A statement that starts with a newline puts its first line below.
    if (query === "" && qIndex >= 0) {
      query = lines.slice(qIndex + 1).find((l) => l.trim() !== "") ?? "";
      query = query.trim();
    }
    out.push({ holder: tag[1] ?? "", query, lines: lines.slice(1) });
  }
  return out;
}

const RI_STATEMENT =
  /^(SELECT 1 FROM ONLY|UPDATE ONLY|DELETE FROM ONLY) "[^"]+"\."[^"]+" .*OPERATOR\(pg_catalog\.=\)/;

/** Whether `query` is one of Postgres's referential-integrity trigger statements. */
export function isRiStatement(query: string): boolean {
  return RI_STATEMENT.test(query);
}

/**
 * A scan node that may read its whole relation: a Seq Scan; an Index (Only)
 * Scan used only for its order (no Index Cond: checked by the caller); a
 * Bitmap Heap Scan whose Bitmap Index Scan has no Index Cond and whose
 * Recheck Cond is only live-row terms (#1853: a partial index on
 * `deleted_at IS NULL` read whole, the filter only on the heap scan; a
 * selective partial predicate is an index serving the filter).
 * Groups: 1 `Seq`, 2 `Bitmap`, 3 the index, 4 the relation, 5 its alias.
 */
const FULL_SCAN =
  /(?:(Seq) Scan on|(Bitmap) Heap Scan on|Index (?:Only )?Scan (?:Backward )?using (\S+) on) (\S+)(?: (?!\()(\S+))?/;
const BITMAP_INDEX_SCAN = /Bitmap Index Scan on (\S+)/;

/** What the gate reads from the catalogs after the run, per schema-qualified relation. */
export interface Catalog {
  /** RLS policy quals (`policies.sql`). */
  readonly policies: ReadonlyMap<string, readonly string[]>;
  /** Leading key column of each index (`indexes.sql`). */
  readonly leadingColumns: ReadonlyMap<string, readonly string[]>;
}

const EMPTY_CATALOG: Catalog = { policies: new Map(), leadingColumns: new Map() };

/**
 * Parse a catalog dump the gate job writes (`policies.sql`,
 * `indexes.sql`): one `schema.table<TAB>value` line per row.
 */
export function parseCatalogTsv(tsv: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of tsv.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const relation = line.slice(0, tab);
    const values = out.get(relation) ?? [];
    values.push(line.slice(tab + 1));
    out.set(relation, values);
  }
  return out;
}

/** Column names a normalised filter reads (identifiers not called as functions). */
function filterColumns(filter: string): string[] {
  return (filter.match(/\b[a-z_][a-z0-9_]*\b(?!\s*\()/gi) ?? []).filter(
    (w) => !KEYWORDS.has(w.toLowerCase()),
  );
}

/** The full scans of `entry` that carry a filter of the op's own. */
function scansOf(entry: PlanEntry, catalog: Catalog): ScanFinding[] {
  const out: ScanFinding[] = [];
  const kind = isRiStatement(entry.query) ? "fk" : "filter";
  // The cut's marker is not part of the plan: a scan node kept in the head
  // finds its Filter on the far side of it.
  const lines = entry.lines.filter((l) => !l.startsWith(TRUNCATED_MARK));
  const truncated = lines.length !== entry.lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const scan = line.match(FULL_SCAN);
    if (!scan) continue;
    const isBitmap = scan[2] === "Bitmap";
    const isIndexWalk = scan[1] !== "Seq" && !isBitmap;
    const relation = scan[4] ?? "";
    const alias = scan[5] ?? relation.split(".").pop() ?? "";
    const indent = line.search(/\S/);
    let raw = "";
    let recheck = "";
    let indexCond = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const next = lines[j] ?? "";
      if (next.search(/\S/) <= indent || CHILD_NODE.test(next)) break;
      const filter = next.match(/^\s*Filter: (.*)$/);
      if (filter) raw = filter[1] ?? "";
      const cond = next.match(/^\s*Recheck Cond: (.*)$/);
      if (cond) recheck = cond[1] ?? "";
      if (/^\s*Index Cond: /.test(next)) indexCond = true;
    }
    let wholeIndex: string | null = null;
    if (isBitmap) {
      // Its Bitmap Index Scans: whole when one of them has no Index Cond.
      for (let k = j; k < lines.length; k++) {
        const child = lines[k] ?? "";
        if (child.search(/\S/) <= indent) break;
        const bitmap = child.match(BITMAP_INDEX_SCAN);
        if (!bitmap) continue;
        const childIndent = child.search(/\S/);
        let childCond = false;
        for (let m = k + 1; m < lines.length; m++) {
          const prop = lines[m] ?? "";
          if (prop.search(/\S/) <= childIndent || CHILD_NODE.test(prop)) break;
          if (/^\s*Index Cond: /.test(prop)) childCond = true;
        }
        if (!childCond) wholeIndex = bitmap[1] ?? "";
      }
      if (wholeIndex === null) continue;
      // The Recheck Cond is the part of the query's filter the partial
      // index's predicate implies. A selective one (a status, an error
      // flag) is served by that index, as by an Index Cond: the read takes
      // only the rows it names. Only one of live-row and branch terms alone
      // (`deleted_at IS NULL`) selects nearly every row: a whole read.
      const recheckOwn = [alias, relation.split(".").pop() ?? ""];
      const recheckTerms = normaliseFilter(
        recheck,
        recheckOwn,
        policyTermsOf(catalog.policies.get(relation) ?? [], recheckOwn),
      );
      if (recheckTerms !== "") continue;
      // The query's own filter: the recheck (the partial predicate the
      // index stood in for) and the heap filter, as one conjunction.
      raw = [recheck, raw]
        .filter((part) => part !== "")
        .flatMap((part) => splitTop(part, " AND "))
        .map((term) => `(${term})`)
        .join(" AND ");
    } else if (indexCond) continue;
    if (relation.startsWith("pg_catalog.")) continue;
    const ownNames = [alias, relation.split(".").pop() ?? ""];
    const filter = normaliseFilter(
      raw,
      ownNames,
      policyTermsOf(catalog.policies.get(relation) ?? [], ownNames),
    );
    // No filter of its own (a list of every row): not an unindexed filter,
    // as for a Seq Scan; the flow budget's whole-read rule measures it.
    if (filter === "") continue;
    // A whole-index walk where another index leads with a filter column is
    // a cost tie on a near-empty test table, not a missing index: with
    // rows, the planner takes the lookup (seq scans have no such tie —
    // `enable_seqscan=off` prices them out).
    const leading = catalog.leadingColumns.get(relation);
    if ((isIndexWalk || isBitmap) && filterColumns(filter).some((c) => (leading ?? []).includes(c)))
      continue;
    // A bitmap read can be the same tie: on a near-empty table the planner
    // may read a partial live-row index whole rather than the index on the
    // filter's column. Without the table's indexes in the catalog dump (a
    // plugin schema the tests dropped before it) that cannot be told from
    // a missing index, so the finding is advisory, like an index walk.
    const tieUnknown = isBitmap && leading === undefined;
    out.push({
      op: entry.holder,
      relation,
      filter,
      kind,
      scan: isIndexWalk || tieUnknown ? "index" : isBitmap ? "bitmap" : "seq",
      sample: entry.query.slice(0, 200),
    });
  }
  // The stream filter kept this entry for a full scan; if its cut took
  // every scan node, fail closed instead of dropping the entry silently.
  if (truncated && !lines.some((l) => FULL_SCAN.test(l))) {
    out.push({
      op: entry.holder,
      relation: "(truncated plan)",
      filter: `raise TAIL in seqscan-filter.ts: the full scan this plan was kept for lies in the cut`,
      kind: "filter",
      scan: "seq",
      sample: entry.query.slice(0, 200),
    });
  }
  return out;
}

const KEYWORDS = new Set([
  "and",
  "or",
  "not",
  "is",
  "null",
  "true",
  "false",
  "any",
  "all",
  "array",
  "in",
  "like",
  "ilike",
  "case",
  "when",
  "then",
  "else",
  "end",
  "between",
  "distinct",
  "from",
  "subplan",
  "initplan",
  "hashed",
]);

/**
 * Normalise a plan's Filter text into the gate's grouping key: literals,
 * parameters and numbers become `?`, casts and the scanned relation's own
 * qualifier go, and top-level AND terms are dropped when they reference no
 * column, read a session setting, or are the relation's own RLS policy
 * (`policyTerms`, from {@link policyTermsOf}). Returns "" when nothing of
 * the op's is left.
 */
export function normaliseFilter(
  raw: string,
  ownNames: readonly string[],
  policyTerms: ReadonlySet<string> = new Set(),
): string {
  if (raw.trim() === "") return "";
  // Policy terms are recognised with their literal values (a policy's
  // status = 'approved' must not exempt an op's status = 'rejected'); the
  // values are generalised only for the grouping key afterwards.
  const c = canonical(raw, ownNames);
  const kept = splitTop(c.text, " AND ")
    .map((term) => ({
      exact: restore(term, c.literals),
      key: generalise(restore(term, c.literals)),
    }))
    .filter(
      (t) =>
        // A call, not a literal that happens to spell it: checked on the key.
        !t.key.includes("current_setting(") &&
        referencesColumn(t.key) &&
        !isPolicyTerm(t.exact, policyTerms),
    )
    .map((t) => t.key);
  if (kept.every(isLivenessTerm)) return "";
  // One parenthesised form per term, whether Postgres printed the filter as
  // a single term or as a conjunction.
  return kept.map((t) => `(${unwrap(t)})`).join(" AND ");
}

/**
 * The live-row and branch columns every branch-aware table carries (core
 * `chat_branch_id` / `deleted_at`, plugin host columns `caelo_…`). A filter
 * made only of `<col> IS NULL` or `(<col> IS NULL OR <col> = ?)` on them
 * selects (nearly) every row — "the live state", "live plus this branch" —
 * so no index would serve it: the read is a whole-domain read, whose cost
 * the rows-read gate (#1267) measures, not an unindexed lookup.
 */
const LIVENESS_COLUMN = "(?:caelo_)?(?:chat_branch_id|deleted_at)";
const LIVENESS_TERM = new RegExp(
  `^(?:${LIVENESS_COLUMN} IS NULL|\\(${LIVENESS_COLUMN} IS NULL\\) OR \\(${LIVENESS_COLUMN} = \\?\\))$`,
);

function isLivenessTerm(term: string): boolean {
  return LIVENESS_TERM.test(unwrap(term));
}

/**
 * The normalised terms of a relation's RLS policies (`pg_policies.qual`),
 * so a plan's Filter can be told apart from them: each qual whole and each
 * of its AND terms. Permissive policies reach the plan OR-ed together,
 * which {@link isPolicyTerm} handles.
 */
export function policyTermsOf(quals: readonly string[], ownNames: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const qual of quals) {
    const q = canonical(qual, ownNames);
    out.add(unwrap(restore(q.text, q.literals)));
    for (const term of splitTop(q.text, " AND ")) out.add(unwrap(restore(term, q.literals)));
  }
  return out;
}

function isPolicyTerm(term: string, policyTerms: ReadonlySet<string>): boolean {
  const t = unwrap(term);
  if (policyTerms.has(t)) return true;
  const shielded = canonical(t, []);
  const alternatives = splitTop(shielded.text, " OR ").map((a) => restore(a, shielded.literals));
  return (
    alternatives.length > 1 &&
    alternatives.every(
      (a) => policyTerms.has(unwrap(a)) || generalise(a).includes("current_setting("),
    )
  );
}

const LITERAL = /'(?:[^']|'')*'/g;
const SHIELD = /\uE000(\d+)\uE000/g;

/**
 * A filter or policy qual in canonical form: casts, whitespace and the
 * scanned relation's own qualifier removed, literals kept but shielded (as
 * \uE000<n>\uE000) so splitting at AND / OR and stripping casts never look
 * inside a string.
 */
function canonical(raw: string, ownNames: readonly string[]): { text: string; literals: string[] } {
  const literals: string[] = [];
  let f = raw
    .replace(LITERAL, (m) => {
      literals.push(m);
      return `\uE000${literals.length - 1}\uE000`;
    })
    .replace(/::"?[a-z_][a-z0-9_ ]*"?(\[\])?/gi, "")
    .replace(/\s+/g, " ")
    .replace(/\( /g, "(")
    .replace(/ \)/g, ")");
  for (const name of new Set(ownNames.filter((n) => n !== ""))) {
    f = f.replace(new RegExp(`\\b${escapeRegExp(name)}\\.`, "g"), "");
  }
  return { text: f.trim(), literals };
}

function restore(text: string, literals: readonly string[]): string {
  return text.replace(SHIELD, (_m, i: string) => literals[Number(i)] ?? "");
}

/** The grouping form of a canonical term: literals, parameters and numbers as `?`. */
function generalise(term: string): string {
  return (
    term
      .replace(LITERAL, "?")
      .replace(/\$\d+/g, "?")
      .replace(/\b\d+(\.\d+)?\b/g, "?")
      // An inlined array literal's length is a value, not a different filter.
      .replace(/ARRAY\[\?(?:, \?)*\]/g, "ARRAY[?]")
  );
}

/** An InitPlan / SubPlan output (`(InitPlan 1).col1`), which is no column of the table. */
const PLAN_OUTPUT = /\((?:hashed )?(?:InitPlan|SubPlan) \?\)\.col\d+/g;

function referencesColumn(term: string): boolean {
  // A quoted identifier is a column whatever it spells ("end", "in").
  if (/"[^"]+"(?!\s*\()/.test(term)) return true;
  const idents = term.replace(PLAN_OUTPUT, "").match(/\b[a-z_][a-z0-9_]*\b(?!\s*\()/gi) ?? [];
  return idents.some((w) => !KEYWORDS.has(w.toLowerCase()));
}

/** Strip parentheses that wrap the whole of `t`. */
function unwrap(t: string): string {
  let s = t.trim();
  while (s.startsWith("(") && closingParen(s, 0) === s.length - 1) s = s.slice(1, -1).trim();
  return s;
}

/** Split `f` at top-level occurrences of `sep` (" AND " / " OR "). */
function splitTop(f: string, sep: string): string[] {
  const s = unwrap(f);
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (depth === 0 && s.startsWith(sep, i)) {
      out.push(s.slice(start, i));
      start = i + sep.length;
    }
  }
  out.push(s.slice(start));
  return out.map((t) => t.trim()).filter((t) => t !== "");
}

function closingParen(s: string, open: number): number {
  let depth = 0;
  for (let j = open; j < s.length; j++) {
    if (s[j] === "(") depth++;
    else if (s[j] === ")") {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globRegExp(glob: string): RegExp {
  return new RegExp(`^${glob.split("*").map(escapeRegExp).join(".*")}$`);
}

/**
 * A normalised filter without its live-row and branch terms. The same query
 * prints them or not depending on its plan: a walk of a partial live-row
 * index leaves `deleted_at IS NULL` to the index's predicate, a bitmap read
 * of it names the predicate in its Recheck Cond, which the finding keeps.
 */
function withoutLivenessTerms(filter: string): string {
  return splitTop(filter, " AND ")
    .filter((t) => !isLivenessTerm(t))
    .map((t) => `(${unwrap(t)})`)
    .join(" AND ");
}

/**
 * Whether `rule` covers `finding` (`*` globs in table and op; the filter
 * exact but for its live-row and branch terms, so one entry covers a query
 * in either plan shape).
 */
export function ruleMatches(rule: GateRule, finding: ScanFinding): boolean {
  if (!globRegExp(rule.table).test(finding.relation)) return false;
  if (rule.op !== undefined && !globRegExp(rule.op).test(finding.op)) return false;
  if (
    rule.filter !== undefined &&
    withoutLivenessTerms(rule.filter) !== withoutLivenessTerms(finding.filter)
  )
    return false;
  if (rule.kind !== undefined && rule.kind !== finding.kind) return false;
  return true;
}

/** The gate's verdict over one run. */
export interface GateVerdict {
  /** Distinct findings nothing explains: each one fails the gate. */
  readonly violations: readonly ScanFinding[];
  /** Whole-index walks with a filter: listed for a reviewer, never failing. */
  readonly advisory: readonly ScanFinding[];
  readonly allowed: number;
  /** Core FK findings left to the schema lint. */
  readonly coveredByFkLint: number;
  /** Entries of the lists that matched nothing: each one fails the gate. */
  readonly stale: readonly GateRule[];
}

const PLUGIN_SCHEMA = /^plugin_[a-z0-9_]+\./;

/**
 * Distinct findings of a run, one per (scan, op, relation, filter, kind).
 * The scan type is part of the key: a Seq Scan fails the gate and an index
 * walk does not, so the same filter seen both ways must stay two findings
 * whatever order the log has them in.
 */
export function distinctFindings(
  entries: readonly PlanEntry[],
  catalog: Catalog = EMPTY_CATALOG,
): ScanFinding[] {
  const byKey = new Map<string, ScanFinding>();
  for (const entry of entries) {
    for (const f of scansOf(entry, catalog)) {
      const key = `${f.scan}|${f.kind}|${f.op}|${f.relation}|${f.filter}`;
      if (!byKey.has(key)) byKey.set(key, f);
    }
  }
  return [...byKey.values()].sort(
    (a, b) =>
      a.relation.localeCompare(b.relation) ||
      a.op.localeCompare(b.op) ||
      a.filter.localeCompare(b.filter),
  );
}

/** Judge `findings` against the allowlist. */
export function evaluate(
  findings: readonly ScanFinding[],
  allowed: readonly GateRule[] = ALLOWED,
): GateVerdict {
  const used = new Set<GateRule>();
  const violations: ScanFinding[] = [];
  let allowedCount = 0;
  let coveredByFkLint = 0;
  const advisory: ScanFinding[] = [];
  for (const f of findings) {
    if (f.kind === "fk" && !PLUGIN_SCHEMA.test(f.relation)) {
      coveredByFkLint++;
      continue;
    }
    // An entry explains a whole-index walk as much as a scan: whether the
    // planner walks an index or reads one whole as a bitmap depends on the
    // statistics the shard's earlier files left, so an entry must not go
    // stale when the shard split changes.
    const allow = allowed.find((r) => ruleMatches(r, f));
    if (allow) {
      used.add(allow);
      allowedCount++;
      continue;
    }
    // A whole-index walk is reported, never gated: on a near-empty test
    // table it costs the same as the lookup a join or a cursor would do with
    // rows, so it does not prove a missing index the way a Seq Scan under
    // `enable_seqscan=off` does.
    if (f.scan === "index") {
      advisory.push(f);
      continue;
    }
    violations.push(f);
  }
  const stale = allowed.filter((r) => !used.has(r));
  return {
    violations,
    advisory,
    allowed: allowedCount,
    coveredByFkLint,
    stale,
  };
}

/** The gate's Markdown report (CI step summary + log). */
export function renderReport(verdict: GateVerdict, entries: number): string {
  const out: string[] = ["## Query index gate", ""];
  out.push(
    `${entries} distinct Seq Scan plans from Query API transactions; ${verdict.allowed} findings allowlisted, ${verdict.coveredByFkLint} core FK checks left to the FK index lint.`,
    "",
  );
  if (verdict.violations.length > 0) {
    out.push(`### ${verdict.violations.length} unindexed filter(s)`, "");
    out.push(
      "Each is a query whose filter no index serves (the run uses `enable_seqscan=off`). Add an index (a migration), or — for a singleton table or a deliberate full read — an `ALLOWED` entry with its reason in `scripts/query-index-gate/allowlist.ts`. See docs/dev/query-index-gate.md.",
      "",
    );
    for (const v of verdict.violations) out.push(...findingLines(v));
    out.push("");
  }
  if (verdict.stale.length > 0) {
    out.push(`### ${verdict.stale.length} stale list entr(y/ies)`, "");
    out.push(
      "These entries matched no finding in this run: the index exists now or the query is gone. Delete them from `scripts/query-index-gate/allowlist.ts`.",
      "",
    );
    for (const s of verdict.stale) out.push(`- ${JSON.stringify(s)}`);
    out.push("");
  }
  if (verdict.advisory.length > 0) {
    out.push(
      `<details><summary>${verdict.advisory.length} whole-index walks, or bitmap reads of a table the catalog dump lacks, with a filter (advisory, not gated)</summary>`,
      "",
      "The planner walked a whole index for its order, or read a partial live-row index whole as a bitmap, and filtered each row. On a near-empty test table that can be a cost tie with the lookup it takes on real data, so these do not fail the gate; one on a growing table is worth a look.",
      "",
    );
    for (const a of verdict.advisory) out.push(...findingLines(a));
    out.push("", "</details>", "");
  }
  if (verdict.violations.length === 0 && verdict.stale.length === 0) out.push("Gate passed.");
  return out.join("\n");
}

function findingLines(f: ScanFinding): string[] {
  return [
    `- \`${f.relation}\` · op \`${f.op}\` · ${f.kind === "fk" ? "FK check" : "filter"} \`${f.filter}\``,
    `  - statement: \`${f.sample.replace(/`/g, "'")}\``,
  ];
}

/**
 * The plan entries of a run logged in shards (CI runs the integration tier
 * in several jobs, each with its own database and stream filter): every
 * shard's entries, a plan two shards both logged once. The verdict over
 * them is the one a single run over every file would get: a finding fails
 * whichever shard logged it, and an entry is stale only when no shard
 * matched it.
 */
export function unitePlanLogs(logs: readonly string[]): PlanEntry[] {
  const seen = new Set<string>();
  const out: PlanEntry[] = [];
  for (const log of logs) {
    for (const entry of parsePlanLog(log)) {
      // The whole entry: holder, statement (the RI classification reads it), plan.
      const key = `${entry.holder}\n${entry.query}\n${entry.lines.join("\n")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(entry);
    }
  }
  return out;
}

/** Bytes of server log a stream filter's stats file says it read (`seqscan-filter.ts`). */
export function serverLogBytes(statsText: string): number {
  return Math.max(0, ...[...statsText.matchAll(/^(\d+) bytes/gm)].map((m) => Number(m[1])));
}

/** Less raw log than this means auto_explain did not observe a shard (a shard logs ~1 GB). */
const MIN_SERVER_LOG_BYTES = 50_000_000;

const USAGE =
  "usage: bun scripts/query-index-gate/analyze.ts <filtered-plan-log> --policies <policies.tsv> --indexes <indexes.tsv> --stats <filter-stats.txt> [<log> --policies … --indexes … --stats … per further shard] [--json <out>]";

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      json: { type: "string" },
      policies: { type: "string", multiple: true },
      indexes: { type: "string", multiple: true },
      stats: { type: "string", multiple: true },
    },
    allowPositionals: true,
  });
  // One plan log, one pair of catalog dumps and one stats file per shard.
  const logPaths = positionals;
  const { policies = [], indexes = [], stats = [] } = values;
  if (
    logPaths.length === 0 ||
    [policies, indexes, stats].some((list) => list.length !== logPaths.length)
  ) {
    console.error(USAGE);
    process.exit(2);
  }
  const read = (path: string): Promise<string> => Bun.file(path).text();
  const policyDumps = await Promise.all(policies.map(read));
  const indexDumps = await Promise.all(indexes.map(read));
  for (const [i, policyDump] of policyDumps.entries()) {
    if (parseCatalogTsv(policyDump).size === 0 || parseCatalogTsv(indexDumps[i] ?? "").size === 0) {
      console.error(
        `[query-index-gate] the catalog dumps (${policies[i]}, ${indexes[i]}) are empty: the dump step failed. Every table has an RLS policy and a primary key, so the gate cannot judge plans without them.`,
      );
      process.exit(1);
    }
  }
  // Each shard's dumps hold the plugin schemas its own tests created; the
  // core schema is the same in all of them.
  const catalog: Catalog = {
    policies: parseCatalogTsv(policyDumps.join("\n")),
    leadingColumns: parseCatalogTsv(indexDumps.join("\n")),
  };
  // An empty plan log is a pass once every query is indexed; what must not
  // pass is a shard where nothing was logged at all. The stream filter counts
  // the raw log it read; a shard logs about a gigabyte.
  for (const path of stats) {
    const bytes = serverLogBytes(await read(path));
    if (bytes < MIN_SERVER_LOG_BYTES) {
      console.error(
        `[query-index-gate] the stream filter read only ${bytes} bytes of server log (${path}): auto_explain did not log the run. Failing rather than passing an unobserved run.`,
      );
      process.exit(1);
    }
  }
  const entries = unitePlanLogs(await Promise.all(logPaths.map(read)));
  const findings = distinctFindings(entries, catalog);
  const verdict = evaluate(findings);
  const report = renderReport(verdict, entries.length);
  console.log(report);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${report}\n`);
  if (values.json) {
    await Bun.write(values.json, JSON.stringify({ findings, verdict }, null, 2));
  }
  process.exit(verdict.violations.length > 0 || verdict.stale.length > 0 ? 1 : 0);
}
