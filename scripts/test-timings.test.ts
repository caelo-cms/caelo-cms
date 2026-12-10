// SPDX-License-Identifier: MPL-2.0

/**
 * The measured-time split of CI's test shards (scripts/test-timings.ts).
 *
 * Until 2026-12-09 the shards were balanced by file size; the heavy Stage
 * files (incremental-stage, build-memory, clipped-text) are small for what
 * they run, landed in one shard together and ran it past its 20-minute
 * bound. The split now weighs each file by its run time from CI's own logs.
 */

import { describe, expect, it } from "bun:test";
import { shardFiles } from "./coverage-check.js";
import {
  averageTimings,
  fileWeights,
  loadTestTimings,
  parseShardLogTimings,
  type TestTimings,
} from "./test-timings.js";

// The shape of a `Test shard` job log: GitHub's timestamp, then Bun's
// per-file log group, the tests, and each tier's closing line.
const LOG = [
  "﻿2026-12-09T12:57:37.6244388Z ##[group]Run bun run coverage:check --shard 1/4",
  "2026-12-09T12:57:37.8113048Z bun test v1.4.5 (a7733435c)",
  "2026-12-09T12:57:38.0000000Z ##[group]scripts/a.test.ts:",
  "2026-12-09T12:57:38.0100000Z (pass) a > one [1.00ms]",
  "2026-12-09T12:57:38.5000000Z ##[endgroup]",
  "2026-12-09T12:57:38.5000000Z ##[group]apps/admin/src/routes/(authed)/b.test.ts:",
  "2026-12-09T12:57:41.0000000Z ##[endgroup]",
  "2026-12-09T12:57:41.2500000Z Ran 3 tests across 2 files. [3.44s]",
  "2026-12-09T12:57:41.3000000Z bun test v1.4.5 (a7733435c)",
  "2026-12-09T12:57:42.0000000Z ##[group]packages/c.integration.test.ts:",
  "2026-12-09T12:59:42.0000000Z Ran 9 tests across 1 file. [120.70s]",
  "2026-12-09T12:59:42.1000000Z ##[group]Run actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
].join("\n");

describe("parseShardLogTimings", () => {
  it("times each file from its header to the next header or its tier's closing line", () => {
    expect(Object.fromEntries(parseShardLogTimings(LOG))).toEqual({
      "scripts/a.test.ts": 500,
      "apps/admin/src/routes/(authed)/b.test.ts": 2750,
      "packages/c.integration.test.ts": 120000,
    });
  });

  it("refuses a log that ends while a file runs (a cancelled shard)", () => {
    const cancelled = LOG.split("\n").slice(0, 10).join("\n");
    expect(() => parseShardLogTimings(cancelled)).toThrow(/ends while packages\/c\.integration/);
  });

  it("refuses a file that ran twice", () => {
    const twice = `${LOG}\n2026-12-09T13:00:00.0000000Z ##[group]scripts/a.test.ts:\n2026-12-09T13:00:01.0000000Z Ran 1 test across 1 file. [1.00s]`;
    expect(() => parseShardLogTimings(twice)).toThrow(/scripts\/a\.test\.ts ran twice/);
  });
});

describe("averageTimings", () => {
  it("averages each file over the runs that measured it, rounded to 10 ms, paths sorted", () => {
    const a = new Map([
      ["b.test.ts", 1000],
      ["a.test.ts", 104],
    ]);
    const b = new Map([["b.test.ts", 3000]]);
    expect(Object.entries(averageTimings([a, b]))).toEqual([
      ["a.test.ts", 100],
      ["b.test.ts", 2000],
    ]);
  });
});

describe("fileWeights", () => {
  const timings: TestTimings = {
    about: "",
    runs: [1],
    files: { "slow.test.ts": 90_000, "fast.test.ts": 1_000 },
  };
  const size = (f: string) =>
    ({ "slow.test.ts": 1_000, "fast.test.ts": 9_000, "new.test.ts": 5_000 })[f] ?? 0;

  it("weighs a timed file by its measured time, not its size", () => {
    const weight = fileWeights(["slow.test.ts", "fast.test.ts"], timings, size);
    expect(weight("slow.test.ts")).toBe(90_000);
    expect(weight("fast.test.ts")).toBe(1_000);
  });

  it("weighs a new file by its size at the tier's measured time per byte", () => {
    // 91 000 ms over 10 000 bytes: 9.1 ms per byte.
    const weight = fileWeights(["slow.test.ts", "fast.test.ts", "new.test.ts"], timings, size);
    expect(weight("new.test.ts")).toBeCloseTo(45_500);
  });

  it("weighs by size alone when no file of the tier is timed", () => {
    const weight = fileWeights(["new.test.ts"], timings, size);
    expect(weight("new.test.ts")).toBe(5_000);
  });

  it("separates small heavy files that the size split put into one shard", () => {
    // In miniature what happened on 2026-12-09: the big file fills one
    // shard by size, so both small heavy files land in the other.
    const files = ["big.test.ts", "heavy-1.test.ts", "heavy-2.test.ts"];
    const bytes = (f: string) => (f === "big.test.ts" ? 100_000 : 10_000);
    const t: TestTimings = {
      about: "",
      runs: [1],
      files: { "big.test.ts": 1_000, "heavy-1.test.ts": 100_000, "heavy-2.test.ts": 100_000 },
    };
    expect([1, 2].map((i) => shardFiles(files, bytes, i, 2))).toEqual([
      ["big.test.ts"],
      ["heavy-1.test.ts", "heavy-2.test.ts"],
    ]);
    const weight = fileWeights(files, t, bytes);
    expect([1, 2].map((i) => shardFiles(files, weight, i, 2))).toEqual([
      ["big.test.ts", "heavy-1.test.ts"],
      ["heavy-2.test.ts"],
    ]);
  });
});

describe("scripts/test-timings.json", () => {
  it("is valid and was written by the refresh script from at least one run", () => {
    const timings = loadTestTimings();
    expect(timings.runs.length).toBeGreaterThan(0);
    expect(Object.keys(timings.files).length).toBeGreaterThan(0);
    const paths = Object.keys(timings.files);
    expect(paths).toEqual([...paths].sort());
  });
});
