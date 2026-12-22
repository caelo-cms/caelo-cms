// SPDX-License-Identifier: MPL-2.0

/**
 * Wall-clock timings of the steps of one long operation (a Stage: chat
 * merge, generator passes, upload, parity fingerprint, preview selection).
 * The generator subprocess and the admin share this shape, so the
 * generator's phases arrive in the admin's list prefixed and in order.
 *
 * Laps instead of wrapped callbacks: `lap("x")` closes the step that ran
 * since the previous lap, so a long function gets one line per boundary
 * and keeps its control flow (early throws, shared locals) as it is.
 *
 * #1271 — with `{ memory: true }` every step also carries
 *   - the peak resident memory of the process while it ran (`peakRssMb`):
 *     the operating system's high-water mark (`resourceUsage().maxRSS`)
 *     when the step raised it, which is exact; otherwise the highest of a
 *     reading at every lap and a sample every {@link RSS_SAMPLE_MS}, taken
 *     by one shared timer that runs only while a memory timer is open
 *     ({@link PhaseTimer.close}). The samples read the resident set alone
 *     (`memoryUsage.rss()`), never the heap statistics: at 25 ms with
 *     `memoryUsage()` the sampler cost 5 % of a 3,620-page build (#1873);
 *   - the CPU time the process spent in it (`cpuMs`, user + system, every
 *     thread of the process — zlib and the other runtime workers included).
 *     `cpuMs / ms` is the number of cores the step kept busy.
 *
 * #2023 — a step can also carry what the process kept alive (`liveHeapMb`):
 * the engine's heap after a full collection, which garbage and the pages an
 * allocator keeps do not inflate. A full collection stops the process for
 * tens of milliseconds on a large heap, so it is read at every lap only by a
 * timer given a `liveHeap` reading (a measuring mode), and after a collection
 * the caller runs anyway ({@link PhaseTimer.collect}).
 */

import { z } from "zod";

/** One finished step: its name and how long it took, in whole milliseconds. */
export const phaseTimingSchema = z.object({
  phase: z.string().min(1),
  ms: z.number().int().nonnegative(),
  /** #1271 — the process's peak resident memory during the step, in MiB. */
  peakRssMb: z.number().int().nonnegative().optional(),
  /** #1271 — CPU time (user + system, all threads) the process spent in the step, in ms. */
  cpuMs: z.number().int().nonnegative().optional(),
  /**
   * #2023 — what the process kept alive at the step's end: the engine's heap
   * after a full collection, in MiB to one decimal. For a step measured in
   * parts, the most any of its collections left.
   */
  liveHeapMb: z.number().nonnegative().optional(),
});
export type PhaseTiming = z.infer<typeof phaseTimingSchema>;

/**
 * How often the open memory timers sample the resident set. A step that
 * sets a new peak for the process reads it exactly from the high-water
 * mark, so the samples only bound the peak of a step that stayed below an
 * earlier one; once a second keeps them under 0.1 % of a build (#1873).
 */
export const RSS_SAMPLE_MS = 1_000;

const MIB = 1024 * 1024;

/** Process CPU time so far (user + system), in ms; 0 where there is no process. */
function cpuNow(): number {
  if (typeof process === "undefined" || typeof process.cpuUsage !== "function") return 0;
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}

/** The resident set now, in bytes; 0 where there is no process. */
function rssNow(): number {
  if (typeof process === "undefined" || typeof process.memoryUsage !== "function") return 0;
  // `memoryUsage.rss()` reads the resident set alone; `memoryUsage()` also
  // gathers the heap statistics, which is what made sampling expensive.
  return typeof process.memoryUsage.rss === "function"
    ? process.memoryUsage.rss()
    : process.memoryUsage().rss;
}

/**
 * The process's peak resident set since it started (the operating system's
 * high-water mark), in bytes; 0 where there is no process. `maxRSS` is in
 * kilobytes on every platform (Node normalises macOS's bytes; Bun follows).
 */
function maxRssNow(): number {
  return typeof process !== "undefined" && typeof process.resourceUsage === "function"
    ? process.resourceUsage().maxRSS * 1024
    : 0;
}

/** Where a memory timer reads the process's memory; injectable (tests, a spawned process). */
export interface MemoryReadings {
  /** The resident set now, in bytes. */
  readonly rss: () => number;
  /** The process's peak resident set so far, in bytes (never decreases). */
  readonly maxRss: () => number;
}

/**
 * This process's readings. `maxRss` is `getrusage`'s high-water mark, which
 * Linux keeps across `exec`: a process another one spawned reads the larger
 * of its parent's mark and its own, and passes readings of its own instead
 * (the static generator, #2023).
 */
export const PROCESS_MEMORY: MemoryReadings = { rss: rssNow, maxRss: maxRssNow };

/** Bytes as MiB to one decimal ({@link PhaseTiming.liveHeapMb}). */
function liveMb(bytes: number): number {
  return Math.round((bytes / MIB) * 10) / 10;
}

