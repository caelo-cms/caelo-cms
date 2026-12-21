// SPDX-License-Identifier: MPL-2.0

/**
 * #2023 — the generator's own memory readings, for its phase timer and its
 * done event.
 *
 * The peak. `getrusage`'s high-water mark (`resourceUsage().maxRSS`) is kept
 * across `exec` on Linux, and a spawned process starts as a copy of its
 * parent, so the generator read the admin's peak as its own: 915 MB in CI's
 * test shard (the test runner's) for builds that never passed 340 MB, the
 * admin's own on Cloud Run. No build raised that mark, so the phase timer
 * never saw a step raise it, and every step's peak was the highest of a
 * sample a second and the lap readings: a short spike between two readings
 * was missed. Linux keeps the process image's own mark in /proc/self/status
 * (`VmHWM`), which starts again at `exec`; macOS keeps `ru_maxrss` per
 * process.
 *
 * The live heap. A full collection, then the engine's heap size: what the
 * build keeps alive, the objects and the memory outside them the engine was
 * told about (string contents, buffers). Garbage and the pages an allocator
 * keeps after a collection are not in it, so it is the reading that grows
 * only with what the build holds (build-memory.integration.test.ts).
 */

import { heapSize } from "bun:jsc";
import { readFileSync } from "node:fs";
import { type MemoryReadings, PROCESS_MEMORY } from "@caelo-cms/shared";

/** The `VmHWM` line of /proc/<pid>/status, in kB. */
const VM_HWM = /^VmHWM:\s+(\d+) kB$/m;

/**
 * This process image's peak resident set, in bytes, from the `status` text
 * of /proc (Linux). Throws when the text has no `VmHWM` line: every kernel
 * Caelo runs on reports it.
 */
export function peakRssOfStatus(status: string): number {
  const kb = VM_HWM.exec(status)?.[1];
  if (kb === undefined) {
    throw new Error(
      "static-generator: /proc/self/status has no VmHWM line, which the build reads its peak memory from (#2023); run the build on a Linux kernel that reports it",
    );
  }
  return Number(kb) * 1024;
}

/** The generator's peak resident set so far, in bytes: its own, not its parent's. */
export function peakRssBytes(): number {
  return process.platform === "linux"
    ? peakRssOfStatus(readFileSync("/proc/self/status", "utf8"))
    : PROCESS_MEMORY.maxRss();
}

/** The generator's memory readings for its phase timer. */
export const GENERATOR_MEMORY: MemoryReadings = { rss: PROCESS_MEMORY.rss, maxRss: peakRssBytes };

/** A full collection, then the engine's heap size in bytes: what the build keeps alive. */
export function liveHeapBytes(): number {
  Bun.gc(true);
  return heapSize();
}

/**
 * The build-memory test's measuring mode (`CAELO_GENERATOR_LIVE_HEAP=1`):
 * every phase records what it left alive, read after a full collection at
 * its end. A collection stops the build for tens of milliseconds on a large
 * heap, so an install never sets it; the collection after every chunk is
 * read in every build, since it runs anyway.
 */
export function measuresLiveHeap(env: NodeJS.ProcessEnv): boolean {
  return env.CAELO_GENERATOR_LIVE_HEAP === "1";
}
