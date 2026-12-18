// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872, decision 2026-12-09 — the acceptance measurement: how long a
 * Stage of the fixture takes at the smallest install's caps, for the
 * Stages the target is about:
 *
 *   - `cold`: the first Stage after seeding, with no record of an earlier
 *     build, so every page is built;
 *   - `update`: the article module changed, which every page shows;
 *   - `header-menu`: one entry of the header's shared menu changed, which
 *     every page shows (`fixture.ts --header-menu`);
 *   - `one-page`: one page's article changed.
 *
 * Each from the `stage_changes` call until the build order is done and its
 * run ended: the Stage's own checks (quality classification, SEO and
 * quality gates), the merge, the reference check, the generator and the
 * publish to the staging target. The audit the Stage queues runs after
 * that with its own budget (round 2, decision 1; docs/quality-checks.md):
 * it is timed separately, from the Stage's end until it ended.
 *
 * Per Stage it records the run's phases (`deploy_runs.phase_timings`) and
 * groups them the way the epic's budget table does, the plan (full or
 * which pages it rendered), the admin's and the generator's peak RSS, and,
 * when the containers are named, each phase's CPU, throttled time and
 * peak memory of both containers (cgroup v2, stage-accounting.ts), every
 * statement's execution time in its family (`pg_stat_statements`, needs it
 * preloaded; the 25 with the most time listed) and the SQL functions with
 * the most own time (`pg_stat_user_functions`, needs `track_functions`),
 * the same for the audit after it, and the CPU per page. Held to no
 * budget: a measurement at any size.
 *
 * Before the first Stage the active plugins' change consumers and the draft
 * feed's first passes end (none to wait for when no plugin is active;
 * the activation's one-off work over the whole
 * site, which a real install did long before its Stages); the wait is
 * reported. The job runs that wait before it applies the caps
 * (`--settle-only`): at 50,000 pages on a fifth of a core it would take
 * longer than the Stages it precedes, and it is not what they measure. While an audit waits or runs the scheduler tick is called every
 * minute, like an install at its shortest interval.
 *
 *   bun scripts/scale-gate/stage-time.ts --scenarios --fixture f.json \
 *     --base-url http://localhost:4391 --out scenarios.json \
 *     [--pg-container NAME] [--admin-container NAME] [--repeat 2] \
 *     [--sequence cold,header-menu,one-page] [--append] [--settle-only] \
 *     [--settle-timeout-minutes 120] [--settle-diagnostics settle.json] \
 *     [--audit-timeout-minutes 60] [--stage-timeout-minutes 120]
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { SQL } from "bun";
import { mintTickToken } from "../../packages/admin-core/src/scheduler/clock.ts";
import { JOURNAL_CHANNEL } from "../../packages/shared/src/change-journal.ts";
import { dockerExec } from "./observe.ts";
import { CHANGE_CONSUMER_SLUGS } from "./plugins.ts";
import {
  accountPhases,
  type FamilyCost,
  familiesOf,
  familyOf,
  openCgroup,
  type PhaseUse,
  ResourceTimeline,
  type StatementCost,
  type TimelineSamples,
  useBetween,
  type WindowUse,
} from "./stage-accounting.ts";
import {
  type FinishedStage,
  HEADER_MENU_LIST,
  openToolSession,
  type RunPhase,
  stageUntilDone,
  type ToolCall,
} from "./stage-client.ts";

/** What a measured Stage changed first. */
/**
 * `rebuild`: the cold Stage's change, staged with "Build everything again"
 * (every page read from Postgres, as a Stage without a record reads them):
 * the cold Stage of a second pass on a database the first pass staged.
 */
export type Scenario = "cold" | "rebuild" | "update" | "header-menu" | "one-page";

/** The epic's budget table's parts of a Stage (#1872), in milliseconds. */
export const BREAKDOWN_PARTS = [
  "checks",
  "merge",
  "references",
  "reading",
  "compose",
  "passes",
  "delivery",
  "write",
  "record",
  "publish",
  "other",
] as const;
export type BreakdownPart = (typeof BREAKDOWN_PARTS)[number];

/** Which part a leaf phase of a run belongs to (`deploy_runs.phase_timings` names). */
export function partOf(phase: string): BreakdownPart {
  const p = phase.replace(/^deploy\./, "");
  if (p === "stage.classify" || /^start\.(seo|plugins|quality-gate)$/.test(p)) return "checks";
  if (/^stage\.(select|merge|consumers)$/.test(p)) return "merge";
  if (p === "references" || p === "start.references") return "references";
  if (/^generator\.load-/.test(p)) return "reading";
  if (p === "generator.compose") return "compose";
  if (/^generator\.(media|seo|plugin-assets|minify|page-scripts|csp-scan)$/.test(p)) {
    return "passes";
  }
  if (p === "generator.page-output") return "delivery";
  if (/^generator\.(write|flush|sync-current|prune|manifests)$/.test(p)) return "write";
  if (/^generator\.(record|kept-pages|finish-pages)$/.test(p)) return "record";
  if (p === "publish" || p === "verify-served") return "publish";
  return "other";
}

/**
 * The run's time by part. A phase another phase nests in (`generator`
 * holds `generator.compose`) is left out, so nothing counts twice.
 */
export function breakdownOf(phases: readonly RunPhase[]): Record<BreakdownPart, number> {
  const out = Object.fromEntries(BREAKDOWN_PARTS.map((k) => [k, 0])) as Record<
    BreakdownPart,
    number
  >;
  const names = new Set(phases.map((p) => p.phase));
  const isParent = (name: string) => [...names].some((n) => n.startsWith(`${name}.`));
  for (const p of phases) {
    if (isParent(p.phase)) continue;
    out[partOf(p.phase)] += p.ms;
  }
  return out;
}

/** Where a window's database time went: every statement in its family, the top ones, the functions. */
export interface DatabaseTime {
  /** All statement time `pg_stat_statements` saw in the window, ms. */
  readonly statementMs: number;
  readonly families: readonly FamilyCost[];
  /** The trigger functions' time, inside the writes that fired them (not added to the families), ms. */
  readonly triggerFunctionsMs: number;
  /** Every statement, the most time first (the summary lists 25), so the families can be derived again. */
  readonly statements: readonly StatementCost[];
  /** The 10 SQL functions with the most own time. */
  readonly functions: readonly FunctionCost[];
  /** What Postgres wrote over the window; absent in results written before it was recorded. */
  readonly writes?: WriteCost;
}

/** CPU per page of the site (and per page the Stage rendered, when it rendered fewer). */
export interface PerPage {
  readonly pages: number;
  readonly rendered: number | null;
  readonly postgresCpuMs: number | null;
  readonly postgresThrottledMs: number | null;
  readonly adminCpuMs: number | null;
}

/** One SQL function's own time over a Stage (`pg_stat_user_functions` in cms_admin). */
export interface FunctionCost {
  readonly name: string;
  readonly calls: number;
  readonly selfMs: number;
  readonly totalMs: number;
}

/**
 * What runs after the Stage's build, timed from the Stage's end: its
 * audit, and its search index (a job of its own on Google Cloud, in the
 * admin's process on a self-hosted install).
 */
export interface AuditTiming {
  readonly status: string;
  readonly errorCode: string | null;
  /** From the Stage's end until the audit's job started it; negative when it started before the build order was done. */
  readonly waitMs: number | null;
  /** From its start until it ended. */
  readonly runMs: number | null;
  /** From the Stage's end until its last search index was ready or failed; null when it built none. */
  readonly indexMs: number | null;
  /** The index releases that failed (none on a run that built its index). */
  readonly indexFailed: number;
  readonly ticks: number;
  /** Ticks the admin did not answer, each with when it was sent and how long it waited. */
  readonly tickErrors: readonly string[];
  /** Over the whole wait, the audit and the index together. */
  readonly admin: WindowUse | null;
  readonly postgres: WindowUse | null;
  readonly database: DatabaseTime | null;
}

