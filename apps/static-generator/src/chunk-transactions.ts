// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step G (#1883) — a build reads and writes in one transaction
 * per chunk, not one for the whole build.
 *
 * One transaction for the whole build lasted as long as the build (about
 * ten minutes at 50,000 pages), held back the change journal's oldest open
 * transaction and lost every record row when the build stopped. Here the
 * build gets one transaction runner (`tx`) that stands for the current
 * chunk's transaction: `next()` commits it and opens the next one, which
 * the same `tx` then reaches. The build calls it between its page batches,
 * so no transaction spans more than one batch; what it set up before the
 * first batch (the site's data, the plan) is in memory, not in a
 * transaction.
 *
 * A change that lands between two chunks is seen by the later chunks only.
 * That is the build record's normal case: the Stage plans from the changes
 * drained up to its mark, and a change noted after it stays for the next
 * Stage, which builds every page that read it (docs/dev/build-record.md).
 *
 * The transactions come from `open` (the adapter's `withAdminTransaction`),
 * whose callback form commits when the callback returns and rolls back
 * when it throws: each chunk's callback waits until the build ends the
 * chunk, then returns or throws accordingly.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";

/** Opens one transaction and runs `fn` in it (commits on return, rolls back on throw). */
export type OpenTransaction = <R>(fn: (tx: TransactionRunner) => Promise<R>) => Promise<R>;

/** The chunk transactions of one build. */
export interface ChunkTransactions {
  /** Stands for the current chunk's transaction. */
  readonly tx: TransactionRunner;
  /** Commit the current chunk's transaction and open the next one. */
  next(): Promise<void>;
  /** How many transactions the build opened so far. */
  readonly count: number;
}

interface OpenChunk {
  readonly tx: TransactionRunner;
  /** Ends the chunk: commit (no error) or roll back (with the error). */
  readonly end: (error?: unknown) => void;
  /** Settles once the transaction has committed or rolled back. */
  readonly done: Promise<void>;
}

/** The chunk aborted by the build's error: the transaction rolls back with it. */
class ChunkAborted extends Error {
  constructor(readonly reason: unknown) {
    super("the build stopped in this chunk");
    this.name = "ChunkAborted";
  }
}

async function openChunk(open: OpenTransaction): Promise<OpenChunk> {
  let ready!: (tx: TransactionRunner) => void;
  let refused!: (e: unknown) => void;
  const readyTx = new Promise<TransactionRunner>((resolve, reject) => {
    ready = resolve;
    refused = reject;
  });
  let end!: (error?: unknown) => void;
  const ended = new Promise<{ error?: unknown }>((resolve) => {
    end = (error?: unknown) => resolve(error === undefined ? {} : { error });
  });
  const done = open(async (tx) => {
    ready(tx);
    const outcome = await ended;
    if ("error" in outcome) throw new ChunkAborted(outcome.error);
  }).then(
    () => undefined,
    (e: unknown) => {
      // Opening failed before the callback ran: the build learns it here.
      refused(e);
      if (!(e instanceof ChunkAborted)) throw e;
    },
  );
  // A failed open rejects `readyTx`; a failed commit rejects `done`.
  done.catch(() => undefined);
  return { tx: await readyTx, end, done };
}

/**
 * Run `fn` with one transaction per chunk: `fn` gets a runner for the
 * current chunk and ends each chunk with `next()`. The last chunk commits
 * when `fn` returns and rolls back when it throws (the earlier chunks stay
 * committed).
 */
export async function withChunkTransactions<T>(
  open: OpenTransaction,
  fn: (chunks: ChunkTransactions) => Promise<T>,
): Promise<T> {
  let current = await openChunk(open);
  let count = 1;
  const tx = new Proxy({} as TransactionRunner, {
    get(_target, prop) {
      const value = (current.tx as unknown as Record<string | symbol, unknown>)[prop];
      return typeof value === "function" ? value.bind(current.tx) : value;
    },
  });
  const chunks: ChunkTransactions = {
    tx,
    async next() {
      current.end();
      await current.done;
      current = await openChunk(open);
      count += 1;
    },
    get count() {
      return count;
    },
  };
  let result: T;
  try {
    result = await fn(chunks);
  } catch (e) {
    current.end(e);
    await current.done.catch(() => undefined);
    throw e;
  }
  current.end();
  await current.done;
  return result;
}
