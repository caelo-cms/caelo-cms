// SPDX-License-Identifier: MPL-2.0

/**
 * Measured run time per test file, the weight CI's test shards are balanced
 * by (`coverage:check --shard`, `scripts/query-index-gate/shard-files.ts`).
 *
 * Why measured time, not file size: the shards were balanced by file size,
 * and size says little about run time. A 20 kB integration file that builds
 * a whole site runs minutes, a 40 kB table of unit cases runs milliseconds.
 * On 2026-12-09 the same split put 403 s of integration tests in one shard
 * and 895 s in another, and a branch whose heavy files all landed in one
 * shard ran it past its 20-minute bound.
 *
 * The timings live in `scripts/test-timings.json`, refreshed from CI's own
 * logs: `bun scripts/test-timings.ts refresh <run-id>…` reads the `Test
 * shard <i>/<n>` jobs of each run (all of them must have passed). Under
 * GitHub Actions `bun test` opens a log group per file as the file starts
 * (`##[group]<path>:`) and GitHub stamps every log line, so a file's time
 * is the gap to the next file's header, or to its tier's closing `Ran N
 * tests` line: load, hooks, the per-file database reset and the tests.
 * Several runs are averaged per file.
 *
 * A file the timings do not know yet (a new file) is weighed by its size,
 * scaled by the time per byte of the timed files of its tier, so it joins
 * the split with a plausible weight until the next refresh. Every weight is
 * a pure function of the tree and the committed file, so every shard
 * computes the same split.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dir, "..");

/** The committed timings, repo-relative. */
export const TIMINGS_FILE = join(REPO_ROOT, "scripts", "test-timings.json");

const TimingsSchema = z.object({
  about: z.string(),
  runs: z.array(z.number().int().positive()).min(1),
  /** Repo-relative test file → mean run time in milliseconds. */
  files: z.record(z.string(), z.number().nonnegative()),
});

/** The parsed timings file. */
export type TestTimings = z.infer<typeof TimingsSchema>;