/** One measured Stage. */
/** A run's name in the tables: its scenario, what built it when the result holds both builders, and its pass's label. */
function stageName(r: ScenarioRun): string {
  const name = r.builder === "pipeline" ? `${r.scenario} (pipeline)` : r.scenario;
  return r.label ? `${name} [${r.label}]` : name;
}

export interface ScenarioRun {
  readonly scenario: Scenario;
  /**
   * What built the Stage: the generator, or the Stage pipeline (epic #1872).
   * A paired measurement runs the same sequence with each on one runner.
   * Absent in results written before the field existed.
   */
  readonly builder?: "generator" | "pipeline";
  /**
   * The pass's name (`--label`): a measurement of two admins' pipelines
   * (stage-time.yml `baseline`) tells its passes apart by it.
   */
  readonly label?: string;
  readonly runId: string;
  /** From the `stage_changes` call until its build order was done. */
  readonly wallMs: number;
  /** How much later than that the tool answered (a self-hosted admin busy with the audit). */
  readonly answerLagMs: number;
  readonly pageCount: number;
  readonly buildPlan: unknown;
  readonly breakdown: Record<BreakdownPart, number>;
  readonly phases: readonly RunPhase[];
  /** The admin process's highest RSS in its own phases (the generator runs as a child). */
  readonly adminPeakRssMb: number | null;
  readonly generatorPeakRssMb: number | null;
  /** Over the whole Stage, from its call until the harness saw it done. */
  readonly admin: WindowUse | null;
  readonly postgres: WindowUse | null;
  /** Phase by phase (stage-accounting.ts); empty when the containers are unnamed. */
  readonly phaseUse: readonly PhaseUse[];
  readonly database: DatabaseTime;
  readonly perPage: PerPage;
  readonly audit: AuditTiming | null;
  /** The Stage's instants (ms since the epoch) and both containers' samples through its audit, so the windows can be laid again. */
  readonly anchors: {
    readonly stagedAt: number;
    readonly runStartedAt: number;
    readonly runEndedAt: number;
    readonly doneAt: number;
  };
  readonly timeline: TimelineSamples;
}

/** The measurement's file (`--out`). */
export interface ScenarioResult {
  readonly pages: number;
  /** The runner's processor (`/proc/cpuinfo`): runners of one label differ, and CPU seconds with them. */
  readonly cpuModel: string | null;
  /** The active plugins' slugs (none: the core alone). */
  readonly plugins: readonly string[];
  /** Where the containers' cgroups were read (`host`: free; `exec`: inside their quota). */
  readonly cgroups: { readonly admin: string | null; readonly postgres: string | null };
  /** Reads of a container that failed (one that died) during the measurement. */
  readonly timelineErrors: readonly string[];
  /** The Postgres container's CPU share (`cpu.max`); null when unnamed or unlimited. */
  readonly postgresCpus: number | null;
  readonly adminCpus: number | null;
  /** How long the change consumers and the draft feed's first passes took to end. */
  readonly settleSeconds: number;
  readonly runs: readonly ScenarioRun[];
  /** The Stage that did not finish, with what it used until then. */
  readonly failure?: StageFailure;
}

/** A Stage that failed or was given up: where its time went until then. */
export interface StageFailure {
  readonly scenario: Scenario;
  readonly error: string;
  readonly ms: number;
  /** The newest run since the Stage's call: its state and the phases it got through. */
  readonly run: {
    readonly id: string;
    readonly status: string;
    readonly errorMessage: string | null;
    readonly phases: readonly RunPhase[];
  } | null;
  readonly admin: WindowUse | null;
  readonly postgres: WindowUse | null;
  readonly database: DatabaseTime;
  /** The last probes before it gave up or failed. */
  readonly probes: readonly StageProbe[];
  /** Both containers as docker reports them when it failed (a stopped admin: why). */
  readonly containers: { readonly admin: string | null; readonly postgres: string | null };
}

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** The CPU share a container runs under, from `cpu.max`; null when unlimited. */
async function cpusOf(container: string | undefined): Promise<number | null> {
  if (!container) return null;
  // A container that stopped (the failure records why) has no share to read.
  const text = await dockerExec(container, ["cat", "/sys/fs/cgroup/cpu.max"]).catch(() => null);
  if (text === null) return null;
  const [quota, period] = text.trim().split(/\s+/);
  return quota === "max" ? null : Number(quota) / Number(period);
}

