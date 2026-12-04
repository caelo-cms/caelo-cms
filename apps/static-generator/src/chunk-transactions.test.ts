// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { type OpenTransaction, withChunkTransactions } from "./chunk-transactions.js";

/** A fake `withAdminTransaction`: numbered transactions, a log of what each did. */
function fakeOpen(log: string[], opts: { failCommitOf?: number } = {}): OpenTransaction {
  let n = 0;
  return async <R>(fn: (tx: TransactionRunner) => Promise<R>): Promise<R> => {
    const id = ++n;
    log.push(`begin ${id}`);
    const tx = {
      execute: async (q: string) => log.push(`${id}: ${q}`),
    } as unknown as TransactionRunner;
    try {
      const out = await fn(tx);
      if (opts.failCommitOf === id) throw new Error(`commit ${id} failed`);
      log.push(`commit ${id}`);
      return out;
    } catch (e) {
      log.push(`rollback ${id}`);
      throw e;
    }
  };
}

const run = (tx: TransactionRunner, q: string) =>
  (tx as unknown as { execute: (q: string) => Promise<unknown> }).execute(q);

describe("#1883 — one transaction per chunk", () => {
  it("runs each chunk's statements in a transaction of its own and commits each", async () => {
    const log: string[] = [];
    const out = await withChunkTransactions(fakeOpen(log), async (c) => {
      await run(c.tx, "prepare");
      await c.next();
      await run(c.tx, "chunk 1");
      await c.next();
      await run(c.tx, "chunk 2");
      return c.count;
    });
    expect(out).toBe(3);
    expect(log).toEqual([
      "begin 1",
      "1: prepare",
      "commit 1",
      "begin 2",
      "2: chunk 1",
      "commit 2",
      "begin 3",
      "3: chunk 2",
      "commit 3",
    ]);
  });

  it("rolls back the chunk the build stopped in; the chunks before it stay committed", async () => {
    const log: string[] = [];
    await expect(
      withChunkTransactions(fakeOpen(log), async (c) => {
        await run(c.tx, "chunk 1");
        await c.next();
        await run(c.tx, "chunk 2");
        throw new Error("the build stopped");
      }),
    ).rejects.toThrow("the build stopped");
    expect(log).toEqual([
      "begin 1",
      "1: chunk 1",
      "commit 1",
      "begin 2",
      "2: chunk 2",
      "rollback 2",
    ]);
  });

  it("stops at a commit that fails", async () => {
    const log: string[] = [];
    await expect(
      withChunkTransactions(fakeOpen(log, { failCommitOf: 1 }), async (c) => {
        await run(c.tx, "chunk 1");
        await c.next();
        return "unreached";
      }),
    ).rejects.toThrow("commit 1 failed");
  });
});
