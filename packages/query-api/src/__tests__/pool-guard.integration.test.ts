// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1210 — no transaction may wait for a second connection of its own
 * pool. Production 2026-10-28: the admin pool sat at its cap with every
 * connection `idle in transaction` and every request hung, because ops took
 * a second checkout while holding their transaction and Bun.SQL waits for a
 * free connection forever.
 *
 *  1. the deadlock itself, on a bare Bun.SQL pool (what the adapter guards);
 *  2. the same shape through the adapter fails at once, loudly, and the pool
 *     keeps answering;
 *  3. an exhausted pool answers within the acquire deadline;
 *  4. a detached op (`transaction: "none"`) holds nothing, so the ops it
 *     calls are not nested;
 *  5. the allowlist and the migration-0392 timeouts;
 *  6. #1254 — render-time work JOINS the held transaction as a savepoint.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type ExecutionContext, ok } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  afterCommit,
  DatabaseAdapter,
  DatabaseUnresponsiveError,
  defineOperation,
  execute,
  joinHeldTransaction,
  LONG_TRANSACTION_ALLOWLIST,
  NestedPoolCheckoutError,
  OperationRegistry,
  PoolAcquireTimeoutError,
} from "../index.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB urls required");

const POOL_MAX = 3;
const ctx: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000001210",
  actorKind: "system",
  requestId: "pool-guard-test",
};

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

/** Resolves to "settled" or "pending" after `ms`, whichever comes first. */
async function settledWithin(p: Promise<unknown>, ms: number): Promise<"settled" | "pending"> {
  return Promise.race([
    p.then(
      () => "settled" as const,
      () => "settled" as const,
    ),
    Bun.sleep(ms).then(() => "pending" as const),
  ]);
}

beforeAll(() => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
    poolMax: POOL_MAX,
  });
  registry = new OperationRegistry();
  registry.register(
    defineOperation({
      name: "pool_guard.inner",
      readScope: "request",
      actorScope: ["system"],
      database: "cms_admin",
      input: z.object({}),
      output: z.object({ n: z.number() }),
      handler: async (_ctx, _input, tx) => {
        const rows = (await tx.execute(sql`SELECT 1 AS n`)) as unknown as { n: number }[];
        return ok({ n: rows[0]?.n ?? 0 });
      },
    }),
  );
  // The production shape: a handler holding its transaction that runs
  // another op through execute() — a second checkout of the same pool.
  registry.register(
    defineOperation({
      name: "pool_guard.nests",
      readScope: "request",
      actorScope: ["system"],
      database: "cms_admin",
      input: z.object({}),
      output: z.object({ inner: z.boolean() }),
      handler: async (c, _input, tx) => {
        await tx.execute(sql`SELECT 1`);
        const inner = await execute(registry, adapter, c, "pool_guard.inner", {});
        return ok({ inner: inner.ok });
      },
    }),
  );
  registry.register(
    defineOperation({
      name: "pool_guard.detached",
      readScope: "request",
      actorScope: ["system"],
      database: "cms_admin",
      transaction: "none",
      input: z.object({ touchTx: z.boolean() }),
      output: z.object({ results: z.number(), actor: z.string() }),
      handler: async (c, input, tx) => {
        if (input.touchTx) await tx.execute(sql`SELECT 1`);
        // Several steps, each its own short op — none nested.
        const all = await Promise.all(
          Array.from({ length: POOL_MAX + 2 }, () =>
            execute(registry, adapter, c, "pool_guard.inner", {}),
          ),
        );
        // A step of its own: a short transaction under the op's identity.
        const actor = await tx.transaction(async (t) => {
          const rows = (await t.execute(
            sql`SELECT current_setting('caelo.actor_id') AS actor`,
          )) as unknown as { actor: string }[];
          return rows[0]?.actor ?? "";
        });
        return ok({ results: all.filter((r) => r.ok).length, actor });
      },
    }),
  );
});

afterAll(async () => {
  await adapter.close();
});

describe("the deadlock the guard prevents (bare Bun.SQL)", () => {
  it("POOL_MAX transactions that each wait for a second connection hang for good", async () => {
    const pool = new SQL(ADMIN_URL, { max: POOL_MAX, idleTimeout: 30 });
    const holders = Array.from({ length: POOL_MAX }, () =>
      pool.begin(async (tx) => {
        await tx`SELECT 1`;
        await Bun.sleep(50);
        // Inside the transaction, a query on the pool itself.
        await pool`SELECT 'nested'`;
      }),
    );
    const all = Promise.all(holders);
    // Every connection is held and every holder waits for one: nothing
    // ever settles (Bun.SQL has no acquire timeout).
    expect(await settledWithin(all, 2_000)).toBe("pending");
    await pool.close({ timeout: 0 });
    await all.catch(() => undefined);
  });
});

