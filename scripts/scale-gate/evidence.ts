// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 — load evidence for PR #1854, on the evidence branch only
 * (perf/1772-load-evidence; never merged). What the scale-gate load reads
 * beside its timings to compare admin pool shapes on a db-f1-micro-sized
 * database:
 *
 * - the admin's deep health check, probed on a fixed schedule;
 * - the database's backends and the container's memory and swap;
 * - what each backend holds once the load is over (memory contexts and the
 *   process's own counters);
 * - Stages one after the other for the whole load, driven as an MCP agent
 *   drives them (stage_changes, then get_quality_audit);
 * - the pool's error and back-pressure lines in the admin log, quoted.
 */

import { readFileSync } from "node:fs";
import { dockerExec, psqlInContainer } from "./observe.ts";

function nearestRank(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1] ?? 0;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- health

/** One probe of the health endpoint. */
export interface HealthProbe {
  /** Seconds since the load started. */
  readonly atS: number;
  /** The HTTP status, or 0 when no answer came (see `failure`). */
  readonly status: number;
  readonly ms: number;
  /** `error.kind` of a 503's body. */
  readonly kind?: string;
  /** Why no answer came: `timeout` or the fetch error. */
  readonly failure?: string;
}

/** The health probes of a run. */
export interface HealthSummary {
  readonly url: string;
  readonly intervalSeconds: number;
  readonly probeTimeoutMs: number;
  readonly probes: number;
  readonly ok200: number;
  readonly status503: number;
  /** Per `error.kind` of the 503 answers. */
  readonly errorKinds: Record<string, number>;
  /** Probes that got no 200 and no 503: per status or failure. */
  readonly otherNon200: Record<string, number>;
  /** The longest run of probes in a row (by start time) that did not answer 200. */
  readonly longestNon200Run: number;
  readonly latencyMs: { readonly p50: number; readonly p95: number; readonly max: number };
  readonly samples: readonly HealthProbe[];
}

/** Summarise probes (ordered by start time). */
export function summariseHealth(
  url: string,
  intervalSeconds: number,
  probeTimeoutMs: number,
  probes: readonly HealthProbe[],
): HealthSummary {
  const errorKinds: Record<string, number> = {};
  const otherNon200: Record<string, number> = {};
  let longest = 0;
  let run = 0;
  for (const p of probes) {
    if (p.status === 200) {
      run = 0;
      continue;
    }
    run += 1;
    longest = Math.max(longest, run);
    if (p.status === 503) {
      const k = p.kind ?? "(no error.kind)";
      errorKinds[k] = (errorKinds[k] ?? 0) + 1;
    } else {
      const k = p.status === 0 ? (p.failure ?? "no answer") : `HTTP ${p.status}`;
      otherNon200[k] = (otherNon200[k] ?? 0) + 1;
    }
  }
  const ms = probes.map((p) => p.ms).sort((a, b) => a - b);
  return {
    url,
    intervalSeconds,
    probeTimeoutMs,
    probes: probes.length,
    ok200: probes.filter((p) => p.status === 200).length,
    status503: probes.filter((p) => p.status === 503).length,
    errorKinds,
    otherNon200,
    longestNon200Run: longest,
    latencyMs: {
      p50: Math.round(nearestRank(ms, 50)),
      p95: Math.round(nearestRank(ms, 95)),
      max: Math.round(ms.at(-1) ?? 0),
    },
    samples: probes,
  };
}

/**
 * Probe `url` every `intervalSeconds` on a fixed schedule (a probe that is
 * slow does not delay the next one) until `stop()`.
 */
export function startHealthProbe(
  url: string,
  intervalSeconds: number,
  probeTimeoutMs: number,
): { stop: () => Promise<HealthSummary> } {
  const started = Date.now();
  const probes: HealthProbe[] = [];
  const inFlight: Promise<void>[] = [];
  let stopped = false;
  const probe = async (index: number): Promise<void> => {
    const t0 = performance.now();
    const atS = Math.round((Date.now() - started) / 100) / 10;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(probeTimeoutMs) });
      const text = await res.text();
      const ms = performance.now() - t0;
      let kind: string | undefined;
      if (res.status !== 200) {
        try {
          kind = (JSON.parse(text) as { error?: { kind?: string } }).error?.kind;
        } catch {
          kind = undefined;
        }
      }
      probes[index] = { atS, status: res.status, ms, ...(kind ? { kind } : {}) };
    } catch (e) {
      const name = (e as Error).name;
      probes[index] = {
        atS,
        status: 0,
        ms: performance.now() - t0,
        failure:
          name === "TimeoutError" || name === "AbortError"
            ? "timeout"
            : (e as Error).message.slice(0, 80),
      };
    }
  };
  const loop = (async () => {
    let i = 0;
    while (!stopped) {
      inFlight.push(probe(i));
      i += 1;
      const next = started + i * intervalSeconds * 1000;
      while (!stopped && Date.now() < next) await sleep(Math.min(250, next - Date.now()));
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      await loop;
      await Promise.all(inFlight);
      return summariseHealth(url, intervalSeconds, probeTimeoutMs, probes);
    },
  };
}

