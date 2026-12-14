// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1293 regression contract over the query index gate's wiring in
 * `.github/workflows/ci.yml` (docs/dev/query-index-gate.md).
 *
 * The integration tier runs in shards under the plan log; one job judges
 * them as one run. The analyzer can be perfect and the gate still hollow if
 * a shard drops files, the analysis reads only some shards, or a failed
 * shard reads as passing. This test locks the wiring, like
 * `scripts/coverage-ci-step.test.ts` does for the coverage gate:
 *
 * QG1: each shard runs `bun run test` over the files `shard-files.ts` gives
 *      it for `<i>/<number of matrix entries>`, after migrations, against
 *      the Postgres started with `enable_seqscan=off` and auto_explain.
 * QG2: each shard uploads its file list, plan log, stats and catalog dumps
 *      with `if: always()`.
 * QG3: the gate job needs the shards, runs when one failed (`!cancelled()`,
 *      so a run a newer commit cancelled does not wait for a runner), checks
 *      that the shards' file lists are the whole tier with each file once,
 *      analyzes every downloaded shard, and fails unless every shard passed.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";

type Step = {
  name?: string;
  run?: string;
  uses?: string;
  if?: string;
  with?: Record<string, unknown>;
};
type Job = {
  needs?: string | string[];
  if?: string;
  strategy?: { matrix?: { shard?: unknown[] } };
  steps?: ReadonlyArray<Step>;
};

const RAW = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ci.yml"), "utf8");
const jobs = (yaml.load(RAW) as { jobs?: Record<string, Job> }).jobs ?? {};
const shardJob = jobs["query-index-gate-shard"];
const gateJob = jobs["query-index-gate"];
const shardSteps = shardJob?.steps ?? [];
const gateSteps = gateJob?.steps ?? [];
const stepIndex = (steps: ReadonlyArray<Step>, text: string): number =>
  steps.findIndex((s) => s.run?.includes(text));

describe("query index gate CI wiring (#1293)", () => {
  it("QG1: every shard runs its share of the tier under the plan log, after migrations", () => {
    const shards = shardJob?.strategy?.matrix?.shard ?? [];
    expect(shards.length).toBeGreaterThan(1);
    const split = shardSteps.find((s) => s.run?.includes("shard-files.ts"));
    expect(split?.run).toContain("git ls-files '*.integration.test.ts'");
    expect(split?.run).toContain(`\${{ matrix.shard }}/${shards.length}`);
    const postgres = stepIndex(shardSteps, "docker run -d --name gate-pg");
    expect(shardSteps[postgres]?.run).toContain("-c enable_seqscan=off");
    expect(shardSteps[postgres]?.run).toContain("-c auto_explain.log_min_duration=0");
    const migrate = stepIndex(shardSteps, "bun run db:migrate");
    const tier = stepIndex(shardSteps, 'bun run test $(cat "$GATE_DIR/files.txt")');
    expect(postgres).toBeGreaterThanOrEqual(0);
    expect(migrate).toBeGreaterThan(postgres);
    expect(stepIndex(shardSteps, "shard-files.ts")).toBeLessThan(tier);
    expect(tier).toBeGreaterThan(migrate);
  });

  it("QG2: every shard uploads its files, plan log, stats and catalog dumps, also when it failed", () => {
    const upload = shardSteps.find((s) => s.uses?.startsWith("actions/upload-artifact"));
    expect(upload?.if).toBe("always()");
    expect(String(upload?.with?.name)).toMatch(
      /^query-index-gate-shard-\$\{\{ matrix\.shard \}\}$/,
    );
    for (const file of [
      "files.txt",
      "seq.log",
      "filter-stats.txt",
      "policies.tsv",
      "indexes.tsv",
    ]) {
      expect(String(upload?.with?.path)).toContain(file);
    }
  });

  it("QG3: the gate judges every shard as one run and fails unless every shard passed", () => {
    expect(gateJob?.needs).toBe("query-index-gate-shard");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression we match against
    expect(gateJob?.if).toBe("${{ !cancelled() }}");
    const download = gateSteps.find((s) => s.uses?.startsWith("actions/download-artifact"));
    expect(download?.with?.pattern).toBe("query-index-gate-shard-*");
    const complete = gateSteps.find((s) => s.run?.includes("diff"));
    expect(complete?.run).toContain("git ls-files '*.integration.test.ts'");
    expect(complete?.run).toContain("query-index-gate-shard-*/files.txt");
    const analyze = gateSteps.find((s) => s.run?.includes("analyze.ts"));
    expect(analyze?.if).toBe("always()");
    expect(analyze?.run).toContain(
      'for shard in "$RUNNER_TEMP"/query-index-gate/query-index-gate-shard-*',
    );
    const passed = gateSteps.find((s) => s.run?.includes('"$SHARDS" != success'));
    expect(passed?.if).toBe("always()");
    expect(RAW).toMatch(/SHARDS: \$\{\{ needs\.query-index-gate-shard\.result \}\}/);
  });
});
