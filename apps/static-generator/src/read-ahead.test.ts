// SPDX-License-Identifier: MPL-2.0

/**
 * #1876 S3 — the batch read in flight (review of PR #1948): a failure of
 * the batch being written that is only the abort a failed read left
 * behind (`25P02`) is reported as the read's own error; any other failure
 * stays the batch's; the read is settled before the error leaves.
 */

import { describe, expect, it } from "bun:test";
import { ReadAhead } from "./read-ahead.js";

/** An error as Bun.SQL raises it: the SQLSTATE on `errno`. */
function pgError(sqlstate: string, message: string): Error {
  return Object.assign(new Error(message), { code: "ERR_POSTGRES_SERVER_ERROR", errno: sqlstate });
}

const ABORTED = pgError("25P02", "current transaction is aborted");

describe("#1876 S3 — ReadAhead", () => {
  it("hands out the read it started, its own failure thrown where it is taken", async () => {
    const reads = new ReadAhead<number>();
    reads.start(async () => 1);
    expect(await reads.take()).toBe(1);
    const cause = pgError("57014", "canceling statement due to statement timeout");
    reads.start(async () => {
      throw cause;
    });
    await expect(reads.take()).rejects.toBe(cause);
  });

  it("names the read's failure when the written batch failed on the abort it left behind", async () => {
    const reads = new ReadAhead<number>();
    const cause = pgError("22012", "division by zero");
    let fail!: (e: unknown) => void;
    reads.start(
      () =>
        new Promise<number>((_resolve, reject) => {
          fail = reject;
        }),
    );
    // The written batch fails first in JS terms; the read settles after.
    const named = reads.causeOf(ABORTED);
    fail(cause);
    expect(await named).toBe(cause);
  });

  it("keeps the batch's own failure when the read did not fail, or the batch's failure is not the abort", async () => {
    const reads = new ReadAhead<number>();
    reads.start(async () => 1);
    expect(await reads.causeOf(ABORTED)).toBe(ABORTED);

    const own = new Error("the template has no content slot");
    reads.start(async () => {
      throw pgError("22012", "division by zero");
    });
    expect(await reads.causeOf(own)).toBe(own);
  });

  it("waits for the read in flight before it answers", async () => {
    const reads = new ReadAhead<number>();
    let settled = false;
    reads.start(async () => {
      await Bun.sleep(20);
      settled = true;
      return 1;
    });
    await reads.causeOf(new Error("x"));
    expect(settled).toBe(true);
  });

  it("refuses a second read while one is in flight", () => {
    const reads = new ReadAhead<number>();
    reads.start(async () => 1);
    expect(() => reads.start(async () => 2)).toThrow("already in flight");
  });

  it("settles the read in flight before a chunk ends, leaving it to be taken; its failure thrown there (#1883)", async () => {
    const reads = new ReadAhead<number>();
    await reads.settle();
    let finish!: (n: number) => void;
    let ended = false;
    reads.start(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    );
    const settled = reads.settle().then(() => {
      ended = true;
    });
    await Bun.sleep(5);
    expect(ended).toBe(false);
    finish(7);
    await settled;
    expect(await reads.take()).toBe(7);
    const cause = pgError("22012", "division by zero");
    reads.start(async () => {
      throw cause;
    });
    await expect(reads.settle()).rejects.toBe(cause);
    // The failure was handed over: nothing is left in flight.
    expect(() => reads.take()).toThrow(/no batch read is in flight/);
  });
});