// -------------------------------------------------------------- database

/** One reading of the database container. */
export interface PgSample {
  readonly atS: number;
  /** Client backends (the sampler's own connection left out). */
  readonly backends: number;
  readonly active: number;
  readonly idleInTransaction: number;
  /** Client backends per `database/role`. */
  readonly byDatabaseRole: Record<string, number>;
  /** cgroup v2 `memory.current` / `memory.swap.current`, bytes; null when unreadable. */
  readonly memoryBytes: number | null;
  readonly swapBytes: number | null;
  readonly anonBytes: number | null;
  readonly fileBytes: number | null;
  readonly shmemBytes: number | null;
}

/** The database container over a run. */
export interface PgSummary {
  readonly container: string;
  readonly intervalSeconds: number;
  readonly samples: number;
  /** Readings that failed (the database did not answer the sampler in time). */
  readonly failedSamples: number;
  readonly sampleFailures: readonly string[];
  readonly peakBackends: number;
  readonly meanBackends: number;
  readonly peakActive: number;
  readonly peakIdleInTransaction: number;
  /** The most client backends seen at once, per `database/role`. */
  readonly peakByDatabaseRole: Record<string, number>;
  readonly memoryMaxBytes: number | null;
  readonly swapMaxBytes: number | null;
  /** Peak of the sampled `memory.current` / `memory.swap.current`, MB. */
  readonly peakMemoryMb: number | null;
  readonly peakSwapMb: number | null;
  readonly peakAnonMb: number | null;
  /** The kernel's own high-water marks at the end (`memory.peak`, `memory.swap.peak`), MB; null when the kernel has none. */
  readonly kernelPeakMemoryMb: number | null;
  readonly kernelPeakSwapMb: number | null;
  /** `memory.events` at the end: times the limit was hit, OOM kills. */
  readonly memoryEvents: Record<string, number>;
  /** Whether Postgres restarted during the run (its postmaster's start time changed). */
  readonly postmasterRestarts: number;
  readonly series: readonly PgSample[];
}

const MB = 1024 * 1024;
const toMb = (b: number | null) => (b === null ? null : Math.round((b / MB) * 10) / 10);

const CGROUP_READ = [
  "sh",
  "-c",
  [
    'for f in memory.current memory.swap.current memory.peak memory.swap.peak memory.max memory.swap.max; do printf "%s " "$f"; cat "/sys/fs/cgroup/$f" 2>/dev/null || echo NA; done',
    "grep -E '^(anon|file|shmem) ' /sys/fs/cgroup/memory.stat",
    "sed 's/^/event_/' /sys/fs/cgroup/memory.events",
  ].join("; "),
];

function parseCgroup(text: string): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const line of text.split("\n")) {
    const [key, value] = line.trim().split(/\s+/);
    if (!key || value === undefined) continue;
    out[key] = /^\d+$/.test(value) ? Number(value) : null;
  }
  return out;
}

const ACTIVITY_SQL = `SELECT json_build_object(
  'started', (SELECT pg_postmaster_start_time()::text),
  'backends', (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()),
  'active', (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND state = 'active'),
  'idleInTransaction', (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'),
  'byDatabaseRole', (SELECT coalesce(json_object_agg(k, n), '{}'::json) FROM (
     SELECT coalesce(datname, '-') || '/' || coalesce(usename, '-') AS k, count(*) AS n
       FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() GROUP BY 1) t))`;

/**
 * Sample the database container's backends and memory every
 * `intervalSeconds` until `stop()`. A reading that fails (the server at
 * its connection limit, or too slow to answer) is counted, not fatal: the
 * runs this is for push the server past what it holds.
 */