/** A container's state as docker reports it: status, whether it was killed for memory, its exit code. */
async function containerState(container: string | undefined): Promise<string | null> {
  if (!container) return null;
  const child = Bun.spawn(
    [
      "docker",
      "inspect",
      "-f",
      "{{.State.Status}} oomKilled={{.State.OOMKilled}} exitCode={{.State.ExitCode}} finishedAt={{.State.FinishedAt}} {{.State.Error}}",
      container,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, code] = await Promise.all([Bun.readableStreamToText(child.stdout), child.exited]);
  return code === 0 ? out.trim() : null;
}

/** The `postgres` database of the superuser URL: where the statement statistics live. */
function postgresDbUrl(superuserUrl: string): string {
  const u = new URL(superuserUrl);
  u.pathname = "/postgres";
  return u.toString();
}

async function resetStatements(pgPostgres: SQL): Promise<void> {
  await pgPostgres.unsafe(
    "CREATE EXTENSION IF NOT EXISTS pg_stat_statements; SELECT pg_stat_statements_reset()",
  );
}

/** Every statement since the last reset, each in its family, the most time first. */
async function allStatements(pgPostgres: SQL): Promise<StatementCost[]> {
  const rows = (await pgPostgres.unsafe(`
    SELECT d.datname AS database, s.calls::int AS calls,
           s.total_exec_time::float8 AS "totalMs",
           -- Postgres 17 split blk_read_time (16, Cloud SQL's) into shared and local.
           round(COALESCE((to_jsonb(s) ->> 'shared_blk_read_time')::float8
                            + (to_jsonb(s) ->> 'local_blk_read_time')::float8,
                          (to_jsonb(s) ->> 'blk_read_time')::float8, 0)
                 + s.temp_blk_read_time)::int AS "readMs",
           (s.shared_blks_read + s.local_blks_read)::bigint::float8 AS "blocksRead",
           s.wal_bytes::float8 AS "walBytes",
           s.rows::bigint::float8 AS rows,
           regexp_replace(s.query, '\\s+', ' ', 'g') AS query
      FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
     WHERE s.query NOT ILIKE '%pg_stat_statements%'
     ORDER BY s.total_exec_time DESC`)) as {
    database: string;
    calls: number;
    totalMs: number;
    readMs: number;
    blocksRead: number;
    walBytes: number;
    rows: number;
    query: string;
  }[];
  return rows.map((r) => ({
    database: r.database,
    calls: r.calls,
    totalMs: Math.round(r.totalMs),
    meanMs: r.calls === 0 ? 0 : Math.round((r.totalMs / r.calls) * 100) / 100,
    readMs: r.readMs,
    blocksRead: r.blocksRead,
    walBytes: r.walBytes,
    rows: r.rows,
    family: familyOf(r.query),
    // Whole: the families can be derived again from the file.
    query: r.query,
  }));
}

/** The 25 statements with the most time; the settle's diagnostics keep 20. */
async function topStatements(pgPostgres: SQL, limit: number): Promise<StatementCost[]> {
  return (await allStatements(pgPostgres)).slice(0, limit);
}

/** The SQL functions' counters, and what Postgres wrote ({@link WriteCounters}). */
type FunctionCounters = Map<string, { calls: number; selfMs: number; totalMs: number }> & {
  writes?: WriteCounters;
};

/**
 * perf/stage-cloud-bounds — what Postgres wrote, as counters: the WAL and
 * the blocks each kind of process wrote (cluster-wide), and per table of
 * cms_admin the rows inserted, updated (HOT or not) and deleted with its
 * number of indexes.
 */
interface WriteCounters {
  readonly walBytes: number;
  readonly walFpi: number;
  readonly blocksWritten: ReadonlyMap<string, number>;
  readonly tables: ReadonlyMap<
    string,
    { ins: number; upd: number; hot: number; del: number; indexes: number }
  >;
}

async function writeCounters(pg: SQL): Promise<WriteCounters> {
  const [wal] = (await pg`
    SELECT wal_bytes::float8 AS bytes, wal_fpi::float8 AS fpi FROM pg_stat_wal`) as {
    bytes: number;
    fpi: number;
  }[];
  const io = (await pg`
    SELECT backend_type AS kind, sum(coalesce(writes, 0))::float8 AS writes
      FROM pg_stat_io GROUP BY backend_type`) as { kind: string; writes: number }[];
  const tables = (await pg`
    SELECT s.relname AS name, s.n_tup_ins::float8 AS ins, s.n_tup_upd::float8 AS upd,
           s.n_tup_hot_upd::float8 AS hot, s.n_tup_del::float8 AS del,
           (SELECT count(*)::int FROM pg_index i WHERE i.indrelid = s.relid) AS indexes
      FROM pg_stat_user_tables s`) as {
    name: string;
    ins: number;
    upd: number;
    hot: number;
    del: number;
    indexes: number;
  }[];
  return {
    walBytes: wal?.bytes ?? 0,
    walFpi: wal?.fpi ?? 0,
    blocksWritten: new Map(io.map((r) => [r.kind, r.writes])),
    tables: new Map(tables.map((t) => [t.name, t])),
  };
}

/** What a Stage made Postgres write: its WAL, its blocks, its rows and index entries. */
export interface WriteCost {
  readonly walMb: number;
  readonly walFullPageImages: number;
  /** 8 KB blocks written to disk, by kind of process (`pg_stat_io`). */
  readonly blocksWritten: Readonly<Record<string, number>>;
  readonly rowsWritten: number;
  /** The index entries the inserts and the updates that were not HOT wrote. */
  readonly indexEntries: number;
  /** The tables with the most rows written. */
  readonly tables: readonly {
    readonly table: string;
    readonly inserted: number;
    readonly updated: number;
    readonly deleted: number;
    readonly indexEntries: number;
  }[];
}

function writesBetween(before: WriteCounters, after: WriteCounters): WriteCost {
  const tables = [...after.tables.entries()]
    .map(([table, a]) => {
      const b = before.tables.get(table) ?? { ins: 0, upd: 0, hot: 0, del: 0, indexes: 0 };
      const inserted = a.ins - b.ins;
      const updated = a.upd - b.upd;
      const cold = updated - (a.hot - b.hot);
      return {
        table,
        inserted,
        updated,
        deleted: a.del - b.del,
        indexEntries: (inserted + cold) * a.indexes,
      };
    })
    .filter((t) => t.inserted + t.updated + t.deleted > 0)
    .sort((x, y) => y.inserted + y.updated + y.deleted - (x.inserted + x.updated + x.deleted));
  return {
    walMb: Math.round(((after.walBytes - before.walBytes) / 2 ** 20) * 10) / 10,
    walFullPageImages: after.walFpi - before.walFpi,
    blocksWritten: Object.fromEntries(
      [...after.blocksWritten.entries()]
        .map(([kind, n]) => [kind, n - (before.blocksWritten.get(kind) ?? 0)] as const)
        .filter(([, n]) => n > 0),
    ),
    rowsWritten: tables.reduce((n, t) => n + t.inserted + t.updated + t.deleted, 0),
    indexEntries: tables.reduce((n, t) => n + t.indexEntries, 0),
    tables: tables.slice(0, 8),
  };
}

async function functionCounters(pg: SQL): Promise<FunctionCounters> {
  const rows = (await pg`
    SELECT schemaname || '.' || funcname AS name, calls::int AS calls,
           self_time::float8 AS self, total_time::float8 AS total
      FROM pg_stat_user_functions`) as {
    name: string;
    calls: number;
    self: number;
    total: number;
  }[];
  const counters: FunctionCounters = new Map(
    rows.map((r) => [r.name, { calls: r.calls, selfMs: r.self, totalMs: r.total }]),
  );
  counters.writes = await writeCounters(pg);
  return counters;
}

function functionsBetween(before: FunctionCounters, after: FunctionCounters): FunctionCost[] {
  return [...after.entries()]
    .map(([name, a]) => {
      const b = before.get(name) ?? { calls: 0, selfMs: 0, totalMs: 0 };
      return {
        name,
        calls: a.calls - b.calls,
        selfMs: Math.round(a.selfMs - b.selfMs),
        totalMs: Math.round(a.totalMs - b.totalMs),
      };
    })
    .filter((f) => f.calls > 0)
    .sort((x, y) => y.selfMs - x.selfMs);
}

/** The functions triggers run (`schema.name`, as `pg_stat_user_functions` names them). */
async function triggerFunctions(pg: SQL): Promise<Set<string>> {
  const rows = (await pg`
    SELECT DISTINCT n.nspname || '.' || p.proname AS name
      FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE NOT t.tgisinternal`) as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/**
 * Where a window's database time went, from the statement statistics
 * since their reset and the function counters since `functionsBefore`.
 */
async function databaseTime(
  pg: SQL,
  pgPostgres: SQL,
  functionsBefore: FunctionCounters,
  triggers: ReadonlySet<string>,
): Promise<DatabaseTime> {
  const statements = await allStatements(pgPostgres);
  const after = await functionCounters(pg);
  const functions = functionsBetween(functionsBefore, after);
  return {
    ...(functionsBefore.writes && after.writes
      ? { writes: writesBetween(functionsBefore.writes, after.writes) }
      : {}),
    statementMs: statements.reduce((sum, st) => sum + st.totalMs, 0),
    families: familiesOf(statements),
    triggerFunctionsMs: functions
      .filter((f) => triggers.has(f.name))
      .reduce((sum, f) => sum + f.totalMs, 0),
    statements,
    functions: functions.slice(0, 10),
  };
}

/** The active plugins' slugs. */
async function activePlugins(pg: SQL): Promise<string[]> {
  const rows = (await asSystem(
    pg,
    (tx) => tx`SELECT slug FROM plugins WHERE status = 'active' ORDER BY slug`,
  )) as { slug: string }[];
  return rows.map((r) => r.slug);
}

/** Every run of `pg` as the system actor: the tables it reads are system-scoped (RLS). */
function asSystem<T>(pg: SQL, fn: (tx: SQL) => Promise<T>): Promise<T> {
  return pg.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    return fn(tx as unknown as SQL);
  }) as Promise<T>;
}

