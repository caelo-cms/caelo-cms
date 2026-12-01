// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1375 — MCP back-pressure: when this admin instance's database pool
 * is saturated, an MCP request is answered at once with 429 and
 * `Retry-After` instead of joining the queue.
 *
 * Why only MCP: an external agent can wait and send the same call again,
 * and it is the traffic that grows without bound (every parallel agent
 * session adds its own stream of tool calls). The editor's own requests,
 * the chat and the workers keep queueing for the pool deadline as before.
 * Production, 2026-11-03: up to ten Power-MCP sessions ran against one
 * admin while slow reads held its connections. Each new call waited the
 * 10 s acquire deadline, failed with a 500, and was sent again, so the
 * queue never drained and every session — reads included — failed for
 * 30–45 minutes. Refusing early frees the pool for the calls already
 * running and gives the agents a clear "wait N s" instead of a 500.
 *
 * Nothing is refused while the pool has room: a request is turned away
 * only while callers are already waiting for a connection, and only once
 * the oldest of them has waited {@link MCP_SATURATION_WAIT_MS} (a burst of
 * parallel calls that is served within a second is normal) or the queue is
 * longer than a burst of parallel agents makes it ({@link mcpQueueLimit}).
 */

import { POOL_BUSY_RETRY_AFTER_MS, type PoolPressure, type QueryError } from "@caelo-cms/query-api";
import { noteIncidentSignal } from "./incident/capture.js";

/** How long the oldest waiter must have waited before MCP calls are refused. */
export const MCP_SATURATION_WAIT_MS = 1_000;

/**
 * Calls an instance takes at once, holding a connection or waiting for
 * one, before the gate turns one away for the length of the queue alone:
 * the 20 parallel agent sessions the scale gate drives
 * (scripts/scale-gate/run.ts).
 */
export const MCP_BURST_CALLS = 20;

/**
 * How many callers may wait before a new MCP call is refused whatever the
 * oldest's wait: as many as the pool has connections, and at least what a
 * burst of {@link MCP_BURST_CALLS} leaves waiting.
 *
 * #1772 — the limit used to be the pool's size alone. That was written for
 * pools of 5 to 10; since the budget counts the database's memory, the
 * default install's pool is 4, and fifteen agents sending their first call
 * in the same moment had the ninth and every later one turned away for
 * 5 s, although a pool of 4 serves such a burst in a fraction of a second.
 * A pool of 10 took the same burst whole. The queue's length says little
 * about a small pool; how long its head has waited says whether it moves,
 * and that test is unchanged.
 */
export function mcpQueueLimit(poolMax: number): number {
  return Math.max(poolMax, MCP_BURST_CALLS - poolMax);
}

/** The longest `Retry-After` the gate asks for. */
export const MCP_MAX_RETRY_AFTER_SECONDS = 30;

/** How often a refusal is logged with the pool's holders (one line per window). */
const LOG_EVERY_MS = 30_000;

/** Whether to refuse, and for how long the caller should wait. */
export type McpBackPressureVerdict =
  | { readonly busy: false }
  | { readonly busy: true; readonly retryAfterSeconds: number };

/**
 * Decide from a pool snapshot whether an MCP request is refused. The wait
 * asked for grows with how long callers already wait (a queue that has not
 * moved for 12 s will not be free in 5), from the pool's own retry hint up
 * to {@link MCP_MAX_RETRY_AFTER_SECONDS}.
 */
export function mcpBackPressure(pressure: PoolPressure): McpBackPressureVerdict {
  if (pressure.waiting === 0) return { busy: false };
  const saturated =
    pressure.oldestWaitMs >= MCP_SATURATION_WAIT_MS ||
    pressure.waiting >= mcpQueueLimit(pressure.max);
  if (!saturated) return { busy: false };
  const seconds = Math.ceil(Math.max(POOL_BUSY_RETRY_AFTER_MS, pressure.oldestWaitMs) / 1000);
  return { busy: true, retryAfterSeconds: Math.min(MCP_MAX_RETRY_AFTER_SECONDS, seconds) };
}

/**
 * The pool an MCP refusal is about, and whether the refused caller is one
 * of the pool's waiters: a call the gate turned away never waited, a call
 * whose wait for a connection ran out did.
 */
export interface McpBusyPool {
  readonly pressure: PoolPressure;
  readonly waited: boolean;
}

/** `N call(s) wait(s)`, for the other callers in the queue. */
function waitingCalls(count: number): string {
  return `${count} call${count === 1 ? " waits" : "s wait"}`;
}