export function startPgSampler(
  container: string,
  intervalSeconds: number,
): { stop: () => Promise<PgSummary> } {
  const started = Date.now();
  const series: PgSample[] = [];
  const failures: string[] = [];
  let failed = 0;
  let stopped = false;
  let lastCgroup: Record<string, number | null> = {};
  const postmasterStarts = new Set<string>();
  const read = async (): Promise<void> => {
    const atS = Math.round((Date.now() - started) / 100) / 10;
    try {
      const [activity, cgroup] = await Promise.all([
        psqlInContainer(container, ACTIVITY_SQL),
        dockerExec(container, CGROUP_READ),
      ]);
      const a = JSON.parse(activity.trim()) as {
        started: string;
        backends: number;
        active: number;
        idleInTransaction: number;
        byDatabaseRole: Record<string, number>;
      };
      postmasterStarts.add(a.started);
      lastCgroup = parseCgroup(cgroup);
      series.push({
        atS,
        backends: a.backends,
        active: a.active,
        idleInTransaction: a.idleInTransaction,
        byDatabaseRole: a.byDatabaseRole,
        memoryBytes: lastCgroup["memory.current"] ?? null,
        swapBytes: lastCgroup["memory.swap.current"] ?? null,
        anonBytes: lastCgroup.anon ?? null,
        fileBytes: lastCgroup.file ?? null,
        shmemBytes: lastCgroup.shmem ?? null,
      });
    } catch (e) {
      failed += 1;
      if (failures.length < 6) failures.push(`${atS} s: ${(e as Error).message.slice(0, 240)}`);
    }
  };
  const loop = (async () => {
    while (!stopped) {
      await read();
      const until = Date.now() + intervalSeconds * 1000;
      while (!stopped && Date.now() < until) await sleep(250);
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      await loop;
      await read();
      const peak = (f: (s: PgSample) => number | null): number | null => {
        const values = series.map(f).filter((v): v is number => v !== null);
        return values.length > 0 ? Math.max(...values) : null;
      };
      const peakByDatabaseRole: Record<string, number> = {};
      for (const s of series) {
        for (const [k, n] of Object.entries(s.byDatabaseRole)) {
          peakByDatabaseRole[k] = Math.max(peakByDatabaseRole[k] ?? 0, n);
        }
      }
      const memoryEvents: Record<string, number> = {};
      for (const [k, v] of Object.entries(lastCgroup)) {
        if (k.startsWith("event_") && v !== null) memoryEvents[k.slice("event_".length)] = v;
      }
      return {
        container,
        intervalSeconds,
        samples: series.length,
        failedSamples: failed,
        sampleFailures: failures,
        peakBackends: peak((s) => s.backends) ?? 0,
        meanBackends:
          series.length > 0
            ? Math.round((series.reduce((t, s) => t + s.backends, 0) / series.length) * 10) / 10
            : 0,
        peakActive: peak((s) => s.active) ?? 0,
        peakIdleInTransaction: peak((s) => s.idleInTransaction) ?? 0,
        peakByDatabaseRole,
        memoryMaxBytes: lastCgroup["memory.max"] ?? null,
        swapMaxBytes: lastCgroup["memory.swap.max"] ?? null,
        peakMemoryMb: toMb(peak((s) => s.memoryBytes)),
        peakSwapMb: toMb(peak((s) => s.swapBytes)),
        peakAnonMb: toMb(peak((s) => s.anonBytes)),
        kernelPeakMemoryMb: toMb(lastCgroup["memory.peak"] ?? null),
        kernelPeakSwapMb: toMb(lastCgroup["memory.swap.peak"] ?? null),
        memoryEvents,
        postmasterRestarts: Math.max(0, postmasterStarts.size - 1),
        series,
      };
    },
  };
}

/** What one backend holds, read once the load is over. */
export interface BackendMemory {
  readonly pid: number;
  readonly database: string;
  readonly role: string;
  /** Seconds the connection has been open. */
  readonly ageSeconds: number;
  /** `pg_log_backend_memory_contexts`: the "Grand total" line, bytes; null when the backend logged none in time. */
  readonly contextsTotalBytes: number | null;
  readonly contextsUsedBytes: number | null;
  /** Prepared statements' and cached plans' share is in here: contexts named CachedPlan*, bytes total (the first 100 children Postgres logs by name, the rest only in the grand total). */
  readonly cachedPlanContexts: number | null;
  /** `/proc/<pid>/smaps_rollup`, kB: private anonymous memory in RAM, and the process's swapped memory. */
  readonly pssAnonKb: number | null;
  readonly swapPssKb: number | null;
  readonly rssKb: number | null;
}

/** The backends' memory of a run, with a summary per `database/role`. */
export interface BackendMemorySummary {
  readonly method: string;
  readonly backends: readonly BackendMemory[];
  readonly perDatabaseRole: Record<
    string,
    {
      readonly backends: number;
      /** Memory contexts, MB: total of each backend's "Grand total". */
      readonly contextsTotalMb: { median: number; max: number; sum: number } | null;
      readonly contextsUsedMb: { median: number; max: number; sum: number } | null;
      /** Private anonymous memory in RAM plus swapped, MB per backend. */
      readonly privateMb: { median: number; max: number; sum: number } | null;
    }
  >;
}

const GRAND_TOTAL =
  /\[(\d+)\] LOG:\s+Grand total: (\d+) bytes in \d+ blocks; \d+ free \(\d+ chunks\); (\d+) used/;
const CONTEXT_LINE = /\[(\d+)\] LOG:\s+level: \d+; (\S+?):? .*?(\d+) total in \d+ blocks/;

function stats(values: readonly number[]): { median: number; max: number; sum: number } | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const r = (x: number) => Math.round(x * 10) / 10;
  return {
    median: r(nearestRank(sorted, 50)),
    max: r(sorted.at(-1) ?? 0),
    sum: r(sorted.reduce((t, x) => t + x, 0)),
  };
}

