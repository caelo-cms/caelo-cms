// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1875) — the nightly timed full Stage's check
 * (scripts/scale-gate/stage-time.ts): over budget fails, well under asks for
 * a lower budget, and a budget is recorded from several jobs as their
 * highest median with a tolerance of their spread. The decision of
 * 2026-12-09's measurement (`--scenarios`): its grouping of a run's phases,
 * its report, and the workflow path that runs it at the smallest install's
 * caps.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";
import { moduleCss } from "./scale-gate/page-weight.ts";
import {
  breakdownOf,
  formatScenarios,
  parseSequence,
  partOf,
  type ScenarioRun,
} from "./scale-gate/stage-scenarios.ts";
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

describe("the Stage scenarios at the smallest install's caps (#1872, decision 2026-12-09)", () => {
  it("groups a run's phases as the epic's budget table does, each leaf once", () => {
    const phases = [
      { phase: "stage.select", ms: 1 },
      { phase: "stage.classify", ms: 20 },
      { phase: "stage.merge", ms: 30 },
      { phase: "stage.consumers", ms: 1000 },
      { phase: "start.seo", ms: 4 },
      { phase: "start.quality-gate", ms: 2 },
      { phase: "start.references", ms: 0 },
      { phase: "start.fingerprint", ms: 13 },
      { phase: "start", ms: 19 },
      { phase: "references", ms: 3000 },
      { phase: "generator.load-pages", ms: 100 },
      { phase: "generator.load-batch", ms: 150 },
      { phase: "generator.compose", ms: 5000 },
      { phase: "generator.seo", ms: 1100 },
      { phase: "generator.csp-scan", ms: 500 },
      { phase: "generator.write", ms: 300 },
      { phase: "generator.page-output", ms: 10000 },
      { phase: "generator.record", ms: 460 },
      { phase: "generator.gc", ms: 870 },
      { phase: "generator.record", ms: 10 },
      { phase: "generator.sync-current", ms: 87 },
      { phase: "generator", ms: 18577 },
      { phase: "publish", ms: 91 },
      { phase: "finish", ms: 160 },
    ];
    expect(breakdownOf(phases)).toEqual({
      checks: 26,
      merge: 1031,
      references: 3000,
      reading: 250,
      compose: 5000,
      passes: 1600,
      delivery: 10000,
      write: 387,
      record: 470,
      publish: 91,
      // start.fingerprint, generator.gc and finish: the parents `start` and
      // `generator` hold the rest and are not counted again.
      other: 13 + 870 + 160,
    });
  });

  it("reads the admin log's names too (`deploy.` in front)", () => {
    expect(partOf("deploy.generator.compose")).toBe("compose");
    expect(partOf("deploy.references")).toBe("references");
    expect(partOf("stage.classify")).toBe("checks");
  });

  it("prints a row per Stage with its plan, wall time and audit", () => {
    const run: ScenarioRun = {
      scenario: "header-menu",
      runId: "r1",
      wallMs: 300_000,
      pageCount: 50_000,
      buildPlan: { kind: "incremental", rendered: 50_000 },
      breakdown: breakdownOf([{ phase: "generator.compose", ms: 120_000 }]),
      phases: [],
      adminPeakRssMb: 700,
      generatorPeakRssMb: 900,
      admin: { cpuSeconds: 280, throttledSeconds: 3, peakMemoryMb: 1600 },
      postgres: { cpuSeconds: 50, throttledSeconds: 40, peakMemoryMb: 600 },
      statements: [],
      functions: [],
      audit: {
        status: "errored",
        errorCode: "browser-missing",
        waitMs: 1000,
        runMs: 90_000,
        indexMs: 120_000,
        indexFailed: 0,
        ticks: 1,
        admin: null,
        postgres: null,
      },
    };
    const text = formatScenarios({
      pages: 50_000,
      postgresCpus: 0.2,
      adminCpus: 1,
      settleSeconds: 30,
      runs: [run],
    });
    expect(text).toContain("50000 pages, Postgres 0.2 vCPU, admin 1 vCPU.");
    expect(text).toContain(
      "| header-menu | 50000 rendered | 300.0 s | 6.00 | 1600 / 700 / 900 | 280 | 50 (40) | 1.0 + 90.0 s, errored (browser-missing) | 120.0 s |",
    );
    expect(text).toContain("| header-menu | 0.0 | 0.0 | 0.0 | 0.0 | 120.0 |");
  });

  it("sizes a module stylesheet as asked", () => {
    const css = moduleCss("main-menu", 12);
    expect(css.length).toBeGreaterThanOrEqual(12 * 1024);
    expect(css.length).toBeLessThan(13 * 1024);
    expect(css).toContain(".main-menu-0{");
  });
});

interface WorkflowStep {
  readonly name?: string;
  readonly if?: string;
  readonly run?: string;
}
const workflow = yaml.load(
  readFileSync(join(import.meta.dir, "../.github/workflows/stage-time.yml"), "utf8"),
) as {
  readonly on: { readonly workflow_dispatch?: { readonly inputs?: Record<string, unknown> } };
  readonly jobs: Record<
    string,
    {
      readonly if?: string;
      readonly env?: Record<string, string>;
      readonly "timeout-minutes"?: number | string;
      readonly steps: WorkflowStep[];
    }
  >;
};

