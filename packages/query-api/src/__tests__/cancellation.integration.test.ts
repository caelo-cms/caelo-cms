// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — a caller that gives up stops the SQL it started (cancellation.ts),
 * against a real Postgres:
 *
 * - an operation's statement that runs when the caller's signal aborts
 *   ends (pg_stat_activity no longer shows it), the transaction rolls back
 *   and the operation answers that it was cancelled;
 * - work asked for after the abort takes no connection;
 * - a statement that waits on a lock (a long plugin read) ends as well;
 * - outside a cancellation scope nothing changes.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type ExecutionContext, ok } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  DatabaseAdapter,
  defineOperation,
  execute,
  OperationCancelledError,
  OperationRegistry,
  withCancellation,
} from "../index.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB urls required");

const LOCK_KEY = 1_843_001;

const ctx: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000001843",
  actorKind: "system",
  requestId: "cancellation-test",
};

let adapter: DatabaseAdapter;
let observer: SQL;
const registry = new OperationRegistry();

/** The backends running a statement of `op` (their tag starts with its holder). */
async function running(op: string): Promise<{ pid: number; app: string; wait: string | null }[]> {
  return (await observer`
    SELECT pid, application_name AS app, wait_event_type AS wait FROM pg_stat_activity
     WHERE application_name LIKE ${`caelo/${op}#%`} AND state = 'active'
  `) as { pid: number; app: string; wait: string | null }[];
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await Bun.sleep(25);
  }
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
    poolMax: 3,
  });
  observer = new SQL(ADMIN_URL as string);
  registry.register(
    defineOperation({
      name: "test.cancel_sleep",
      readScope: "request",
      database: "cms_admin",
      actorScope: ["system"],
      input: z.object({ seconds: z.number() }).strict(),
      output: z.object({}),
      handler: async (_c, input, tx) => {
        await tx.execute(sql`SELECT pg_sleep(${input.seconds})`);
        return ok({});
      },
    }),
  );
  registry.register(
    defineOperation({
      name: "test.cancel_locked_read",
      readScope: "request",
      database: "cms_admin",
      actorScope: ["system"],
      input: z.object({}).strict(),
      output: z.object({ n: z.number() }),
      // Waits for the test's advisory lock, as a read waits for a row lock.
      handler: async (_c, _i, tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
        return ok({ n: 1 });
      },
    }),
  );
});

afterAll(async () => {
  await observer.end();
  await adapter.close();
});

describe("#1843 — cancellation down to the SQL statement", () => {
  it("ends a running statement when the caller aborts, and the operation says it was cancelled", async () => {
    const caller = new AbortController();
    const started = Date.now();
    const result = withCancellation(caller.signal, () =>
      execute(registry, adapter, ctx, "test.cancel_sleep", { seconds: 30 }),
    );
    const [backend] = await until(
      () => running("test.cancel_sleep"),
      (r) => r.length === 1,
    );
    caller.abort(new Error("the request ended"));
    const r = await result;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect("message" in r.error && r.error.message).toContain("cancelled");
    // The backend's statement ended: it no longer runs.
    await until(
      async () =>
        (await observer`SELECT state FROM pg_stat_activity WHERE pid = ${backend?.pid}`) as {
          state: string;
        }[],
      (rows) => rows[0]?.state !== "active",
    );
    expect(await running("test.cancel_sleep")).toEqual([]);
  });

  it("refuses work asked for after the abort before it takes a connection", async () => {
    const caller = new AbortController();
    caller.abort(new Error("the Stage was stopped"));
    await expect(
      withCancellation(caller.signal, () => adapter.withAdminTransaction(ctx, async () => "never")),
    ).rejects.toBeInstanceOf(OperationCancelledError);
  });

  it("ends a statement that waits on a lock (a long read)", async () => {
    const holder = new SQL(ADMIN_URL as string);
    const locked = holder.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
      await Bun.sleep(8_000);
    });
    try {
      await Bun.sleep(100);
      const caller = new AbortController();
      const result = withCancellation(caller.signal, () =>
        execute(registry, adapter, ctx, "test.cancel_locked_read", {}),
      );
      const [waiting] = await until(
        () => running("test.cancel_locked_read"),
        (r) => r.length === 1 && r[0]?.wait === "Lock",
      );
      expect(waiting?.app).toMatch(/^caelo\/test\.cancel_locked_read#[0-9a-f]{8}$/);
      caller.abort(new Error("the audit was superseded"));
      const r = await result;
      expect(r.ok).toBe(false);
      expect(await running("test.cancel_locked_read")).toEqual([]);
    } finally {
      await locked.catch(() => {});
      await holder.end();
    }
  }, 20_000);

  it("cancels with a connection of its own while the pool is saturated by the statement to cancel", async () => {
    const single = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 2,
    });
    try {
      const caller = new AbortController();
      const started = Date.now();
      // Both connections of the pool run statements the abort must end.
      const results = [1, 2].map(() =>
        withCancellation(caller.signal, () =>
          execute(registry, single, ctx, "test.cancel_sleep", { seconds: 30 }),
        ),
      );
      await until(
        () => running("test.cancel_sleep"),
        (r) => r.length === 2,
      );
      caller.abort(new Error("the Stage was stopped"));
      for (const r of await Promise.all(results)) expect(r.ok).toBe(false);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await single.close();
    }
  }, 20_000);

  it("does not start work whose caller stopped waiting while it waited for a connection", async () => {
    const single = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 2,
    });
    try {
      // Both connections are busy for a second.
      const busy = [1, 2].map(() =>
        execute(registry, single, ctx, "test.cancel_sleep", { seconds: 1 }),
      );
      await Bun.sleep(200);
      const caller = new AbortController();
      const waiting = withCancellation(caller.signal, () =>
        execute(registry, single, ctx, "test.cancel_sleep", { seconds: 0 }),
      );
      await Bun.sleep(100);
      caller.abort(new Error("the request ended"));
      const r = await waiting;
      expect(r.ok).toBe(false);
      if (!r.ok) expect("message" in r.error && r.error.message).toContain("cancelled");
      for (const b of await Promise.all(busy)) expect(b.ok).toBe(true);
    } finally {
      await single.close();
    }
  }, 20_000);

  it("an abort as the transaction begins stops it before its work runs (#1845 review, X15)", async () => {
    // The abort lands between BEGIN and the transaction's tag: before the
    // fix the listener existed already, its cancel found no backend by the
    // tag, and the whole transaction ran and committed.
    const caller = new AbortController();
    let armed = true;
    const early = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 2,
      onStatement: (statement) => {
        if (armed && statement === "BEGIN") {
          armed = false;
          caller.abort(new Error("the caller stopped waiting"));
        }
      },
    });
    let ran = false;
    try {
      await expect(
        withCancellation(caller.signal, () =>
          early.withAdminTransaction(ctx, async () => {
            ran = true;
            return "ran";
          }),
        ),
      ).rejects.toBeInstanceOf(OperationCancelledError);
      expect(ran).toBe(false);
    } finally {
      await early.close();
    }
  });

  it("changes nothing outside a cancellation scope", async () => {
    const r = await execute(registry, adapter, ctx, "test.cancel_sleep", { seconds: 0 });
    expect(r.ok).toBe(true);
  });
});
