// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (step S2, #1875) — the nightly timed full Stage: the time per
 * page of a Stage that builds every page, held to a recorded budget.
 *
 * `flow-budget.ts` holds what a Stage costs the database; this holds what it
 * costs in time, which is what the epic's target is about (50,000 pages in
 * five minutes on the smallest install). Against a running admin on the
 * seeded fixture (`fixture.ts`), it stages `--runs` times, each after a
 * change to the article module every page shows (so every Stage builds
 * every page, also once a Stage builds only the pages a change reaches,
 * #1927), reads each run's
 * phases (`deploy_runs.phase_timings`) and the wall time from the tool call
 * until the build order is done, and compares the median of the runs after
 * the first (which also writes what a first Stage writes) with the budget:
 *
 *   - `stage`: milliseconds per page from the tool call to done;
 *   - `generator`: the generator's own phase per page;
 *   - `compose`: the generator's compose phase per page.
 *
 * A value over its budget by more than the budget's `tolerance` fails. There
 * is no "well under" check: CI's runners differ by more than half in speed
 * (the five runs the budget was recorded from: compose 0.62 to 1.02 ms per
 * page), so a lower bound would fail on a fast runner, not on a win. A win
 * is kept by recording the budget again (`--record`), never by this check.
 *
 *   bun scripts/scale-gate/stage-time.ts --fixture f.json --base-url URL \
 *     --runs 4 --out stage-time.json [--budget scripts/scale-gate/stage-time-budget.json]
 *   bun scripts/scale-gate/stage-time.ts --record a.json,b.json,c.json,d.json,e.json
 *
 * `--record` writes the budget from the outputs of several runs of the job
 * (five or more, each on its own runner): the highest median of each value,
 * and a tolerance from their spread (at least 15 %).
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";

/** The values a run is held to, in milliseconds per page. */
export interface StageTimes {
  readonly stage: number;
  readonly generator: number;
  readonly compose: number;
}

/** The recorded budget (`stage-time-budget.json`). */
export interface StageTimeBudget {
  readonly pages: number;
  readonly perPage: StageTimes;
  /** How far a run may be over, as a fraction (0.2 = 20 %). */
  readonly tolerance: number;
  readonly recordedFrom: readonly string[];
}

/** One measured job: its median times after the first run. */
export interface StageTimeResult {
  readonly pages: number;
  readonly runs: readonly (StageTimes & { readonly wallMs: number })[];
  readonly median: StageTimes;
}

const KEYS: readonly (keyof StageTimes)[] = ["stage", "generator", "compose"];

function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1
    ? (s[mid] as number)
    : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** The verdict lines for `result` against `budget`; empty when it holds. */
export function judge(result: StageTimeResult, budget: StageTimeBudget): string[] {
  const out: string[] = [];
  if (result.pages !== budget.pages) {
    out.push(`measured at ${result.pages} pages; the budget is for ${budget.pages}`);
    return out;
  }
  for (const k of KEYS) {
    const got = result.median[k];
    const limit = budget.perPage[k];
    if (got > limit * (1 + budget.tolerance)) {
      out.push(
        `${k}: ${got.toFixed(2)} ms per page, over its budget of ${limit.toFixed(2)} (+${(budget.tolerance * 100).toFixed(0)} %)`,
      );
    }
  }
  return out;
}

/** How many runs `--record` needs at least (see the file header). */
export const MIN_RECORD_RUNS = 5;

/** The budget from several jobs' results (the highest median, a tolerance from the spread). */
export function record(
  results: readonly StageTimeResult[],
  names: readonly string[],
): StageTimeBudget {
  // The budget is the highest median of several runners; from fewer than
  // five, one noisy run would set it (and the spread, which sets the
  // tolerance, would be too narrow to mean anything).
  if (results.length < MIN_RECORD_RUNS) {
    throw new Error(
      `--record needs at least five runs (${MIN_RECORD_RUNS}), each from its own runner; got ${results.length}`,
    );
  }
  const pages = results[0]?.pages ?? 0;
  if (results.some((r) => r.pages !== pages)) {
    throw new Error("--record needs results of one page count");
  }
  const perPage = {} as Record<keyof StageTimes, number>;
  let spread = 0;
  for (const k of KEYS) {
    const xs = results.map((r) => r.median[k]);
    const hi = Math.max(...xs);
    const lo = Math.min(...xs);
    perPage[k] = Number(hi.toFixed(2));
    spread = Math.max(spread, lo > 0 ? (hi - lo) / lo : 0);
  }
  return {
    pages,
    perPage,
    tolerance: Number(Math.max(0.15, spread).toFixed(2)),
    recordedFrom: names,
  };
}

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function measure(argv: readonly string[]): Promise<StageTimeResult> {
  const fixturePath = arg(argv, "--fixture");
  const baseUrl = arg(argv, "--base-url");
  if (!fixturePath || !baseUrl) throw new Error("--fixture and --base-url are required");
  const runs = Number(arg(argv, "--runs") ?? "4");
  if (!Number.isInteger(runs) || runs < 2) throw new Error("--runs must be 2 or more");
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
    readonly pages: number;
    readonly mcpTokens: readonly string[];
  };
  const pgUrl = process.env.PG_SUPERUSER_URL;
  if (!pgUrl) throw new Error("PG_SUPERUSER_URL is required");
  const pg = new SQL(pgUrl, { max: 1 });
  // The fixture's own MCP token, sent only to the local admin under test.
  const token = fixture.mcpTokens[0] ?? "";
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(token)) throw new Error("the fixture has no MCP token");
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl)) {
    throw new Error("--base-url must be the local admin under test (http://localhost:<port>)");
  }
  const mcp = { "content-type": "application/json", "x-caelo-mcp-token": token };
  const opened = await fetch(`${baseUrl}/api/mcp/session`, {
    method: "POST",
    headers: mcp,
    body: JSON.stringify({ newSession: true, title: "Timed full Stage" }),
  });
  if (!opened.ok) throw new Error(`MCP session: HTTP ${opened.status} ${await opened.text()}`);
  const { chatSessionId } = (await opened.json()) as { chatSessionId: string };
  const tool = async (toolName: string, args: unknown): Promise<string> => {
    for (;;) {
      const res = await fetch(`${baseUrl}/api/mcp/tool`, {
        method: "POST",
        headers: mcp,
        body: JSON.stringify({ toolName, args, chatSessionId }),
      });
      const text = await res.text();
      if (res.status === 429) {
        await Bun.sleep(2000);
        continue;
      }
      if (!res.ok) throw new Error(`${toolName}: HTTP ${res.status} ${text.slice(0, 400)}`);
      const body = JSON.parse(text) as { ok: boolean; content: string };
      if (!body.ok) throw new Error(`${toolName}: ${body.content.slice(0, 600)}`);
      return body.content;
    }
  };
  const modules = (await pg`
    SELECT id::text AS id FROM modules
     WHERE slug = 'sg-article' AND deleted_at IS NULL AND chat_branch_id IS NULL`) as {
    id: string;
  }[];
  const moduleId = modules[0]?.id;
  if (!moduleId) throw new Error("the fixture has no sg-article module");
  const measured: (StageTimes & { readonly wallMs: number })[] = [];
  for (let r = 0; r < runs; r += 1) {
    // The module every page shows: every page is built again.
    await tool("update_modules_many", {
      items: [
        {
          moduleId,
          html: `<article class="timed-${r}"><h1>{{heading}}</h1><div class="body">{{body}}</div></article>`,
        },
      ],
    });
    const since = ((await pg`SELECT clock_timestamp() AS t`) as { t: Date }[])[0]?.t ?? new Date(0);
    const t0 = performance.now();
    await tool("stage_changes", {});
    for (;;) {
      const open = (await pg`
        SELECT count(*) FILTER (WHERE state <> 'done')::int AS open
          FROM build_orders WHERE created_at >= ${since}`) as { open: number }[];
      const rows = (await pg`
        SELECT status, page_count, error_message, phase_timings FROM deploy_runs
         WHERE build_kind = 'site' AND started_at >= ${since}
         ORDER BY started_at DESC LIMIT 1`) as {
        status: string;
        page_count: number | null;
        error_message: string | null;
        phase_timings: { phase: string; ms: number }[] | null;
      }[];
      const run = rows[0];
      if (
        run &&
        (open[0]?.open ?? 0) === 0 &&
        run.status !== "pending" &&
        run.status !== "running"
      ) {
        if (run.status !== "succeeded") {
          throw new Error(`the Stage's build ${run.status}: ${run.error_message ?? "no reason"}`);
        }
        const n = run.page_count ?? 0;
        if (n < fixture.pages) throw new Error(`the Stage built ${n} pages of ${fixture.pages}`);
        const wallMs = performance.now() - t0;
        const phase = (name: string) => run.phase_timings?.find((p) => p.phase === name)?.ms ?? NaN;
        const times = {
          wallMs: Math.round(wallMs),
          stage: wallMs / n,
          generator: phase("generator") / n,
          compose: phase("generator.compose") / n,
        };
        if (!Number.isFinite(times.generator) || !Number.isFinite(times.compose)) {
          throw new Error("the run recorded no generator or compose phase");
        }
        console.log(
          `[run ${r}] ${n} pages in ${times.wallMs} ms: stage ${times.stage.toFixed(2)}, generator ${times.generator.toFixed(2)}, compose ${times.compose.toFixed(2)} ms per page`,
        );
        measured.push(times);
        break;
      }
      await Bun.sleep(500);
    }
  }
  await pg.close();
  const counted = measured.slice(1);
  return {
    pages: fixture.pages,
    runs: measured,
    median: {
      stage: median(counted.map((m) => m.stage)),
      generator: median(counted.map((m) => m.generator)),
      compose: median(counted.map((m) => m.compose)),
    },
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const budgetPath = arg(argv, "--budget") ?? join(import.meta.dir, "stage-time-budget.json");
  const recordFrom = arg(argv, "--record");
  if (recordFrom !== undefined) {
    const names = recordFrom.split(",");
    const results = names.map((f) => JSON.parse(readFileSync(f, "utf8")) as StageTimeResult);
    writeFileSync(budgetPath, `${JSON.stringify(record(results, names), null, 2)}\n`);
    console.log(`recorded ${budgetPath}`);
  } else {
    const result = await measure(argv);
    const out = arg(argv, "--out");
    if (out) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
    const budget = JSON.parse(readFileSync(budgetPath, "utf8")) as StageTimeBudget;
    const verdict = judge(result, budget);
    console.log(
      `median after the first run: stage ${result.median.stage.toFixed(2)}, generator ${result.median.generator.toFixed(2)}, compose ${result.median.compose.toFixed(2)} ms per page (budget ${budget.perPage.stage}, ${budget.perPage.generator}, ${budget.perPage.compose} ±${budget.tolerance * 100} %)`,
    );
    for (const line of verdict) console.log(`FAIL ${line}`);
    if (verdict.length > 0) process.exit(1);
  }
}