describe("nested checkout guard", () => {
  it("an op that runs another op inside its transaction throws, naming both", async () => {
    let thrown: unknown;
    try {
      await execute(registry, adapter, ctx, "pool_guard.nests", {});
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(NestedPoolCheckoutError);
    const message = (thrown as Error).message;
    expect(message).toContain("pool_guard.inner");
    expect(message).toContain("pool_guard.nests");
    expect(message).toContain("admin database pool");
  });

  it("POOL_MAX concurrent nesting transactions fail fast instead of deadlocking the pool", async () => {
    const holders = Array.from({ length: POOL_MAX }, () =>
      adapter.withAdminTransaction(ctx, async (tx) => {
        await tx.execute(sql`SELECT 1`);
        await Bun.sleep(50);
        await adapter.withAdminTransaction(ctx, async (inner) => inner.execute(sql`SELECT 1`));
      }),
    );
    const outcomes = await Promise.allSettled(holders);
    for (const o of outcomes) {
      expect(o.status).toBe("rejected");
      expect((o as PromiseRejectedResult).reason).toBeInstanceOf(NestedPoolCheckoutError);
    }
    // Nothing is left holding a connection: the pool still answers.
    const after = await execute(registry, adapter, ctx, "pool_guard.inner", {});
    expect(after.ok).toBe(true);
  });

  it("refuses the raw pool handles inside a transaction of the same pool", async () => {
    await expect(
      adapter.withAdminTransaction(ctx, async () => {
        adapter.rawAdmin();
      }),
    ).rejects.toBeInstanceOf(NestedPoolCheckoutError);
    await expect(
      adapter.withAdminTransaction(ctx, async () => {
        void adapter.admin;
      }),
    ).rejects.toBeInstanceOf(NestedPoolCheckoutError);
  });

  it("allows the other pool: an admin transaction may open a public one", async () => {
    const n = await adapter.withAdminTransaction(ctx, async () =>
      adapter.withPublicTransaction(ctx, async (tx) => {
        const rows = (await tx.execute(sql`SELECT 7 AS n`)) as unknown as { n: number }[];
        return rows[0]?.n;
      }),
    );
    expect(n).toBe(7);
  });

  it("lets through work a transaction started but did not await, once it ended", async () => {
    let later: Promise<unknown> = Promise.resolve();
    await adapter.withAdminTransaction(ctx, async () => {
      later = Bun.sleep(50).then(() =>
        adapter.withAdminTransaction(ctx, async (tx) => tx.execute(sql`SELECT 1`)),
      );
    });
    await later;
  });

  it("#1225 — Publish live, the approvals and the plugin-data build are on neither list", () => {
    for (const holder of [
      "deploy.promote",
      "deploy.execute_proposal",
      "quality_audits.publish_anyway",
      "quality_audits.execute_proposal",
      "deploy.build_plugin_data",
    ]) {
      expect(LONG_TRANSACTION_ALLOWLIST.has(holder)).toBe(false);
    }
  });
});

describe("#1254 — render-time work joins the held transaction", () => {
  const pluginCtx: ExecutionContext = {
    actorId: "00000000-0000-0000-0000-000000001254",
    actorKind: "system",
    requestId: "pool-guard-join",
    pluginId: "00000000-0000-0000-0000-00000000aaaa",
  };

  beforeAll(() => {
    // Reads the holder's uncommitted row (a temp table exists only on the
    // holder's own connection) and reports the identity it ran under.
    registry.register(
      defineOperation({
        name: "pool_guard.join_probe",
        actorScope: ["system"],
        database: "cms_admin",
        input: z.object({ fail: z.boolean().optional() }),
        output: z.object({ seen: z.number(), actor: z.string(), plugin: z.string() }),
        handler: async (_c, input, tx) => {
          await tx.execute(sql`INSERT INTO pg_temp.join_probe (v) VALUES (100)`);
          if (input.fail) throw new Error("probe failed on purpose");
          const rows = (await tx.execute(sql`
            SELECT (SELECT count(*)::int FROM pg_temp.join_probe) AS seen,
                   current_setting('caelo.actor_id') AS actor,
                   current_setting('caelo.plugin_id') AS plugin
          `)) as unknown as { seen: number; actor: string; plugin: string }[];
          return ok(rows[0] as { seen: number; actor: string; plugin: string });
        },
      }),
    );
    registry.register(
      defineOperation({
        name: "pool_guard.join_effect",
        actorScope: ["system"],
        database: "cms_admin",
        input: z.object({ label: z.string(), fail: z.boolean().optional() }),
        output: z.object({}),
        handler: async (_c, input, tx) => {
          afterCommit(tx, { label: input.label, run: () => void effects.push(input.label) });
          if (input.fail) throw new Error("effect op failed after registering");
          return ok({});
        },
      }),
    );
  });

  const effects: string[] = [];

  async function holderWithProbeTable<T>(
    fn: (tx: Parameters<Parameters<DatabaseAdapter["withAdminTransaction"]>[1]>[0]) => Promise<T>,
  ): Promise<T> {
    return adapter.withAdminTransaction(ctx, async (tx) => {
      await tx.execute(sql`CREATE TEMP TABLE join_probe (v int) ON COMMIT DROP`);
      await tx.execute(sql`INSERT INTO join_probe (v) VALUES (1)`);
      return fn(tx);
    });
  }

  it("runs on the holder's connection, under its own identity, and restores the holder's", async () => {
    const out = await holderWithProbeTable(async (tx) => {
      const joined = await joinHeldTransaction(() =>
        execute(registry, adapter, pluginCtx, "pool_guard.join_probe", {}),
      );
      const after = (await tx.execute(sql`
        SELECT current_setting('caelo.actor_id') AS actor,
               current_setting('caelo.plugin_id') AS plugin,
               (SELECT count(*)::int FROM join_probe) AS rows
      `)) as unknown as { actor: string; plugin: string; rows: number }[];
      return { joined, after: after[0] };
    });
    expect(out.joined).toEqual({
      ok: true,
      value: { seen: 2, actor: pluginCtx.actorId, plugin: pluginCtx.pluginId as string },
    });
    // The holder is itself again, and the joined write is part of its transaction.
    expect(out.after).toEqual({ actor: ctx.actorId, plugin: "", rows: 2 });
  });

  it("a failing joined call rolls back only its savepoint", async () => {
    const out = await holderWithProbeTable(async (tx) => {
      const joined = await joinHeldTransaction(() =>
        execute(registry, adapter, pluginCtx, "pool_guard.join_probe", { fail: true }),
      );
      const rows = (await tx.execute(sql`
        SELECT (SELECT count(*)::int FROM join_probe) AS n, current_setting('caelo.actor_id') AS actor
      `)) as unknown as { n: number; actor: string }[];
      return { joined: joined.ok, after: rows[0] };
    });
    expect(out).toEqual({ joined: false, after: { n: 1, actor: ctx.actorId } });
  });

  it("parallel joined calls run one at a time on the one connection", async () => {
    const out = await holderWithProbeTable(async () =>
      joinHeldTransaction(() =>
        Promise.all(
          Array.from({ length: 7 }, () =>
            execute(registry, adapter, pluginCtx, "pool_guard.join_probe", {}),
          ),
        ),
      ),
    );
    const seen = out.map((r) => (r.ok ? r.value.seen : -1)).sort((a, b) => a - b);
    // Each call saw the rows of the calls before it, never a half-done one.
    expect(seen).toEqual([2, 3, 4, 5, 6, 7, 8]);
  });

  it("POOL_MAX holders that all join never wait for a second connection", async () => {
    const holders = Array.from({ length: POOL_MAX * 2 }, () =>
      holderWithProbeTable(async () => {
        await Bun.sleep(30);
        return joinHeldTransaction(() =>
          execute(registry, adapter, pluginCtx, "pool_guard.join_probe", {}),
        );
      }),
    );
    expect(await settledWithin(Promise.all(holders), 5_000)).toBe("settled");
    for (const r of await Promise.all(holders)) expect(r.ok).toBe(true);
  });

  it("a joined call's post-commit effects wait for the holder's commit, and drop with its rollback", async () => {
    effects.length = 0;
    await holderWithProbeTable(async () => {
      await joinHeldTransaction(() =>
        execute(registry, adapter, pluginCtx, "pool_guard.join_effect", { label: "kept" }),
      );
      expect(effects).toEqual([]);
    });
    expect(effects).toEqual(["kept"]);
    await expect(
      holderWithProbeTable(async () => {
        await joinHeldTransaction(() =>
          execute(registry, adapter, pluginCtx, "pool_guard.join_effect", { label: "dropped" }),
        );
        throw new Error("holder rolls back");
      }),
    ).rejects.toThrow("holder rolls back");
    expect(effects).toEqual(["kept"]);
    // A joined call that fails after registering an effect rolls back its
    // savepoint; the holder handles the failure and commits — the effect
    // of the undone work must not run (PR #1273 review).
    await holderWithProbeTable(async () => {
      const failed = await joinHeldTransaction(() =>
        execute(registry, adapter, pluginCtx, "pool_guard.join_effect", {
          label: "undone",
          fail: true,
        }),
      );
      expect(failed.ok).toBe(false);
    });
    expect(effects).toEqual(["kept"]);
  });

  it("deferred work runs after the holder released its connection, even after a rollback", async () => {
    const ran: string[] = [];
    await expect(
      holderWithProbeTable(async () => {
        const deferred = await adapter.deferUntilHeldTransactionEnds(async () => {
          // A checkout of its own: the holder's connection is back in the pool.
          await adapter.withAdminTransaction(ctx, (t) => t.execute(sql`SELECT 1`));
          ran.push("after");
        });
        expect(deferred).toBe(true);
        expect(ran).toEqual([]);
        throw new Error("holder rolls back");
      }),
    ).rejects.toThrow("holder rolls back");
    expect(ran).toEqual(["after"]);
    const now = await adapter.deferUntilHeldTransactionEnds(async () => void ran.push("now"));
    expect(now).toBe(false);
    expect(ran).toEqual(["after", "now"]);
  });

  it("a nested checkout that does not join still throws, and raw handles never join", async () => {
    await expect(
      holderWithProbeTable(async () =>
        execute(registry, adapter, pluginCtx, "pool_guard.join_probe", {}),
      ),
    ).rejects.toBeInstanceOf(NestedPoolCheckoutError);
    await expect(
      holderWithProbeTable(async () =>
        joinHeldTransaction(async () => {
          adapter.rawAdmin();
        }),
      ),
    ).rejects.toBeInstanceOf(NestedPoolCheckoutError);
  });
});

describe("#1220 — the long-transaction allowlist lifts the timeouts, never the guard", () => {
  it("static-generator.build runs without the 0392 timeouts and still may not nest", async () => {
    const holder = "static-generator.build";
    expect(LONG_TRANSACTION_ALLOWLIST.get(holder)?.reason).toBeTruthy();
    let own: string | undefined;
    await expect(
      adapter.withAdminTransaction(
        ctx,
        async (tx) => {
          const rows = (await tx.execute(
            sql`SELECT current_setting('statement_timeout') AS v`,
          )) as unknown as { v: string }[];
          own = rows[0]?.v;
          await adapter.withAdminTransaction(ctx, async (inner) => inner.execute(sql`SELECT 1`));
        },
        { holder },
      ),
    ).rejects.toBeInstanceOf(NestedPoolCheckoutError);
    expect(own).toBe("0");
  });

  it("every long-transaction entry says why", () => {
    for (const entry of LONG_TRANSACTION_ALLOWLIST.values()) {
      expect(entry.reason.length).toBeGreaterThan(20);
    }
  });
});

describe("#1772 — a pool is at its cap whenever it is used", () => {
  it("one transaction after the other opens every connection of the pool", async () => {
    // The connection budget counts every pool at its cap, and the idle
    // time stays at 300 s, because of this (docs/dev/connection-budget.md,
    // "A pool is always at its cap"): Bun.SQL's reserve() hands out the
    // next connection in turn and opens a new one until the pool is full,
    // so a pool never follows its load down. If this fails, Bun changed
    // how it picks a connection: read that section again, the adapter's
    // POOL_IDLE_TIMEOUT_SECONDS and POOL_MAX_LIFETIME_SECONDS, and what
    // BACKEND_MEMORY_MB.adminPool assumes about the age of pooled
    // connections.
    const pooled = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 4,
    });
    try {
      await pooled.verifyRoles();
      const backends = new Set<number>();
      for (let i = 0; i < 12; i++) {
        await pooled.withAdminTransaction(ctx, async (tx) => {
          const rows = (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as {
            pid: number;
          }[];
          backends.add(rows[0]?.pid ?? 0);
        });
        // Never two at once: only the order of the checkouts opens them.
        expect(pooled.poolPressure("admin").inUse).toBe(0);
      }
      expect(backends.size).toBe(4);
    } finally {
      await pooled.close();
    }
  });

  it("the driver keeps at most 1,024 prepared statements on a connection", async () => {
    // What a pooled connection can hold has a ceiling because of this cap:
    // each prepared statement stays in the backend until the connection
    // closes (about 21 kB for the admin's statements, measured), and
    // BACKEND_MEMORY_MB.adminPool counts a connection well below the 65 MB
    // a full cache brings it to. If this fails, Bun changed its cap:
    // measure again (docs/dev/connection-budget.md, "What a connection
    // holds").
    const one = new SQL(ADMIN_URL, { max: 1 });
    try {
      for (let i = 0; i < 1_100; i++) {
        // Distinct text, one parameter: the driver prepares each by name.
        await one.unsafe(`SELECT $1::int AS n, ${i} AS statement`, [i]);
      }
      const [row] = (await one.unsafe(
        "SELECT count(*)::int AS prepared FROM pg_prepared_statements",
      )) as { prepared: number }[];
      expect(row?.prepared).toBe(1_024);
    } finally {
      await one.end();
    }
  }, 60_000);
});