describe("stage-time.yml's measurement by hand (#1872)", () => {
  const job = workflow.jobs["stage-time"];
  const steps = job?.steps ?? [];
  const step = (name: string) => steps.find((s) => s.name === name);

  it("takes the page count and the caps as inputs; the nightly stays at 3,620 pages", () => {
    const inputs = workflow.on.workflow_dispatch?.inputs ?? {};
    expect(Object.keys(inputs).sort()).toEqual(["cpu_profile", "pages", "smallest_install"]);
    // A workflow expression: `$` and `{{` joined, so this is no template string.
    expect(job?.env?.SCALE_GATE_PAGES).toBe(["$", "{{ inputs.pages || '3620' }}"].join(""));
    // The nightly path is the budget-held run, unchanged.
    expect(step("Stage four times and hold the time per page")?.if).toBe(
      "env.STAGE_SCENARIOS != '1'",
    );
  });

  it("caps Postgres at db-f1-micro after seeding and settling, and boots a fresh admin at 1 vCPU / 2 GiB", () => {
    const pg = step("Start Postgres (db-f1-micro sized)")?.run ?? "";
    expect(pg).toContain("--memory=614m");
    expect(pg).toContain("max_connections=100");
    expect(pg).toContain("shared_preload_libraries=pg_stat_statements");
    const index = (name: string) => steps.findIndex((s) => s.name === name);
    const seed = index("Seed the fixture");
    const settle = index("Start the admin and let the plugins settle (uncapped)");
    const cap = index("Vacuum, cap Postgres, start the admin at the smallest install");
    const cold = index("Stage cold at the smallest install's caps");
    const upload = index("Upload the cold Stage");
    const rest = index("Stage after a header menu change and a one-page change, twice");
    expect([seed, settle, cap, cold, upload, rest].every((i) => i >= 0)).toBe(true);
    expect(seed < settle && settle < cap && cap < cold && cold < upload && upload < rest).toBe(
      true,
    );
    // The settle's admin: uncapped and never profiled (a profile would hold
    // every sample of the whole wait).
    const settleRun = steps[settle]?.run ?? "";
    expect(settleRun).toContain("scripts/scale-gate/stage-time-admin.sh stage-time-admin\n");
    expect(settleRun).not.toContain("BUN_OPTIONS");
    expect(settleRun).toContain("--settle-only");
    expect(settleRun).toContain("--settle-diagnostics stage-time/settle-diagnostics.json");
    // The Stages' admin: stopped and started again, capped from its boot,
    // profiled only when asked, each cap read back and printed.
    const capRun = steps[cap]?.run ?? "";
    const order = [
      "docker stop -t 120 stage-time-admin",
      "VACUUM (ANALYZE)",
      "docker update --cpus=0.2 stage-time-pg",
      'limits="--cpus=1 --memory=2g --memory-swap=2g"',
      'export BUN_OPTIONS="--cpu-prof-md',
      "scripts/scale-gate/stage-time-admin.sh stage-time-admin $limits",
      'expect stage-time-admin memory.max "2147483648"',
    ].map((needle) => capRun.indexOf(needle));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(capRun).toContain('expect stage-time-pg cpu.max "20000 100000"');
    expect(capRun).toContain('expect stage-time-admin cpu.max "100000 100000"');
    expect(capRun).toContain("memory.current");
    expect(capRun).toContain("oomKilled={{.State.OOMKilled}}");
    expect(steps[cold]?.run).toContain("--sequence cold --append");
    expect(steps[rest]?.run).toContain("--sequence header-menu,one-page,header-menu,one-page");
    expect(steps[upload]?.if).toContain("always()");
    expect(steps[seed]?.run).toContain("--header-menu --article-kb");
  });

  it("starts the admin under test with what a measured Stage needs", () => {
    const script = readFileSync(join(import.meta.dir, "scale-gate/stage-time-admin.sh"), "utf8");
    for (const needle of [
      "SPDX-License-Identifier: MPL-2.0",
      'docker run -d --name "$name" --network host "$@" -e BUN_OPTIONS',
      "oven/bun:1.4.5 bun run build/index.js",
      "-e CAELO_PROVIDER=self-hosted",
      "-e CAELO_COLLECTIONS_STAGING_STORE=",
      "-e CAELO_SCHEDULER_CLOCK=off",
      'docker logs -f "$name" >> stage-time/admin.log',
    ]) {
      expect(script).toContain(needle);
    }
  });

  it("reads the scenarios of --sequence and refuses an unknown one", () => {
    expect(parseSequence("cold,header-menu, one-page")).toEqual([
      "cold",
      "header-menu",
      "one-page",
    ]);
    expect(() => parseSequence("cold,warm")).toThrow('unknown scenario "warm"');
  });

  it("puts no expression in a run script", () => {
    for (const s of steps) expect(s.run ?? "").not.toContain("${{");
  });
});
