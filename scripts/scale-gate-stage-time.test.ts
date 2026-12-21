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
import { draftPluginTables, SHIPPED_PLUGIN_SLUGS, selectPlugins } from "./scale-gate/plugins.ts";
import {
  accountPhases,
  anonOf,
  type CgroupSample,
  familiesOf,
  familyOf,
  firstWriteTarget,
  ioOf,
  oomKillsOf,
  RECORD_WRITE,
  runWindows,
  type StatementCost,
  useBetween,
  valueAt,
} from "./scale-gate/stage-accounting.ts";
import {
  breakdownOf,
  formatScenarios,
  parseSequence,
  partOf,
  perPageOf,
  type ScenarioRun,
  shardCpuPerPage,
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
      answerLagMs: 2000,
      pageCount: 50_000,
      buildPlan: { kind: "incremental", rendered: 50_000 },
      breakdown: breakdownOf([{ phase: "generator.compose", ms: 120_000 }]),
      phases: [],
      adminPeakRssMb: 700,
      generatorPeakRssMb: 900,
      admin: { cpuSeconds: 280, throttledSeconds: 3, peakMemoryMb: 1600, peakAnonMb: 900 },
      postgres: { cpuSeconds: 50, throttledSeconds: 40, peakMemoryMb: 600, peakAnonMb: 150 },
      phaseUse: [],
      database: {
        statementMs: 90_000,
        families: [
          { family: "key rows", totalMs: 60_000, share: 66.7, calls: 4, rows: 9, statements: 2 },
          { family: "other", totalMs: 30_000, share: 33.3, calls: 7, rows: 1, statements: 3 },
        ],
        triggerFunctionsMs: 1500,
        statements: [
          {
            database: "cms_admin",
            calls: 1,
            totalMs: 5,
            meanMs: 5,
            readMs: 0,
            rows: 1,
            family: "other",
            query: "SELECT 'a\\' || b",
          },
        ],
        functions: [],
      },
      perPage: perPageOf(
        50_000,
        { kind: "incremental", rendered: 50_000 },
        { cpuSeconds: 280, throttledSeconds: 3, peakMemoryMb: 1600, peakAnonMb: 900 },
        { cpuSeconds: 50, throttledSeconds: 40, peakMemoryMb: 600, peakAnonMb: 150 },
      ),
      audit: {
        status: "errored",
        errorCode: "browser-missing",
        waitMs: 1000,
        runMs: 90_000,
        indexMs: 120_000,
        indexFailed: 0,
        ticks: 1,
        tickErrors: [],
        admin: null,
        postgres: null,
        database: null,
      },
      anchors: { stagedAt: 0, runStartedAt: 1000, runEndedAt: 299_000, doneAt: 300_000 },
      timeline: { admin: [], postgres: [], errors: [] },
    };
    const text = formatScenarios({
      pages: 50_000,
      cpuModel: null,
      plugins: [],
      cgroups: { admin: "host", postgres: "host" },
      timelineErrors: [],
      postgresCpus: 0.2,
      adminCpus: 1,
      settleSeconds: 30,
      runs: [run],
    });
    expect(text).toContain("50000 pages, Postgres 0.2 vCPU, admin 1 vCPU, plugins: no plugin.");
    expect(text).toContain(
      "| header-menu | 50000 rendered | 300.0 s | 6.00 | 1600 / 700 / 900 | 280 | 50 (40) | 1.0 + 90.0 s, errored (browser-missing) | 120.0 s |",
    );
    expect(text).toContain("| header-menu | 0.0 | 0.0 | 0.0 | 0.0 | 120.0 |");
    // CPU per page of the site: 50 s of Postgres and 280 s of admin over 50,000 pages.
    expect(text).toContain("| header-menu | 50000 | 50000 | 1.00 | 0.80 | 5.60 |");
    expect(text).toContain("| key rows | 60.0 | 66.7 % | 4 | 9 | – | 2 |");
    expect(text).toContain("Trigger functions 1.5 s, inside the writes that fired them");
    // A backslash is escaped before the pipes, so it cannot unescape one.
    expect(text).toContain("| other | cms_admin | `SELECT 'a\\\\' \\|\\| b` |");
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
    expect(Object.keys(inputs).sort()).toEqual([
      "baseline",
      "cloud",
      "cpu_profile",
      "pages",
      "paired",
      "pipeline",
      "plugins",
      "sequence",
      "shards",
      "smallest_install",
      "untrusted_shards",
    ]);
    // Epic #1872 — untrusted shards: no verdict of theirs is stored, and the
    // pipeline's Stages start with none stored (the worst case it costs).
    expect(job?.env?.CAELO_PIPELINE_SHARD_VERDICTS).toBe(
      ["$", "{{ inputs.untrusted_shards && '0' || '' }}"].join(""),
    );
    const pairedRun = step("The same Stages built by the pipeline (paired)")?.run ?? "";
    expect(pairedRun).toContain("-e CAELO_PIPELINE_SHARD_VERDICTS");
    expect(pairedRun).toContain('if [ "$CAELO_PIPELINE_SHARD_VERDICTS" = "0" ]; then');
    expect(pairedRun).toContain("TRUNCATE check_verdicts");
    expect(job?.env?.STAGE_PLUGINS).toBe(["$", "{{ inputs.plugins || 'all' }}"].join(""));
    // Epic #1872 — the pipeline is switched on by hand; the nightly and a
    // run without the input build on the generator.
    expect(job?.env?.STAGE_PIPELINE).toBe(
      ["$", "{{ inputs.pipeline && !inputs.paired && '1' || '' }}"].join(""),
    );
    // A paired measurement: the generator's pass first (the admin starts
    // without the pipeline), then the same Stages on the pipeline, in one
    // job on one runner.
    expect(job?.env?.STAGE_PAIRED).toBe(["$", "{{ inputs.paired && '1' || '' }}"].join(""));
    const paired = step("The same Stages built by the pipeline (paired)");
    expect(paired?.if).toBe("env.STAGE_SCENARIOS == '1' && env.STAGE_PAIRED == '1'");
    expect(paired?.run).toContain("export CAELO_STAGE_PIPELINE=1");
    expect(paired?.run).toContain('--sequence "cold,$STAGE_SEQUENCE"');
    expect(paired?.run).toContain("--append");
    const capped = step("Vacuum, cap Postgres, start the admin at the smallest install")?.run ?? "";
    expect(capped).toContain('if [ "$STAGE_PIPELINE" = "1" ]; then');
    expect(capped).toContain("CAELO_SHARD_CLI=/workspace/scripts/scale-gate/docker-shard.ts");
    expect(capped).toContain("-v /var/run/docker.sock:/var/run/docker.sock");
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
    const rest = index("Stage after the changes of the sequence");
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
      'scripts/scale-gate/stage-time-admin.sh" stage-time-admin $limits',
      'expect stage-time-admin memory.max "2147483648"',
    ].map((needle) => capRun.indexOf(needle));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(capRun).toContain('expect stage-time-pg cpu.max "20000 100000"');
    expect(capRun).toContain('expect stage-time-admin cpu.max "100000 100000"');
    expect(capRun).toContain("memory.current");
    expect(capRun).toContain("oomKilled={{.State.OOMKilled}}");
    expect(steps[cold]?.run).toContain("--sequence cold --append");
    expect(steps[rest]?.run).toContain('--sequence "$STAGE_SEQUENCE"');
    expect(steps[upload]?.if).toContain("always()");
    expect(steps[seed]?.run).toContain("--header-menu --article-kb");
    expect(steps[seed]?.run).toContain('--plugins "$STAGE_PLUGINS"');
    // A cold Stage that did not finish writes its diagnostics to the summary.
    expect(steps[cold]?.run).toContain("The cold Stage did not finish");
    expect(step("Check the inputs")?.run).toContain('case "$STAGE_PLUGINS" in');
  });

  it("as on Google Cloud: Postgres 16, its CPU share and disk capped and read back, the round trips emulated", () => {
    expect(job?.env?.STAGE_CLOUD).toBe(
      ["$", "{{ inputs.smallest_install && inputs.cloud && '1' || '' }}"].join(""),
    );
    expect(job?.env?.CLOUD_SQL_DISK_GB).toBe("20");
    const pg = step("Start Postgres (db-f1-micro sized)")?.run ?? "";
    expect(pg).toContain("postgres:16-alpine");
    const capRun = step("Vacuum, cap Postgres, start the admin at the smallest install")?.run ?? "";
    for (const needle of [
      'expect stage-time-pg cpu.max "$(quota "$pg_cpus") 100000"',
      'scripts/scale-gate/cap-postgres-disk.sh stage-time-pg "$CLOUD_SQL_DISK_GB"',
      "scripts/scale-gate/fake-cloud.ts --port 4399",
      "export CAELO_BENCH_CLOUD=http://127.0.0.1:4399",
      'expect stage-time-admin cpu.max "$(quota "$node_cpus") 100000"',
    ]) {
      expect(capRun).toContain(needle);
    }
    // A baseline: built in a worktree of its own, its pass run wholly from
    // there (its admin and its shards: their pipeline format and the code
    // digests they compare are its own), with stage-time/ bound into it;
    // then this commit's pass after Postgres started again with its caches
    // dropped.
    const baseline = step("Build the baseline's admin")?.run ?? "";
    expect(baseline).toContain('git worktree add --detach "$RUNNER_TEMP/baseline" FETCH_HEAD');
    expect(baseline).toContain(
      'grep -rqF CAELO_BENCH_CLOUD "$RUNNER_TEMP/baseline/apps/admin/build"',
    );
    for (const needle of [
      'admin_root="$RUNNER_TEMP/baseline"',
      'sudo mount --bind "$PWD/stage-time" "$admin_root/stage-time"',
      'export CAELO_BENCH_HOST_WORKSPACE="$admin_root"',
      '(cd "$admin_root" && "$GITHUB_WORKSPACE/scripts/scale-gate/stage-time-admin.sh" stage-time-admin $limits)',
    ]) {
      expect(capRun).toContain(needle);
    }
    const head = step("The same Stages built by this commit (paired against the baseline)");
    expect(head?.if).toBe("env.STAGE_SCENARIOS == '1' && env.STAGE_BASELINE != ''");
    expect(head?.run).toContain("echo 3 | sudo tee /proc/sys/vm/drop_caches");
    // The baseline's pass starts from the same cold state.
    const first = capRun.indexOf("echo 3 | sudo tee /proc/sys/vm/drop_caches");
    expect(first).toBeGreaterThan(capRun.indexOf("VACUUM (ANALYZE)"));
    expect(first).toBeLessThan(capRun.indexOf("scripts/scale-gate/stage-time-admin.sh"));
    expect(head?.run).toContain('--sequence "rebuild,$STAGE_SEQUENCE"');
    expect(head?.run).toContain("--label head");
    expect(parseSequence("rebuild,update")).toEqual(["rebuild", "update"]);
    // The generator's pass of a paired measurement is not modelled.
    expect(step("Check the inputs")?.run).toContain(
      'if [ "$STAGE_CLOUD" = "1" ] && [ "$STAGE_PAIRED" = "1" ]; then',
    );
    // The model is the pipeline's: the generator would pay the caps alone.
    expect(step("Check the inputs")?.run).toContain(
      'if [ "$STAGE_CLOUD" = "1" ] && [ "$STAGE_PIPELINE" != "1" ]; then',
    );
    // This commit's pass has the first pass's caps, also without smallest_install.
    expect(head?.run).toContain(
      'if [ "$SMALLEST_INSTALL" = "1" ]; then limits="--cpus=1 --memory=2g --memory-swap=2g"; fi',
    );
  });

  it("starts the admin under test with what a measured Stage needs", () => {
    const script = readFileSync(join(import.meta.dir, "scale-gate/stage-time-admin.sh"), "utf8");
    for (const needle of [
      "SPDX-License-Identifier: MPL-2.0",
      'docker run -d --name "$name" --network host "$@" -e BUN_OPTIONS',
      // A shell expansion, not a template: `$` and `{` joined.
      ['oven/bun:1.4.5 bun run "$', '{STAGE_TIME_ADMIN_BUILD:-build}/index.js"'].join(""),
      "-e CAELO_PROVIDER=self-hosted",
      "-e CAELO_COLLECTIONS_STAGING_STORE=",
      "-e CAELO_SCHEDULER_CLOCK=off",
      'docker logs -f "$name" >> stage-time/admin.log',
    ]) {
      expect(script).toContain(needle);
    }
  });

  it("reads the scenarios of --sequence and refuses an unknown one", () => {
    expect(parseSequence("cold,update,header-menu, one-page")).toEqual([
      "cold",
      "update",
      "header-menu",
      "one-page",
    ]);
    expect(() => parseSequence("cold,warm")).toThrow('unknown scenario "warm"');
  });

  it("puts no expression in a run script", () => {
    for (const s of steps) expect(s.run ?? "").not.toContain("${{");
  });
});