describe("#1971 — a pooled connection lives at most POOL_MAX_LIFETIME_SECONDS", () => {
  it("a transaction finishes on its connection past the lifetime, and later checkouts get new ones", async () => {
    // The lifetime bounds what a pooled connection holds (the adapter's
    // POOL_MAX_LIFETIME_SECONDS). It must never cut a transaction short:
    // the adapter's transactions run on a reserved connection, which Bun
    // closes only after the reservation ends. If this fails, Bun changed
    // what maxLifetime does to a busy connection: read that constant again.
    const aging = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: POOL_MAX,
      poolMaxLifetimeSeconds: 1,
    });
    const PID = sql`SELECT pg_backend_pid() AS pid`;
    try {
      await aging.verifyRoles();
      const long = await aging.withAdminTransaction(ctx, async (tx) => {
        const before = (await tx.execute(PID)) as unknown as { pid: number }[];
        await tx.execute(sql`SELECT pg_sleep(1.5)`);
        const after = (await tx.execute(PID)) as unknown as { pid: number }[];
        return { before: before[0]?.pid ?? 0, after: after[0]?.pid ?? -1 };
      });
      expect(long.after).toBe(long.before);
      await Bun.sleep(1_200);
      const later = new Set<number>();
      for (let i = 0; i < POOL_MAX * 2; i++) {
        const rows = await aging.withAdminTransaction(
          ctx,
          async (tx) => (await tx.execute(PID)) as unknown as { pid: number }[],
        );
        later.add(rows[0]?.pid ?? 0);
      }
      expect(later.has(long.before)).toBe(false);
    } finally {
      await aging.close();
    }
  }, 30_000);

  it("closes an unused connection on its own once its lifetime is over", async () => {
    // With the lifetime on, the idle timeout never fires first, and the
    // lifetime is what keeps a quiet pool's connections younger than GCP's
    // ten-minute idle drop (the adapter's POOL_IDLE_TIMEOUT_SECONDS). That
    // holds only if Bun closes an unused connection when its lifetime ends,
    // not at the next checkout.
    const quiet = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: POOL_MAX,
      poolMaxLifetimeSeconds: 1,
    });
    const observer = new SQL(ADMIN_URL as string, { max: 1 });
    const open = async (pid: number): Promise<boolean> =>
      (
        (await observer`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${pid}`) as {
          n: number;
        }[]
      )[0]?.n === 1;
    try {
      const rows = await quiet.withAdminTransaction(
        ctx,
        async (tx) =>
          (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as { pid: number }[],
      );
      const pid = rows[0]?.pid ?? 0;
      expect(await open(pid)).toBe(true);
      // No checkout of the pool from here on.
      await Bun.sleep(2_500);
      expect(await open(pid)).toBe(false);
    } finally {
      await observer.end();
      await quiet.close();
    }
  }, 30_000);
});

