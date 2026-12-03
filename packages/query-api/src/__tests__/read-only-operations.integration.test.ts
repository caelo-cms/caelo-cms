// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — operations declared `readOnly` and composed reads.
 *
 * - A declared read opens its transaction read-only: a write in it is
 *   refused by Postgres, so a wrong declaration fails loudly.
 * - It skips the projection-dirty check (no statement for it), and an
 *   undeclared operation that wrote nothing is reported to
 *   `onUndeclaredRead`, one that wrote is not.
 * - A declared read joined to a writer's held transaction (#1254) leaves
 *   the writer able to write afterwards.
 * - `callWithin` runs an operation inside a composed operation's
 *   transaction after the checks `execute()` makes.
 *
 * Integration tier against a throwaway Postgres (never the dev DB).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type ExecutionContext, ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  callWithin,
  DatabaseAdapter,
  defineOperation,
  defineReadOperation,
  execute,
  joinHeldTransaction,
  OperationRegistry,
} from "../index.js";
import { deleteActors, seedActors } from "./_seed.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB urls required");

let adapter: DatabaseAdapter;
const registry = new OperationRegistry();
const actorId = "00000000-0000-0000-0000-000000001853";
const ctx: ExecutionContext = { actorId, actorKind: "system", requestId: "read-only-test" };

const writeAudit = (c: ExecutionContext, marker: string) => sql`
  INSERT INTO audit_events (actor_id, operation, input_hash, succeeded)
  VALUES (${c.actorId}::uuid, 'read_only.test', ${marker}, true)`;

const readOp = defineOperation({
  name: "read_only.read",
  readOnly: true,
  readScope: "request",
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ n: z.number().int().default(1) }).strict(),
  output: z.object({ readOnly: z.string(), n: z.number() }),
  handler: async (_c, input, tx) => {
    const rows = (await tx.execute(
      sql`SELECT current_setting('transaction_read_only') AS ro`,
    )) as unknown as { ro: string }[];
    return ok({ readOnly: rows[0]?.ro ?? "", n: input.n });
  },
});

/** A read that names a branch in its input, as `execute()` checks it. */
const branchInputOp = defineOperation({
  name: "read_only.branch_input",
  readOnly: true,
  readScope: "request",
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({ chatBranchId: z.string().uuid().optional() }).strict(),
  output: z.object({}),
  handler: async () => ok({}),
});

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  await seedActors(adapter.rawAdmin(), [{ id: actorId, kind: "system", displayName: "read-only" }]);
  // A publisher, as the admin has: the dirty check runs only with one.
  adapter.setProjectionPublisher(async () => undefined);
  registry.register(readOp);
  registry.register(branchInputOp);
  registry.register(
    defineOperation({
      name: "read_only.wrongly_declared",
      readOnly: true,
      readScope: "request",
      actorScope: ["system"],
      database: "cms_admin",
      input: z.object({ marker: z.string() }).strict(),
      output: z.object({}),
      handler: async (c, input, tx) => {
        await tx.execute(writeAudit(c, input.marker));
        return ok({});
      },
    }),
  );
  registry.register(
    defineOperation({
      name: "read_only.undeclared_read",
      readScope: "request",
      actorScope: ["system"],
      database: "cms_admin",
      input: z.object({}).strict(),
      output: z.object({}),
      handler: async (_c, _input, tx) => {
        await tx.execute(sql`SELECT 1`);
        return ok({});
      },
    }),
  );
  registry.register(
    defineOperation({
      name: "read_only.writer",
      readScope: "request",
      actorScope: ["system"],
      database: "cms_admin",
      input: z.object({ marker: z.string() }).strict(),
      output: z.object({ joinedReadOnly: z.string() }),
      handler: async (c, input, tx) => {
        // A declared read joined to this transaction, then a write.
        const joined = await joinHeldTransaction(() =>
          execute(registry, adapter, c, "read_only.read", {}),
        );
        if (!joined.ok) throw new Error(JSON.stringify(joined.error));
        await tx.execute(writeAudit(c, input.marker));
        return ok({ joinedReadOnly: (joined.value as { readOnly: string }).readOnly });
      },
    }),
  );
  registry.register(
    defineOperation({
      name: "read_only.composed",
      readOnly: true,
      readScope: "request",
      actorScope: ["system"],
      database: "cms_admin",
      input: z.object({ inner: z.unknown() }).strict(),
      output: z.object({ inner: z.unknown() }),
      handler: async (c, input, tx) => ok({ inner: await callWithin(tx, readOp, c, input.inner) }),
    }),
  );
  registry.register(
    defineOperation({
      name: "read_only.composed_branch",
      readOnly: true,
      readScope: "request",
      actorScope: ["system"],
      database: "cms_admin",
      input: z.object({ branch: z.string() }).strict(),
      output: z.object({ inContext: z.unknown(), inInput: z.unknown(), after: z.unknown() }),
      // Calls naming a branch, then one more call in the same transaction.
      handler: async (c, input, tx) =>
        ok({
          inContext: await callWithin(tx, readOp, { ...c, chatBranchId: input.branch }, {}),
          inInput: await callWithin(tx, branchInputOp, c, { chatBranchId: input.branch }),
          after: await callWithin(tx, readOp, c, {}),
        }),
    }),
  );
});