/**
 * What every client backend holds right now: the sum of its memory
 * contexts, asked through `pg_log_backend_memory_contexts(pid)` as the
 * container's superuser and read from the server log, and the process's
 * own `smaps_rollup`. Call it once the load is over (the admin's pools
 * stay open for their idle time).
 *
 * @param pgLog the server log the collector writes (read from its end)
 */
export async function readBackendMemory(
  container: string,
  pgLog: string | null,
): Promise<BackendMemorySummary> {
  const from = pgLog ? readFileSync(pgLog).length : 0;
  const listed = await psqlInContainer(
    container,
    `SELECT coalesce(json_agg(t), '[]') FROM (
       SELECT pid, coalesce(datname, '-') AS database, coalesce(usename, '-') AS role,
              round(extract(epoch FROM now() - backend_start))::int AS "ageSeconds",
              pg_log_backend_memory_contexts(pid) AS asked
         FROM pg_stat_activity
        WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()) t`,
  );
  const rows = JSON.parse(listed.trim() || "[]") as {
    pid: number;
    database: string;
    role: string;
    ageSeconds: number;
  }[];
  const smaps = await dockerExec(
    container,
    [
      "sh",
      "-c",
      'for p in "$@"; do echo "pid $p"; grep -E "^(Rss|Pss_Anon|SwapPss):" "/proc/$p/smaps_rollup" 2>/dev/null; done',
      "sh",
      ...rows.map((r) => String(r.pid)),
    ],
    // As the server's own user: root in the container has no CAP_SYS_PTRACE,
    // and reading another user's smaps needs it.
    "postgres",
  ).catch((e) => `failed ${(e as Error).message}`);
  const proc = new Map<number, Record<string, number>>();
  let current: Record<string, number> | null = null;
  for (const line of smaps.split("\n")) {
    const pid = /^pid (\d+)/.exec(line)?.[1];
    if (pid) {
      current = {};
      proc.set(Number(pid), current);
      continue;
    }
    const m = /^(\w+):\s+(\d+) kB/.exec(line);
    if (m && current) current[m[1] as string] = Number(m[2]);
  }
  // The backends write their contexts at their next interrupt check; a
  // busy fifth of a core takes a moment.
  const totals = new Map<number, { total: number; used: number }>();
  const cached = new Map<number, number>();
  if (pgLog) {
    for (let waited = 0; waited < 30 && totals.size < rows.length; waited += 1) {
      await sleep(1000);
      const text = readFileSync(pgLog).subarray(from).toString("utf8");
      totals.clear();
      cached.clear();
      for (const line of text.split("\n")) {
        const g = GRAND_TOTAL.exec(line);
        if (g) {
          totals.set(Number(g[1]), { total: Number(g[2]), used: Number(g[3]) });
          continue;
        }
        const c = CONTEXT_LINE.exec(line);
        if (c && (c[2] as string).startsWith("CachedPlan")) {
          cached.set(Number(c[1]), (cached.get(Number(c[1])) ?? 0) + Number(c[3]));
        }
      }
    }
  }
  const backends: BackendMemory[] = rows.map((r) => ({
    pid: r.pid,
    database: r.database,
    role: r.role,
    ageSeconds: r.ageSeconds,
    contextsTotalBytes: totals.get(r.pid)?.total ?? null,
    contextsUsedBytes: totals.get(r.pid)?.used ?? null,
    cachedPlanContexts: totals.has(r.pid) ? (cached.get(r.pid) ?? 0) : null,
    pssAnonKb: proc.get(r.pid)?.Pss_Anon ?? null,
    swapPssKb: proc.get(r.pid)?.SwapPss ?? null,
    rssKb: proc.get(r.pid)?.Rss ?? null,
  }));
  const perDatabaseRole: BackendMemorySummary["perDatabaseRole"] = {};
  for (const key of new Set(backends.map((b) => `${b.database}/${b.role}`))) {
    const mine = backends.filter((b) => `${b.database}/${b.role}` === key);
    const num = (f: (b: BackendMemory) => number | null) =>
      mine.map(f).filter((v): v is number => v !== null);
    perDatabaseRole[key] = {
      backends: mine.length,
      contextsTotalMb: stats(num((b) => b.contextsTotalBytes).map((v) => v / MB)),
      contextsUsedMb: stats(num((b) => b.contextsUsedBytes).map((v) => v / MB)),
      privateMb: stats(
        num((b) =>
          b.pssAnonKb === null && b.swapPssKb === null
            ? null
            : (b.pssAnonKb ?? 0) + (b.swapPssKb ?? 0),
        ).map((v) => v / 1024),
      ),
    };
  }
  return {
    method:
      "memory contexts: pg_log_backend_memory_contexts(pid) as the container's superuser, the 'Grand total' line of each backend in the server log; private memory: Pss_Anon + SwapPss of /proc/<pid>/smaps_rollup inside the container; both read once the load was over",
    backends,
    perDatabaseRole,
  };
}