describe("pool acquire deadline", () => {
  it("an exhausted pool answers with an actionable error within the deadline", async () => {
    const small = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 2,
      poolAcquireTimeoutMs: 300,
    });
    try {
      await small.verifyRoles();
      const held = [await small.rawAdmin().reserve(), await small.rawAdmin().reserve()];
      const started = Date.now();
      const r = await execute(registry, small, ctx, "pool_guard.inner", {});
      const waited = Date.now() - started;
      expect(r.ok).toBe(false);
      if (!r.ok && r.error.kind === "HandlerError") {
        expect(r.error.message).toContain("no free connection");
        expect(r.error.message).toContain("Retry in a few seconds");
        // #1772 — it says what held the pool: connections reserved from the
        // raw handle are counted like every other checkout.
        expect(r.error.message).toContain(
          "all 2 of its connections are in use (longest: raw.reserve for",
        );
        expect(r.error.message).toContain("the admin is overloaded or a request holds");
        expect(r.error.busy).toMatchObject({
          retryAfterMs: 5_000,
          pressure: { pool: "admin", max: 2, inUse: 2 },
        });
      } else {
        throw new Error(`expected a HandlerError, got ${JSON.stringify(r)}`);
      }
      expect(waited).toBeLessThan(3_000);
      expect(small.poolPressure("admin").inUse).toBe(2);
      // A counted reservation is still the connection: it runs statements.
      const first = held[0] as SQL;
      const [row] = (await first.unsafe("SELECT 1 AS n")) as { n: number }[];
      expect(row?.n).toBe(1);
      const [tagged] = (await first`SELECT 2 AS n`) as { n: number }[];
      expect(tagged?.n).toBe(2);
      for (const c of held) c.release();
      expect(small.poolPressure("admin").inUse).toBe(0);
      // The timed-out waiter took no connection with it.
      const again = await execute(registry, small, ctx, "pool_guard.inner", {});
      expect(again.ok).toBe(true);
    } finally {
      await small.close();
    }
  });

  it("#1772 — a full pool's error names the operations holding it", async () => {
    const small = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 2,
      poolAcquireTimeoutMs: 300,
    });
    try {
      await small.verifyRoles();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holding = [1, 2].map((n) =>
        small.withAdminTransaction(
          ctx,
          async (tx) => {
            await tx.execute(sql`SELECT 1`);
            await gate;
          },
          { holder: `pool_guard.holder_${n}` },
        ),
      );
      // Both transactions hold their connection before the third caller asks.
      while (small.poolPressure("admin").inUse < 2) await Bun.sleep(10);
      const r = await execute(registry, small, ctx, "pool_guard.inner", {});
      release();
      await Promise.all(holding);
      if (r.ok || r.error.kind !== "HandlerError") {
        throw new Error(`expected a HandlerError, got ${JSON.stringify(r)}`);
      }
      expect(r.error.message).toMatch(
        /^the admin database pool had no free connection for pool_guard\.inner within 300 ms: all 2 of its connections are in use \(longest: pool_guard\.holder_[12] for \d+\.\d s, pool_guard\.holder_[12] for \d+\.\d s\)\. Nothing was changed\./,
      );
      expect(r.error.message).not.toContain("every connection is busy");
    } finally {
      await small.close();
    }
  });

  it("#1772 — a pool that holds nothing says the database did not open a connection, not that it is busy", async () => {
    // Production, 2026-11-26: an instance whose connections had all idled
    // out waited for a NEW one while the database swapped, and reported
    // "every connection is busy". A listener that accepts and never answers
    // is a database that does not finish the handshake.
    const silent = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {}, open() {} },
    });
    const unreachable = new URL(ADMIN_URL);
    unreachable.port = String(silent.port);
    const adapter = new DatabaseAdapter({
      adminDatabaseUrl: unreachable.toString(),
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 4,
      poolAcquireTimeoutMs: 300,
      skipRoleVerification: true,
    });
    try {
      const started = Date.now();
      const r = await execute(registry, adapter, ctx, "pool_guard.inner", {});
      expect(Date.now() - started).toBeLessThan(3_000);
      if (r.ok || r.error.kind !== "HandlerError") {
        throw new Error(`expected a HandlerError, got ${JSON.stringify(r)}`);
      }
      expect(r.error.message).toContain(
        "the admin database pool had no free connection for pool_guard.inner within 300 ms: 0 of its 4 connections are in use, so the pool is not full: a new connection to the database did not open in time.",
      );
      expect(r.error.message).toContain(
        "the database server is slow to accept connections (out of CPU or memory, or at its connection limit) or this admin instance has no CPU left for opening one",
      );
      expect(r.error.message).not.toContain("every connection is busy");
      // Still load, not a defect: the caller is told when to come back, and
      // a surface that words its own answer (MCP) gets the pool as it was.
      expect(r.error.busy).toMatchObject({ retryAfterMs: 5_000, pressure: { inUse: 0 } });
    } finally {
      silent.stop(true);
      await Promise.race([adapter.close(), Bun.sleep(2_000)]);
    }
  });
});

