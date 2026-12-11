// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 (rule 7 of docs/dev/state-and-changes.md) — a
 * `readScope: "request"` operation costs what the request names, not what
 * the site holds.
 *
 * Each op of the inputs registry (rows-read/inputs.ts) runs once on the
 * small fixture and once on the same fixture grown 10x along every history
 * dimension (rows-read/fixture.ts). Per call, with `pg_stat_statements`
 * reset right before it, the test reads the number of statements, the rows
 * they returned and the buffers they touched (`shared_blks_hit +
 * shared_blks_read`). The op fails when the large run issues a different
 * number of statements, or returns or touches more than 1.5x what the
 * small run did. (`pg_stat_user_tables` is not used: it is flushed
 * asynchronously and misses index-only scans.) A few buffers per statement
 * are allowed on top: a 10x larger index can be one B-tree level deeper,
 * which is the cost of an index lookup growing as log n, not as n.
 *
 * The buffer counts must repeat, or the bar reads the layout of one run:
 * the fixture derives its bulk ids from the row (`stableId`), so a listing
 * names the same rows on the same index leaves and heap pages every time,
 * and the job runs with autovacuum off (#1441). With both, an op's buffers
 * repeat exactly or within a few percent, far from its bar. And they must
 * not depend on the op's place in the inputs list: the measured pool hands
 * its connections out in turn, so each call is warmed up once per
 * connection and measured on one that has run it (`MEASURED_POOL_MAX`).
 *
 * Ops that do not meet it yet are on {@link ALLOWLIST}, each with the
 * issue that fixes it; the test fails when an allowlisted op meets the
 * bar, so the list only shrinks. It is empty once #1268, #1269 and #1270
 * are closed.
 *
 * The closed history (#1852): after the two sizes, the large fixture gets
 * a real install's history (rows-read/history-shape.ts: main-line plugin
 * writes, Stage merges, content-instance edits a Stage has merged, an
 * isolated branch with pending plugin rows) and every op is measured
 * again; then nine more times that shape are added with the site and what
 * is pending unchanged, and every op must stay within a tighter bar
 * (`HISTORY_GROWTH_BAR`, with its arithmetic). Here an
 * op whose purpose is the whole site is measured too
 * (`HISTORY_ONLY_INPUTS`: the Stage's classification): it may grow with
 * the site, never with what earlier Stages merged. On 2026-12-01 a
 * 362-page site with 52,000 snapshot headers stalled a db-f1-micro twice;
 * the two sizes above grow page snapshots only, which is not what a real
 * history is made of.
 *
 * Opt-in (`CAELO_ROWS_READ=1`): it needs a dedicated database with
 * `pg_stat_statements` loaded, the extension created and its reset granted
 * to admin_role, and nothing else running against it — the PR CI job
 * `rows-read` provides exactly that. Every background worker is off: this
 * process starts none.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { clearBranchOverlayCache, forgetIndexLeadColumns } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { clearSiteFontUsageCache } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";
import { clearSiteViewCache } from "../site-view.js";
import {
  ALLOWLIST,
  ALLOWLIST_CEILINGS,
  type AllowlistCeiling,
  CEILING_MARGIN,
  EXACT_COUNTS,
  HISTORY_ALLOWLIST,
  HISTORY_ALLOWLIST_CEILINGS,
} from "./rows-read/allowlist.js";
import {
  type FixtureRefs,
  growFixture,
  growHistory,
  HISTORY_PHASES,
  LARGE,
  SMALL,
} from "./rows-read/fixture.js";
import {
  HISTORY_ONLY_INPUTS,
  inputKey,
  ROWS_READ_INPUTS,
  type RowsReadInput,
} from "./rows-read/inputs.js";

const ENABLED = process.env.CAELO_ROWS_READ === "1";
/** A call shape (`inputKey`) whose statements to print, heaviest first — to find what grows. */
const DETAIL = process.env.CAELO_ROWS_READ_DETAIL ?? "";
const ADMIN_URL = process.env.ADMIN_DATABASE_URL ?? "";
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL ?? "";

interface Cost {
  readonly statements: number;
  readonly rows: number;
  readonly blocks: number;
  /** The call failed (a statement timeout on the large fixture is the usual one). */
  readonly error?: string;
}

/**
 * Connections of the measured pool, and the warm-up calls each measured
 * call gets: one per connection.
 *
 * A connection's first run of a statement costs buffers its later runs do
 * not (the catalog entries it loads, its plan), the same on every site
 * size. The pool hands its connections out in turn, so with one warm-up
 * the measured call ran on another connection than its warm-up, and
 * whether that connection had run the op's statements depended on which
 * ops came before it in the inputs list. Removing one input (#1887) moved
 * `lists.list` onto a connection that had: its first read lost 47 buffers
 * under a custom plan and 146 under a generic one, on both sizes, and its
 * growth, recorded with that constant in the small run, rose from 3.58x
 * to 8.57x with no change to the op.
 */
const MEASURED_POOL_MAX = 3;

/** Buffers one statement may touch on top of 1.5x: one more B-tree level per lookup. */
const BLOCKS_PER_STATEMENT_SLACK = 4;

/**
 * The bar between the two history phases: rows and buffers may grow by
 * this factor (plus the per-statement slack). Lower than the 1.5x of the
 * two sizes, because the phases sit on top of the large fixture's own
 * 200,000 staged page snapshots: the seeded shape grows tenfold (the main
 * line about 10x, plugin row states 7.9x, content-instance states 5.1x),
 * but all snapshot headers together 1.53x, the shared draft's 1.32x and
 * page-layout states 1.23x. An operation that reads one of those whole
 * must still fail, so the bar is below the smallest of them. The rows of
 * the flat operations are the same in both phases; their buffers differ by
 * a few pages per statement (`page_module_content.list_for_page`: 124 →
 * 170), which is what `BLOCKS_PER_STATEMENT_SLACK` is for and why a small
 * read's buffers can pass at more than this factor.
 */
const HISTORY_GROWTH_BAR = 1.15;

/**
 * Rows an answer may gain between the history phases on top of the bar:
 * the second phase's fresh write targets make a list two rows longer
 * (measured: `modules.list` returns 9 rows, then 11). Two rows, and nothing
 * beyond them: an operation that returned one row may not return five.
 */
const HISTORY_ROWS_SLACK = 2;

/**
 * Every op is measured under both plan modes, and each must meet the bar.
 *
 * Bun prepares each statement on its connection; Postgres plans the first
 * five runs for their parameter values and may then keep a generic plan.
 * Which of the two a measurement saw therefore depended on how often the
 * statement had run on that connection before, that is on the list of
 * inputs: adding one input made `content_instances.list` fail the history
 * bar (2,440 → 42,814 buffers under a custom plan) where it passed before
 * (32,792 → 42,815 under a generic one), with the same code.
 *
 * Production sees both. An admin on request-billed CPU scales to zero and
 * starts with new connections, where everything is planned for its values;
 * a warm instance runs its hot statements often enough for generic plans.
 * So both are forced in turn (`plan_cache_mode`, set for the role and
 * picked up by a fresh pool), and a statement that needs a plan for its
 * values says so in code (`executeWithCustomPlan`), which holds under both.
 */
const PLAN_MODES = ["force_custom_plan", "force_generic_plan"] as const;
type PlanMode = (typeof PLAN_MODES)[number];
/** The key of one op's measurement under one plan mode. */
const under = (mode: PlanMode, key: string): string => `${mode}\n${key}`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let stats: SQL;
const small = new Map<string, Cost>();
const large = new Map<string, Cost>();
/** The large fixture with a real install's closed history, and with ten times that. */
const history = new Map<string, Cost>();
const historyTenfold = new Map<string, Cost>();
const HISTORY_INPUTS: readonly RowsReadInput[] = [...ROWS_READ_INPUTS, ...HISTORY_ONLY_INPUTS];

async function measure(
  measured: DatabaseAdapter,
  ctx: ExecutionContext,
  op: string,
  input: unknown,
  key: string,
): Promise<Cost> {
  clearSiteViewCache();
  clearSiteFontUsageCache();
  clearBranchOverlayCache();
  forgetIndexLeadColumns();
  await stats`SELECT pg_stat_statements_reset()`;
  const r = await execute(registry, measured, ctx, op, input);
  const error = r.ok
    ? undefined
    : `${r.error.kind}${"pgDetail" in r.error && r.error.pgDetail ? ` ${JSON.stringify(r.error.pgDetail)}` : ""}`;
  const rows = (await stats`
    SELECT COALESCE(sum(calls), 0)::int AS statements,
           COALESCE(sum(rows), 0)::bigint AS rows,
           COALESCE(sum(shared_blks_hit + shared_blks_read), 0)::bigint AS blocks
      FROM pg_stat_statements
     WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
       -- Statements the op sent; a function's inner statements count into
       -- its caller's buffers, not as statements of their own.
       AND toplevel
       AND query NOT ILIKE '%pg_stat_statements%'
  `) as { statements: number; rows: string; blocks: string }[];
  if (DETAIL === key) {
    const top = await stats`
      SELECT calls, rows, shared_blks_hit + shared_blks_read AS blocks, left(query, 300) AS query
        FROM pg_stat_statements
       WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND toplevel AND query NOT ILIKE '%pg_stat_statements%'
       ORDER BY rows DESC, blocks DESC LIMIT 8`;
    console.log(`${key} statements:`, top);
  }
  const row = rows[0];
  return {
    statements: row?.statements ?? 0,
    rows: Number(row?.rows ?? 0),
    blocks: Number(row?.blocks ?? 0),
    ...(error ? { error } : {}),
  };
}

/**
 * The server process of the connection the last call ran on: the one that
 * went idle last. Nothing else runs against this database, and a backend
 * reports itself idle before it answers the client.
 */
async function lastBackend(): Promise<number> {
  const rows = (await stats`
    SELECT pid FROM pg_stat_activity
     WHERE datname = current_database() AND backend_type = 'client backend'
       AND pid <> pg_backend_pid()
     ORDER BY state_change DESC LIMIT 1`) as { pid: number }[];
  const pid = rows[0]?.pid;
  if (pid === undefined) throw new Error("no other connection on the measured database");
  return pid;
}

async function measureAll(
  refs: FixtureRefs,
  size: string,
  into: Map<string, Cost>,
  inputs: readonly RowsReadInput[] = ROWS_READ_INPUTS,
) {
  const system: ExecutionContext = {
    actorId: "00000000-0000-0000-0000-00000000ffff",
    actorKind: "system",
    requestId: "rows-read",
  };
  if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");
  for (const mode of PLAN_MODES) {
    // The role's default reaches the sessions a new pool opens.
    await stats.unsafe(`ALTER ROLE CURRENT_USER SET plan_cache_mode = '${mode}'`);
    const measured = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: MEASURED_POOL_MAX,
      // #1971 — the warm-ups must stay on the connections they warmed: with
      // the five-minute lifetime a long run would replace them mid-way, and
      // the check below would blame the pool's order for a fresh connection.
      poolMaxLifetimeSeconds: 0,
    });
    // Part of slugs and names the writes set: letters, digits and hyphens only.
    const tag = `${size}-${mode === "force_custom_plan" ? "custom" : "generic"}`;
    try {
      for (const entry of inputs) {
        const ctx = entry.ctx === "chat" ? refs.chat : system;
        const key = inputKey(entry);
        // Warm-up calls first, one per connection of the pool: a chat's
        // first write takes its locks, the process's first call verifies
        // the database roles, and a connection's first run of a statement
        // loads what it needs — one-time costs that are not what grows
        // with the site.
        const warmed = new Set<number>();
        for (let i = 0; i < MEASURED_POOL_MAX; i++) {
          await execute(registry, measured, ctx, entry.op, entry.input(refs, `${tag}-warm${i}`));
          warmed.add(await lastBackend());
        }
        const cost = await measure(measured, ctx, entry.op, entry.input(refs, tag), key);
        const backend = await lastBackend();
        if (!warmed.has(backend)) {
          throw new Error(
            `${key} [${mode}]: measured on a connection none of its warm-ups ran on (backend ${backend}, warmed ${[...warmed].join(", ")}). The pool no longer hands its connections out in turn, or it replaced one (the measured pool has no lifetime, poolMaxLifetimeSeconds: 0): warm up every connection before measuring.`,
          );
        }
        into.set(under(mode, key), cost);
      }
    } finally {
      await measured.close();
      await stats.unsafe("ALTER ROLE CURRENT_USER RESET plan_cache_mode");
    }
  }
}