async function tick(baseUrl: string): Promise<void> {
  const secret = process.env.CAELO_INTERNAL_SECRET;
  if (!secret) throw new Error("CAELO_INTERNAL_SECRET is required to call the scheduler tick");
  const res = await fetch(`${baseUrl}/api/internal/scheduler/tick`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await mintTickToken(secret)}`,
      "content-type": "application/json",
    },
    body: "{}",
  });
  if (!res.ok) throw new Error(`the tick answered HTTP ${res.status}: ${await res.text()}`);
}

/** Where the plugins' change consumers stand, sampled while the harness waits for them. */
export interface ConsumerSample {
  /** Seconds since the wait began. */
  readonly t: number;
  readonly consumers: readonly {
    readonly name: string;
    readonly plugin: string | null;
    readonly rebuildPending: boolean;
    /** A rebuild's position (a draft pass: `<kind>:<last id>`). */
    readonly rebuildCursor: string | null;
    /** A paged journal read in progress. */
    readonly paging: boolean;
    readonly claimed: boolean;
    readonly updatedAt: string;
  }[];
  /** Each draft-feed subscriber's full pass: items done of its total. */
  readonly passes: readonly {
    readonly plugin: string;
    readonly done: number;
    readonly total: number;
    readonly error: string | null;
  }[];
  /** The change journal: its rows and the newest transaction id in it. */
  readonly journal: { readonly rows: number; readonly head: string | null };
}

async function sampleConsumers(pg: SQL, t: number): Promise<ConsumerSample> {
  return asSystem(pg, async (tx) => {
    const consumers = (await tx`
      SELECT c.name, p.slug AS plugin, c.rebuild_pending AS "rebuildPending",
             left(c.rebuild_cursor, 200) AS "rebuildCursor", c.page_target IS NOT NULL AS paging,
             c.claimed_by IS NOT NULL AND c.claim_expires_at > now() AS claimed,
             c.updated_at::text AS "updatedAt"
        FROM change_consumers c LEFT JOIN plugins p ON p.id = c.plugin_id
       ORDER BY c.name`) as ConsumerSample["consumers"][number][];
    const passes = (await tx`
      SELECT p.slug AS plugin, s.pass_done AS done, s.pass_total AS total,
             left(s.pass_error, 500) AS error
        FROM plugin_draft_feed_states s JOIN plugins p ON p.id = s.plugin_id
       ORDER BY p.slug`) as ConsumerSample["passes"][number][];
    const [journal] = (await tx`
      SELECT count(*)::int AS rows, max(xid)::text AS head FROM entity_changes`) as {
      rows: number;
      head: string | null;
    }[];
    return { t, consumers, passes, journal: journal ?? { rows: 0, head: null } };
  });
}

/** What a failed wait leaves to diagnose it (`--settle-diagnostics`). */
export interface SettleDiagnostics {
  readonly timeoutMinutes: number;
  /** The consumers once a round (at most every 30 s), the last one when it gave up. */
  readonly samples: readonly ConsumerSample[];
  /** The 20 statements with the most time since the wait began. */
  readonly statements: readonly StatementCost[];
}

/** Thrown when the consumers did not settle in time; carries the diagnostics. */
export class SettleTimeout extends Error {
  constructor(
    message: string,
    readonly diagnostics: SettleDiagnostics,
  ) {
    super(message);
  }
}

/**
 * Wait until every plugin change consumer finished its first rebuild and
 * every draft-feed subscriber its first full pass (#1390, #1843): the
 * activation's one-off work over the whole site. Each round wakes the
 * drains as a journal write does, and the tick runs once a minute. The
 * consumers' progress is sampled as it goes; when they do not settle in
 * time the error carries the samples and the statements with the most time.
 */
async function settle(
  pg: SQL,
  pgPostgres: SQL,
  baseUrl: string,
  timeoutMs: number,
  /** Where a wait that times out leaves its diagnostics (`--settle-diagnostics`). */
  diagnosticsPath: string | undefined,
): Promise<number> {
  const started = Date.now();
  await resetStatements(pgPostgres);
  // The draft feeds to wait for: one per active plugin that follows it
  // (none when no plugin is active).
  const active = await activePlugins(pg);
  const feedsExpected = CHANGE_CONSUMER_SLUGS.filter((slug) => active.includes(slug)).length;
  const samples: ConsumerSample[] = [];
  let lastTick = 0;
  let lastSample = -Infinity;
  /** Since when nothing has been busy; null while something is. */
  let quietSince: number | null = null;
  for (;;) {
    const [state] = (await asSystem(
      pg,
      (tx) => tx`
        SELECT (SELECT count(*) FILTER (WHERE rebuild_pending OR page_target IS NOT NULL)::int
                  FROM change_consumers) AS busy,
               (SELECT count(*) FILTER (WHERE name LIKE 'feed:%')::int FROM change_consumers) AS feeds,
               (SELECT count(*)::int FROM plugin_draft_feed_states s
                  JOIN plugins p ON p.id = s.plugin_id
                 WHERE p.status = 'active' AND coalesce(s.pass_done, 0) < coalesce(s.pass_total, 0)) AS passing`,
    )) as { busy: number; feeds: number; passing: number }[];
    const seconds = Math.round((Date.now() - started) / 1000);
    // Settled: no consumer busy, every feed there, and no feed's pass short
    // of its total (a pass between two of its drains marks no consumer
    // busy), for a quiet minute: an admin that just started may begin a
    // pass after the first quiet look, and a Stage beside a pass at the
    // caps measures the pass.
    const quiet =
      state !== undefined &&
      state.busy === 0 &&
      state.feeds >= feedsExpected &&
      state.passing === 0;
    if (!quiet) quietSince = null;
    else if (quietSince === null) quietSince = Date.now();
    if (quietSince !== null && (feedsExpected === 0 || Date.now() - quietSince >= 60_000)) {
      return seconds;
    }
    const timedOut = Date.now() - started > timeoutMs;
    if (timedOut || Date.now() - lastSample >= 30_000) {
      samples.push(await sampleConsumers(pg, seconds));
      lastSample = Date.now();
    }
    if (timedOut) {
      const diagnostics: SettleDiagnostics = {
        timeoutMinutes: timeoutMs / 60_000,
        samples,
        statements: await topStatements(pgPostgres, 20),
      };
      // Written here, from what the wait sampled: an error that reached
      // the caller could also carry an admin's answer.
      if (diagnosticsPath) {
        writeFileSync(diagnosticsPath, `${JSON.stringify(diagnostics, null, 2)}\n`);
        console.error(
          `[scenarios] the consumers did not settle; diagnostics in ${diagnosticsPath}`,
        );
      }
      throw new SettleTimeout(
        `the plugins' change consumers and draft feeds did not settle within ${timeoutMs / 60_000} min: ${JSON.stringify(state)}`,
        diagnostics,
      );
    }
    if (Date.now() - lastTick > 60_000) {
      await tick(baseUrl);
      lastTick = Date.now();
    }
    await pg.unsafe(`NOTIFY ${JOURNAL_CHANNEL}`);
    await Bun.sleep(3000);
  }
}

const FINAL_AUDIT = new Set(["passed", "problems", "errored", "skipped", "superseded"]);

/**
 * Wait until the audit of run `runId` ended and none of its search indexes
 * is pending, calling the tick once a minute (an install at its shortest
 * interval), at most `timeoutMs`.
 */