describe("#1772 — the in-use count and the driver agree after trouble", () => {
  it("a reservation released by leaving a `using` block is no longer counted", async () => {
    const small = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 2,
    });
    try {
      const reserved = await small.rawAdmin().reserve();
      expect(small.poolPressure("admin").inUse).toBe(1);
      // What `using reserved = …` calls at the end of its block.
      reserved[Symbol.dispose]();
      expect(small.poolPressure("admin").inUse).toBe(0);
      // Released for real, and counted once: a second end changes nothing.
      const [a, b] = await Promise.all([small.rawAdmin().reserve(), small.rawAdmin().reserve()]);
      expect(small.poolPressure("admin").inUse).toBe(2);
      a.release();
      a.release();
      b.release();
      expect(small.poolPressure("admin").inUse).toBe(0);
    } finally {
      await small.close();
    }
  });

  it("a wait that ran out while its connection was still opening leaves no slot taken when the database answers later", async () => {
    // The not-full message blames the database (or the admin's CPU) when a
    // new connection does not open in time. That is only honest while the
    // driver does not keep the slot of the aborted wait: if it did, later
    // callers would time out on a pool the count calls empty, and the
    // message would blame the database for a leak in the admin.
    //
    // A proxy that holds each new connection for a while before it reaches
    // Postgres is a database that is slow to accept connections.
    let holdMs = 1_500;
    interface Held {
      upstream: { write(data: Uint8Array): number; end(): void } | null;
      pending: Uint8Array[];
      closed: boolean;
    }
    const target = new URL(ADMIN_URL);
    const slow = Bun.listen<Held>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(client) {
          client.data = { upstream: null, pending: [], closed: false };
          setTimeout(async () => {
            if (client.data.closed) return;
            const upstream = await Bun.connect({
              hostname: target.hostname,
              port: Number(target.port),
              socket: {
                data: (_socket, data) => void client.write(data),
                close: () => void client.end(),
                error: () => void client.end(),
              },
            });
            client.data.upstream = upstream;
            for (const data of client.data.pending) upstream.write(data);
            client.data.pending = [];
          }, holdMs);
        },
        data(client, data) {
          if (client.data.upstream) client.data.upstream.write(data);
          else client.data.pending.push(new Uint8Array(data));
        },
        close(client) {
          client.data.closed = true;
          client.data.upstream?.end();
        },
        error() {},
      },
    });
    const through = new URL(ADMIN_URL);
    through.hostname = "127.0.0.1";
    through.port = String(slow.port);
    const adapter = new DatabaseAdapter({
      adminDatabaseUrl: through.toString(),
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 2,
      poolAcquireTimeoutMs: 300,
      skipRoleVerification: true,
    });
    try {
      // As many waits as the pool has slots run out while their connections open.
      for (let i = 0; i < 2; i++) {
        const r = await execute(registry, adapter, ctx, "pool_guard.inner", {});
        if (r.ok || r.error.kind !== "HandlerError") {
          throw new Error(`expected a HandlerError, got ${JSON.stringify(r)}`);
        }
        expect(r.error.message).toContain("0 of its 2 connections are in use");
      }
      expect(adapter.poolPressure("admin")).toMatchObject({ inUse: 0, waiting: 0 });
      // The database answers, late; from here on at once.
      await Bun.sleep(holdMs + 500);
      holdMs = 0;
      // A whole pool's worth of transactions at the same time: every slot
      // must be there to take. Tested as a condition, not against the
      // clock: this adapter's deadline is 300 ms, which a busy machine can
      // miss while a connection opens, so a try that runs out is repeated.
      // A slot the driver had kept would make every try run out, until the
      // limit below fails the test.
      const together = () =>
        Promise.allSettled(
          [1, 2].map((n) =>
            adapter.withAdminTransaction(
              ctx,
              async (tx) => {
                const rows = (await tx.execute(sql`SELECT pg_backend_pid() AS pid`)) as unknown as {
                  pid: number;
                }[];
                // Held until the other one has its connection too, or its
                // wait has run out (then this try is repeated).
                const giveUp = Date.now() + 1_000;
                while (adapter.poolPressure("admin").inUse < 2 && Date.now() < giveUp) {
                  await Bun.sleep(5);
                }
                return rows[0]?.pid;
              },
              { holder: `pool_guard.late_${n}` },
            ),
          ),
        );
      const limit = Date.now() + 20_000;
      let pids: (number | undefined)[] = [];
      while (pids.length === 0) {
        const settled = await together();
        if (settled.every((r) => r.status === "fulfilled")) {
          pids = settled.map((r) => (r.status === "fulfilled" ? r.value : undefined));
          break;
        }
        for (const r of settled) {
          if (r.status === "rejected" && !(r.reason instanceof PoolAcquireTimeoutError)) {
            throw r.reason;
          }
        }
        if (Date.now() > limit) {
          throw new Error("two transactions never held the pool's two connections together");
        }
      }
      expect(new Set(pids).size).toBe(2);
    } finally {
      slow.stop(true);
      await Promise.race([adapter.close(), Bun.sleep(2_000)]);
    }
  }, 30_000);
});

