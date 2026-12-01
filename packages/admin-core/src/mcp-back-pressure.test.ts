// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import type { PoolPressure, QueryError } from "@caelo-cms/query-api";
import {
  MCP_BURST_CALLS,
  MCP_MAX_RETRY_AFTER_SECONDS,
  mcpBackPressure,
  mcpBackPressureResponse,
  mcpBusyFailureResponse,
  mcpBusyMessage,
  mcpBusyResponse,
  mcpQueueLimit,
} from "./mcp-back-pressure.js";

function pressure(over: Partial<PoolPressure>): PoolPressure {
  return {
    pool: "admin",
    max: 10,
    inUse: 10,
    waiting: 0,
    oldestWaitMs: 0,
    holders: [],
    ...over,
  };
}

describe("#1375 — MCP back-pressure decision", () => {
  it("lets every call through while nobody waits, even with every connection in use", () => {
    expect(mcpBackPressure(pressure({ inUse: 10, waiting: 0 }))).toEqual({ busy: false });
  });

  it("lets a short burst through: waiters served within a second are normal", () => {
    expect(mcpBackPressure(pressure({ waiting: 3, oldestWaitMs: 400 }))).toEqual({ busy: false });
  });

  it("refuses once the oldest waiter has waited a second, asking for at least 5 s", () => {
    expect(mcpBackPressure(pressure({ waiting: 1, oldestWaitMs: 1_000 }))).toEqual({
      busy: true,
      retryAfterSeconds: 5,
    });
  });

  it("refuses at once when as many callers wait as a pool of 10 has connections", () => {
    expect(mcpBackPressure(pressure({ max: 10, waiting: 10, oldestWaitMs: 50 }))).toEqual({
      busy: true,
      retryAfterSeconds: 5,
    });
    expect(mcpBackPressure(pressure({ max: 10, waiting: 9, oldestWaitMs: 50 }))).toEqual({
      busy: false,
    });
  });

  it("#1772 — takes a burst of twenty parallel calls whole on the smallest pool too", () => {
    // The default install's pool is 4. Fifteen agents sending their first
    // call in the same moment: four hold a connection, eleven wait. With
    // the pool's size as the queue's limit the ninth was turned away for
    // 5 s, on a pool that serves the burst in a fraction of a second.
    expect(mcpQueueLimit(4)).toBe(16);
    for (let waiting = 1; waiting <= 15; waiting++) {
      expect(mcpBackPressure(pressure({ max: 4, inUse: 4, waiting, oldestWaitMs: 50 }))).toEqual({
        busy: false,
      });
    }
    // The twenty-first call at once is refused: 4 hold, 16 wait.
    expect(MCP_BURST_CALLS).toBe(20);
    expect(mcpBackPressure(pressure({ max: 4, inUse: 4, waiting: 16, oldestWaitMs: 50 }))).toEqual({
      busy: true,
      retryAfterSeconds: 5,
    });
    // A queue that does not move is refused as before, however short.
    expect(
      mcpBackPressure(pressure({ max: 4, inUse: 4, waiting: 1, oldestWaitMs: 1_000 })),
    ).toEqual({ busy: true, retryAfterSeconds: 5 });
    // The limit never falls below the pool's size.
    expect([5, 10, 23].map(mcpQueueLimit)).toEqual([15, 10, 23]);
  });

  it("asks for a longer wait the longer the queue has stood still, capped", () => {
    expect(mcpBackPressure(pressure({ waiting: 2, oldestWaitMs: 12_300 }))).toEqual({
      busy: true,
      retryAfterSeconds: 13,
    });
    expect(mcpBackPressure(pressure({ waiting: 2, oldestWaitMs: 600_000 }))).toEqual({
      busy: true,
      retryAfterSeconds: MCP_MAX_RETRY_AFTER_SECONDS,
    });
  });
});

describe("#1375 — the MCP gate's response", () => {
  const saturated = pressure({ waiting: 5, oldestWaitMs: 3_000 });

  it("touches only /api/mcp/*: the editor's own requests keep queueing", () => {
    expect(mcpBackPressureResponse("/edit", saturated)).toBeNull();
    expect(mcpBackPressureResponse("/api/chat/stream", saturated)).toBeNull();
  });

  it("answers the bridge endpoints with 429, Retry-After and a message for the agent", async () => {
    const r = mcpBackPressureResponse("/api/mcp/tool", saturated);
    expect(r?.status).toBe(429);
    expect(r?.headers.get("retry-after")).toBe("5");
    const body = (await r?.json()) as { message: string; retryAfterSeconds: number };
    expect(body.retryAfterSeconds).toBe(5);
    expect(body.message).toContain("this call was not run");
    expect(body.message).toContain("Wait 5 s, then send the same call again unchanged");
  });

  it("answers the remote endpoints with a JSON-RPC error the client shows", async () => {
    const r = mcpBackPressureResponse("/api/mcp/remote/admin", saturated);
    expect(r?.status).toBe(429);
    expect(r?.headers.get("retry-after")).toBe("5");
    const body = (await r?.json()) as {
      jsonrpc: string;
      error: { code: number; message: string; data: { retryAfterSeconds: number } };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.error.code).toBe(-32000);
    expect(body.error.data.retryAfterSeconds).toBe(5);
    expect(body.error.message).toContain("at capacity");
  });

  it("lets MCP through while the pool keeps up", () => {
    expect(mcpBackPressureResponse("/api/mcp/tool", pressure({ waiting: 0 }))).toBeNull();
  });
});