describe("the plugins a measurement runs with (#1872's core baseline)", () => {
  it("takes all, none or a list, in activation order", () => {
    expect(selectPlugins("all").map((p) => p.slug)).toEqual([...SHIPPED_PLUGIN_SLUGS]);
    expect(selectPlugins("none")).toEqual([]);
    expect(selectPlugins("site-search, international-site").map((p) => p.slug)).toEqual([
      "international-site",
      "site-search",
    ]);
  });

  it("refuses an unknown slug and a plugin without one it requires", () => {
    expect(() => selectPlugins("search")).toThrow('"search" is no shipped plugin');
    expect(() => selectPlugins("ratings")).toThrow('"ratings" requires "consent-manager"');
    expect(() => selectPlugins(" , ")).toThrow("all");
  });

  it("keeps the active plugins' ratio of draft rows, and has none without them", () => {
    const tables = [
      { slug: "consent-manager", schema: "a", table: "x", rows: 10, share: 66 },
      { slug: "international-site", schema: "b", table: "y", rows: 5, share: 34 },
    ];
    const id = (slug: string) => `id-${slug}`;
    expect(draftPluginTables(tables, id).map((t) => t.share)).toEqual([66, 34]);
    expect(draftPluginTables(tables.slice(1), id)).toEqual([
      { pluginId: "id-international-site", schema: "b", table: "y", rows: 5, share: 100 },
    ]);
    expect(draftPluginTables([], id)).toEqual([]);
  });
});

