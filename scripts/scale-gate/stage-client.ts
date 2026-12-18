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
  /** From the `stage_changes` call until the build order was done. */
  readonly wallMs: number;
  readonly pageCount: number;
  readonly phases: readonly RunPhase[];
  /** How the run planned its pages (`deploy_runs.build_plan`): full, or which pages it rendered. */
  readonly buildPlan: unknown;
  /**
   * In ms since the epoch: when `stage_changes` was called, the run started
   * and ended (`deploy_runs.started_at`, `finished_at`), the build order was
   * done (its `finished_at`: the Stage's end) and the tool answered.
   */
  readonly stagedAt: number;
  readonly runStartedAt: number;
  readonly runEndedAt: number;
  readonly doneAt: number;
  readonly answeredAt: number;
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
 * ended. The Stage ends when its build order does (`finished_at`), what
 * the Stage button waits for. The tool's answer can come later: it answers
 * after about a minute at the latest, and on a self-hosted admin the audit
 * starts in the same process as soon as the run ends, so the answer waits
 * for a busy core (`onDone` runs before that wait). Throws when the run did not succeed or built fewer than
 * `minPages` pages: a Stage that did a fraction of its work is no
 * measurement.
 */
export async function stageUntilDone(
  pg: SQL,
  tool: ToolCall,
  minPages: number,
  /** The `stage_changes` call's arguments (`rebuildAll` with a reason: build every page again). */
  stageArgs: Record<string, unknown>,
  /** Run as soon as the Stage is seen done, before the tool's answer is awaited. */
  onDone?: () => Promise<void>,
  /** Called once a minute while the Stage runs; past `timeoutMs` the wait gives up with an error. */
  watch?: { readonly timeoutMs: number; readonly probe: (elapsedMs: number) => Promise<void> },
): Promise<FinishedStage> {
  const since = ((await pg`SELECT clock_timestamp() AS t`) as { t: Date }[])[0]?.t ?? new Date(0);
  const stagedAt = Date.now();
  let toolError: unknown = null;
  let answeredAt: number | null = null;
  const answered = tool("stage_changes", stageArgs).then(
    () => {
      answeredAt = Date.now();
    },
    (e: unknown) => {
      toolError = e;
    },
  );
  let lastProbe = Date.now();
  for (;;) {
    if (toolError !== null) throw toolError;
    if (watch && Date.now() - lastProbe >= 60_000) {
      lastProbe = Date.now();
      await watch.probe(lastProbe - stagedAt);
      if (lastProbe - stagedAt > watch.timeoutMs) {
        throw new Error(
          `the Stage did not finish within ${Math.round(watch.timeoutMs / 60_000)} min (the probes say where it waited)`,
        );
      }
    }
    const [orders] = (await pg`
      SELECT count(*)::int AS orders, count(*) FILTER (WHERE state <> 'done')::int AS open,
             (extract(epoch FROM max(finished_at)) * 1000)::float8 AS done_ms
        FROM build_orders WHERE created_at >= ${since}`) as {
      orders: number;
      open: number;
      done_ms: number | null;
    }[];
    const rows = (await pg`
      SELECT id::text AS id, status, page_count, error_message, phase_timings, build_plan,
             (extract(epoch FROM started_at) * 1000)::float8 AS started_ms,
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
      started_ms: number;
      ended_ms: number | null;
    }[];
    const run = rows[0];
    const ordersDone = orders !== undefined && orders.orders > 0 && orders.open === 0;
    if (run && ordersDone && run.status !== "pending" && run.status !== "running") {
      if (run.status !== "succeeded") {
        throw new Error(`the Stage's build ${run.status}: ${run.error_message ?? "no reason"}`);
      }
      const n = run.page_count ?? 0;
      if (n < minPages) throw new Error(`the Stage built ${n} pages of ${minPages}`);
      await onDone?.();
      // No request left open behind the measurement.
      await answered;
      if (toolError !== null) throw toolError;
      const doneAt = Math.round(orders?.done_ms ?? Date.now());
      return {
        runId: run.id,
        wallMs: doneAt - stagedAt,
        pageCount: n,
        phases: run.phase_timings ?? [],
        buildPlan: run.build_plan,
        stagedAt,
        runStartedAt: Math.round(run.started_ms),
        runEndedAt: Math.round(run.ended_ms ?? doneAt),
        doneAt,
        answeredAt: answeredAt ?? Date.now(),
      };
    }
    await Bun.sleep(500);
  }
}