async function awaitAudit(
  db: { pg: SQL; pgPostgres: SQL; triggers: ReadonlySet<string> },
  baseUrl: string,
  stage: { readonly runId: string; readonly doneAt: number },
  timeoutMs: number,
  timeline: ResourceTimeline,
): Promise<AuditTiming | null> {
  const { pg, pgPostgres } = db;
  const { runId } = stage;
  const stageEnded = stage.doneAt;
  await resetStatements(pgPostgres);
  const functionsBefore = await functionCounters(pg);
  let ticks = 0;
  const tickErrors: string[] = [];
  let lastTick = Date.now();
  type Row = {
    status: string | null;
    error_code: string | null;
    wait_ms: number | null;
    run_ms: number | null;
    pending: number;
    failed: number;
    releases: number;
    index_ms: number | null;
  };
  let row: Row | undefined;
  for (;;) {
    [row] = (await asSystem(
      pg,
      (tx) => tx`
        SELECT a.status, a.error_code,
               (extract(epoch FROM a.started_at) * 1000 - ${stageEnded})::float8 AS wait_ms,
               (extract(epoch FROM (a.finished_at - a.started_at)) * 1000)::float8 AS run_ms,
               c.pending, c.failed, c.releases,
               (extract(epoch FROM c.finished) * 1000 - ${stageEnded})::float8 AS index_ms
          FROM (SELECT count(*) FILTER (WHERE state = 'pending')::int AS pending,
                       count(*) FILTER (WHERE state = 'failed')::int AS failed,
                       count(*)::int AS releases, max(finished_at) AS finished
                  FROM collection_releases WHERE run_id = ${runId}::uuid) c
          LEFT JOIN LATERAL (
                SELECT status, error_code, started_at, finished_at FROM quality_audit_runs
                 WHERE deploy_run_id = ${runId}::uuid ORDER BY created_at DESC LIMIT 1) a ON true`,
    )) as Row[];
    const auditDone = !row?.status || FINAL_AUDIT.has(row.status);
    if ((auditDone && (row?.pending ?? 0) === 0) || Date.now() - stageEnded > timeoutMs) break;
    if (Date.now() - lastTick > 60_000) {
      // A tick the admin did not answer (at 50,000 pages the audit's
      // findings checks hold its one core for minutes) is recorded; the
      // wait goes on and says how the audit ended.
      const sent = Date.now();
      try {
        await tick(baseUrl);
      } catch (e) {
        tickErrors.push(
          `after ${Math.round((Date.now() - sent) / 1000)} s, ${Math.round((sent - stageEnded) / 1000)} s after the Stage: ${(e as Error).message}`.slice(
            0,
            300,
          ),
        );
      }
      ticks += 1;
      lastTick = Date.now();
    }
    await Bun.sleep(1000);
  }
  const ended = Date.now();
  const database = await databaseTime(pg, pgPostgres, functionsBefore, db.triggers);
  const samples = timeline.snapshot();
  const adminUse = useBetween(samples.admin, stageEnded, ended);
  const postgresUse = useBetween(samples.postgres, stageEnded, ended);
  if (!row?.status) return null;
  const ms = (v: number | null) => (v === null ? null : Math.max(0, Math.round(v)));
  return {
    status: FINAL_AUDIT.has(row.status) ? row.status : `${row.status} (not ended)`,
    errorCode: row.error_code,
    waitMs: row.wait_ms === null ? null : Math.round(row.wait_ms),
    runMs: ms(row.run_ms),
    indexMs: row.releases === 0 ? null : row.pending > 0 ? null : ms(row.index_ms),
    indexFailed: row.failed,
    ticks,
    tickErrors,
    admin: adminUse,
    postgres: postgresUse,
    database,
  };
}

/** Where a running Stage stands, sampled once a minute (`--stage-timeout-minutes`). */
export interface StageProbe {
  /** Seconds since the Stage was called. */
  readonly t: number;
  readonly run: unknown;
  readonly orders: unknown;
  /** Backends that are not idle, oldest query first, with what they wait for. */
  readonly activity: unknown;
  /** Lock requests not granted. */
  readonly blockedLocks: number;
  readonly consumers: unknown;
  readonly passes: unknown;
}

async function probeStage(pg: SQL, elapsedMs: number): Promise<StageProbe> {
  return asSystem(pg, async (tx) => {
    const run = await tx`
      SELECT id::text AS id, status, progress,
             jsonb_array_length(coalesce(phase_timings, '[]'::jsonb)) AS phases
        FROM deploy_runs WHERE build_kind = 'site' ORDER BY started_at DESC LIMIT 1`;
    const orders = await tx`
      SELECT kind, state, created_at::text AS "createdAt" FROM build_orders
       ORDER BY created_at DESC LIMIT 3`;
    const activity = await tx`
      SELECT pid, backend_type AS backend, state, wait_event_type AS "waitType", wait_event AS wait,
             extract(epoch FROM now() - xact_start)::int AS "xactS",
             extract(epoch FROM now() - query_start)::int AS "queryS",
             left(regexp_replace(query, '\s+', ' ', 'g'), 200) AS query
        FROM pg_stat_activity
       WHERE state IS DISTINCT FROM 'idle' AND pid <> pg_backend_pid() AND datname IS NOT NULL
       ORDER BY query_start NULLS LAST LIMIT 15`;
    const [blocked] = (await tx`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`) as {
      n: number;
    }[];
    const consumers = await tx`
      SELECT c.name, p.slug AS plugin, c.rebuild_pending AS "rebuildPending",
             left(c.rebuild_cursor, 80) AS cursor, c.page_target IS NOT NULL AS paging,
             c.updated_at::text AS "updatedAt"
        FROM change_consumers c LEFT JOIN plugins p ON p.id = c.plugin_id
       WHERE c.rebuild_pending OR c.page_target IS NOT NULL`;
    const passes = await tx`
      SELECT p.slug AS plugin, s.pass_done AS done, s.pass_total AS total
        FROM plugin_draft_feed_states s JOIN plugins p ON p.id = s.plugin_id`;
    return {
      t: Math.round(elapsedMs / 1000),
      run,
      orders,
      activity,
      blockedLocks: blocked?.n ?? 0,
      consumers,
      passes,
    };
  });
}

/** What a Stage that did not finish used, and the run it got to. */
async function failureOf(
  scenario: Scenario,
  error: Error,
  stagedAt: number,
  samples: TimelineSamples,
  db: {
    pg: SQL;
    pgPostgres: SQL;
    functionsBefore: FunctionCounters;
    triggers: ReadonlySet<string>;
    containers: { admin?: string; postgres?: string };
  },
  probes: readonly StageProbe[],
): Promise<StageFailure> {
  const ended = Date.now();
  const [run] = (await db.pg`
    SELECT id::text AS id, status, error_message, phase_timings
      FROM deploy_runs
     WHERE build_kind = 'site' AND started_at >= to_timestamp(${stagedAt / 1000})
     ORDER BY started_at DESC LIMIT 1`) as {
    id: string;
    status: string;
    error_message: string | null;
    phase_timings: RunPhase[] | null;
  }[];
  return {
    scenario,
    error: error.message,
    ms: ended - stagedAt,
    run: run
      ? {
          id: run.id,
          status: run.status,
          errorMessage: run.error_message,
          phases: run.phase_timings ?? [],
        }
      : null,
    admin: useBetween(samples.admin, stagedAt, ended),
    postgres: useBetween(samples.postgres, stagedAt, ended),
    database: await databaseTime(db.pg, db.pgPostgres, db.functionsBefore, db.triggers),
    probes: [...probes, await probeStage(db.pg, ended - stagedAt)].slice(-10),
    containers: {
      admin: await containerState(db.containers.admin),
      postgres: await containerState(db.containers.postgres),
    },
  };
}

/** CPU per page of the site, and the pages the plan rendered when it rendered fewer. */
export function perPageOf(
  pages: number,
  buildPlan: unknown,
  admin: WindowUse | null,
  postgres: WindowUse | null,
): PerPage {
  const plan = buildPlan as { kind?: string; rendered?: number } | null;
  const per = (seconds: number | undefined) =>
    seconds === undefined || pages === 0 ? null : Math.round((seconds * 1e5) / pages) / 100;
  return {
    pages,
    rendered: plan?.kind && plan.kind !== "full" ? (plan.rendered ?? null) : null,
    postgresCpuMs: per(postgres?.cpuSeconds),
    postgresThrottledMs: per(postgres?.throttledSeconds),
    adminCpuMs: per(admin?.cpuSeconds),
  };
}

/**
 * perf/stage-cloud-bounds — the pipeline's shards' CPU per page they
 * rendered, by step: composing, the quality facts, the CSP scan, and all
 * of it (the shards' phases, without their start). Null for a Stage the
 * generator built or that rendered no page.
 */
export function shardCpuPerPage(
  phases: readonly RunPhase[],
  rendered: number,
): { compose: number; facts: number; csp: number; all: number } | null {
  const shard = phases.filter(
    (p) => /^(deploy\.)?generator\.shard\./.test(p.phase) && !/\.shard\.start\./.test(p.phase),
  );
  if (shard.length === 0 || rendered === 0) return null;
  const cpu = (pattern: RegExp) =>
    shard.filter((p) => pattern.test(p.phase)).reduce((sum, p) => sum + (p.cpuMs ?? 0), 0);
  const per = (ms: number) => Math.round((ms / rendered) * 100) / 100;
  return {
    compose: per(cpu(/\.shard\.compose$/)),
    facts: per(cpu(/\.shard\.consumer\.quality:facts$/)),
    csp: per(cpu(/\.shard\.csp-scan$/)),
    all: per(cpu(/./)),
  };
}