describe("a Stage's resources phase by phase (stage-accounting.ts)", () => {
  // Two containers sampled each second from t = 1000: the admin uses a
  // whole core, Postgres a fifth and is throttled the rest of each second.
  const sample = (t: number, cpu: number, throttled: number, memMb: number): CgroupSample => ({
    t,
    usageUsec: cpu * 1e6,
    throttledUsec: throttled * 1e6,
    memoryBytes: memMb * 2 ** 20,
    anonBytes: (memMb / 2) * 2 ** 20,
    oomKills: 0,
    // Postgres reads 100 blocks of 8 KB a second and writes 20.
    io: {
      readBytes: t * 100 * 8.192,
      writeBytes: t * 20 * 8.192,
      readOps: t / 10,
      writeOps: t / 50,
    },
  });
  const admin = Array.from({ length: 11 }, (_, i) => sample(1000 + i * 1000, i, 0, 100 + i));
  const postgres = Array.from({ length: 11 }, (_, i) =>
    sample(1000 + i * 1000, i * 0.2, i * 0.8, i === 4 ? 600 : 300),
  );

  it("reads a counter between two samples on the line between them", () => {
    expect(valueAt(admin, 2500, "usageUsec")).toBe(1.5e6);
    expect(valueAt(admin, 500, "usageUsec")).toBe(0);
    expect(valueAt(admin, 20_000, "usageUsec")).toBeNull();
  });

  it("gives a window its CPU, throttled time and the highest memory sampled in it", () => {
    expect(useBetween(postgres, 3000, 6000)).toEqual({
      cpuSeconds: 0.6,
      throttledSeconds: 2.4,
      peakMemoryMb: 600,
      peakAnonMb: 300,
      readIops: 100,
      writeIops: 20,
      readMb: 2.3,
      writeMb: 0.5,
    });
    // Shorter than the interval: the sample nearest to it.
    expect(useBetween(admin, 3100, 3300)?.peakMemoryMb).toBe(102);
  });

  it("lays the run's laps out from its start; the record write fills the rest until its end", () => {
    const phases = [
      { phase: "stage.merge", ms: 1000 },
      { phase: "start.seo", ms: 200 },
      { phase: "start", ms: 500 },
      { phase: "generator.compose", ms: 3000 },
      { phase: "generator.record", ms: 1000 },
      { phase: "generator", ms: 5000 },
      { phase: "finish", ms: 500 },
    ];
    // `start` is timed from the run's started_at (4000); the Stage's own
    // steps end where it begins; deploy.finish_trigger writes the record
    // after the last lap, until finished_at (11000).
    expect(runWindows(phases, { startedAt: 4000, endedAt: 11_000 })).toEqual([
      { phase: "stage.merge", from: 3000, to: 4000 },
      { phase: "start", from: 4000, to: 4500 },
      { phase: "generator", from: 4500, to: 9500 },
      { phase: "finish", from: 9500, to: 10_000 },
      { phase: RECORD_WRITE, from: 10_000, to: 11_000 },
    ]);
    expect(() => runWindows([{ phase: "generator", ms: 1 }], { startedAt: 0, endedAt: 1 })).toThrow(
      "no start phase",
    );
    const rows = accountPhases({
      phases: phases.map((p) =>
        p.phase.startsWith("generator.")
          ? { ...p, cpuMs: 2000, peakRssMb: 400 }
          : { ...p, cpuMs: 100 },
      ),
      stagedAt: 2000,
      runStartedAt: 4000,
      runEndedAt: 11_000,
      doneAt: 11_500,
      timeline: { admin, postgres, errors: [] },
    });
    expect(rows.map((r) => [r.phase, r.level, r.ms])).toEqual([
      ["(before the run)", 0, 1000],
      ["stage.merge", 0, 1000],
      ["start", 0, 500],
      ["generator", 0, 5000],
      ["generator.compose", 1, 3000],
      ["generator.record", 1, 1000],
      ["finish", 0, 500],
      [RECORD_WRITE, 0, 1000],
      ["(after the run)", 0, 500],
    ]);
    const generator = rows.find((r) => r.phase === "generator");
    // The container's CPU over the window; the admin process's own and the
    // generator child's (its phases added up) beside it.
    expect(generator?.adminCpuSeconds).toBe(5);
    expect(generator?.processCpuSeconds).toBe(0.1);
    expect(generator?.generatorCpuSeconds).toBe(4);
    expect(generator?.postgresCpuSeconds).toBe(1);
    expect(generator?.postgresThrottledSeconds).toBe(4);
    // A generator phase interleaves batch by batch: no window of its own.
    const compose = rows.find((r) => r.phase === "generator.compose");
    expect(compose?.postgresCpuSeconds).toBeNull();
    expect(compose?.processCpuSeconds).toBe(2);
    expect(compose?.processPeakRssMb).toBe(400);
  });

  it("adds up io.stat over its devices; a cgroup without I/O has none", () => {
    expect(
      ioOf(
        "8:0 rbytes=8192 wbytes=4096 rios=2 wios=1 dbytes=0 dios=0\n259:0 rbytes=8192 wbytes=0 rios=1 wios=0 dbytes=0 dios=0\n",
      ),
    ).toEqual({ readBytes: 16_384, writeBytes: 4096, readOps: 3, writeOps: 1 });
    expect(ioOf("")).toEqual({ readBytes: 0, writeBytes: 0, readOps: 0, writeOps: 0 });
  });

  it("reads anonymous memory from memory.stat and the kills for memory from memory.events", () => {
    expect(anonOf("anon 4096\nfile 8192\n")).toBe(4096);
    expect(() => anonOf("file 1\n")).toThrow("no anon line");
    expect(oomKillsOf("low 0\nhigh 0\nmax 12\noom 1\noom_kill 1\noom_group_kill 0\n")).toBe(1);
    expect(() => oomKillsOf("max 0\n")).toThrow("no oom_kill line");
  });
});

