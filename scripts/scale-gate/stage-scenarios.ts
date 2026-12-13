// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872, decision 2026-12-09 — the acceptance measurement: how long a
 * Stage of the fixture takes at the smallest install's caps, for the three
 * Stages the target is about:
 *
 *   - `cold`: the first Stage after seeding, with no record of an earlier
 *     build, so every page is built;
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
 * when the containers are named, the admin container's peak memory and the
 * CPU time of both containers (cgroup v2), the statements with the most
 * execution time (`pg_stat_statements`, needs it preloaded) and the SQL
 * functions with the most own time (`pg_stat_user_functions`, needs
 * `track_functions`). Held to no budget: a measurement at any size.
 *
 * Before the first Stage the plugins' change consumers and the draft
 * feed's first passes end (the activation's one-off work over the whole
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
 *     [--audit-timeout-minutes 60]
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { SQL } from "bun";
import { mintTickToken } from "../../packages/admin-core/src/scheduler/clock.ts";
import { JOURNAL_CHANNEL } from "../../packages/shared/src/change-journal.ts";
import { dockerExec, parseCpuStat } from "./observe.ts";
import { CHANGE_CONSUMER_SLUGS } from "./plugins.ts";
import {
  type FinishedStage,
  HEADER_MENU_LIST,
  openToolSession,
  type RunPhase,
  stageUntilDone,
  type ToolCall,
} from "./stage-client.ts";

/** What a measured Stage changed first. */
export type Scenario = "cold" | "header-menu" | "one-page";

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

/** CPU and memory of a container over one Stage (cgroup v2). */
export interface ContainerUse {
  readonly cpuSeconds: number;
  readonly throttledSeconds: number;
  /** The highest `memory.current` sampled each second, in MB. */
  readonly peakMemoryMb: number;
}

/** One normalised statement's cost over a Stage (`pg_stat_statements`). */
export interface StatementCost {
  readonly database: string;
  readonly calls: number;
  readonly totalMs: number;
  /** Of `totalMs`, the time spent reading blocks from outside shared buffers (`track_io_timing`). */
  readonly readMs: number;
  readonly rows: number;
  readonly query: string;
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
  /** From the Stage's end until the audit's job started it. */
  readonly waitMs: number | null;
  /** From its start until it ended. */
  readonly runMs: number | null;
  /** From the Stage's end until its last search index was ready or failed; null when it built none. */
  readonly indexMs: number | null;
  /** The index releases that failed (none on a run that built its index). */
  readonly indexFailed: number;
  readonly ticks: number;
  /** Over the whole wait, the audit and the index together. */
  readonly admin: ContainerUse | null;
  readonly postgres: ContainerUse | null;
}

/** One measured Stage. */
export interface ScenarioRun {
  readonly scenario: Scenario;
  readonly runId: string;
  readonly wallMs: number;
  readonly pageCount: number;
  readonly buildPlan: unknown;
  readonly breakdown: Record<BreakdownPart, number>;
  readonly phases: readonly RunPhase[];
  /** The admin process's highest RSS in its own phases (the generator runs as a child). */
  readonly adminPeakRssMb: number | null;
  readonly generatorPeakRssMb: number | null;
  readonly admin: ContainerUse | null;
  readonly postgres: ContainerUse | null;
  readonly statements: readonly StatementCost[];
  readonly functions: readonly FunctionCost[];
  readonly audit: AuditTiming | null;
}

/** The measurement's file (`--out`). */
export interface ScenarioResult {
  readonly pages: number;
  /** The Postgres container's CPU share (`cpu.max`); null when unnamed or unlimited. */
  readonly postgresCpus: number | null;
  readonly adminCpus: number | null;
  /** How long the change consumers and the draft feed's first passes took to end. */
  readonly settleSeconds: number;
  readonly runs: readonly ScenarioRun[];
}

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** The CPU share a container runs under, from `cpu.max`; null when unlimited. */
async function cpusOf(container: string | undefined): Promise<number | null> {
  if (!container) return null;
  const [quota, period] = (await dockerExec(container, ["cat", "/sys/fs/cgroup/cpu.max"]))
    .trim()
    .split(/\s+/);
  return quota === "max" ? null : Number(quota) / Number(period);
}

