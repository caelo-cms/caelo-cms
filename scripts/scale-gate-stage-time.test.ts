// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1875) — the nightly timed full Stage's check
 * (scripts/scale-gate/stage-time.ts): over budget fails, well under asks for
 * a lower budget, and a budget is recorded from several jobs as their
 * highest median with a tolerance of their spread.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  judge,
  record,
  type StageTimeBudget,
  type StageTimeResult,
} from "./scale-gate/stage-time.ts";

const budget: StageTimeBudget = {
  pages: 3620,
  perPage: { stage: 20, generator: 15, compose: 4 },
  tolerance: 0.2,
  recordedFrom: [],
};
const result = (stage: number, generator: number, compose: number): StageTimeResult => ({
  pages: 3620,
  runs: [],
  median: { stage, generator, compose },
});

describe("the timed full Stage", () => {
  it("holds a run within its tolerance", () => {
    expect(judge(result(20, 15, 4), budget)).toEqual([]);
    expect(judge(result(23.9, 17.9, 4.7), budget)).toEqual([]);
  });

  it("fails a run over its budget, naming the value", () => {
    const lines = judge(result(25, 15, 4), budget);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("stage: 25.00 ms per page, over its budget of 20.00");
  });

  it("never fails a run for being fast (runners differ; a win is recorded with --record)", () => {
    expect(judge(result(5, 3, 1), budget)).toEqual([]);
  });

  it("refuses a run of another page count", () => {
    expect(judge({ ...result(20, 15, 4), pages: 362 }, budget)[0]).toContain("362 pages");
  });

  it("records the highest median and a tolerance from the spread, at least 15 %", () => {
    const b = record(
      [
        result(20, 15, 4),
        result(22, 16, 4.4),
        result(21, 15.5, 4.2),
        result(20.5, 15.2, 4.1),
        result(21.5, 15.8, 4.3),
      ],
      ["a", "b", "c", "d", "e"],
    );
    expect(b.perPage).toEqual({ stage: 22, generator: 16, compose: 4.4 });
    expect(b.tolerance).toBe(0.15);
    const wide = record(
      [
        result(20, 15, 4),
        result(30, 15, 4),
        result(25, 15, 4),
        result(22, 15, 4),
        result(28, 15, 4),
      ],
      ["a", "b", "c", "d", "e"],
    );
    expect(wide.tolerance).toBe(0.5);
  });

  it("refuses to record from fewer than five runs, so one noisy run cannot set the budget", () => {
    const four = [result(20, 15, 4), result(21, 15, 4), result(22, 15, 4), result(23, 15, 4)];
    expect(() => record(four, ["a", "b", "c", "d"])).toThrow("five");
    expect(() => record([result(20, 15, 4)], ["a"])).toThrow("five");
  });

  it("has a recorded budget for the fixture's 3,620 pages", () => {
    const recorded = JSON.parse(
      readFileSync(join(import.meta.dir, "scale-gate/stage-time-budget.json"), "utf8"),
    ) as StageTimeBudget;
    expect(recorded.pages).toBe(3620);
    expect(recorded.tolerance).toBeGreaterThanOrEqual(0.15);
    for (const v of Object.values(recorded.perPage)) expect(v).toBeGreaterThan(0);
  });
});
