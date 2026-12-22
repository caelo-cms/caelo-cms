// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { liveHeapBytes, measuresLiveHeap, peakRssOfStatus } from "./process-memory.js";

const MiB = 1024 * 1024;

describe("process-memory (#2023)", () => {
  it("reads the peak from the VmHWM line of /proc's status, and refuses a status without one", () => {
    const status = "Name:\tbun\nVmPeak:\t 9000000 kB\nVmHWM:\t  340128 kB\nVmRSS:\t  301000 kB\n";
    expect(peakRssOfStatus(status)).toBe(340128 * 1024);
    expect(() => peakRssOfStatus("Name:\tbun\nVmRSS:\t  301000 kB\n")).toThrow(/VmHWM/);
  });

  it("the live heap leaves out what a collection frees", () => {
    // 32 flat strings of 1 MiB each, the engine counts them exactly. Template
    // strings would be ropes, counted as far as the engine flattened them
    // (8.1 to 11 MB for 10 MB of text), and the test sits in one process
    // with every other test file in the release gate: the margins are wide.
    const before = liveHeapBytes();
    let held: string[] | null = Array.from({ length: 32 }, (_, i) =>
      Buffer.alloc(MiB, 65 + i).toString("latin1"),
    );
    const holding = liveHeapBytes();
    expect(holding - before).toBeGreaterThan(28 * MiB);
    expect(held.length).toBe(32);
    held = null;
    expect(liveHeapBytes() - before).toBeLessThan(4 * MiB);
  });

  it("the measuring mode is on only when the test asks for it", () => {
    expect(measuresLiveHeap({ CAELO_GENERATOR_LIVE_HEAP: "1" })).toBe(true);
    expect(measuresLiveHeap({})).toBe(false);
  });

  // The generator is spawned by the admin. On Linux `getrusage`'s mark is
  // kept across exec, so a child read its parent's peak as its own (915 MB
  // in CI's test shard for builds below 340 MB); the reading must be its own.
  it.skipIf(process.platform !== "linux")(
    "a spawned process reads its own peak, not the one it inherited from its parent",
    async () => {
      const probe = `const { peakRssBytes } = await import(${JSON.stringify(join(import.meta.dir, "process-memory.ts"))});
console.log(JSON.stringify({ own: peakRssBytes(), rusage: process.resourceUsage().maxRSS * 1024 }));`;
      // A parent that holds 256 MiB, then spawns the probe.
      const parent = `const held = new Uint8Array(${256 * MiB}).fill(1);
const child = Bun.spawn(["bun", "-e", ${JSON.stringify(probe)}], { stdout: "pipe" });
console.log(await new Response(child.stdout).text(), held[7]);`;
      const run = Bun.spawn(["bun", "-e", parent], { stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
      ]);
      expect(await run.exited, err).toBe(0);
      const { own, rusage } = JSON.parse(out.trim().split("\n")[0] ?? "") as {
        own: number;
        rusage: number;
      };
      // The inherited mark: at least the parent's 256 MiB.
      expect(rusage).toBeGreaterThan(256 * MiB);
      // A fresh Bun process: well below what it inherited.
      expect(own).toBeLessThan(160 * MiB);
    },
    30_000,
  );
});