function costLine(a: Cost, b: Cost): string {
  return `statements ${a.statements}/${b.statements}, rows ${a.rows}/${b.rows}, buffers ${a.blocks}/${b.blocks}`;
}

/** Why `big` is not within the bar of `base`, or null when it is. */
export function exceedsBar(base: Cost, big: Cost, growth = 1.5, rowsSlack = 0): string | null {
  if (base.error) return `fails on the small fixture: ${base.error}`;
  if (big.error) return `fails on the large fixture: ${big.error}`;
  if (big.statements !== base.statements) {
    return `statements ${base.statements} → ${big.statements}`;
  }
  if (big.rows > base.rows * growth + rowsSlack) return `rows ${base.rows} → ${big.rows}`;
  if (big.blocks > base.blocks * growth + BLOCKS_PER_STATEMENT_SLACK * base.statements) {
    return `buffers ${base.blocks} → ${big.blocks}`;
  }
  return null;
}

/**
 * The bar of an {@link EXACT_COUNTS} shape: statements and rows as for any
 * request op; the buffers counting reads may grow.
 */
/**
 * Why an allowlisted entry is past the growth it was recorded with, or
 * null when it is within it (plus the margin).
 */
export function exceedsCeiling(
  base: Cost,
  big: Cost,
  ceiling: AllowlistCeiling | undefined,
): string | null {
  if (!ceiling) return "is on the allowlist without a recorded ceiling";
  if (base.error || big.error) return `fails: ${base.error ?? big.error}`;
  if (big.statements > ceiling.statements[1]) {
    return `statements ${big.statements}, recorded ${ceiling.statements[1]}`;
  }
  const rows = big.rows / Math.max(1, base.rows);
  if (rows > ceiling.rows * CEILING_MARGIN) {
    return `rows grow ${rows.toFixed(2)}x, recorded ${ceiling.rows}x`;
  }
  const buffers = big.blocks / Math.max(1, base.blocks);
  if (buffers > ceiling.buffers * CEILING_MARGIN) {
    return `buffers grow ${buffers.toFixed(2)}x, recorded ${ceiling.buffers}x`;
  }
  return null;
}