describe("#1772 — the health probe on a busy pool of the minimum size", () => {
  // `/_caelo/health` reserves a connection of each pool with a 5 s
  // deadline, and an update rolls back when twelve such probes in a row
  // fail. On the default database tier the admin's pools are 4 and 4, so a
  // busy instance must not look unreachable to its own health check.
  it("is served in its turn while eight callers keep a pool of 4 busy", async () => {
    const small = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 4,
      publicPoolMax: 4,
    });
    let running = true;
    try {
      // Eight loops of 200 ms transactions on four connections: four hold,
      // four wait, for as long as the probes run.
      const load = Array.from({ length: 8 }, async (_, n) => {
        while (running) {
          await small.withAdminTransaction(
            ctx,
            async (tx) => {
              await tx.execute(sql`SELECT pg_sleep(0.2)`);
            },
            { holder: `pool_guard.busy_${n}` },
          );
        }
      });
      /** Every connection held and callers waiting: the pool the probe must get through. */
      const busy = async () => {
        for (;;) {
          const pressure = small.poolPressure("admin");
          if (pressure.inUse === 4 && pressure.waiting >= 1) return;
          await Bun.sleep(5);
        }
      };
      const waits: number[] = [];
      for (let probe = 0; probe < 5; probe++) {
        // Wait for the state, then probe it: what the pool looks like the
        // moment the probe returns depends on scheduling, and is not asserted.
        await busy();
        const started = performance.now();
        await small.ping(5_000);
        waits.push(performance.now() - started);
      }
      // One round of the queue ahead of it, not the deadline.
      expect(Math.max(...waits)).toBeLessThan(2_500);
      running = false;
      await Promise.all(load);
    } finally {
      running = false;
      await small.close();
    }
  }, 60_000);

  it("fails only when every connection stays held past its deadline", async () => {
    const small = new DatabaseAdapter({
      adminDatabaseUrl: ADMIN_URL,
      publicDatabaseUrl: PUBLIC_URL,
      poolMax: 2,
      publicPoolMax: 2,
    });
    try {
      const held = await Promise.all([small.rawAdmin().reserve(), small.rawAdmin().reserve()]);
      await expect(small.ping(300)).rejects.toThrow(DatabaseUnresponsiveError);
      // The probe gave its wait up: it holds nothing and waits for nothing.
      expect(small.poolPressure("admin")).toMatchObject({ inUse: 2, waiting: 0 });
      for (const connection of held) connection.release();
      await small.ping(2_000);
    } finally {
      await small.close();
    }
  }, 30_000);
});