/** The change a scenario makes before its Stage. */
async function change(
  scenario: Scenario,
  k: number,
  tool: ToolCall,
  ids: { articleModuleId: string; menuItemId: string; pages: readonly string[] },
): Promise<void> {
  if (scenario === "cold" || scenario === "rebuild") {
    await tool("update_modules_many", {
      items: [
        {
          moduleId: ids.articleModuleId,
          html: '<article class="cold"><h1>{{heading}}</h1><div class="body">{{body}}</div></article>',
        },
      ],
    });
  } else if (scenario === "update") {
    await tool("update_modules_many", {
      items: [
        {
          moduleId: ids.articleModuleId,
          html: `<article class="update-${k}"><h1>{{heading}}</h1><div class="body">{{body}}</div></article>`,
        },
      ],
    });
  } else if (scenario === "header-menu") {
    await tool("patch_list_items_many", {
      lists: [
        {
          slug: HEADER_MENU_LIST,
          patches: [{ op: "update", itemId: ids.menuItemId, values: { label: `Topic 1 (${k})` } }],
        },
      ],
    });
  } else {
    const pageId = ids.pages[k % ids.pages.length];
    if (!pageId) throw new Error("the fixture has no editor pages");
    await tool("set_page_module_content_many", {
      items: [
        {
          pageId,
          blockName: "content",
          position: 0,
          contentValues: { heading: `One page changed (${k})`, body: `<p>Change ${k}.</p>` },
        },
      ],
    });
  }
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);

/** A cell: the number, or a dash when it was not measured. */
const cell = (v: number | null | undefined, digits = 1) =>
  v === null || v === undefined ? "–" : v.toFixed(digits);

/** A statement for a markdown table cell. */
const statementCell = (query: string) =>
  `\`${query.slice(0, 300).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/`/g, "'")}\``;

/** One run's phase table: wall, CPU, throttled time and peak memory per phase. */
export function formatPhaseUse(rows: readonly PhaseUse[]): string[] {
  const lines = [
    "| phase | wall s | admin CPU s | of it: process / generator s | PG CPU s | PG throttled s | PG disk reads / writes per s | admin peak MB (anon) | PG peak MB (anon) | process peak RSS MB |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of rows) {
    const name = r.level === 1 ? `&nbsp;&nbsp;${r.phase}` : r.phase;
    const own =
      r.processCpuSeconds === null && r.generatorCpuSeconds === null
        ? "–"
        : `${cell(r.processCpuSeconds)} / ${cell(r.generatorCpuSeconds)}`;
    const peak = (m: number | null, a: number | null) => (m === null ? "–" : `${m} (${a ?? "–"})`);
    const iops =
      r.postgresReadIops === null ? "–" : `${r.postgresReadIops} / ${r.postgresWriteIops ?? "–"}`;
    lines.push(
      `| ${name} | ${seconds(r.ms)} | ${cell(r.adminCpuSeconds)} | ${own} | ${cell(r.postgresCpuSeconds)} | ${cell(r.postgresThrottledSeconds)} | ${iops} | ${peak(r.adminPeakMemoryMb, r.adminPeakAnonMb)} | ${peak(r.postgresPeakMemoryMb, r.postgresPeakAnonMb)} | ${r.processPeakRssMb ?? "–"} |`,
    );
  }
  return lines;
}

/** Where a window's database time went: the families, the trigger functions, the top statements. */
export function formatDatabaseTime(
  label: string,
  db: DatabaseTime,
  postgres: WindowUse | null,
): string[] {
  const pgLine = postgres
    ? ` Postgres CPU ${postgres.cpuSeconds} s, throttled ${postgres.throttledSeconds} s.`
    : "";
  const w = db.writes;
  const writesLine = w
    ? [
        `${label}: Postgres wrote ${w.walMb} MB of WAL (${w.walFullPageImages} full-page images), blocks to disk ${
          Object.entries(w.blocksWritten)
            .map(([kind, n]) => `${kind} ${n}`)
            .join(", ") || "none"
        }; ${w.rowsWritten} rows and ${w.indexEntries} index entries written: ${w.tables
          .map(
            (t) =>
              `${t.table} ${t.inserted} in, ${t.updated} up, ${t.deleted} del (${t.indexEntries} index entries)`,
          )
          .join("; ")}.`,
        "",
      ]
    : [];
  return [
    `${label}: statements ${seconds(db.statementMs)} s in all.${pgLine} Trigger functions ${seconds(db.triggerFunctionsMs)} s, inside the writes that fired them (not added below).`,
    "",
    ...writesLine,
    "| family | s | share | calls | rows | WAL MB | statements |",
    "|---|---|---|---|---|---|---|",
    ...db.families.map(
      (f) =>
        `| ${f.family} | ${seconds(f.totalMs)} | ${f.share} % | ${f.calls} | ${f.rows} | ${f.walMb ?? "–"} | ${f.statements} |`,
    ),
    "",
    `<details><summary>${label}: the ${Math.min(25, db.statements.length)} statements and ${db.functions.length} functions with the most time</summary>`,
    "",
    "| ms | mean ms | read ms | blocks read | calls | rows | family | database | statement |",
    "|---|---|---|---|---|---|---|---|---|",
    ...db.statements
      .slice(0, 25)
      .map(
        (st) =>
          `| ${st.totalMs} | ${st.meanMs} | ${st.readMs} | ${st.blocksRead ?? "–"} | ${st.calls} | ${st.rows} | ${st.family} | ${st.database} | ${statementCell(st.query)} |`,
      ),
    "",
    "| own ms | total ms | calls | function |",
    "|---|---|---|---|",
    ...db.functions.map((f) => `| ${f.selfMs} | ${f.totalMs} | ${f.calls} | ${f.name} |`),
    "",
    "</details>",
  ];
}