/** Read and validate `scripts/test-timings.json`. Throws when it is missing or malformed. */
export function loadTestTimings(path: string = TIMINGS_FILE): TestTimings {
  return TimingsSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

/**
 * The shard weight of each of `files` (one tier): its measured time, or for
 * a file without one its size times the tier's measured milliseconds per
 * byte. With no timed file in the tier every file is weighed by its size,
 * which is the old split.
 */
export function fileWeights(
  files: readonly string[],
  timings: TestTimings,
  sizeOf: (file: string) => number,
): (file: string) => number {
  let timedMs = 0;
  let timedBytes = 0;
  for (const file of files) {
    const ms = timings.files[file];
    if (ms === undefined) continue;
    timedMs += ms;
    timedBytes += sizeOf(file);
  }
  const msPerByte = timedMs > 0 && timedBytes > 0 ? timedMs / timedBytes : 1;
  return (file) => timings.files[file] ?? sizeOf(file) * msPerByte;
}

const LOG_LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/;
const FILE_HEADER = /^##\[group\](\S.*\.test\.ts):$/;
const TIER_END = /^Ran \d+ tests? across \d+ files?\./;

/**
 * Per-file run time (ms) from one `Test shard` job log: each file runs
 * from its `##[group]<path>:` header to the next header or its tier's `Ran
 * N tests across M files.` line. Throws on a file that never ends (a
 * cancelled or crashed run) or appears twice: such a log measures nothing
 * reliably.
 */
export function parseShardLogTimings(log: string): Map<string, number> {
  const out = new Map<string, number>();
  let open: { file: string; at: number } | null = null;
  for (const raw of log.split("\n")) {
    const m = LOG_LINE.exec(raw.replace(/^\uFEFF/, "").trimEnd());
    if (!m) continue;
    const at = Date.parse(m[1] ?? "");
    const text = m[2] ?? "";
    const header = FILE_HEADER.exec(text);
    if (!header && !TIER_END.test(text)) continue;
    if (open !== null) {
      if (out.has(open.file)) throw new Error(`${open.file} ran twice in one log`);
      out.set(open.file, Math.max(0, at - open.at));
    }
    open = header ? { file: header[1] ?? "", at } : null;
  }
  if (open !== null) {
    throw new Error(`the log ends while ${open.file} runs: use a run whose test shards all passed`);
  }
  return out;
}

/** The mean time of each file over the samples that measured it, rounded to 10 ms. */
export function averageTimings(samples: readonly Map<string, number>[]): Record<string, number> {
  const sum = new Map<string, { total: number; n: number }>();
  for (const sample of samples) {
    for (const [file, ms] of sample) {
      const acc = sum.get(file) ?? { total: 0, n: 0 };
      acc.total += ms;
      acc.n += 1;
      sum.set(file, acc);
    }
  }
  const files: Record<string, number> = {};
  for (const file of [...sum.keys()].sort()) {
    const acc = sum.get(file);
    if (acc) files[file] = Math.round(acc.total / acc.n / 10) * 10;
  }
  return files;
}

// ---------------------------------------------------------------------------
// `refresh` (runs only as a script, never on import)
// ---------------------------------------------------------------------------

function run(cmd: string[]): string {
  const proc = Bun.spawnSync(cmd, { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed: ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString();
}

const gh = (args: string[]) => run(["gh", ...args]);

const JobsSchema = z.object({
  jobs: z.array(z.object({ id: z.number(), name: z.string(), conclusion: z.string().nullable() })),
});

/** The per-file times of one CI run: every `Test shard` job's log, each file once. */
function runTimings(runId: number): Map<string, number> {
  const { jobs } = JobsSchema.parse(
    JSON.parse(gh(["api", `repos/{owner}/{repo}/actions/runs/${runId}/jobs?per_page=100`])),
  );
  const shards = jobs.filter((j) => /^Test shard \d+\/\d+$/.test(j.name));
  if (shards.length === 0) throw new Error(`run ${runId} has no "Test shard <i>/<n>" jobs`);
  const failed = shards.filter((j) => j.conclusion !== "success");
  if (failed.length > 0) {
    throw new Error(
      `run ${runId}: ${failed.map((j) => `${j.name} (${j.conclusion ?? "running"})`).join(", ")} did not pass; pick a run whose test shards all passed`,
    );
  }
  const merged = new Map<string, number>();
  for (const job of shards) {
    const times = parseShardLogTimings(
      gh(["api", `repos/{owner}/{repo}/actions/jobs/${job.id}/logs`]),
    );
    for (const [file, ms] of times) {
      if (merged.has(file)) throw new Error(`run ${runId}: ${file} ran in two shards`);
      merged.set(file, ms);
    }
    console.log(`[test-timings] run ${runId}, ${job.name}: ${times.size} files`);
  }
  return merged;
}

function refresh(runIds: number[]): void {
  const tracked = new Set(
    run(["git", "ls-files", "--", "*.test.ts"])
      .split("\n")
      .filter((f) => f !== ""),
  );
  const samples = runIds.map(runTimings);
  const all = averageTimings(samples);
  // A file deleted since the run would only clutter the file.
  const files = Object.fromEntries(Object.entries(all).filter(([file]) => tracked.has(file)));
  const timings: TestTimings = {
    about:
      "Mean run time (ms) per test file in CI's test shards, the weight the shards are balanced by. Written by `bun scripts/test-timings.ts refresh <run-id>...` (docs/dev/coverage.md); do not edit by hand.",
    runs: [...runIds].sort((a, b) => a - b),
    files,
  };
  writeFileSync(TIMINGS_FILE, `${JSON.stringify(timings, null, 2)}\n`);
  console.log(
    `[test-timings] wrote ${Object.keys(files).length} files from ${runIds.length} run(s) to scripts/test-timings.json`,
  );
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const runIds = rest.map(Number);
  if (
    command !== "refresh" ||
    runIds.length === 0 ||
    runIds.some((n) => !Number.isInteger(n) || n <= 0)
  ) {
    console.error("usage: bun scripts/test-timings.ts refresh <run-id> [<run-id>...]");
    process.exit(2);
  }
  refresh(runIds);
}