/**
 * Watch a container's CPU and memory until `stop()`: CPU from `cpu.stat`
 * at both ends, memory from `memory.current` once a second.
 */
async function watchContainer(
  container: string | undefined,
): Promise<{ stop: () => Promise<ContainerUse | null> }> {
  if (!container) return { stop: async () => null };
  const cpu = async () =>
    parseCpuStat(await dockerExec(container, ["cat", "/sys/fs/cgroup/cpu.stat"]));
  const memory = async () =>
    Number((await dockerExec(container, ["cat", "/sys/fs/cgroup/memory.current"])).trim());
  const first = await cpu();
  let peak = await memory();
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      await Bun.sleep(1000);
      peak = Math.max(peak, await memory());
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      await loop;
      const last = await cpu();
      return {
        cpuSeconds: Number(((last.usageUsec - first.usageUsec) / 1e6).toFixed(1)),
        throttledSeconds: Number(((last.throttledUsec - first.throttledUsec) / 1e6).toFixed(1)),
        peakMemoryMb: Math.round(peak / 2 ** 20),
      };
    },
  };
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

async function topStatements(pgPostgres: SQL, limit: number): Promise<StatementCost[]> {
  return (await pgPostgres.unsafe(`
    SELECT d.datname AS database, s.calls::int AS calls,
           round(s.total_exec_time)::int AS "totalMs",
           round(s.shared_blk_read_time + s.local_blk_read_time + s.temp_blk_read_time)::int AS "readMs",
           s.rows::int AS rows,
           left(regexp_replace(s.query, '\\s+', ' ', 'g'), 300) AS query
      FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
     WHERE s.query NOT ILIKE '%pg_stat_statements%'
     ORDER BY s.total_exec_time DESC LIMIT ${Math.trunc(limit)}`)) as StatementCost[];
}

type FunctionCounters = Map<string, { calls: number; selfMs: number; totalMs: number }>;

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
  return new Map(rows.map((r) => [r.name, { calls: r.calls, selfMs: r.self, totalMs: r.total }]));
}