// ----------------------------------------------------------------- stages

/** One Stage the loop asked for. */
export interface StageRecord {
  readonly n: number;
  /** Seconds since the load started when `stage_changes` was sent. */
  readonly startedAtS: number;
  readonly deployRunId: string | null;
  /** How `stage_changes` answered: the first 240 characters. */
  readonly answer: string;
  /** Seconds until `stage_changes` answered. */
  readonly answerSeconds: number;
  readonly build: "succeeded" | "failed" | "nothing-to-stage" | "refused" | "unfinished";
  /** Seconds from sending `stage_changes` until the build was seen finished (polled every `pollSeconds`). */
  readonly buildSeenAfterSeconds: number | null;
  /** The build's own time as get_stage_status reports it ("Succeeded in …"). */
  readonly buildReported: string | null;
  readonly audit: string | null;
  /** Seconds from sending `stage_changes` until the audit left queued / running. */
  readonly auditSeenAfterSeconds: number | null;
  readonly calls: number;
  readonly refused429: number;
  readonly errors: readonly string[];
}

/** The Stage loop of a run. */
export interface StageLoopSummary {
  readonly asked: number;
  readonly buildsSucceeded: number;
  readonly buildsFailed: number;
  readonly unfinished: number;
  readonly auditsSettled: number;
  readonly calls: number;
  readonly refused429: number;
  readonly pollSeconds: number;
  readonly stages: readonly StageRecord[];
}

