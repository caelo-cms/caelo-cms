// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — how the Stage harnesses drive a running admin: a Power-MCP
 * work session (`stage_changes` and the edits before it, as an agent sends
 * them) and the wait until a Stage is done. Shared by the nightly timed
 * Stage (`stage-time.ts`) and the scenario measurement at the smallest
 * install's caps (`stage-scenarios.ts`).
 */

import type { SQL } from "bun";

/** The shared menu of the fixture's header (`fixture.ts --header-menu`). */
export const HEADER_MENU_LIST = "sg-main-menu";

/** One Power-MCP tool call; answers the tool's text, throws on an error. */
export type ToolCall = (toolName: string, args: unknown) => Promise<string>;

/** One phase of a run (`deploy_runs.phase_timings`). */
export interface RunPhase {
  readonly phase: string;
  readonly ms: number;
  readonly peakRssMb?: number;
  readonly cpuMs?: number;
}

/** A Stage that finished: its run and the wall time behind the Stage button. */
export interface FinishedStage {
  readonly runId: string;
  /** From the `stage_changes` call until the build order is done and its run ended. */
  readonly wallMs: number;
  readonly pageCount: number;
  readonly phases: readonly RunPhase[];
  /** How the run planned its pages (`deploy_runs.build_plan`): full, or which pages it rendered. */
  readonly buildPlan: unknown;
  /** When `stage_changes` was called, the run ended (`finished_at`) and the harness saw it done, in ms since the epoch. */
  readonly stagedAt: number;
  readonly runEndedAt: number;
  readonly doneAt: number;
}

/**
 * Open a work session on the local admin under test and answer a caller
 * for its tools. A 429 ("at capacity") is waited out and sent again, as an
 * MCP client does.
 */
export async function openToolSession(
  baseUrl: string,
  token: string,
  title: string,
): Promise<ToolCall> {
  if (!/^[A-Za-z0-9_-]{16,200}$/.test(token)) throw new Error("the fixture has no MCP token");
  // The fixture's own token, sent only to the local admin under test.
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(baseUrl)) {
    throw new Error("--base-url must be the local admin under test (http://localhost:<port>)");
  }
  const mcp = { "content-type": "application/json", "x-caelo-mcp-token": token };
  const opened = await fetch(`${baseUrl}/api/mcp/session`, {
    method: "POST",
    headers: mcp,
    body: JSON.stringify({ newSession: true, title }),
  });
  if (!opened.ok) throw new Error(`MCP session: HTTP ${opened.status} ${await opened.text()}`);
  const { chatSessionId } = (await opened.json()) as { chatSessionId: string };
  return async (toolName, args) => {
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
}

/**
 * Stage through `tool` and wait until the build order is done and its run
 * ended. `stage_changes` answers "still running" after about a minute;
 * the build order and its run say when the Stage is done. Throws when the
 * run did not succeed or built fewer than `minPages` pages: a Stage that
 * did a fraction of its work is no measurement.
 */
export async function stageUntilDone(
  pg: SQL,
  tool: ToolCall,
  minPages: number,
): Promise<FinishedStage> {
  const since = ((await pg`SELECT clock_timestamp() AS t`) as { t: Date }[])[0]?.t ?? new Date(0);
  const t0 = performance.now();
  const stagedAt = Date.now();
  await tool("stage_changes", {});
  for (;;) {
    const open = (await pg`
      SELECT count(*) FILTER (WHERE state <> 'done')::int AS open
        FROM build_orders WHERE created_at >= ${since}`) as { open: number }[];
    const rows = (await pg`
      SELECT id::text AS id, status, page_count, error_message, phase_timings, build_plan,
             (extract(epoch FROM finished_at) * 1000)::float8 AS ended_ms
        FROM deploy_runs
       WHERE build_kind = 'site' AND started_at >= ${since}
       ORDER BY started_at DESC LIMIT 1`) as {
      id: string;
      status: string;
      page_count: number | null;
      error_message: string | null;
      phase_timings: RunPhase[] | null;
      build_plan: unknown;
      ended_ms: number | null;
    }[];
    const run = rows[0];
    if (run && (open[0]?.open ?? 0) === 0 && run.status !== "pending" && run.status !== "running") {
      if (run.status !== "succeeded") {
        throw new Error(`the Stage's build ${run.status}: ${run.error_message ?? "no reason"}`);
      }
      const n = run.page_count ?? 0;
      if (n < minPages) throw new Error(`the Stage built ${n} pages of ${minPages}`);
      return {
        runId: run.id,
        wallMs: Math.round(performance.now() - t0),
        pageCount: n,
        phases: run.phase_timings ?? [],
        buildPlan: run.build_plan,
        stagedAt,
        runEndedAt: Math.round(run.ended_ms ?? Date.now()),
        doneAt: Date.now(),
      };
    }
    await Bun.sleep(500);
  }
}