/**
 * What the agent reads: the call did not run, wait, then send it again
 * unchanged.
 *
 * #1772 — it reports the pool as the adapter counted it. It used to say
 * "every database connection of this admin instance is in use" whatever
 * the pool looked like. There are three states, and each needs its own
 * advice:
 *
 * - **full**: every connection is in use. Fewer parallel calls help.
 * - **still opening**: the pool is not full, calls are queued, and none has
 *   waited long. A caller counts as waiting from the moment it asks until
 *   its connection is there, so an instance that just started and gets a
 *   burst of first calls looks like this for a moment: nothing is slow
 *   yet, the connections are being opened. Only the gate sees this state
 *   (a call whose own wait ran out has waited the whole deadline).
 * - **did not open in time**: the pool is not full and a caller has waited
 *   {@link MCP_SATURATION_WAIT_MS} or more for a new connection. The
 *   database server or this instance is overloaded; fewer parallel calls
 *   do nothing for that.
 *
 * The local bridge reads at most 500 characters of the answer
 * (mcp-server http.ts), so the text stays well below that.
 */
export function mcpBusyMessage(retryAfterSeconds: number, pool: McpBusyPool): string {
  const { pressure } = pool;
  const others = Math.max(0, pressure.waiting - (pool.waited ? 1 : 0));
  const queued = others > 0 ? waitingCalls(others) : "";
  const ofMax = `${pressure.inUse} of this admin instance's ${pressure.max}`;
  let state: string;
  let ifItPersists: string;
  if (pressure.inUse >= pressure.max) {
    state = `all ${pressure.max} database connections of this admin instance are in use${queued ? ` and ${queued} for one` : ""}`;
    ifItPersists =
      "Parallel sessions are fine; if this keeps happening, let fewer of them call at the same moment.";
  } else if (!pool.waited && pressure.oldestWaitMs < MCP_SATURATION_WAIT_MS) {
    state = `this admin instance is still opening its database connections (${pressure.inUse} of ${pressure.max} are open) and ${queued || "calls wait"} for one`;
    ifItPersists =
      "This happens when many calls arrive at once on an instance that just started, and passes by itself. Parallel sessions are fine.";
  } else {
    state = `a new database connection did not open in time (${ofMax} are in use${queued ? `, ${queued} for one` : ""})`;
    ifItPersists =
      "If this keeps happening, fewer parallel calls will not help: the database server or this admin instance is overloaded, which the site's Owner can check.";
  }
  return (
    `Caelo is at capacity right now: ${state}, so this call was not run and nothing was changed. ` +
    `Wait ${retryAfterSeconds} s, then send the same call again unchanged. ` +
    ifItPersists
  );
}

/**
 * The 429 for a refused MCP request. The remote MCP endpoints speak
 * JSON-RPC, so their body is a JSON-RPC error the client shows to the
 * agent; the local bridge's endpoints get `{ message }`.
 */
export function mcpBusyResponse(
  pathname: string,
  retryAfterSeconds: number,
  pool: McpBusyPool,
): Response {
  const message = mcpBusyMessage(retryAfterSeconds, pool);
  const body = pathname.startsWith("/api/mcp/remote/")
    ? {
        jsonrpc: "2.0",
        error: { code: -32000, message, data: { retryAfterSeconds } },
        id: null,
      }
    : { message, retryAfterSeconds };
  return new Response(JSON.stringify(body), {
    status: 429,
    headers: {
      "content-type": "application/json",
      "retry-after": String(retryAfterSeconds),
      "cache-control": "no-store",
    },
  });
}

/**
 * The 429 for an op that failed because the admin's database pool was
 * exhausted (`busy`), or null for any other failure. An MCP route checks it
 * before mapping the failure to 4xx/500: a busy pool is load, and the agent
 * should wait and send the same call again, not read a 500. The text says
 * what the pool looked like when the call's wait ran out.
 */
export function mcpBusyFailureResponse(e: QueryError, pathname: string): Response | null {
  if (e.kind !== "HandlerError" || e.busy === undefined) return null;
  const seconds = Math.min(MCP_MAX_RETRY_AFTER_SECONDS, Math.ceil(e.busy.retryAfterMs / 1000));
  return mcpBusyResponse(pathname, seconds, { pressure: e.busy.pressure, waited: true });
}

let lastLoggedAt = 0;

/**
 * The gate: null when the request may proceed, else the 429 to answer.
 * Logs a refusal with the pool's longest holders once per window, so the
 * server log names what kept the connections (the pool error's promise).
 */
export function mcpBackPressureResponse(
  pathname: string,
  pressure: PoolPressure,
  now: number = Date.now(),
): Response | null {
  if (!pathname.startsWith("/api/mcp/")) return null;
  const verdict = mcpBackPressure(pressure);
  if (!verdict.busy) return null;
  // #1595 — refusals that last become part of an incident report.
  noteIncidentSignal({ kind: "mcp_refused" });
  if (now - lastLoggedAt >= LOG_EVERY_MS) {
    lastLoggedAt = now;
    console.warn("[mcp] back-pressure: the admin database pool is saturated; MCP calls get 429", {
      inUse: pressure.inUse,
      max: pressure.max,
      waiting: pressure.waiting,
      oldestWaitMs: pressure.oldestWaitMs,
      retryAfterSeconds: verdict.retryAfterSeconds,
      holders: pressure.holders.slice(0, 10),
    });
  }
  return mcpBusyResponse(pathname, verdict.retryAfterSeconds, { pressure, waited: false });
}
