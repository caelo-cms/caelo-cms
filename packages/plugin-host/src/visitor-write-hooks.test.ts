// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the visitor-write hooks: the registry refuses a second owner
 * of a name, the runner never throws, and a declared public write fires the
 * hooks only when it stored a real row or ran a block, and only for a
 * visitor's call.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { type PluginTables, type PublicOperationDef, z } from "@caelo-cms/plugin-sdk";
import type { PublicRunContext } from "./public-run-context.js";
import { runDeclaredPublicOperation as runOn } from "./public-run-host.js";
import {
  registerVisitorWriteHook,
  runVisitorWriteHooks,
  unregisterVisitorWriteHook,
  type VisitorWriteEvent,
  visitorWriteHookNames,
} from "./visitor-write-hooks.js";

type Row = Record<string, unknown>;

/** A collect table visitors write and a published one they list. */
const TABLES = {
  notes: {
    description: "What visitors sent.",
    columns: { text: "text", spam: "bool" },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["text", "spam"] },
    retention: { live: "30d" },
    dailyCap: 1000,
  },
  recent_notes: {
    description: "Notes visitors may read.",
    columns: { text: "text" },
    direction: { publish: { when: "now", columns: ["text"] } },
  },
} satisfies PluginTables;

/** A declared run on {@link TABLES}. */
const runDeclaredPublicOperation = (
  op: PublicOperationDef,
  ctx: PublicRunContext,
  args: unknown,
  pluginId: string,
  visitorWrite?: { readonly pluginId: string; readonly pluginSlug: string },
) => runOn(op, ctx, args, pluginId, visitorWrite, TABLES);

function fakeCtx(tables: Record<string, Row[]> = {}): PublicRunContext {
  let n = 0;
  return {
    query: {
      list: async (table: string) => tables[table] ?? [],
      insert: async () => ({ id: `id-${++n}` }),
    },
    visitor: { id: null, publicUserId: null, ipHash: "", sessionToken: null },
    invocation: { origin: "visitor", actorId: "anonymous-visitor" },
  } as unknown as PublicRunContext;
}

const sendOp: PublicOperationDef = {
  name: "send",
  kind: "write",
  input: z.object({}).passthrough(),
  writes: ["notes"],
  run: {
    action: "insert",
    table: "notes",
    values: { text: { from: "input", field: "text", trim: true } },
    honeypot: { field: "hp", store: "nothing", answer: { ok: true } },
    answer: { ok: true, id: { from: "inserted-id" } },
  },
};

const VISITOR = { pluginId: "p-1", pluginSlug: "notes" } as const;

function capture(): VisitorWriteEvent[] {
  const seen: VisitorWriteEvent[] = [];
  registerVisitorWriteHook("test-capture", async (e) => {
    seen.push(e);
  });
  return seen;
}

afterEach(() => {
  for (const name of visitorWriteHookNames()) unregisterVisitorWriteHook(name);
});

describe("visitor-write hook registry", () => {
  it("registers the same function twice without complaint", () => {
    const hook = async () => {};
    registerVisitorWriteHook("mail", hook);
    registerVisitorWriteHook("mail", hook);
    expect(visitorWriteHookNames()).toEqual(["mail"]);
  });

  it("refuses another function under a taken name", () => {
    registerVisitorWriteHook("mail", async () => {});
    expect(() => registerVisitorWriteHook("mail", async () => {})).toThrow(
      'visitor write hook "mail" is registered already',
    );
  });

  it("runs every hook in order, returns failures and never throws", async () => {
    const order: string[] = [];
    registerVisitorWriteHook("a", async () => {
      order.push("a");
      throw new Error("provider down");
    });
    registerVisitorWriteHook("b", async () => {
      order.push("b");
    });
    const failures = await runVisitorWriteHooks({
      ...VISITOR,
      operation: "send",
      inserted: null,
      blockMails: [],
      args: {},
      answer: {},
      ctx: fakeCtx(),
    });
    expect(order).toEqual(["a", "b"]);
    expect(failures.map((f) => f.hook)).toEqual(["a"]);
    expect(failures[0]?.error).toBeInstanceOf(Error);
    expect(String(failures[0]?.error)).toBe("Error: provider down");
  });
});

describe("declared public writes fire the hooks", () => {
  it("passes the stored row and the answer after an insert", async () => {
    const seen = capture();
    const answer = await runDeclaredPublicOperation(
      sendOp,
      fakeCtx(),
      { text: "  hi " },
      "p-1",
      VISITOR,
    );
    expect(answer).toEqual({ ok: true, id: "id-1" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      pluginId: "p-1",
      pluginSlug: "notes",
      operation: "send",
      inserted: { table: "notes", id: "id-1", values: { text: "hi" } },
      answer: { ok: true, id: "id-1" },
    });
  });

  it("keeps the visitor's answer when a hook fails", async () => {
    registerVisitorWriteHook("broken", async () => {
      throw new Error("no key");
    });
    expect(
      await runDeclaredPublicOperation(sendOp, fakeCtx(), { text: "hi" }, "p-1", VISITOR),
    ).toEqual({
      ok: true,
      id: "id-1",
    });
  });

  it("fires nothing for a honeypot answer, which stores nothing", async () => {
    const seen = capture();
    await runDeclaredPublicOperation(sendOp, fakeCtx(), { text: "hi", hp: "bot" }, "p-1", VISITOR);
    expect(seen).toEqual([]);
  });

  it("fires nothing for a honeypot row, which is spam", async () => {
    const seen = capture();
    const marked: PublicOperationDef = {
      ...sendOp,
      run: {
        ...(sendOp.run as Extract<PublicOperationDef["run"], { action: "insert" }>),
        honeypot: {
          field: "hp",
          store: "marked",
          values: { spam: { from: "const", value: true } },
          answer: { ok: true },
        },
      },
    };
    await runDeclaredPublicOperation(marked, fakeCtx(), { text: "hi", hp: "bot" }, "p-1", VISITOR);
    expect(seen).toEqual([]);
  });

  it("fires nothing without a visitor (a system call) or for a read", async () => {
    const seen = capture();
    await runDeclaredPublicOperation(sendOp, fakeCtx(), { text: "hi" }, "p-1");
    const listOp: PublicOperationDef = {
      name: "recent",
      kind: "read",
      input: z.object({}).passthrough(),
      reads: ["recent_notes"],
      run: { action: "list", table: "recent_notes", columns: ["text"], limit: 5, as: "notes" },
    };
    await runDeclaredPublicOperation(listOp, fakeCtx({ recent_notes: [] }), {}, "p-1", VISITOR);
    expect(seen).toEqual([]);
  });
});
