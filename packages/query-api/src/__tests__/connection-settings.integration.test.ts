// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1852 — every pooled connection of an adapter starts with Caelo's
 * planner settings (`CONNECTION_SETTINGS`: no JIT, no parallel workers),
 * whatever the server's defaults are, and the settings a transaction sets
 * for itself (the caller's identity, the operation's `application_name`
 * tag) still work next to them.
 *
 * `pg_settings.source` tells where a value comes from: `client` is the
 * connection's startup message. That holds on a server whose own default
 * happens to be the same value too (the query-index gate's Postgres runs
 * with `jit = off`).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type ExecutionContext, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  CONNECTION_SETTINGS,
  DatabaseAdapter,
  defineOperation,
  execute,
  OperationRegistry,
} from "../index.js";
import { transactionTag } from "../statement-tag.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB urls required");

const ctx: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000001852",
  actorKind: "system",
  requestId: "connection-settings-test",
};

interface Seen {
  readonly pid: number;
  readonly jit: string;
  readonly jit_source: string;
  readonly workers: string;
  readonly workers_source: string;
}

const SETTINGS_SQL = `
  SELECT pg_backend_pid() AS pid,
         current_setting('jit') AS jit,
         (SELECT source FROM pg_settings WHERE name = 'jit') AS jit_source,
         current_setting('max_parallel_workers_per_gather') AS workers,
         (SELECT source FROM pg_settings
           WHERE name = 'max_parallel_workers_per_gather') AS workers_source,
         pg_sleep(0.05)`;

const POOL_MAX = 3;
let adapter: DatabaseAdapter;
const registry = new OperationRegistry();

beforeAll(() => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_URL,
    poolMax: POOL_MAX,
  });
  registry.register(
    defineOperation({
      name: "test.connection_settings",
      readScope: "request",
      database: "cms_admin",
      actorScope: ["system"],
      input: z.object({}).strict(),
      output: z.object({
        tag: z.string(),
        actorKind: z.string(),
        actorId: z.string(),
        opName: z.string(),
        jit: z.string(),
        workers: z.string(),
      }),
      handler: async (_c, _i, tx) => {
        const rows = (await tx.execute(sql`
          SELECT current_setting('application_name') AS tag,
                 current_setting('caelo.actor_kind') AS actor_kind,
                 current_setting('caelo.actor_id') AS actor_id,
                 current_setting('caelo.op_name') AS op_name,
                 current_setting('jit') AS jit,
                 current_setting('max_parallel_workers_per_gather') AS workers
        `)) as unknown as Record<string, string>[];
        const r = rows[0] ?? {};
        return ok({
          tag: r.tag ?? "",
          actorKind: r.actor_kind ?? "",
          actorId: r.actor_id ?? "",
          opName: r.op_name ?? "",
          jit: r.jit ?? "",
          workers: r.workers ?? "",
        });
      },
    }),
  );
});

afterAll(async () => {
  await adapter.close();
});

describe("connection settings (#1852)", () => {
  it("names the two planner settings", () => {
    expect(CONNECTION_SETTINGS).toEqual({ jit: "off", max_parallel_workers_per_gather: 0 });
  });

  for (const pool of ["admin", "public"] as const) {
    it(`every pooled connection on the ${pool} database starts without JIT and parallel workers`, async () => {
      const raw = pool === "admin" ? adapter.rawAdmin() : adapter.rawPublic();
      // More statements at once than the pool has connections, each held
      // for a moment: the pool opens all of its connections.
      const seen = (
        (await Promise.all(
          Array.from({ length: POOL_MAX * 3 }, () => raw.unsafe(SETTINGS_SQL)),
        )) as unknown as Seen[][]
      ).map((rows) => rows[0] as Seen);
      expect(new Set(seen.map((s) => s.pid)).size).toBeGreaterThan(1);
      for (const s of seen) {
        expect({ jit: s.jit, source: s.jit_source }).toEqual({ jit: "off", source: "client" });
        expect({ workers: s.workers, source: s.workers_source }).toEqual({
          workers: "0",
          source: "client",
        });
      }
    });
  }

  it("leaves a transaction's own settings as they were: identity, op tag, and the planner settings inside it", async () => {
    const r = await execute(registry, adapter, ctx, "test.connection_settings", {});
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({
      tag: transactionTag("test.connection_settings"),
      actorKind: "system",
      actorId: ctx.actorId,
      opName: "test.connection_settings",
      jit: "off",
      workers: "0",
    });
    // The tag is LOCAL to the transaction; the planner settings stay.
    const after = (await adapter.rawAdmin().unsafe(`
      SELECT current_setting('application_name') AS tag, current_setting('jit') AS jit
    `)) as unknown as { tag: string; jit: string }[];
    expect(after[0]?.tag.startsWith("caelo/")).toBe(false);
    expect(after[0]?.jit).toBe("off");
  });
});