export function exceedsCountBar(base: Cost, big: Cost, growth = 1.5, rowsSlack = 0): string | null {
  const why = exceedsBar(base, big, growth, rowsSlack);
  return why?.startsWith("buffers ") ? null : why;
}

describe.skipIf(!ENABLED)("#1267 — request-scoped ops do not read more on a larger site", () => {
  beforeAll(async () => {
    if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");
    adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
    registry = new OperationRegistry();
    registerAdminOps(registry);
    stats = new SQL(ADMIN_URL, { max: 1 });
    const deps = { adapter, registry, adminUrl: ADMIN_URL };
    const refsSmall = await growFixture(deps, SMALL);
    await measureAll(refsSmall, "small", small);
    const refsLarge = await growFixture(deps, LARGE);
    await measureAll(refsLarge, "large", large);
    const refsHistory = await growHistory(deps, HISTORY_PHASES[0]);
    await measureAll(refsHistory, "history", history, HISTORY_INPUTS);
    const refsTenfold = await growHistory(deps, HISTORY_PHASES[1]);
    await measureAll(refsTenfold, "history-tenfold", historyTenfold, HISTORY_INPUTS);
  }, 1_500_000);

  afterAll(async () => {
    await stats?.unsafe("ALTER ROLE CURRENT_USER RESET plan_cache_mode");
    await stats?.end();
    await adapter?.close();
  });

  it("the bar itself: equal statements, at most 1.5x rows and buffers", () => {
    const base = { statements: 4, rows: 10, blocks: 100 };
    expect(exceedsBar(base, { statements: 4, rows: 15, blocks: 166 })).toBeNull();
    expect(exceedsBar(base, { statements: 5, rows: 10, blocks: 100 })).toContain("statements");
    expect(exceedsBar(base, { statements: 4, rows: 16, blocks: 100 })).toContain("rows");
    expect(exceedsBar(base, { statements: 4, rows: 10, blocks: 200 })).toContain("buffers");
    expect(exceedsBar(base, { ...base, error: "timeout" })).toContain("large fixture");
  });

  it("every measured op is a request-scoped op, and every allowlisted op is measured", () => {
    for (const entry of HISTORY_ONLY_INPUTS) {
      expect({ op: entry.op, ok: registry.lookup(entry.op).ok }).toEqual({
        op: entry.op,
        ok: true,
      });
    }
    const historyKeys = new Set(HISTORY_INPUTS.map(inputKey));
    expect(historyKeys.size).toBe(HISTORY_INPUTS.length);
    expect(Object.keys(HISTORY_ALLOWLIST).filter((op) => !historyKeys.has(op))).toEqual([]);
    for (const reason of Object.values(HISTORY_ALLOWLIST))
      expect(reason).toMatch(/^FIXME\(#\d+\) /);
    for (const entry of ROWS_READ_INPUTS) {
      const op = registry.lookup(entry.op);
      expect({ op: entry.op, ok: op.ok }).toEqual({ op: entry.op, ok: true });
      if (op.ok)
        expect({ op: entry.op, scope: op.value.readScope }).toEqual({
          op: entry.op,
          scope: "request",
        });
    }
    const keys = ROWS_READ_INPUTS.map(inputKey);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
    const measured = new Set(keys);
    expect(Object.keys(ALLOWLIST).filter((op) => !measured.has(op))).toEqual([]);
    expect(Object.keys(EXACT_COUNTS).filter((op) => !measured.has(op))).toEqual([]);
    for (const reason of Object.values(ALLOWLIST))
      expect(reason).toMatch(/^FIXME\(#(1268|1269|1270|1391|1853)\) /);
  });

  it("stays within the bar, or is on the allowlist — and the allowlist only shrinks", () => {
    const report: string[] = [];
    const failures: string[] = [];
    const nowCompliant: string[] = [];
    for (const entry of ROWS_READ_INPUTS) {
      const key = inputKey(entry);
      let fails = false;
      for (const mode of PLAN_MODES) {
        const base = small.get(under(mode, key));
        const big = large.get(under(mode, key));
        if (!base || !big) throw new Error(`${key}: not measured under ${mode}`);
        const why = key in EXACT_COUNTS ? exceedsCountBar(base, big) : exceedsBar(base, big);
        report.push(`${key} [${mode}]: ${costLine(base, big)}${why ? ` — ${why}` : ""}`);
        if (!why) continue;
        fails = true;
        if (!(key in ALLOWLIST)) failures.push(`${key} [${mode}]: ${why}`);
        else {
          const past = exceedsCeiling(base, big, ALLOWLIST_CEILINGS[key]);
          if (past) failures.push(`${key} [${mode}]: allowlisted, but ${past}`);
        }
      }
      // Off the list only when it meets the bar under both plan modes.
      if (!fails && key in ALLOWLIST) nowCompliant.push(key);
    }
    console.log(`[rows-read] small/large per op:\n${report.join("\n")}`);
    expect(failures).toEqual([]);
    // Remove these from ALLOWLIST: they meet the bar now.
    expect(nowCompliant).toEqual([]);
  });

  it("reads no more when only the closed history grows tenfold (#1852)", () => {
    const report: string[] = [];
    const failures: string[] = [];
    const nowCompliant: string[] = [];
    for (const entry of HISTORY_INPUTS) {
      const key = inputKey(entry);
      let fails = false;
      for (const mode of PLAN_MODES) {
        const base = history.get(under(mode, key));
        const big = historyTenfold.get(under(mode, key));
        if (!base || !big) throw new Error(`${key}: not measured in the history phases (${mode})`);
        const why =
          key in EXACT_COUNTS
            ? exceedsCountBar(base, big, HISTORY_GROWTH_BAR, HISTORY_ROWS_SLACK)
            : exceedsBar(base, big, HISTORY_GROWTH_BAR, HISTORY_ROWS_SLACK);
        report.push(`${key} [${mode}]: ${costLine(base, big)}${why ? ` — ${why}` : ""}`);
        if (!why) continue;
        fails = true;
        if (!(key in HISTORY_ALLOWLIST)) failures.push(`${key} [${mode}]: ${why}`);
        else {
          const past = exceedsCeiling(base, big, HISTORY_ALLOWLIST_CEILINGS[key]);
          if (past) failures.push(`${key} [${mode}]: allowlisted, but ${past}`);
        }
      }
      if (!fails && key in HISTORY_ALLOWLIST) nowCompliant.push(key);
    }
    console.log(`[rows-read] history/tenfold history per op:\n${report.join("\n")}`);
    expect(failures).toEqual([]);
    // Remove these from HISTORY_ALLOWLIST: they meet the bar now.
    expect(nowCompliant).toEqual([]);
  });
});