function functionsBetween(
  before: FunctionCounters,
  after: FunctionCounters,
  limit: number,
): FunctionCost[] {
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
    .sort((x, y) => y.selfMs - x.selfMs)
    .slice(0, limit);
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
): Promise<number> {
  const started = Date.now();
  await resetStatements(pgPostgres);
  const samples: ConsumerSample[] = [];
  let lastTick = 0;
  let lastSample = -Infinity;
  for (;;) {
    const [state] = (await asSystem(
      pg,
      (tx) => tx`
        SELECT count(*) FILTER (WHERE rebuild_pending OR page_target IS NOT NULL)::int AS busy,
               count(*) FILTER (WHERE name LIKE 'feed:%')::int AS feeds
          FROM change_consumers`,
    )) as { busy: number; feeds: number }[];
    const seconds = Math.round((Date.now() - started) / 1000);
    if (state && state.busy === 0 && state.feeds >= CHANGE_CONSUMER_SLUGS.length) return seconds;
    const timedOut = Date.now() - started > timeoutMs;
    if (timedOut || Date.now() - lastSample >= 30_000) {
      samples.push(await sampleConsumers(pg, seconds));
      lastSample = Date.now();
    }
    if (timedOut) {
      throw new SettleTimeout(
        `the plugins' change consumers and draft feeds did not settle within ${timeoutMs / 60_000} min: ${JSON.stringify(state)}`,
        {
          timeoutMinutes: timeoutMs / 60_000,
          samples,
          statements: await topStatements(pgPostgres, 20),
        },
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
  pg: SQL,
  baseUrl: string,
  runId: string,
  timeoutMs: number,
  containers: { admin?: string; postgres?: string },
): Promise<AuditTiming | null> {
  const stageEnded = Date.now();
  const admin = await watchContainer(containers.admin);
  const postgres = await watchContainer(containers.postgres);
  let ticks = 0;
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
      await tick(baseUrl);
      ticks += 1;
      lastTick = Date.now();
    }
    await Bun.sleep(1000);
  }
  const adminUse = await admin.stop();
  const postgresUse = await postgres.stop();
  if (!row?.status) return null;
  const ms = (v: number | null) => (v === null ? null : Math.max(0, Math.round(v)));
  return {
    status: FINAL_AUDIT.has(row.status) ? row.status : `${row.status} (not ended)`,
    errorCode: row.error_code,
    waitMs: ms(row.wait_ms),
    runMs: ms(row.run_ms),
    indexMs: row.releases === 0 ? null : row.pending > 0 ? null : ms(row.index_ms),
    indexFailed: row.failed,
    ticks,
    admin: adminUse,
    postgres: postgresUse,
  };
}

/** The change a scenario makes before its Stage. */
async function change(
  scenario: Scenario,
  k: number,
  tool: ToolCall,
  ids: { articleModuleId: string; menuItemId: string; pages: readonly string[] },
): Promise<void> {
  if (scenario === "cold") {
    await tool("update_modules_many", {
      items: [
        {
          moduleId: ids.articleModuleId,
          html: '<article class="cold"><h1>{{heading}}</h1><div class="body">{{body}}</div></article>',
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
  const lines = [
    `${result.pages} pages, ${caps}. Change consumers and draft feeds settled in ${result.settleSeconds} s before the first Stage.`,
    "",
    "| Stage | built | wall | ms/page | admin peak MB (container / process / generator) | admin CPU s | Postgres CPU s (throttled) | audit: wait + run, status | search index ready after |",
    "|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of result.runs) {
    const a = r.audit;
    lines.push(
      `| ${r.scenario} | ${planOf(r.buildPlan)} | ${seconds(r.wallMs)} s | ${(r.wallMs / r.pageCount).toFixed(2)} | ${r.admin?.peakMemoryMb ?? "–"} / ${r.adminPeakRssMb ?? "–"} / ${r.generatorPeakRssMb ?? "–"} | ${r.admin?.cpuSeconds ?? "–"} | ${r.postgres ? `${r.postgres.cpuSeconds} (${r.postgres.throttledSeconds})` : "–"} | ${a ? `${a.waitMs === null ? "–" : seconds(a.waitMs)} + ${a.runMs === null ? "–" : seconds(a.runMs)} s, ${a.status}${a.errorCode ? ` (${a.errorCode})` : ""}` : "none"} | ${a?.indexMs != null ? `${seconds(a.indexMs)} s` : "–"}${a?.indexFailed ? ` (${a.indexFailed} failed)` : ""} |`,
    );
  }
  lines.push(
    "",
    `| Stage | ${BREAKDOWN_PARTS.join(" | ")} |`,
    `|---|${BREAKDOWN_PARTS.map(() => "---").join("|")}|`,
  );
  for (const r of result.runs) {
    lines.push(
      `| ${r.scenario} | ${BREAKDOWN_PARTS.map((k) => seconds(r.breakdown[k])).join(" | ")} |`,
    );
  }
  for (const r of result.runs) {
    lines.push(
      "",
      `<details><summary>${r.scenario} (${r.runId}): statements and functions with the most time</summary>`,
      "",
      "| ms | read ms | calls | rows | database | statement |",
      "|---|---|---|---|---|---|",
      ...r.statements.map(
        (s) =>
          `| ${s.totalMs} | ${s.readMs} | ${s.calls} | ${s.rows} | ${s.database} | \`${s.query.replace(/\|/g, "\\|").replace(/`/g, "'")}\` |`,
      ),
      "",
      "| own ms | total ms | calls | function |",
      "|---|---|---|---|",
      ...r.functions.map((f) => `| ${f.selfMs} | ${f.totalMs} | ${f.calls} | ${f.name} |`),
      "",
      "</details>",
    );
  }
  return lines.join("\n");
}

/** The scenarios of `--sequence` (comma-separated), checked. */
export function parseSequence(text: string): Scenario[] {
  const known: readonly Scenario[] = ["cold", "header-menu", "one-page"];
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
  const settleTimeoutMs = Number(arg(argv, "--settle-timeout-minutes") ?? "120") * 60_000;
  const auditTimeoutMs = Number(arg(argv, "--audit-timeout-minutes") ?? "60") * 60_000;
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
    let settled: number;
    try {
      settled = await settle(pg, pgPostgres, baseUrl, settleTimeoutMs);
    } catch (e) {
      if (e instanceof SettleTimeout && diagnosticsPath) {
        writeFileSync(diagnosticsPath, `${JSON.stringify(e.diagnostics, null, 2)}\n`);
        console.error(
          `[scenarios] the consumers did not settle; diagnostics in ${diagnosticsPath}`,
        );
      }
      throw e;
    }
    console.log(`[scenarios] change consumers and draft feeds settled in ${settled} s`);
    const out = arg(argv, "--out");
    // `--append`: the runs (and the first settle) an earlier call of the same
    // job wrote, so the job can upload what it has between its calls.
    const earlier =
      argv.includes("--append") && out && existsSync(out)
        ? (JSON.parse(readFileSync(out, "utf8")) as ScenarioResult)
        : null;
    const settleSeconds = earlier?.settleSeconds ?? settled;
    const result = async (runs: readonly ScenarioRun[]): Promise<ScenarioResult> => ({
      pages: fixture.pages,
      postgresCpus: await cpusOf(containers.postgres),
      adminCpus: await cpusOf(containers.admin),
      settleSeconds,
      runs,
    });
    const runs: ScenarioRun[] = [...(earlier?.runs ?? [])];
    if (settleOnly) {
      if (out) writeFileSync(out, `${JSON.stringify(await result(runs), null, 2)}\n`);
      return await result(runs);
    }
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
      const admin = await watchContainer(containers.admin);
      const postgres = await watchContainer(containers.postgres);
      let stage: FinishedStage;
      let adminUse: ContainerUse | null;
      let postgresUse: ContainerUse | null;
      try {
        stage = await stageUntilDone(pg, tool, fixture.pages);
      } finally {
        adminUse = await admin.stop();
        postgresUse = await postgres.stop();
      }
      const statements = await topStatements(pgPostgres, 10);
      const functions = functionsBetween(functionsBefore, await functionCounters(pg), 10);
      const ownPhases = stage.phases.filter(
        (p) => !p.phase.replace(/^deploy\./, "").startsWith("generator"),
      );
      const generator = stage.phases.find((p) => p.phase.replace(/^deploy\./, "") === "generator");
      const run: Omit<ScenarioRun, "audit"> = {
        scenario,
        runId: stage.runId,
        wallMs: stage.wallMs,
        pageCount: stage.pageCount,
        buildPlan: stage.buildPlan,
        breakdown: breakdownOf(stage.phases),
        phases: stage.phases,
        adminPeakRssMb: Math.max(0, ...ownPhases.map((p) => p.peakRssMb ?? 0)) || null,
        generatorPeakRssMb: generator?.peakRssMb ?? null,
        admin: adminUse,
        postgres: postgresUse,
        statements,
        functions,
      };
      console.log(
        `[scenarios] ${scenario}: ${stage.pageCount} pages in ${stage.wallMs} ms, plan ${JSON.stringify(stage.buildPlan).slice(0, 200)}`,
      );
      const audit = await awaitAudit(pg, baseUrl, stage.runId, auditTimeoutMs, containers);
      console.log(`[scenarios] ${scenario}: audit ${JSON.stringify(audit)}`);
      runs.push({ ...run, audit });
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