afterAll(async () => {
  await deleteActors(adapter.rawAdmin(), [actorId]);
  await adapter.close();
});

describe("#1853 — declared read-only operations", () => {
  it("opens a declared read read-only and runs no projection-dirty check", async () => {
    const reported: string[] = [];
    const stop = adapter.onUndeclaredRead((op) => reported.push(op));
    const r = await execute(registry, adapter, ctx, "read_only.read", {});
    stop();
    expect(r.ok && (r.value as { readOnly: string }).readOnly).toBe("on");
    expect(reported).toEqual([]);
  });

  it("refuses a write in a wrongly declared read, loudly", async () => {
    const r = await execute(registry, adapter, ctx, "read_only.wrongly_declared", {
      marker: "ro-wrong",
    });
    expect(r.ok).toBe(false);
    // 25006: read_only_sql_transaction — Postgres refused the INSERT.
    expect(!r.ok && (r.error as { pgDetail?: { code?: string } }).pgDetail?.code).toBe("25006");
  });

  it("reports an undeclared operation that wrote nothing, not one that wrote", async () => {
    const reported: string[] = [];
    const stop = adapter.onUndeclaredRead((op) => reported.push(op));
    expect((await execute(registry, adapter, ctx, "read_only.undeclared_read", {})).ok).toBe(true);
    const wrote = await execute(registry, adapter, ctx, "read_only.writer", { marker: "ro-w1" });
    stop();
    expect(wrote.ok).toBe(true);
    expect(reported).toEqual(["read_only.undeclared_read"]);
  });

  it("leaves a writer able to write after a declared read joined its transaction", async () => {
    const r = await execute(registry, adapter, ctx, "read_only.writer", { marker: "ro-w2" });
    expect(r.ok).toBe(true);
    // The joined read ran in the writer's (read-write) transaction.
    expect(r.ok && (r.value as { joinedReadOnly: string }).joinedReadOnly).toBe("off");
  });
});

describe("#1853 — callWithin", () => {
  it("runs the inner operation in the composed transaction, with its input defaults", async () => {
    const r = await execute(registry, adapter, ctx, "read_only.composed", { inner: {} });
    expect(r.ok).toBe(true);
    expect(r.ok && r.value).toEqual({ inner: { ok: true, value: { readOnly: "on", n: 1 } } });
  });

  it("checks the inner input and the actor as execute() does", async () => {
    const bad = await execute(registry, adapter, ctx, "read_only.composed", {
      inner: { n: "x" },
    });
    expect(bad.ok && (bad.value as { inner: { ok: boolean } }).inner.ok).toBe(false);
    const human: ExecutionContext = { ...ctx, actorKind: "human" };
    const tx = { execute: async () => [] } as unknown as Parameters<typeof callWithin>[0];
    const refused = await callWithin(tx, readOp, human, {});
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error.kind).toBe("ActorScopeRejected");
  });

  it("refuses a read operation: it asks plugins between transactions of its own", async () => {
    const reads = defineReadOperation({
      name: "read_only.reads",
      readScope: "request",
      actorScope: ["system"],
      database: "cms_admin",
      input: z.object({}).strict(),
      output: z.object({}),
      handler: async () => ok({}),
    });
    const tx = { execute: async () => [] } as unknown as Parameters<typeof callWithin>[0];
    await expect(callWithin(tx, reads, ctx, {})).rejects.toThrow(/execute it on its own/);
  });

  it("answers a malformed branch id as BranchNotFound, as execute() does, and runs on", async () => {
    // Named in the input, it was a ValidationFailed before: the schema ran
    // first, so the answer told a malformed id from an unknown one (#569).
    const r = await execute(registry, adapter, ctx, "read_only.composed_branch", {
      branch: "not-a-branch",
    });
    expect(r.ok).toBe(true);
    type Inner = { ok: boolean; error?: { kind: string } };
    const value = (r.ok ? r.value : {}) as { inContext: Inner; inInput: Inner; after: Inner };
    expect(value.inContext.error?.kind).toBe("BranchNotFound");
    expect(value.inInput.error?.kind).toBe("BranchNotFound");
    const direct = await execute(registry, adapter, ctx, "read_only.branch_input", {
      chatBranchId: "not-a-branch",
    });
    expect(!direct.ok && direct.error.kind).toBe("BranchNotFound");
    expect(value.after.ok).toBe(true);
  });
});