/** The markdown summary of a measurement (the job summary). */
export function formatScenarios(result: ScenarioResult): string {
  const caps =
    result.postgresCpus === null && result.adminCpus === null
      ? "no caps"
      : `Postgres ${result.postgresCpus ?? "unlimited"} vCPU, admin ${result.adminCpus ?? "unlimited"} vCPU`;
  const planOf = (plan: unknown) => {
    const p = plan as { kind?: string; rendered?: number } | null;
    if (!p?.kind) return "?";
    return p.kind === "full" ? "full" : `${p.rendered ?? "?"} rendered`;
  };
  const plugins = result.plugins.length === 0 ? "no plugin" : result.plugins.join(", ");
  const lines = [
    `${result.pages} pages, ${caps}, plugins: ${plugins}${result.cpuModel ? `, runner ${result.cpuModel}` : ""}. Change consumers and draft feeds settled in ${result.settleSeconds} s before the first Stage.`,
    "",
    "| Stage | built | wall | ms/page | admin peak MB (container / process / generator) | admin CPU s | Postgres CPU s (throttled) | audit: wait + run, status | search index ready after |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of result.runs) {
    const a = r.audit;
    lines.push(
      `| ${stageName(r)} | ${planOf(r.buildPlan)} | ${seconds(r.wallMs)} s | ${(r.wallMs / r.pageCount).toFixed(2)} | ${r.admin?.peakMemoryMb ?? "–"} / ${r.adminPeakRssMb ?? "–"} / ${r.generatorPeakRssMb ?? "–"} | ${r.admin?.cpuSeconds ?? "–"} | ${r.postgres ? `${r.postgres.cpuSeconds} (${r.postgres.throttledSeconds})` : "–"} | ${a ? `${a.waitMs === null ? "–" : seconds(a.waitMs)} + ${a.runMs === null ? "–" : seconds(a.runMs)} s, ${a.status}${a.errorCode ? ` (${a.errorCode})` : ""}${a.tickErrors?.length ? `, ${a.tickErrors.length} tick(s) unanswered` : ""}` : "none"} | ${a?.indexMs != null ? `${seconds(a.indexMs)} s` : "–"}${a?.indexFailed ? ` (${a.indexFailed} failed)` : ""} |`,
    );
  }
  lines.push(
    "",
    "CPU per page of the site (measured over the whole Stage, from its call until it was done):",
    "",
    "| Stage | pages | rendered | PG CPU ms/page | PG throttled ms/page | admin CPU ms/page |",
    "|---|---|---|---|---|---|",
    ...result.runs.map(
      (r) =>
        `| ${stageName(r)} | ${r.perPage.pages} | ${r.perPage.rendered ?? "all"} | ${cell(r.perPage.postgresCpuMs, 2)} | ${cell(r.perPage.postgresThrottledMs, 2)} | ${cell(r.perPage.adminCpuMs, 2)} |`,
    ),
    "",
    "The pipeline's shards' CPU per page they rendered (the work a Stage that renders every page pays on its shards):",
    "",
    "| Stage | rendered | compose ms/page | quality facts ms/page | CSP scan ms/page | all shard steps ms/page |",
    "|---|---|---|---|---|---|",
    ...result.runs.flatMap((r) => {
      const rendered = r.perPage.rendered ?? r.perPage.pages;
      const cost = shardCpuPerPage(r.phases, rendered);
      return cost === null
        ? []
        : [
            `| ${stageName(r)} | ${rendered} | ${cost.compose} | ${cost.facts} | ${cost.csp} | ${cost.all} |`,
          ];
    }),
    "",
    `| Stage | ${BREAKDOWN_PARTS.join(" | ")} |`,
    `|---|${BREAKDOWN_PARTS.map(() => "---").join("|")}|`,
  );
  for (const r of result.runs) {
    lines.push(
      `| ${stageName(r)} | ${BREAKDOWN_PARTS.map((k) => seconds(r.breakdown[k])).join(" | ")} |`,
    );
  }
  for (const r of result.runs) {
    lines.push(
      "",
      `### ${stageName(r)} (${r.runId}), ${planOf(r.buildPlan)}, ${seconds(r.wallMs)} s (the tool answered ${seconds(r.answerLagMs)} s later)`,
      "",
    );
    if (r.phaseUse.length > 0) lines.push(...formatPhaseUse(r.phaseUse), "");
    lines.push(...formatDatabaseTime("The Stage", r.database, r.postgres));
    if (r.audit?.database) {
      lines.push("", ...formatDatabaseTime("Its audit", r.audit.database, r.audit.postgres));
    }
  }
  if (result.failure) {
    const f = result.failure;
    lines.push(
      "",
      `### ${f.scenario} did not finish after ${seconds(f.ms)} s`,
      "",
      `${f.error}${
        f.run
          ? ` Run ${f.run.id}: ${f.run.status}${f.run.errorMessage ? `, ${f.run.errorMessage}` : ""}; its last phases: ${f.run.phases
              .slice(-5)
              .map((p) => `${p.phase} ${seconds(p.ms)} s`)
              .join(", ")}.`
          : ""
      }`,
      "",
      `Containers when it failed: admin ${f.containers?.admin ?? "–"}; Postgres ${f.containers?.postgres ?? "–"}.`,
      "",
      ...formatDatabaseTime("Until then", f.database, f.postgres),
    );
  }
  if (result.timelineErrors.length > 0) {
    lines.push("", `Container reads that failed: ${result.timelineErrors.join("; ")}`);
  }
  return lines.join("\n");
}

/** The scenarios of `--sequence` (comma-separated), checked. */
export function parseSequence(text: string): Scenario[] {
  const known: readonly Scenario[] = ["cold", "rebuild", "update", "header-menu", "one-page"];
  return text.split(",").map((s) => {
    const scenario = s.trim() as Scenario;
    if (!known.includes(scenario)) {
      throw new Error(`--sequence: unknown scenario "${s}" (known: ${known.join(", ")})`);
    }
    return scenario;
  });
}

/**
 * Run the scenarios against the admin under test; writes `--out` after
 * every Stage and prints the summary. `--sequence` names the Stages (else
 * `cold`, then `--repeat` times `header-menu` and `one-page`); `--append`
 * adds to the runs `--out` holds; `--settle-only` waits for the plugins to
 * settle and stages nothing.
 */