function retryAfter(body: string): number {
  const n = Number.parseInt(/Wait (\d+) s\b/.exec(body)?.[1] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 5;
}

/**
 * Stage in a loop until `deadline()`, as an MCP agent without the
 * operator's chat does: `stage_changes` for all of the operator's open
 * chats (it waits about 50 s, then answers "still running"), the build's
 * state through `get_stage_status`, then `get_quality_audit` until the
 * audit settled, and the next Stage at once. A Stage in flight when the
 * load ends is followed for `graceSeconds` more.
 */
export async function runStageLoop(opts: {
  readonly baseUrl: string;
  readonly token: string;
  readonly deadline: () => number;
  readonly graceSeconds: number;
  readonly pollSeconds: number;
  readonly callTimeoutMs: number;
  readonly loadStartedMs: number;
}): Promise<StageLoopSummary> {
  const headers = { "content-type": "application/json", "x-caelo-mcp-token": opts.token };
  const hardStop = () => opts.deadline() + opts.graceSeconds * 1000;
  let calls = 0;
  let refused = 0;
  const stages: StageRecord[] = [];
  let chatSessionId = "";
  for (;;) {
    const opened = await fetch(`${opts.baseUrl}/api/mcp/session`, {
      method: "POST",
      headers,
      body: JSON.stringify({ newSession: true, title: "Scale-gate stage loop" }),
      signal: AbortSignal.timeout(opts.callTimeoutMs),
    });
    if (opened.status === 429) {
      refused += 1;
      if (Date.now() >= hardStop())
        throw new Error("stage loop: the session open was refused (429) until the end");
      await sleep(retryAfter(await opened.text()) * 1000);
      continue;
    }
    if (!opened.ok) {
      throw new Error(`stage loop: open session ${opened.status} ${await opened.text()}`);
    }
    chatSessionId = ((await opened.json()) as { chatSessionId: string }).chatSessionId;
    break;
  }

  /** One tool call; a 429 is waited out and sent again. Null content = the call failed (`error`). */
  const call = async (
    toolName: string,
    args: unknown,
    counters: { calls: number; refused: number; errors: string[] },
  ): Promise<string | null> => {
    for (;;) {
      calls += 1;
      counters.calls += 1;
      try {
        const res = await fetch(`${opts.baseUrl}/api/mcp/tool`, {
          method: "POST",
          headers,
          body: JSON.stringify({ toolName, args, chatSessionId }),
          signal: AbortSignal.timeout(opts.callTimeoutMs),
        });
        const text = await res.text();
        if (res.status === 429) {
          refused += 1;
          counters.refused += 1;
          if (Date.now() >= hardStop()) return null;
          await sleep(retryAfter(text) * 1000);
          continue;
        }
        if (!res.ok) {
          counters.errors.push(`${toolName}: HTTP ${res.status} ${text.slice(0, 600)}`);
          return null;
        }
        const body = JSON.parse(text) as { ok: boolean; content: string };
        if (!body.ok) {
          counters.errors.push(`${toolName}: ${body.content.slice(0, 600)}`);
          return null;
        }
        return body.content;
      } catch (e) {
        counters.errors.push(
          `${toolName}: ${(e as Error).name} ${(e as Error).message.slice(0, 200)}`,
        );
        return null;
      }
    }
  };

  while (Date.now() < opts.deadline()) {
    const counters = { calls: 0, refused: 0, errors: [] as string[] };
    const t0 = Date.now();
    const startedAtS = Math.round((t0 - opts.loadStartedMs) / 100) / 10;
    const since = () => Math.round((Date.now() - t0) / 100) / 10;
    const answer = await call("stage_changes", { scope: "all_my_chats" }, counters);
    const answerSeconds = since();
    const record = (
      r: Pick<
        StageRecord,
        "build" | "buildSeenAfterSeconds" | "buildReported" | "audit" | "auditSeenAfterSeconds"
      > & { deployRunId: string | null },
    ): void => {
      stages.push({
        n: stages.length + 1,
        startedAtS,
        answer: (answer ?? counters.errors.at(-1) ?? "").slice(0, 240),
        answerSeconds,
        calls: counters.calls,
        refused429: counters.refused,
        errors: counters.errors.slice(0, 6),
        ...r,
      });
    };
    const nothing = {
      buildSeenAfterSeconds: null,
      buildReported: null,
      audit: null,
      auditSeenAfterSeconds: null,
    };
    if (answer === null) {
      // The Stage was refused or failed: the reason is in `errors`.
      const runId = /run ([0-9a-f-]{36})/.exec(counters.errors.at(-1) ?? "")?.[1] ?? null;
      record({
        deployRunId: runId,
        build: /Stage failed/.test(counters.errors.at(-1) ?? "") ? "failed" : "refused",
        ...nothing,
      });
      await sleep(10_000);
      continue;
    }
    if (/Nothing to stage/.test(answer)) {
      record({ deployRunId: null, build: "nothing-to-stage", ...nothing });
      await sleep(10_000);
      continue;
    }
    const deployRunId =
      /deployRunId "([0-9a-f-]{36})"/.exec(answer)?.[1] ??
      /run ([0-9a-f-]{36})/.exec(answer)?.[1] ??
      null;
    if (!deployRunId) {
      counters.errors.push("stage_changes named no build run");
      record({ deployRunId: null, build: "unfinished", ...nothing });
      await sleep(10_000);
      continue;
    }
    // The build.
    let build: StageRecord["build"] = "unfinished";
    let buildSeenAfterSeconds: number | null = null;
    let buildReported: string | null = null;
    while (Date.now() < hardStop()) {
      const status = await call("get_stage_status", { deployRunId }, counters);
      if (status !== null) {
        const ok = /Succeeded in ([^(.\n]+?)(?: \(|\.|$)/m.exec(status);
        if (ok) {
          build = "succeeded";
          buildReported = (ok[1] as string).trim();
        } else if (/: Failed/.test(status)) {
          build = "failed";
          buildReported = status.slice(0, 400);
        }
        if (build !== "unfinished") {
          buildSeenAfterSeconds = since();
          break;
        }
      }
      await sleep(opts.pollSeconds * 1000);
    }
    // Its audit, as the agent is told to read it (the call waits up to ~50 s).
    let audit: string | null = null;
    let auditSeenAfterSeconds: number | null = null;
    if (build === "succeeded") {
      while (Date.now() < hardStop()) {
        const read = await call("get_quality_audit", { deployRunId }, counters);
        const status =
          read === null
            ? null
            : /^audit [0-9a-f-]{36} \(deploy run [0-9a-f-]{36}\) — (\w+)/.exec(read)?.[1];
        if (status && status !== "queued" && status !== "running") {
          audit = status;
          auditSeenAfterSeconds = since();
          break;
        }
        if (read === null) await sleep(opts.pollSeconds * 1000);
        else if (!status) {
          // No audit row for this run (yet): read again after a pause.
          audit = `no audit: ${read.slice(0, 160)}`;
          await sleep(opts.pollSeconds * 1000);
        }
      }
    }
    record({
      deployRunId,
      build,
      buildSeenAfterSeconds,
      buildReported,
      audit,
      auditSeenAfterSeconds,
    });
  }
  return {
    asked: stages.length,
    buildsSucceeded: stages.filter((s) => s.build === "succeeded").length,
    buildsFailed: stages.filter((s) => s.build === "failed").length,
    unfinished: stages.filter((s) => s.build === "unfinished").length,
    auditsSettled: stages.filter((s) => s.auditSeenAfterSeconds !== null).length,
    calls,
    refused429: refused,
    pollSeconds: opts.pollSeconds,
    stages,
  };
}

/** A build or audit run as the database recorded it. */
export interface RecordedRuns {
  readonly builds: readonly unknown[];
  readonly audits: readonly unknown[];
}

/** The build runs and audits the database recorded since `sinceIso`, read as the container's superuser. */
export async function readRecordedRuns(container: string, sinceIso: string): Promise<RecordedRuns> {
  const builds = await psqlInContainer(
    container,
    `SELECT coalesce(json_agg(t ORDER BY t."startedAt"), '[]') FROM (
       SELECT r.id, dt.name AS target, r.build_kind AS kind, r.status,
              r.started_at AS "startedAt", r.finished_at AS "finishedAt",
              round(extract(epoch FROM (r.finished_at - r.started_at))::numeric, 1)::float AS seconds,
              r.page_count AS pages, r.file_count AS files, left(r.error_message, 400) AS error,
              r.phase_timings AS phases
         FROM deploy_runs r JOIN deploy_targets dt ON dt.id = r.target_id
        WHERE r.started_at >= '${sinceIso}'::timestamptz) t`,
    "cms_admin",
  );
  const audits = await psqlInContainer(
    container,
    `SELECT coalesce(json_agg(t ORDER BY t."createdAt"), '[]') FROM (
       SELECT a.id, a.deploy_run_id AS "deployRunId", a.status, a.error_code AS "errorCode",
              left(a.error_message, 400) AS error, a.problem_count AS problems,
              a.created_at AS "createdAt", a.started_at AS "startedAt", a.finished_at AS "finishedAt",
              round(extract(epoch FROM (a.finished_at - a.created_at))::numeric, 1)::float AS "secondsFromQueued",
              (a.classification->>'auditNeeded') AS "lighthouseNeeded",
              cardinality(a.target_page_ids) AS "lighthousePages"
         FROM quality_audit_runs a WHERE a.created_at >= '${sinceIso}'::timestamptz) t`,
    "cms_admin",
  );
  return {
    builds: JSON.parse(builds.trim() || "[]") as unknown[],
    audits: JSON.parse(audits.trim() || "[]") as unknown[],
  };
}

// ------------------------------------------------------------- admin log

/** What the admin log says about the pools during the load. */
export interface PoolLogSummary {
  /** Lines naming a pool that had no free connection, per pool (`admin` / `public`). */
  readonly acquireTimeoutLines: Record<string, number>;
  /** Of those: the pool was full ("all N of its connections are in use") or a connection did not open ("so the pool is not full"). */
  readonly acquireTimeoutShape: Record<string, number>;
  readonly acquireTimeoutQuotes: readonly string[];
  /** `[mcp] back-pressure: the admin database pool is saturated` lines (logged once per 30 s window). */
  readonly backPressureLines: number;
  readonly backPressureQuotes: readonly string[];
  /** Other database trouble: "too many clients", "remaining connection slots", statement timeouts, terminated connections. */
  readonly otherDatabaseLines: Record<string, number>;
  readonly otherDatabaseQuotes: readonly string[];
}

const ACQUIRE = /the (admin|public) database pool had no free connection/;
const OTHER_DB: readonly [string, RegExp][] = [
  [
    "too many clients / connection slots",
    /too many clients|remaining connection slots|too many connections for role/i,
  ],
  ["statement timeout", /canceling statement due to statement timeout|statement timeout/i],
  [
    "connection lost",
    /terminating connection|Connection closed|connection terminated|ECONNRESET|ERR_POSTGRES_CONNECTION_CLOSED/i,
  ],
  ["DatabaseUnresponsive", /DatabaseUnresponsiveError|\[health\] database check failed/],
  ["out of memory", /out of memory/i],
];

/** Read `text` (the admin log of the load) for the pools' error and back-pressure lines. */
export function summarisePoolLog(text: string): PoolLogSummary {
  const lines = text.split("\n");
  const acquireTimeoutLines: Record<string, number> = {};
  const acquireTimeoutShape: Record<string, number> = {};
  const acquireTimeoutQuotes: string[] = [];
  const seenAcquire = new Set<string>();
  let backPressureLines = 0;
  const backPressureQuotes: string[] = [];
  const otherDatabaseLines: Record<string, number> = {};
  const otherDatabaseQuotes: string[] = [];
  const seenOther = new Set<string>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const pool = ACQUIRE.exec(line)?.[1];
    if (pool) {
      acquireTimeoutLines[pool] = (acquireTimeoutLines[pool] ?? 0) + 1;
      const shape = /so the pool is not full/.test(line)
        ? `${pool}: a connection did not open in time`
        : /connections are in use/.test(line)
          ? `${pool}: every connection in use`
          : `${pool}: other`;
      acquireTimeoutShape[shape] = (acquireTimeoutShape[shape] ?? 0) + 1;
      // One quote per shape and requester first, so three quotes differ.
      const key = `${shape} ${/for (\S+) within/.exec(line)?.[1] ?? ""}`;
      if (acquireTimeoutQuotes.length < 4 && !seenAcquire.has(key)) {
        seenAcquire.add(key);
        acquireTimeoutQuotes.push(line.trim().slice(0, 1500));
      }
      continue;
    }
    if (line.includes("[mcp] back-pressure: the admin database pool is saturated")) {
      backPressureLines += 1;
      // Spread the quotes over the run: the first, then every fourth.
      if (backPressureQuotes.length < 3 && (backPressureLines - 1) % 4 === 0) {
        let end = i + 1;
        while (end < lines.length && end < i + 60 && !/^\}/.test(lines[end] as string)) end += 1;
        backPressureQuotes.push(
          lines
            .slice(i, Math.min(lines.length, end + 1))
            .join("\n")
            .slice(0, 3000),
        );
      }
      continue;
    }
    for (const [name, pattern] of OTHER_DB) {
      if (!pattern.test(line)) continue;
      otherDatabaseLines[name] = (otherDatabaseLines[name] ?? 0) + 1;
      if (!seenOther.has(name) || otherDatabaseQuotes.length < 3) {
        if (otherDatabaseQuotes.length < 8 && !seenOther.has(`${name}:${line.slice(0, 60)}`)) {
          seenOther.add(name);
          seenOther.add(`${name}:${line.slice(0, 60)}`);
          otherDatabaseQuotes.push(`${name}: ${line.trim().slice(0, 500)}`);
        }
      }
      break;
    }
  }
  return {
    acquireTimeoutLines,
    acquireTimeoutShape,
    acquireTimeoutQuotes,
    backPressureLines,
    backPressureQuotes,
    otherDatabaseLines,
    otherDatabaseQuotes,
  };
}