describe("detached operations", () => {
  it("run other ops without holding a transaction", async () => {
    const r = await execute(registry, adapter, ctx, "pool_guard.detached", { touchTx: false });
    expect(r).toEqual({ ok: true, value: { results: POOL_MAX + 2, actor: ctx.actorId } });
  });

  it("refuse any use of the tx they are handed", async () => {
    const r = await execute(registry, adapter, ctx, "pool_guard.detached", { touchTx: true });
    expect(r.ok).toBe(false);
    if (!r.ok && r.error.kind === "HandlerError") {
      expect(r.error.message).toContain("pool_guard.detached is a detached operation");
    } else {
      throw new Error(`expected a HandlerError, got ${JSON.stringify(r)}`);
    }
  });
});

describe("migration 0392 session timeouts", () => {
  it("every new session of either database runs under them", async () => {
    for (const url of [ADMIN_URL, PUBLIC_URL]) {
      const one = new SQL(url, { max: 1 });
      try {
        const rows = (await one`
          SELECT current_setting('statement_timeout') AS statement,
                 current_setting('lock_timeout') AS lock,
                 current_setting('idle_in_transaction_session_timeout') AS idle
        `) as { statement: string; lock: string; idle: string }[];
        expect(rows[0]).toEqual({ statement: "1min", lock: "15s", idle: "1min" });
      } finally {
        await one.close();
      }
    }
  });

  it("a transaction left idle is ended by Postgres and the pool recovers", async () => {
    await expect(
      adapter.withAdminTransaction(ctx, async (tx) => {
        // The 0392 limit is a minute; shorten it for this transaction only.
        await tx.execute(
          sql`SELECT set_config('idle_in_transaction_session_timeout', '200ms', true)`,
        );
        await Bun.sleep(700);
        await tx.execute(sql`SELECT 1`);
      }),
    ).rejects.toThrow();
    const after = await execute(registry, adapter, ctx, "pool_guard.inner", {});
    expect(after.ok).toBe(true);
  });
});
