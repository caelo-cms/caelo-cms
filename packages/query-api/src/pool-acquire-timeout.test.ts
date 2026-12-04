// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 — what a caller is told when its wait for a pooled connection
 * runs out. The message used to say "every connection is busy" whatever the
 * pool looked like; on 2026-11-26 an instance that held no connection at
 * all said so, because its wait was for a NEW connection the swapping
 * database did not open in time.
 */

import { describe, expect, it } from "bun:test";
import { describeAcquireTimeout, PoolAcquireTimeoutError } from "./pool-guard.js";
import { PoolDemand } from "./pool-pressure.js";

/** A pool of `max` with `holders` holding and `waiting` callers waiting, 10 s later. */
function pressureOf(max: number, holders: readonly string[], waiting: number) {
  let now = 0;
  const demand = new PoolDemand("admin", max, () => now);
  for (const holder of holders) {
    demand.beginHold(holder);
    now += 1_000;
  }
  for (let i = 0; i < waiting; i++) demand.beginWait();
  now += 10_000;
  return demand.snapshot();
}

describe("#1772 — an exhausted pool's error says what the pool looked like", () => {
  it("a full pool: how many connections, who holds them longest, who else waits", () => {
    const pressure = pressureOf(4, ["pages.build_page", "raw.begin", "chat.send", "pages.list"], 3);
    expect(describeAcquireTimeout(pressure)).toEqual({
      state:
        "all 4 of its connections are in use (longest: pages.build_page for 14.0 s, raw.begin for 13.0 s, chat.send for 12.0 s); 2 other callers are waiting too",
      ifItPersists:
        "the admin is overloaded or a request holds its connections — the server log names it",
    });
  });

  it("a pool that is not full: the wait was for a new connection, and either end can be the cause", () => {
    const empty = pressureOf(5, [], 1);
    expect(describeAcquireTimeout(empty)).toEqual({
      state:
        "0 of its 5 connections are in use, so the pool is not full: a new connection to the database did not open in time",
      // Not "the database, not the admin": an admin instance without CPU
      // cannot finish a handshake either.
      ifItPersists:
        "the limit is not the pool's size: the database server is slow to accept connections (out of CPU or memory, or at its connection limit) or this admin instance has no CPU left for opening one — check the database server's load first, then the admin's",
    });
    expect(describeAcquireTimeout(pressureOf(5, ["pages.list"], 2)).state).toBe(
      "1 of its 5 connections is in use, so the pool is not full: a new connection to the database did not open in time; 1 other caller is waiting too",
    );
  });

  it("the error keeps the caller's next step and what the scale gate greps for", () => {
    const error = new PoolAcquireTimeoutError(
      "admin",
      "modules.list",
      10_000,
      pressureOf(5, [], 1),
    );
    expect(error.message).toBe(
      "the admin database pool had no free connection for modules.list within 10000 ms: " +
        "0 of its 5 connections are in use, so the pool is not full: a new connection to the database did not open in time. " +
        "Nothing was changed. Retry in a few seconds (wait about 5 s, then send the same call again unchanged); " +
        "if it keeps happening the limit is not the pool's size: the database server is slow to accept connections (out of CPU or memory, or at its connection limit) or this admin instance has no CPU left for opening one — check the database server's load first, then the admin's.",
    );
    // scripts/scale-gate/run.ts POOL_EXHAUSTED.
    expect(error.message).toMatch(/pool had no free connection/);
    expect(error.message).not.toContain("every connection is busy");
    expect(error.pressure.inUse).toBe(0);
  });

  it("a full pool's error names the admin as the limit", () => {
    const error = new PoolAcquireTimeoutError(
      "public",
      "plugin_tables.claim",
      1_000,
      pressureOf(2, ["plugin_public_storage.list", "raw.begin"], 1),
    );
    expect(error.message).toBe(
      "the public database pool had no free connection for plugin_tables.claim within 1000 ms: " +
        "all 2 of its connections are in use (longest: plugin_public_storage.list for 12.0 s, raw.begin for 11.0 s). " +
        "Nothing was changed. Retry in a few seconds (wait about 5 s, then send the same call again unchanged); " +
        "if it keeps happening the admin is overloaded or a request holds its connections — the server log names it.",
    );
  });
});