export async function measureScenarios(argv: readonly string[]): Promise<ScenarioResult> {
  const fixturePath = arg(argv, "--fixture");
  const baseUrl = arg(argv, "--base-url");
  if (!fixturePath || !baseUrl) throw new Error("--fixture and --base-url are required");
  const repeat = Number(arg(argv, "--repeat") ?? "2");
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("--repeat must be 1 or more");
  const sequenceArg = arg(argv, "--sequence");
  const sequence: Scenario[] = sequenceArg ? parseSequence(sequenceArg) : ["cold"];
  if (!sequenceArg) for (let i = 0; i < repeat; i += 1) sequence.push("header-menu", "one-page");
  const settleOnly = argv.includes("--settle-only");
  const label = arg(argv, "--label");
  const settleTimeoutMs = Number(arg(argv, "--settle-timeout-minutes") ?? "120") * 60_000;
  const auditTimeoutMs = Number(arg(argv, "--audit-timeout-minutes") ?? "60") * 60_000;
  const stageTimeoutMs = Number(arg(argv, "--stage-timeout-minutes") ?? "120") * 60_000;
  const containers = {
    ...(arg(argv, "--admin-container") ? { admin: arg(argv, "--admin-container") } : {}),
    ...(arg(argv, "--pg-container") ? { postgres: arg(argv, "--pg-container") } : {}),
  };
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
    readonly pages: number;
    readonly mcpTokens: readonly string[];
    readonly editorPages: readonly { readonly id: string }[];
  };
  const superuserUrl = process.env.PG_SUPERUSER_URL;
  if (!superuserUrl) throw new Error("PG_SUPERUSER_URL is required");
  const pg = new SQL(superuserUrl, { max: 1 });
  const pgPostgres = new SQL(postgresDbUrl(superuserUrl), { max: 1 });
  try {
    const [ids] = (await asSystem(
      pg,
      (tx) => tx`
        SELECT (SELECT id::text FROM modules
                 WHERE slug = 'sg-article' AND deleted_at IS NULL AND chat_branch_id IS NULL) AS article,
               (SELECT items->0->>'id' FROM lists
                 WHERE slug = ${HEADER_MENU_LIST} AND deleted_at IS NULL AND chat_branch_id IS NULL) AS menu_item`,
    )) as { article: string | null; menu_item: string | null }[];
    if (!ids?.article) throw new Error("the fixture has no sg-article module");
    if (!ids.menu_item) {
      throw new Error(
        `the fixture has no header menu (${HEADER_MENU_LIST}): seed it with fixture.ts --header-menu`,
      );
    }
    const tool = await openToolSession(baseUrl, fixture.mcpTokens[0] ?? "", "Stage scenarios");
    const diagnosticsPath = arg(argv, "--settle-diagnostics");
    const settled = await settle(pg, pgPostgres, baseUrl, settleTimeoutMs, diagnosticsPath);
    console.log(`[scenarios] change consumers and draft feeds settled in ${settled} s`);
    const out = arg(argv, "--out");
    // `--append`: the runs (and the first settle) an earlier call of the same
    // job wrote, so the job can upload what it has between its calls.
    const earlier =
      argv.includes("--append") && out && existsSync(out)
        ? (JSON.parse(readFileSync(out, "utf8")) as ScenarioResult)
        : null;
    const settleSeconds = earlier?.settleSeconds ?? settled;
    const plugins = await activePlugins(pg);
    const cpuModel = existsSync("/proc/cpuinfo")
      ? (/^model name\s*:\s*(.+)$/m.exec(readFileSync("/proc/cpuinfo", "utf8"))?.[1]?.trim() ??
        null)
      : null;
    const sources = {
      admin: containers.admin ? await openCgroup(containers.admin) : null,
      postgres: containers.postgres ? await openCgroup(containers.postgres) : null,
    };
    for (const source of [sources.admin, sources.postgres]) {
      if (source) console.log(`[scenarios] ${source.container}'s cgroup is read via ${source.via}`);
    }
    const timelineErrors: string[] = [...(earlier?.timelineErrors ?? [])];
    let failure: StageFailure | null = null;
    const result = async (runs: readonly ScenarioRun[]): Promise<ScenarioResult> => ({
      pages: fixture.pages,
      cpuModel,
      plugins,
      cgroups: { admin: sources.admin?.via ?? null, postgres: sources.postgres?.via ?? null },
      timelineErrors,
      postgresCpus: await cpusOf(containers.postgres),
      adminCpus: await cpusOf(containers.admin),
      settleSeconds,
      runs,
      ...(failure ? { failure } : {}),
    });
    const runs: ScenarioRun[] = [...(earlier?.runs ?? [])];
    if (settleOnly) {
      if (out) writeFileSync(out, `${JSON.stringify(await result(runs), null, 2)}\n`);
      return await result(runs);
    }
    const triggers = await triggerFunctions(pg);
    for (const scenario of sequence) {
      // Each change differs from every earlier one of the job, also across calls.
      const k = runs.length;
      await change(scenario, k, tool, {
        articleModuleId: ids.article,
        menuItemId: ids.menu_item,
        // Editors' pages from the ninth on: plain articles, none of them the home page.
        pages: fixture.editorPages.slice(8).map((p) => p.id),
      });
      await resetStatements(pgPostgres);
      const functionsBefore = await functionCounters(pg);
      const timeline = await ResourceTimeline.start(sources);
      const stagedAt = Date.now();
      let stage: FinishedStage;
      const read: { database?: DatabaseTime } = {};
      const probes: StageProbe[] = [];
      try {
        // The Stage's statements are read as soon as it is done, before the
        // audit that already runs beside it adds its own.
        stage = await stageUntilDone(
          pg,
          tool,
          fixture.pages,
          scenario === "rebuild" ? { rebuildAll: "measurement: every page read again" } : {},
          async () => {
            read.database = await databaseTime(pg, pgPostgres, functionsBefore, triggers);
          },
          {
            timeoutMs: stageTimeoutMs,
            probe: async (elapsedMs) => {
              const probe = await probeStage(pg, elapsedMs);
              probes.push(probe);
              // A process the kernel killed for memory (the generator child,
              // the largest) leaves the Stage waiting without a word.
              const killed = timeline.oomKillsSince();
              if (killed.admin > 0 || killed.postgres > 0) {
                throw new Error(
                  `the kernel killed ${killed.admin} process(es) in the admin container and ${killed.postgres} in Postgres's for memory during the Stage (memory.events oom_kill); it would wait without a word. ${timeline.adminAnonCurve()}`,
                );
              }
              // A container that stopped answers no read: the Stage it ran is over.
              const lost = timeline.snapshot().errors;
              if (lost.length > 0) {
                throw new Error(
                  `a container stopped during the Stage (admin: ${await containerState(containers.admin)}; postgres: ${await containerState(containers.postgres)}): ${lost.join("; ")}. ${timeline.adminAnonCurve()}`,
                );
              }
              const anon = timeline.adminAnonMb();
              console.log(
                `[scenarios] ${scenario} after ${probe.t} s${anon ? ` (admin's own memory ${anon.now} MB, most ${anon.peak} MB)` : ""}: ${JSON.stringify(probe).slice(0, 4000)}`,
              );
            },
          },
        );
      } catch (e) {
        // A Stage that cannot finish still says where its time went.
        const samples = await timeline.stop();
        timelineErrors.push(...samples.errors);
        failure = await failureOf(
          scenario,
          e as Error,
          stagedAt,
          samples,
          { pg, pgPostgres, functionsBefore, triggers, containers },
          probes,
        );
        const partial = await result(runs);
        if (out) writeFileSync(out, `${JSON.stringify(partial, null, 2)}\n`);
        console.log(formatScenarios(partial));
        throw e;
      }
      const { database } = read;
      if (!database) throw new Error("the Stage's statements were not read");
      const ownPhases = stage.phases.filter(
        (p) => !p.phase.replace(/^deploy\./, "").startsWith("generator"),
      );
      const generator = stage.phases.find((p) => p.phase.replace(/^deploy\./, "") === "generator");
      console.log(
        `[scenarios] ${scenario}: ${stage.pageCount} pages in ${stage.wallMs} ms, plan ${JSON.stringify(stage.buildPlan).slice(0, 200)}`,
      );
      // The Stage is on file before its audit is waited for: a harness that
      // dies in that wait keeps it.
      const ended = timeline.snapshot();
      const stageRun = (audit: AuditTiming | null, samples: TimelineSamples): ScenarioRun => {
        const admin = useBetween(samples.admin, stage.stagedAt, stage.doneAt);
        const postgres = useBetween(samples.postgres, stage.stagedAt, stage.doneAt);
        return {
          scenario,
          ...(label ? { label } : {}),
          // The pipeline's build reads the site as a phase of its own.
          builder: stage.phases.some((p) => p.phase.endsWith("generator.read-site"))
            ? "pipeline"
            : "generator",
          runId: stage.runId,
          wallMs: stage.wallMs,
          answerLagMs: stage.answeredAt - stage.doneAt,
          pageCount: stage.pageCount,
          buildPlan: stage.buildPlan,
          breakdown: breakdownOf(stage.phases),
          phases: stage.phases,
          adminPeakRssMb: Math.max(0, ...ownPhases.map((p) => p.peakRssMb ?? 0)) || null,
          generatorPeakRssMb: generator?.peakRssMb ?? null,
          admin,
          postgres,
          phaseUse:
            sources.admin || sources.postgres
              ? accountPhases({
                  phases: stage.phases,
                  stagedAt: stage.stagedAt,
                  runStartedAt: stage.runStartedAt,
                  runEndedAt: stage.runEndedAt,
                  doneAt: stage.doneAt,
                  timeline: samples,
                })
              : [],
          database,
          perPage: perPageOf(stage.pageCount, stage.buildPlan, admin, postgres),
          audit,
          anchors: {
            stagedAt: stage.stagedAt,
            runStartedAt: stage.runStartedAt,
            runEndedAt: stage.runEndedAt,
            doneAt: stage.doneAt,
          },
          timeline: samples,
        };
      };
      if (out) {
        writeFileSync(
          out,
          `${JSON.stringify(await result([...runs, stageRun(null, ended)]), null, 2)}\n`,
        );
      }
      const audit = await awaitAudit(
        { pg, pgPostgres, triggers },
        baseUrl,
        stage,
        auditTimeoutMs,
        timeline,
      );
      console.log(
        `[scenarios] ${scenario}: audit ${JSON.stringify({ ...audit, database: undefined })}`,
      );
      const samples = await timeline.stop();
      timelineErrors.push(...samples.errors);
      runs.push(stageRun(audit, samples));
      // After every Stage: a job cut off by its time limit keeps what it measured.
      if (out) writeFileSync(out, `${JSON.stringify(await result(runs), null, 2)}\n`);
    }
    const done = await result(runs);
    console.log(formatScenarios(done));
    return done;
  } finally {
    await pg.close();
    await pgPostgres.close();
  }
}
