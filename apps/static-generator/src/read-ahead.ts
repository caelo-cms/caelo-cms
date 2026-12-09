// SPDX-License-Identifier: MPL-2.0

/**
 * #1876 S3 — the next page batch, read while the current one composes.
 *
 * The build reads a batch (its placements, content variants, nested
 * modules, plugin list sources and overlays: page-batch.ts,
 * list-overlay-batches.ts) while the batch before it composes and runs its
 * passes, so the database and the admin answer while this process
 * composes. One read is in flight at a time, so at most two batches are in
 * memory whatever the site's size.
 *
 * The read and the batch being written share the build's transaction (with
 * one transaction per chunk, #1883: the chunk's, which ends only after the
 * read it started has ended, {@link ReadAhead.settle}). A
 * read statement that fails aborts it, and the written batch's next
 * statement then fails with `25P02 current transaction is aborted`, which
 * names no cause. So a failure of the written batch is traced back to the
 * read when the read failed and the batch failed on that abort
 * ({@link ReadAhead.causeOf}), and the read is settled before the error
 * leaves the build: no statement of it runs on a transaction being rolled
 * back.
 */

import { extractPgFields } from "@caelo-cms/query-api";

/** SQLSTATE of a statement sent after an earlier one aborted the transaction. */
const IN_FAILED_TRANSACTION = "25P02";

/** Whether `error` is the abort an earlier failed statement left behind. */
export function isAbortedTransaction(error: unknown): boolean {
  return extractPgFields(error)?.code === IN_FAILED_TRANSACTION;
}

/** The batch read in flight, if any (see the file header). */
export class ReadAhead<T> {
  #pending: Promise<T> | null = null;
  /** The in-flight read's failure, recorded the moment it happened. */
  #failure: { readonly error: unknown } | null = null;

  /** Start reading the next batch; none may be in flight. */
  start(read: () => Promise<T>): void {
    if (this.#pending !== null) {
      throw new Error("static-generator: a batch read is already in flight (a Caelo bug)");
    }
    this.#failure = null;
    const pending = read();
    // Records the failure and marks the read handled: it is thrown where
    // the batch is taken, or named by causeOf, never as an unhandled rejection.
    pending.catch((error: unknown) => {
      this.#failure = { error };
    });
    this.#pending = pending;
  }

  /**
   * #1883 — wait until the read in flight, if any, has ended, and leave it
   * to be taken. Its failure is thrown here: it aborted the transaction the
   * caller is about to end (with one transaction per chunk, the chunk ends
   * only once the read it started has ended, so no read straddles a commit).
   */
  async settle(): Promise<void> {
    const pending = this.#pending;
    if (pending === null) return;
    await pending.then(
      () => undefined,
      () => undefined,
    );
    if (this.#failure !== null) {
      this.#pending = null;
      throw this.#failure.error;
    }
  }

  /** The batch read started last; its own failure is thrown here. */
  take(): Promise<T> {
    const pending = this.#pending;
    if (pending === null) {
      throw new Error("static-generator: no batch read is in flight (a Caelo bug)");
    }
    this.#pending = null;
    return pending;
  }

  /**
   * What the build throws when the batch being written fails with
   * `error`: the read's own failure when the read failed and `error` is
   * the abort it left behind, else `error`. Waits until the read in flight
   * settles first.
   */
  async causeOf(error: unknown): Promise<unknown> {
    const pending = this.#pending;
    this.#pending = null;
    if (pending !== null) {
      await pending.then(
        () => undefined,
        () => undefined,
      );
    }
    const failure = this.#failure;
    return failure !== null && isAbortedTransaction(error) ? failure.error : error;
  }
}
