// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — where a measured Stage's resources went, phase by phase.
 *
 * A timeline samples both containers' cgroup v2 counters twice a second
 * (`cpu.stat`, `memory.current`, `memory.stat`, `io.stat`), read from the host's
 * cgroup tree, so the reads cost the capped containers nothing (a
 * `docker exec` would run inside their quota). Where the host's tree is
 * not readable it falls back to `docker exec` once a second and says so.
 *
 * The run's top-level phases (`deploy_runs.phase_timings`) are laps of one
 * clock that starts at the run's `started_at`, so laid out from there they
 * give each phase its window on the timeline ({@link runWindows}): the
 * containers' CPU in the window, the throttled time and the highest memory
 * sampled. The generator's own phases interleave
 * batch by batch (a batch's reading, then its composing, …), so they get
 * no window: they carry the generator process's own CPU time and peak RSS
 * from its phase timer, and the database time under them is told by the
 * statement families.
 *
 * Every statement of the window is put in a family by the tables it
 * names ({@link familyOf}), so the families add up to all the statement
 * time `pg_stat_statements` saw. The trigger functions' time
 * (`pg_stat_user_functions`) runs inside the writes that fired them and
 * is reported beside the families, not added to them.
 */

import { existsSync, readFileSync } from "node:fs";
import { dockerExec, parseCpuStat } from "./observe.ts";
import type { RunPhase } from "./stage-client.ts";

/** One reading of a container's cgroup. */
export interface CgroupSample {
  /** When it was read (ms since the epoch). */
  readonly t: number;
  readonly usageUsec: number;
  readonly throttledUsec: number;
  readonly memoryBytes: number;
  /** Of `memoryBytes`, anonymous memory (the processes' own, not the page cache). */
  readonly anonBytes: number;
  /** Processes the kernel killed for memory in the cgroup since it started (`memory.events` oom_kill). */
  readonly oomKills: number;
  /**
   * The block I/O the cgroup issued to its devices since it started
   * (`io.stat`, every device added up): what reached a disk, not what the
   * page cache answered. Postgres' reads and writes per second over a
   * Stage are what Cloud SQL's disk metrics count.
   */
  readonly io: IoCounters;
}

/** The counters of a cgroup v2 `io.stat`, every device added up. */
export interface IoCounters {
  readonly readBytes: number;
  readonly writeBytes: number;
  readonly readOps: number;
  readonly writeOps: number;
}

/** A cgroup v2 `io.stat` added up over its devices (an empty file: no I/O yet). */
export function ioOf(ioStat: string): IoCounters {
  const sum = { readBytes: 0, writeBytes: 0, readOps: 0, writeOps: 0 };
  for (const line of ioStat.split("\n")) {
    if (line.trim() === "") continue;
    for (const field of line.trim().split(/\s+/).slice(1)) {
      const [key, value] = field.split("=");
      const n = Number(value);
      if (!Number.isFinite(n)) continue;
      if (key === "rbytes") sum.readBytes += n;
      else if (key === "wbytes") sum.writeBytes += n;
      else if (key === "rios") sum.readOps += n;
      else if (key === "wios") sum.writeOps += n;
    }
  }
  return sum;
}

/** Where a container's cgroup is read. */
export interface CgroupSource {
  readonly container: string;
  /** `host`: the host's cgroup tree; `exec`: `docker exec` in the container. */
  readonly via: "host" | "exec";
  read(): Promise<Omit<CgroupSample, "t">>;
}

/** `oom_kill` of a cgroup v2 `memory.events`: processes killed for memory. */
export function oomKillsOf(memoryEvents: string): number {
  const line = memoryEvents.split("\n").find((l) => l.startsWith("oom_kill "));
  if (!line) throw new Error(`memory.events has no oom_kill line: ${memoryEvents.slice(0, 200)}`);
  return Number(line.slice(9).trim());
}

/** `anon` of a cgroup v2 `memory.stat`, in bytes. */
export function anonOf(memoryStat: string): number {
  const line = memoryStat.split("\n").find((l) => l.startsWith("anon "));
  if (!line) throw new Error(`memory.stat has no anon line: ${memoryStat.slice(0, 200)}`);
  return Number(line.slice(5).trim());
}

function sampleOf(
  cpuStat: string,
  memoryCurrent: string,
  memoryStat: string,
  memoryEvents: string,
  ioStat: string,
) {
  const cpu = parseCpuStat(cpuStat);
  return {
    usageUsec: cpu.usageUsec,
    throttledUsec: cpu.throttledUsec,
    memoryBytes: Number(memoryCurrent.trim()),
    anonBytes: anonOf(memoryStat),
    oomKills: oomKillsOf(memoryEvents),
    io: ioOf(ioStat),
  };
}

async function command(args: readonly string[]): Promise<string> {
  const child = Bun.spawn([...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    Bun.readableStreamToText(child.stdout),
    Bun.readableStreamToText(child.stderr),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${args.join(" ")} exited ${code}: ${err.trim()}`);
  return out;
}

/**
 * The cgroup of `container`: its directory in the host's tree (from the
 * main process's `/proc/<pid>/cgroup`), else `docker exec`.
 */
export async function openCgroup(container: string): Promise<CgroupSource> {
  const pid = (await command(["docker", "inspect", "-f", "{{.State.Pid}}", container])).trim();
  const procFile = `/proc/${pid}/cgroup`;
  const line = existsSync(procFile)
    ? readFileSync(procFile, "utf8")
        .split("\n")
        .find((l) => l.startsWith("0::"))
    : undefined;
  const dir = line ? `/sys/fs/cgroup${line.slice(3).trim()}` : null;
  if (dir && existsSync(`${dir}/cpu.stat`)) {
    const file = (name: string) => Bun.file(`${dir}/${name}`).text();
    return {
      container,
      via: "host",
      read: async () => {
        const [cpu, current, stat, events, io] = await Promise.all([
          file("cpu.stat"),
          file("memory.current"),
          file("memory.stat"),
          file("memory.events"),
          // A cgroup without the io controller has no io.stat: no I/O counted.
          file("io.stat").catch(() => ""),
        ]);
        return sampleOf(cpu, current, stat, events, io);
      },
    };
  }
  return {
    container,
    via: "exec",
    read: async () => {
      const out = await dockerExec(container, [
        "sh",
        "-c",
        "cat /sys/fs/cgroup/cpu.stat; echo ---; cat /sys/fs/cgroup/memory.current; echo ---; cat /sys/fs/cgroup/memory.stat; echo ---; cat /sys/fs/cgroup/memory.events; echo ---; cat /sys/fs/cgroup/io.stat 2>/dev/null || true",
      ]);
      const [cpu = "", current = "", stat = "", events = "", io = ""] = out.split("---\n");
      return sampleOf(cpu, current, stat, events, io);
    },
  };
}

/** The samples of both containers over a stretch of the measurement. */
export interface TimelineSamples {
  readonly admin: readonly CgroupSample[];
  readonly postgres: readonly CgroupSample[];
  /** A read that failed (a container that died); the samples end there. */
  readonly errors: readonly string[];
}

/** Sample the containers' cgroups until {@link ResourceTimeline.stop}. */
export class ResourceTimeline {
  readonly #admin: CgroupSample[] = [];
  readonly #postgres: CgroupSample[] = [];
  readonly #errors: string[] = [];
  #stopped = false;
  #loop: Promise<void> = Promise.resolve();

  private constructor(
    readonly sources: {
      readonly admin: CgroupSource | null;
      readonly postgres: CgroupSource | null;
    },
  ) {}

  /** Start sampling; twice a second from the host's tree, once a second through `docker exec`. */
  static async start(sources: {
    admin: CgroupSource | null;
    postgres: CgroupSource | null;
  }): Promise<ResourceTimeline> {
    const timeline = new ResourceTimeline(sources);
    const slow = sources.admin?.via === "exec" || sources.postgres?.via === "exec";
    await timeline.#sample();
    timeline.#loop = (async () => {
      while (!timeline.#stopped) {
        await Bun.sleep(slow ? 1000 : 500);
        await timeline.#sample();
      }
    })();
    return timeline;
  }

  async #sample(): Promise<void> {
    const take = async (source: CgroupSource | null, into: CgroupSample[]) => {
      if (!source || this.#errors.some((e) => e.startsWith(`${source.container}:`))) return;
      try {
        into.push({ t: Date.now(), ...(await source.read()) });
      } catch (e) {
        this.#errors.push(`${source.container}: ${(e as Error).message}`);
      }
    };
    await Promise.all([
      take(this.sources.admin, this.#admin),
      take(this.sources.postgres, this.#postgres),
    ]);
  }

  /** The samples so far (sampling goes on). */
  snapshot(): TimelineSamples {
    return { admin: [...this.#admin], postgres: [...this.#postgres], errors: [...this.#errors] };
  }

  /**
   * The admin's own memory (anonymous: its processes', not the page cache)
   * at the last sample and the most since sampling began, MB: a Stage that
   * runs out of memory shows where it was going in its progress lines.
   */
  adminAnonMb(): { readonly now: number; readonly peak: number } | null {
    const last = this.#admin[this.#admin.length - 1];
    if (last === undefined) return null;
    let peak = 0;
    for (const s of this.#admin) peak = Math.max(peak, s.anonBytes);
    return { now: Math.round(last.anonBytes / 1048576), peak: Math.round(peak / 1048576) };
  }

  /**
   * The admin's own memory over the last `seconds` of samples, one figure
   * (MB) per `stepSeconds`: how a container that ran out of memory got there.
   */
  adminAnonCurve(seconds = 120, stepSeconds = 5): string {
    const last = this.#admin[this.#admin.length - 1];
    if (last === undefined) return "no sample of the admin";
    const from = last.t - seconds * 1000;
    const figures: number[] = [];
    let next = from;
    for (const s of this.#admin) {
      if (s.t < next) continue;
      figures.push(Math.round(s.anonBytes / 1048576));
      next = s.t + stepSeconds * 1000;
    }
    return `the admin's own memory over its last ${seconds} s, MB every ${stepSeconds} s: ${figures.join(", ")}`;
  }

  /** Processes the kernel killed for memory in each container since sampling began. */
  oomKillsSince(): { readonly admin: number; readonly postgres: number } {
    const since = (s: readonly CgroupSample[]) =>
      s.length === 0
        ? 0
        : (s[s.length - 1] as CgroupSample).oomKills - (s[0] as CgroupSample).oomKills;
    return { admin: since(this.#admin), postgres: since(this.#postgres) };
  }

  /** Stop sampling, after one last sample. */
  async stop(): Promise<TimelineSamples> {
    this.#stopped = true;
    await this.#loop;
    await this.#sample();
    return this.snapshot();
  }
}

type Counter = "usageUsec" | "throttledUsec" | keyof IoCounters;

const counterOf = (s: CgroupSample, key: Counter): number =>
  key === "usageUsec" || key === "throttledUsec" ? s[key] : s.io[key];

/** A counter's value at `t`, linear between the samples around it; null outside the samples. */
export function valueAt(samples: readonly CgroupSample[], t: number, key: Counter): number | null {
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (!first || !last || t < first.t - 1000 || t > last.t + 1000) return null;
  if (t <= first.t) return counterOf(first, key);
  if (t >= last.t) return counterOf(last, key);
  let lo = 0;
  let hi = samples.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((samples[mid] as CgroupSample).t <= t) lo = mid;
    else hi = mid;
  }
  const a = samples[lo] as CgroupSample;
  const b = samples[hi] as CgroupSample;
  const va = counterOf(a, key);
  const vb = counterOf(b, key);
  return b.t === a.t ? vb : va + ((vb - va) * (t - a.t)) / (b.t - a.t);
}

/** A container's CPU and memory over one window. */
export interface WindowUse {
  readonly cpuSeconds: number;
  readonly throttledSeconds: number;
  /** The highest `memory.current` sampled in the window (page cache included), MB. */
  readonly peakMemoryMb: number;
  /** The highest anonymous memory sampled in the window, MB. */
  readonly peakAnonMb: number;
  /** Block reads and writes that reached a disk in the window, per second, and their MB. */
  readonly readIops: number;
  readonly writeIops: number;
  readonly readMb: number;
  readonly writeMb: number;
}

const round1 = (v: number) => Math.round(v * 10) / 10;
const mb = (bytes: number) => Math.round(bytes / 2 ** 20);

/** A container's use over `[from, to]`; null when the samples do not cover it. */
export function useBetween(
  samples: readonly CgroupSample[],
  from: number,
  to: number,
): WindowUse | null {
  const u0 = valueAt(samples, from, "usageUsec");
  const u1 = valueAt(samples, to, "usageUsec");
  const t0 = valueAt(samples, from, "throttledUsec");
  const t1 = valueAt(samples, to, "throttledUsec");
  if (u0 === null || u1 === null || t0 === null || t1 === null) return null;
  // The samples in the window, else the one nearest to it (a window
  // shorter than the sampling interval).
  let inside = samples.filter((s) => s.t >= from && s.t <= to);
  if (inside.length === 0) {
    const mid = (from + to) / 2;
    const nearest = samples.reduce((best, s) =>
      Math.abs(s.t - mid) < Math.abs(best.t - mid) ? s : best,
    );
    inside = [nearest];
  }
  const delta = (key: keyof IoCounters): number =>
    Math.max(0, (valueAt(samples, to, key) ?? 0) - (valueAt(samples, from, key) ?? 0));
  const seconds = Math.max(0.001, (to - from) / 1000);
  return {
    cpuSeconds: round1((u1 - u0) / 1e6),
    throttledSeconds: round1((t1 - t0) / 1e6),
    peakMemoryMb: mb(Math.max(...inside.map((s) => s.memoryBytes))),
    peakAnonMb: mb(Math.max(...inside.map((s) => s.anonBytes))),
    readIops: Math.round(delta("readOps") / seconds),
    writeIops: Math.round(delta("writeOps") / seconds),
    readMb: round1(delta("readBytes") / 2 ** 20),
    writeMb: round1(delta("writeBytes") / 2 ** 20),
  };
}

/** A top-level phase's window on the timeline (ms since the epoch). */
export interface PhaseWindow {
  readonly phase: string;
  readonly from: number;
  readonly to: number;
}

/** Whether another phase of the run holds `name` (`generator` holds `generator.compose`). */
function nestedIn(name: string, names: ReadonlySet<string>): boolean {
  const parts = name.split(".");
  for (let i = parts.length - 1; i > 0; i -= 1) {
    if (names.has(parts.slice(0, i).join("."))) return true;
  }
  return false;
}

/**
 * The time between the run timer's last lap and the run's end:
 * `deploy.finish_trigger`, which writes the run's record (pages, keys,
 * staged changes) and sets `finished_at`, after the `finish` lap closed.
 */
export const RECORD_WRITE = "(record write: deploy.finish_trigger)";

/**
 * The run's top-level phases as windows. The checks before the build
 * (`start`) are timed from the run's `started_at`; the run timer's laps
 * follow it back to back; what is left until `finished_at` is the record
 * write ({@link RECORD_WRITE}); the Stage's own steps before the build
 * (`stage.*`) end where `start` begins.
 */
export function runWindows(
  phases: readonly RunPhase[],
  anchors: { readonly startedAt: number; readonly endedAt: number },
): PhaseWindow[] {
  const names = new Set(phases.map((p) => p.phase));
  const top = phases.filter((p) => !nestedIn(p.phase, names));
  const startAt = top.findIndex((p) => /^(deploy\.)?start$/.test(p.phase));
  if (startAt < 0) throw new Error("the run has no start phase to anchor its phases at");
  const out: PhaseWindow[] = [];
  let t = anchors.startedAt;
  for (let i = startAt - 1; i >= 0; i -= 1) {
    const p = top[i] as RunPhase;
    out.unshift({ phase: p.phase, from: t - p.ms, to: t });
    t -= p.ms;
  }
  t = anchors.startedAt;
  for (const p of top.slice(startAt)) {
    out.push({ phase: p.phase, from: t, to: t + p.ms });
    t += p.ms;
  }
  if (anchors.endedAt > t) out.push({ phase: RECORD_WRITE, from: t, to: anchors.endedAt });
  return out;
}

/** One row of a Stage's phase table. */
export interface PhaseUse {
  readonly phase: string;
  /** 0: a top-level phase (or the stretch before or after the run); 1: a generator phase. */
  readonly level: 0 | 1;
  readonly ms: number;
  /** The admin container's CPU (cgroup: the admin process, the generator child and every other). */
  readonly adminCpuSeconds: number | null;
  /** The process's own CPU in the phase (its phase timer): the admin's, or a generator phase's generator. */
  readonly processCpuSeconds: number | null;
  /** In the `generator` phase: the generator child's CPU (its phases added up). */
  readonly generatorCpuSeconds: number | null;
  readonly postgresCpuSeconds: number | null;
  readonly postgresThrottledSeconds: number | null;
  /** Postgres' block reads and writes that reached a disk, per second over the phase (io.stat). */
  readonly postgresReadIops: number | null;
  readonly postgresWriteIops: number | null;
  readonly adminPeakMemoryMb: number | null;
  readonly adminPeakAnonMb: number | null;
  readonly postgresPeakMemoryMb: number | null;
  readonly postgresPeakAnonMb: number | null;
  /** The process's peak RSS in the phase (its phase timer), MB. */
  readonly processPeakRssMb: number | null;
}

/** The stretches before the run (the Stage's call until its first phase) and after it. */
export const BEFORE_RUN = "(before the run)";
export const AFTER_RUN = "(after the run)";

/**
 * A Stage's phase table: the stretch before the run, each top-level phase
 * (the generator's own phases under it), the stretch after the run.
 */
export function accountPhases(input: {
  readonly phases: readonly RunPhase[];
  /** When the Stage was called, the run started and ended, and its build order was done (ms since the epoch). */
  readonly stagedAt: number;
  readonly runStartedAt: number;
  readonly runEndedAt: number;
  readonly doneAt: number;
  readonly timeline: TimelineSamples;
}): PhaseUse[] {
  const { phases, timeline } = input;
  const windows = runWindows(phases, { startedAt: input.runStartedAt, endedAt: input.runEndedAt });
  const byName = new Map<string, RunPhase[]>();
  for (const p of phases) byName.set(p.phase, [...(byName.get(p.phase) ?? []), p]);
  const generatorPhases = phases.filter((p) => /^(deploy\.)?generator\./.test(p.phase));
  const row = (phase: string, from: number, to: number, own: RunPhase | undefined): PhaseUse => {
    const admin = useBetween(timeline.admin, from, to);
    const postgres = useBetween(timeline.postgres, from, to);
    const isGenerator = /^(deploy\.)?generator$/.test(phase);
    return {
      phase,
      level: 0,
      ms: Math.max(0, Math.round(to - from)),
      adminCpuSeconds: admin?.cpuSeconds ?? null,
      processCpuSeconds: own?.cpuMs === undefined ? null : round1(own.cpuMs / 1000),
      generatorCpuSeconds: isGenerator
        ? round1(generatorPhases.reduce((sum, p) => sum + (p.cpuMs ?? 0), 0) / 1000)
        : null,
      postgresCpuSeconds: postgres?.cpuSeconds ?? null,
      postgresThrottledSeconds: postgres?.throttledSeconds ?? null,
      postgresReadIops: postgres?.readIops ?? null,
      postgresWriteIops: postgres?.writeIops ?? null,
      adminPeakMemoryMb: admin?.peakMemoryMb ?? null,
      adminPeakAnonMb: admin?.peakAnonMb ?? null,
      postgresPeakMemoryMb: postgres?.peakMemoryMb ?? null,
      postgresPeakAnonMb: postgres?.peakAnonMb ?? null,
      processPeakRssMb: own?.peakRssMb ?? null,
    };
  };
  const out: PhaseUse[] = [];
  const firstFrom = windows[0]?.from ?? input.runEndedAt;
  if (firstFrom > input.stagedAt) out.push(row(BEFORE_RUN, input.stagedAt, firstFrom, undefined));
  const seen = new Map<string, number>();
  for (const w of windows) {
    const k = seen.get(w.phase) ?? 0;
    seen.set(w.phase, k + 1);
    out.push(row(w.phase, w.from, w.to, byName.get(w.phase)?.[k]));
    if (/^(deploy\.)?generator$/.test(w.phase)) {
      for (const g of generatorPhases) {
        out.push({
          phase: g.phase,
          level: 1,
          ms: g.ms,
          adminCpuSeconds: null,
          processCpuSeconds: g.cpuMs === undefined ? null : round1(g.cpuMs / 1000),
          generatorCpuSeconds: null,
          postgresCpuSeconds: null,
          postgresThrottledSeconds: null,
          postgresReadIops: null,
          postgresWriteIops: null,
          adminPeakMemoryMb: null,
          adminPeakAnonMb: null,
          postgresPeakMemoryMb: null,
          postgresPeakAnonMb: null,
          processPeakRssMb: g.peakRssMb ?? null,
        });
      }
    }
  }
  if (input.doneAt > input.runEndedAt) {
    out.push(row(AFTER_RUN, input.runEndedAt, input.doneAt, undefined));
  }
  return out;
}

/** The families a statement's time is put in, by the tables it names. */
export const STATEMENT_FAMILIES = [
  "content reads",
  "build record",
  "key rows",
  "reference records",
  "page store/facts",
  "feed deliveries/findings",
  "plugin storage",
  "journal triggers",
  "other",
] as const;
export type StatementFamily = (typeof STATEMENT_FAMILIES)[number];

/** The content the generator and the checks read (draft overlays included). */
const CONTENT_TABLES =
  /\b(pages|page_modules|content_instances|modules|lists|list_types|layouts|layout_modules|templates|page_terms|pages_seo|page_types|media_assets|media_variants|themes|site_defaults|site_texts|redirects|page_search_words|content_value_hashes|(page|module|list|content_instance|page_layout|template|layout)_snapshots|site_snapshots|draft_\w+)\b/;

/** The Stage's tables and plugin data, by family: the first rule that matches wins. */
const TABLE_RULES: ReadonlyArray<readonly [StatementFamily, RegExp]> = [
  [
    "key rows",
    /\bstage_(page_dep|reference)_(keys|key_groups|group_keys|own_keys)\b|\bstage_changed_keys\b|\bstage_page_deps\b/,
  ],
  ["reference records", /\bstage_reference_(pages|state)\b/],
  [
    "page store/facts",
    /\bstage_page_(store|store_pending|facts|fact_sets|sets)\b|\bstage_chrome_part(s|_sets)\b|\bquality_(page_facts|fact_parts)\b/,
  ],
  [
    "build record",
    /\bstage_(page_records|page_records_pending|build_\w+|run_pages|pages|output_commits|run_plugin_reads)\b|\bstage_pipeline_\w+|\bstaged_page_changes\b|\bdeploy_(runs|leases)\b|\bbuild_orders\b/,
  ],
  ["feed deliveries/findings", /\bplugin_feed_\w+|\bplugin_draft_feed_states\b/],
  [
    "plugin storage",
    /\bplugin_[a-z0-9_]+\.[a-z_]+|\bplugin_row_snapshots\b|\bplugin_storage_keys\b|\bpublished_plugin_rows\b|\bcollection_(changes|releases|release_changes)\b/,
  ],
  ["journal triggers", /\bentity_changes\b|\bchange_consumers\b/],
];

function ruleFor(text: string): StatementFamily | null {
  return TABLE_RULES.find(([, re]) => re.test(text))?.[0] ?? null;
}

/** The first table a statement writes (`INSERT INTO`, `UPDATE`, `DELETE FROM`); null for a read. */
export function firstWriteTarget(query: string): string | null {
  const m =
    /\binsert\s+into\s+([a-z_][\w.]*)|\bdelete\s+from\s+([a-z_][\w.]*)|\bupdate\s+(?!(?:set|of|skip|nowait|returning)\b)([a-z_][\w.]*)/.exec(
      query.toLowerCase(),
    );
  return m ? ((m[1] ?? m[2] ?? m[3]) as string) : null;
}

/**
 * The family of one statement. A write belongs to the family of the
 * first table it writes (the build record's upsert also names the key
 * rows it replaces); a read to the first rule its tables match, the
 * Stage's own tables first (a read joining a build record to the pages
 * is the build record's), then plugin data, the journal, and the content
 * it reads.
 */
export function familyOf(query: string): StatementFamily {
  const q = query.toLowerCase();
  const target = firstWriteTarget(q);
  if (target !== null) return ruleFor(target) ?? "other";
  return ruleFor(q) ?? (CONTENT_TABLES.test(q) ? "content reads" : "other");
}

/** One normalised statement's cost over a window (`pg_stat_statements`). */
export interface StatementCost {
  readonly database: string;
  readonly calls: number;
  readonly totalMs: number;
  readonly meanMs: number;
  /** Of `totalMs`, the time spent reading blocks from outside shared buffers (`track_io_timing`). */
  readonly readMs: number;
  /**
   * Blocks it read from outside shared buffers (the page cache or the
   * disk): with the disk's reads per second, what a Stage asks of it.
   * Absent in measurements made before it was recorded.
   */
  readonly blocksRead?: number;
  /** The WAL it wrote, bytes. Absent in measurements made before it was recorded. */
  readonly walBytes?: number;
  readonly rows: number;
  readonly family: StatementFamily;
  readonly query: string;
}

/** A family's statements added up. */
export interface FamilyCost {
  readonly family: StatementFamily;
  readonly totalMs: number;
  /** Of all statement time in the window, in percent. */
  readonly share: number;
  readonly calls: number;
  readonly rows: number;
  /** The WAL its statements wrote, MB (0 in measurements before it was recorded). */
  readonly walMb?: number;
  readonly statements: number;
}

/** The families of `statements` (every statement of the window), largest first. */
export function familiesOf(statements: readonly StatementCost[]): FamilyCost[] {
  const total = statements.reduce((sum, s) => sum + s.totalMs, 0);
  return STATEMENT_FAMILIES.map((family) => {
    const of = statements.filter((s) => s.family === family);
    const ms = of.reduce((sum, s) => sum + s.totalMs, 0);
    return {
      family,
      totalMs: Math.round(ms),
      share: total === 0 ? 0 : Math.round((ms / total) * 1000) / 10,
      calls: of.reduce((sum, s) => sum + s.calls, 0),
      rows: of.reduce((sum, s) => sum + s.rows, 0),
      walMb: Math.round((of.reduce((sum, s) => sum + (s.walBytes ?? 0), 0) / 2 ** 20) * 10) / 10,
      statements: of.length,
    };
  })
    .filter((f) => f.statements > 0)
    .sort((a, b) => b.totalMs - a.totalMs);
}
