// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  type MemoryReadings,
  PhaseTimer,
  phaseTimingSchema,
  RSS_SAMPLE_MS,
} from "./phase-timer.js";

function clock(...ticks: number[]): () => number {
  let i = 0;
  return () => {
    const t = ticks[Math.min(i, ticks.length - 1)];
    i += 1;
    return t ?? 0;
  };
}

describe("PhaseTimer", () => {
  it("each lap measures the time since the previous one", () => {
    const t = new PhaseTimer(clock(0, 10.4, 35.6, 40));
    t.lap("load");
    t.lap("render");
    expect(t.phases()).toEqual([
      { phase: "load", ms: 10 },
      { phase: "render", ms: 25 },
    ]);
    expect(t.totalMs()).toBe(40);
  });

  it("includes steps timed elsewhere under a prefix, before the lap that spans them", () => {
    const t = new PhaseTimer(clock(0, 120));
    t.include("generator", [
      { phase: "compose", ms: 80 },
      { phase: "media", ms: 30 },
    ]);
    t.lap("generator");
    expect(t.phases()).toEqual([
      { phase: "generator.compose", ms: 80 },
      { phase: "generator.media", ms: 30 },
      { phase: "generator", ms: 120 },
    ]);
  });

  it("phases() is a copy and every entry passes the wire schema", () => {
    const t = new PhaseTimer(clock(0, 5));
    t.lap("x");
    t.phases().pop();
    expect(t.phases()).toHaveLength(1);
    for (const p of t.phases()) expect(phaseTimingSchema.parse(p)).toEqual(p);
  });

  it("lapParts closes a step as the phases measured inside it plus the rest (#1271)", async () => {
    const t = new PhaseTimer(clock(0, 1, 4, 5, 9, 20));
    const parts = new Map<string, { ms: number }>();
    await t.measure(parts, "compose", () => undefined);
    await t.measure(parts, "compose", async () => undefined);
    t.lapParts(parts, "batches");
    expect(t.phases()).toEqual([
      { phase: "compose", ms: 7 },
      { phase: "batches", ms: 13 },
    ]);
  });

  it("a memory timer records each step's peak RSS and stops sampling when closed (#1271)", async () => {
    const t = PhaseTimer.withMemory();
    try {
      const hold: Uint8Array[] = [];
      const parts = new Map<string, { ms: number; peakRssMb?: number }>();
      await t.measure(parts, "alloc", async () => {
        for (let i = 0; i < 16; i += 1) hold.push(new Uint8Array(4 * 1024 * 1024).fill(i + 1));
        await Bun.sleep(60);
      });
      expect(parts.get("alloc")?.peakRssMb ?? 0).toBeGreaterThan(0);
      t.lap("x");
      expect(t.phases()[0]?.peakRssMb ?? 0).toBeGreaterThan(0);
      expect(hold.length).toBe(16);
      for (const p of t.phases()) expect(phaseTimingSchema.parse(p)).toEqual(p);
    } finally {
      t.close();
    }
  });

  it("include keeps a step's peak RSS", () => {
    const t = new PhaseTimer(clock(0, 1));
    t.include("generator", [{ phase: "compose", ms: 3, peakRssMb: 120 }]);
    expect(t.phases()).toEqual([{ phase: "generator.compose", ms: 3, peakRssMb: 120 }]);
  });

  it("a step that raised the process's high-water mark reports it exactly; one below an earlier peak its readings (#1873)", () => {
    const MiB = 1024 * 1024;
    let rss = 100 * MiB;
    let max = 100 * MiB;
    const readings: MemoryReadings = { rss: () => rss, maxRss: () => max };
    const t = new PhaseTimer(clock(0, 1, 2, 3), { memory: true, readings });
    try {
      // A 900 MiB spike between two readings: only the high-water mark saw it.
      max = 900 * MiB;
      rss = 120 * MiB;
      t.lap("spike");
      // Lower than the spike: the step's own readings bound it.
      rss = 300 * MiB;
      t.lap("below");
      t.lap("flat");
      expect(t.phases().map((p) => [p.phase, p.peakRssMb])).toEqual([
        ["spike", 900],
        ["below", 300],
        ["flat", 300],
      ]);
    } finally {
      t.close();
    }
  });

  it("samples the resident set alone, at most once a second (#1873)", async () => {
    expect(RSS_SAMPLE_MS).toBeGreaterThanOrEqual(1_000);
    const original = process.memoryUsage;
    let full = 0;
    const counting = Object.assign(
      (...args: Parameters<typeof process.memoryUsage>) => {
        full += 1;
        return original(...args);
      },
      { rss: original.rss },
    ) as typeof process.memoryUsage;
    process.memoryUsage = counting;
    const t = PhaseTimer.withMemory();
    try {
      const parts = new Map<string, { ms: number }>();
      await t.measure(parts, "x", () => Bun.sleep(20));
      t.lap("y");
    } finally {
      t.close();
      process.memoryUsage = original;
    }
    // memoryUsage() also gathers the heap statistics; the timer never needs them.
    expect(full).toBe(0);
  });

  it("a timer given a live heap reading records what each step left alive; the collection's time is no step's (#2023)", async () => {
    const MiB = 1024 * 1024;
    let live = 40 * MiB;
    let collections = 0;
    // The clock: start 0, lap "load" at 10, after its collection 30, lap "render" at 35, after 60.
    const t = new PhaseTimer(clock(0, 10, 30, 35, 60), {
      liveHeap: () => {
        collections += 1;
        return live;
      },
    });
    live = 52.34 * MiB;
    t.lap("load");
    live = 61 * MiB;
    t.lap("render");
    expect(collections).toBe(2);
    expect(t.phases()).toEqual([
      { phase: "load", ms: 10, liveHeapMb: 52.3 },
      { phase: "render", ms: 5, liveHeapMb: 61 },
    ]);
    for (const p of t.phases()) expect(phaseTimingSchema.parse(p)).toEqual(p);
  });

  it("collect keeps the most a repeated collection left alive, in a timer without the live mode too (#2023)", async () => {
    const MiB = 1024 * 1024;
    const t = new PhaseTimer(clock(0, 1, 2, 3, 4, 5, 6, 10));
    const parts = new Map<string, { ms: number; liveHeapMb?: number }>();
    for (const mb of [30, 45.06, 41]) await t.collect(parts, "gc", () => mb * MiB);
    expect(parts.get("gc")).toEqual({ ms: 3, liveHeapMb: 45.1 });
    t.lapParts(parts, "batches");
    expect(t.phases()).toEqual([
      { phase: "gc", ms: 3, liveHeapMb: 45.1 },
      { phase: "batches", ms: 7 },
    ]);
  });

  it("a boundaries timer records CPU and peaks without the sampler, and record() keeps earlier steps as they are (#1873)", () => {
    const MiB = 1024 * 1024;
    const readings: MemoryReadings = { rss: () => 50 * MiB, maxRss: () => 80 * MiB };
    const t = new PhaseTimer(clock(0, 4), { memory: "boundaries", readings });
    t.record([{ phase: "stage.merge", ms: 12, cpuMs: 10 }]);
    t.lap("checks");
    const [merge, checks] = t.phases();
    expect(merge).toEqual({ phase: "stage.merge", ms: 12, cpuMs: 10 });
    expect(checks?.phase).toBe("checks");
    expect(checks?.ms).toBe(4);
    expect(checks?.peakRssMb).toBe(50);
    expect(typeof checks?.cpuMs).toBe("number");
    // Nothing to close: no sampler runs for it.
    t.close();
  });
});