describe("#1772 — the MCP refusal says what the pool looked like", () => {
  it("a full pool: every connection in use, who waits, and that fewer parallel calls help", () => {
    expect(
      mcpBusyMessage(5, {
        pressure: pressure({ max: 4, inUse: 4, waiting: 3, oldestWaitMs: 1_200 }),
        waited: false,
      }),
    ).toBe(
      "Caelo is at capacity right now: all 4 database connections of this admin instance are in use and 3 calls wait for one, so this call was not run and nothing was changed. Wait 5 s, then send the same call again unchanged. Parallel sessions are fine; if this keeps happening, let fewer of them call at the same moment.",
    );
  });

  it("a pool that is not full never claims every connection is in use", () => {
    // Callers wait while the pool holds nothing: a connection is not opening.
    const text = mcpBusyMessage(5, {
      pressure: pressure({ max: 4, inUse: 0, waiting: 2, oldestWaitMs: 3_000 }),
      waited: false,
    });
    expect(text).toBe(
      "Caelo is at capacity right now: a new database connection did not open in time (0 of this admin instance's 4 are in use, 2 calls wait for one), so this call was not run and nothing was changed. Wait 5 s, then send the same call again unchanged. If this keeps happening, fewer parallel calls will not help: the database server or this admin instance is overloaded, which the site's Owner can check.",
    );
    expect(text).not.toContain("every database connection");
    expect(text).not.toContain("let fewer of them call");
  });

  it("an instance that is still opening its connections says so, and does not blame the database", async () => {
    // A cold instance and a burst of first calls: a caller counts as
    // waiting until its connection is there, so the pool holds nothing yet
    // and sixteen calls wait. Nothing is slow; the gate fires on the
    // queue's length alone. "Fewer parallel calls will not help: the
    // database server … is overloaded" would be the wrong advice here.
    const cold = pressure({ max: 4, inUse: 0, waiting: 16, oldestWaitMs: 40 });
    const gate = mcpBackPressureResponse("/api/mcp/tool", cold);
    expect(gate?.status).toBe(429);
    const body = (await gate?.json()) as { message: string };
    expect(body.message).toBe(
      "Caelo is at capacity right now: this admin instance is still opening its database connections (0 of 4 are open) and 16 calls wait for one, so this call was not run and nothing was changed. Wait 5 s, then send the same call again unchanged. This happens when many calls arrive at once on an instance that just started, and passes by itself. Parallel sessions are fine.",
    );
    expect(body.message).not.toContain("did not open in time");
    expect(body.message).not.toContain("overloaded");
    // Half open is the same state.
    expect(
      mcpBusyMessage(5, {
        pressure: pressure({ max: 4, inUse: 2, waiting: 16, oldestWaitMs: 300 }),
        waited: false,
      }),
    ).toContain("is still opening its database connections (2 of 4 are open) and 16 calls wait");
    // Once the queue's head has waited a second, a connection is not
    // opening in time: that is the database, or this instance's CPU.
    expect(
      mcpBusyMessage(5, {
        pressure: pressure({ max: 4, inUse: 0, waiting: 3, oldestWaitMs: 1_000 }),
        waited: false,
      }),
    ).toContain("a new database connection did not open in time (0 of this admin instance's 4");
    // A call whose own wait ran out waited the whole deadline, however
    // young the queue's head is now.
    expect(
      mcpBusyMessage(5, {
        pressure: pressure({ max: 4, inUse: 0, waiting: 1, oldestWaitMs: 0 }),
        waited: true,
      }),
    ).toContain("a new database connection did not open in time");
  });

  it("a call whose own wait ran out is not counted among the others", () => {
    const alone = { pressure: pressure({ max: 4, inUse: 4, waiting: 1 }), waited: true };
    expect(mcpBusyMessage(5, alone)).toContain(
      "all 4 database connections of this admin instance are in use, so this call was not run",
    );
    const two = { pressure: pressure({ max: 4, inUse: 1, waiting: 2 }), waited: true };
    expect(mcpBusyMessage(5, two)).toContain(
      "(1 of this admin instance's 4 are in use, 1 call waits for one)",
    );
  });

  it("an op that failed on the pool deadline answers with the pool it met, on both kinds of endpoint", async () => {
    const failed: QueryError = {
      kind: "HandlerError",
      operation: "pages.list",
      message: "the admin database pool had no free connection for pages.list within 10000 ms: …",
      busy: {
        retryAfterMs: 5_000,
        pressure: pressure({ max: 4, inUse: 0, waiting: 1, oldestWaitMs: 10_000 }),
      },
    };
    const bridge = mcpBusyFailureResponse(failed, "/api/mcp/tool");
    expect(bridge?.status).toBe(429);
    const body = (await bridge?.json()) as { message: string };
    expect(body.message).toContain(
      "a new database connection did not open in time (0 of this admin instance's 4 are in use)",
    );
    expect(body.message).not.toContain("every database connection");
    const remote = mcpBusyFailureResponse(failed, "/api/mcp/remote/admin");
    const rpc = (await remote?.json()) as { error: { message: string } };
    expect(rpc.error.message).toBe(body.message);
    // Any other failure is not this module's to answer.
    expect(
      mcpBusyFailureResponse(
        { kind: "HandlerError", operation: "pages.list", message: "boom" },
        "/api/mcp/tool",
      ),
    ).toBeNull();
  });

  it("the bridge's answer stays inside the 500 characters the bridge reads", async () => {
    // packages/mcp-server/src/http.ts reads at most 500 characters of a
    // 429's body; a longer one would lose its message to a generic text.
    // Each of the three states, at its longest numbers.
    for (const [inUse, oldestWaitMs] of [
      [0, 30_000],
      [99, 30_000],
      [0, 10],
    ] as const) {
      const r = mcpBusyResponse("/api/mcp/tool", 30, {
        pressure: pressure({ max: 99, inUse, waiting: 999, oldestWaitMs }),
        waited: false,
      });
      expect((await r.text()).length).toBeLessThanOrEqual(500);
    }
  });
});