/**
 * The one sampler of this process: its timer runs while at least one memory
 * timer is open, and every open timer sees each sample.
 */
const sampler = (() => {
  const listeners = new Set<(rss: number) => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  return {
    add(fn: (rss: number) => void): void {
      listeners.add(fn);
      if (timer === null) {
        timer = setInterval(() => {
          const rss = rssNow();
          for (const l of listeners) l(rss);
        }, RSS_SAMPLE_MS);
        // Never what keeps the process alive.
        (timer as { unref?: () => void }).unref?.();
      }
    },
    remove(fn: (rss: number) => void): void {
      listeners.delete(fn);
      if (listeners.size === 0 && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
})();

/** What {@link PhaseTimer.measure} adds up for one repeated step. */
export interface PartTiming {
  ms: number;
  peakRssMb?: number;
  cpuMs?: number;
  /** The most a {@link PhaseTimer.collect} of the step left alive, in MiB. */
  liveHeapMb?: number;
}

export class PhaseTimer {
  readonly #now: () => number;
  readonly #phases: PhaseTiming[] = [];
  readonly #start: number;
  /** Whether steps carry `peakRssMb` and `cpuMs`. */
  readonly #measures: boolean;
  /** The sampler's listener of a sampled memory timer, else null. */
  readonly #listener: ((rss: number) => void) | null;
  readonly #memory: MemoryReadings;
  /** #2023 — a full collection, then the live heap in bytes, run at every lap; else null. */
  readonly #liveHeap: (() => number) | null;
  #last: number;
  #peak = 0;
  /** The process's high-water mark when the current step began. */
  #maxAtStepStart = 0;
  #lastCpu = 0;

  /**
   * @param now clock in milliseconds; injectable for tests.
   * @param opts.memory record each step's peak RSS and CPU time (see the
   *   file header). `true` also samples the resident set between laps, and
   *   the timer must then be {@link close}d; `"boundaries"` reads it only
   *   at each lap (and the high-water mark), for a few short steps in a
   *   long-lived process, and needs no close.
   * @param opts.readings where the memory is read; the process by default.
   * @param opts.liveHeap #2023 — runs a full collection and returns the
   *   engine's heap size in bytes: given, every lap records the step's
   *   `liveHeapMb`. The collection's own time and CPU belong to no step.
   */
  constructor(
    now: () => number = () => performance.now(),
    opts: {
      memory?: boolean | "boundaries";
      readings?: MemoryReadings;
      liveHeap?: () => number;
    } = {},
  ) {
    this.#now = now;
    this.#start = now();
    this.#last = this.#start;
    this.#memory = opts.readings ?? PROCESS_MEMORY;
    this.#liveHeap = opts.liveHeap ?? null;
    this.#measures = opts.memory !== undefined && opts.memory !== false;
    if (this.#measures) {
      this.#peak = this.#memory.rss();
      this.#maxAtStepStart = this.#memory.maxRss();
      this.#lastCpu = cpuNow();
    }
    if (opts.memory === true) {
      this.#listener = (rss) => {
        if (rss > this.#peak) this.#peak = rss;
      };
      sampler.add(this.#listener);
    } else {
      this.#listener = null;
    }
  }

  /**
   * A timer that records peak RSS per step (`new PhaseTimer(undefined, {
   * memory: true, ... })`), with the other options of the constructor.
   */
  static withMemory(opts: { readings?: MemoryReadings; liveHeap?: () => number } = {}): PhaseTimer {
    return new PhaseTimer(undefined, { memory: true, ...opts });
  }

  /** Close the step that ran since the previous lap (or construction) as `phase`. */
  lap(phase: string): void {
    const t = this.#now();
    this.#phases.push({
      phase,
      ms: Math.round(t - this.#last),
      ...this.#takePeak(),
      ...this.#takeCpu(0),
      ...this.#takeLive(),
    });
    this.#last = this.#liveHeap === null ? t : this.#now();
  }

  /**
   * Close the step since the previous lap as several phases measured
   * inside it (`parts`, ms and peak each — e.g. the passes of every page
   * batch summed), plus `rest` for whatever of the step they do not cover.
   */
  lapParts(parts: ReadonlyMap<string, PartTiming>, rest: string): void {
    const t = this.#now();
    const elapsed = t - this.#last;
    let covered = 0;
    let coveredCpu = 0;
    for (const [phase, p] of parts) {
      covered += p.ms;
      coveredCpu += p.cpuMs ?? 0;
      this.#phases.push({
        phase,
        ms: Math.round(p.ms),
        ...(p.peakRssMb !== undefined ? { peakRssMb: p.peakRssMb } : {}),
        ...(p.cpuMs !== undefined ? { cpuMs: Math.round(p.cpuMs) } : {}),
        ...(p.liveHeapMb !== undefined ? { liveHeapMb: p.liveHeapMb } : {}),
      });
    }
    this.#phases.push({
      phase: rest,
      ms: Math.max(0, Math.round(elapsed - covered)),
      ...this.#takePeak(),
      ...this.#takeCpu(coveredCpu),
      ...this.#takeLive(),
    });
    this.#last = this.#liveHeap === null ? t : this.#now();
  }

  /**
   * Run `fn` and add its duration (and, for a memory timer, its peak RSS)
   * to `into[phase]` — for steps that repeat per batch, summed by
   * {@link lapParts}.
   */
  async measure<T>(
    into: Map<string, PartTiming>,
    phase: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const peakBefore = this.#peak;
    if (this.#measures) this.#peak = this.#memory.rss();
    const max0 = this.#measures ? this.#memory.maxRss() : 0;
    const t0 = this.#now();
    const cpu0 = this.#measures ? cpuNow() : 0;
    try {
      return await fn();
    } finally {
      const prev = into.get(phase) ?? { ms: 0 };
      const ms = prev.ms + (this.#now() - t0);
      if (this.#measures) {
        const peak = this.#peakSince(max0, this.#peak);
        into.set(phase, {
          ...prev,
          ms,
          peakRssMb: Math.max(prev.peakRssMb ?? 0, Math.round(peak / MIB)),
          cpuMs: (prev.cpuMs ?? 0) + (cpuNow() - cpu0),
        });
        this.#peak = Math.max(peakBefore, peak);
      } else {
        into.set(phase, { ...prev, ms });
      }
    }
  }

  /**
   * #2023 — run a full collection as a measured step ({@link measure}) and
   * keep the most the process held alive right after one in
   * `into[phase].liveHeapMb`. Once the collection ran, the engine's heap
   * size is what stays alive, so the reading costs nothing more.
   *
   * @param collect runs a full collection and returns the engine's heap
   *   size, in bytes (`Bun.gc(true)`, then `heapSize()` of `bun:jsc`).
   */
  async collect(
    into: Map<string, PartTiming>,
    phase: string,
    collect: () => number,
  ): Promise<void> {
    const live = await this.measure(into, phase, collect);
    const part = into.get(phase) as PartTiming;
    into.set(phase, { ...part, liveHeapMb: Math.max(part.liveHeapMb ?? 0, liveMb(live)) });
  }

  /**
   * Append steps that finished before this timer started, under their own
   * names (#1873: the Stage's merge and the checks before a build, which
   * run before the build's timer exists).
   */
  record(phases: readonly PhaseTiming[]): void {
    for (const p of phases) this.#phases.push({ ...p });
  }

  /**
   * Append steps timed elsewhere (the generator subprocess, a publisher)
   * as `<prefix>.<phase>`. They ran inside the current lap, so the lap that
   * closes it still measures the whole span (the remainder is the overhead
   * around them, e.g. spawning the subprocess).
   */
  include(prefix: string, phases: readonly PhaseTiming[]): void {
    for (const p of phases) this.#phases.push({ ...p, phase: `${prefix}.${p.phase}` });
  }

  /** Milliseconds since construction. */
  totalMs(): number {
    return Math.round(this.#now() - this.#start);
  }

  /** The steps so far, in the order they finished. */
  phases(): PhaseTiming[] {
    return [...this.#phases];
  }

  /** Stop sampling memory (a memory timer must be closed; idempotent). */
  close(): void {
    if (this.#listener) sampler.remove(this.#listener);
  }

  /** CPU time since the previous lap, less what parts already account for. */
  #takeCpu(covered: number): { cpuMs?: number } {
    if (!this.#measures) return {};
    const now = cpuNow();
    const spent = now - this.#lastCpu - covered;
    this.#lastCpu = now;
    return { cpuMs: Math.max(0, Math.round(spent)) };
  }

  /**
   * #2023 — what the step left alive, read after a full collection; its time
   * and CPU are taken off the next step (the caller restarts the clock).
   */
  #takeLive(): { liveHeapMb?: number } {
    if (this.#liveHeap === null) return {};
    const live = liveMb(this.#liveHeap());
    if (this.#measures) this.#lastCpu = cpuNow();
    return { liveHeapMb: live };
  }

  /** The peak since the previous lap, then restart it from now. */
  #takePeak(): { peakRssMb?: number } {
    if (!this.#measures) return {};
    const peak = this.#peakSince(this.#maxAtStepStart, this.#peak);
    this.#peak = this.#memory.rss();
    this.#maxAtStepStart = this.#memory.maxRss();
    return { peakRssMb: Math.round(peak / MIB) };
  }

  /**
   * A step's peak: the process's high-water mark when the step raised it
   * (then the step reached it, exactly), else the highest reading taken
   * during the step (`sampled`) and now.
   */
  #peakSince(maxAtStart: number, sampled: number): number {
    const max = this.#memory.maxRss();
    const read = Math.max(sampled, this.#memory.rss());
    return max > maxAtStart ? Math.max(max, read) : read;
  }
}