describe("the pipeline's shards' CPU per page (perf/stage-cloud-bounds)", () => {
  it("adds the shards' steps per page rendered, without their start; none for the generator", () => {
    const phases = [
      { phase: "generator.shard.compose", ms: 9000, cpuMs: 8000 },
      { phase: "generator.shard.consumer.quality:facts", ms: 4000, cpuMs: 4000 },
      { phase: "generator.shard.csp-scan", ms: 1000, cpuMs: 1000 },
      { phase: "generator.shard.minify", ms: 1000, cpuMs: 1000 },
      { phase: "generator.shard.start.boot", ms: 3000, cpuMs: 3000 },
      { phase: "generator.chunks", ms: 20000, cpuMs: 500 },
    ];
    expect(shardCpuPerPage(phases, 1000)).toEqual({ compose: 8, facts: 4, csp: 1, all: 14 });
    expect(shardCpuPerPage([{ phase: "generator.compose", ms: 1, cpuMs: 1 }], 10)).toBeNull();
  });
});

describe("a Stage's statement families", () => {
  it("puts a statement in the family of the first rule its tables match", () => {
    const cases: Array<[string, string]> = [
      [
        "INSERT INTO stage_reference_keys (target_id, key, page_id) SELECT DISTINCT a.target_id FROM stage_reference_pages a",
        "key rows",
      ],
      ["INSERT INTO stage_page_dep_own_keys (target_id, page_id, key) SELECT $1", "key rows"],
      // The pipeline's record (epic #1872): its page rows, changes, chunks and keys.
      ["INSERT INTO stage_pipeline_pages (target_id, page_id) SELECT $1", "build record"],
      ["UPDATE stage_pipeline_changes SET gen_to = $1 WHERE target_id = $2", "build record"],
      [
        "INSERT INTO stage_reference_pages AS x (target_id, page_id) SELECT $1",
        "reference records",
      ],
      [
        "WITH parts AS ( INSERT INTO stage_chrome_part_sets (run_id, hash) SELECT $1 ) SELECT 1",
        "page store/facts",
      ],
      [
        "SELECT f.page_id FROM stage_page_facts f JOIN pages p ON p.id = f.page_id",
        "page store/facts",
      ],
      ["SELECT page_id FROM stage_page_records WHERE target_id = $1", "build record"],
      ["UPDATE deploy_runs SET lease_expires_at = $1 WHERE id = $2", "build record"],
      [
        "INSERT INTO plugin_feed_deliveries (plugin_id) SELECT plugin_id FROM x",
        "feed deliveries/findings",
      ],
      [
        "SELECT id FROM plugin_international_site.page_variants WHERE page_id = $1",
        "plugin storage",
      ],
      ["SELECT xid FROM entity_changes WHERE xid > $1", "journal triggers"],
      [
        "SELECT m.id, m.html FROM modules m LEFT JOIN content_instances ci ON ci.module_id = m.id",
        "content reads",
      ],
      ["UPDATE site_snapshots SET staged_at = $1 WHERE chat_branch_id = $2", "other"],
      ["COMMIT", "other"],
      // A write is its first target's: the build record's upsert names the
      // key rows it replaces after the pages it records.
      [
        "WITH r AS (SELECT * FROM jsonb_to_recordset($1) AS r(page_id uuid, deps text[])), a AS (INSERT INTO stage_run_pages (run_id) SELECT 1 ON CONFLICT (run_id) DO UPDATE SET x = 1), d AS (INSERT INTO stage_page_deps (page_id) SELECT 1) SELECT 1",
        "build record",
      ],
      ["SELECT id FROM pages WHERE id = $1 FOR NO KEY UPDATE SKIP LOCKED", "content reads"],
    ];
    for (const [query, family] of cases) expect([query, familyOf(query)]).toEqual([query, family]);
  });

  it("finds the first table a statement writes, past lock clauses and upserts", () => {
    expect(firstWriteTarget("INSERT INTO a (x) SELECT 1 ON CONFLICT (x) DO UPDATE SET x = 2")).toBe(
      "a",
    );
    expect(firstWriteTarget("UPDATE public.b SET x = 1")).toBe("public.b");
    expect(firstWriteTarget("WITH d AS (DELETE FROM c RETURNING id) SELECT 1")).toBe("c");
    expect(firstWriteTarget("SELECT 1 FROM t FOR UPDATE OF t SKIP LOCKED")).toBeNull();
    expect(firstWriteTarget("SELECT 1 FROM t FOR NO KEY UPDATE")).toBeNull();
  });

  it("adds every statement up in its family, largest first, with its share", () => {
    const st = (family: StatementCost["family"], totalMs: number): StatementCost => ({
      database: "cms_admin",
      calls: 2,
      totalMs,
      meanMs: totalMs / 2,
      readMs: 0,
      // A MB of WAL for every 100 ms.
      walBytes: (totalMs / 100) * 2 ** 20,
      rows: 3,
      family,
      query: "q",
    });
    expect(
      familiesOf([st("other", 100), st("key rows", 250), st("other", 50), st("key rows", 100)]),
    ).toEqual([
      { family: "key rows", totalMs: 350, share: 70, calls: 4, rows: 6, walMb: 3.5, statements: 2 },
      { family: "other", totalMs: 150, share: 30, calls: 4, rows: 6, walMb: 1.5, statements: 2 },
    ]);
  });
});
