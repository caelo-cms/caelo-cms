// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 — writes to a provider are retried when it says "later" and paced
 * per bucket at Cloud Storage's starting rate.
 */

import { afterEach, describe, expect, it } from "bun:test";
import {
  bucketWrite,
  isRetryableWriteError,
  retryingWrite,
  setBucketWriteRateForTests,
  setWriteBackoffForTests,
  setWriteClockForTests,
  WRITE_ATTEMPTS,
  type WriteClock,
} from "../provider-writes.js";

const status = (code: number) => Object.assign(new Error(`HTTP ${code}`), { code });

afterEach(() => {
  setWriteBackoffForTests(null);
  setBucketWriteRateForTests(null);
  setWriteClockForTests(null);
});

describe("retryingWrite", () => {
  it("retries a 429, a 503 and a dropped connection, then succeeds", async () => {
    setWriteClockForTests(testClock());
    const answers = [status(429), status(503), new TypeError("fetch failed")];
    let calls = 0;
    const result = await retryingWrite(async () => {
      calls += 1;
      const next = answers.shift();
      if (next) throw next;
      return "written";
    });
    expect(result).toBe("written");
    expect(calls).toBe(4);
  });

  it(`gives up after ${WRITE_ATTEMPTS} attempts, and at once on a refusal that will not change`, async () => {
    const clock = testClock();
    setWriteClockForTests(clock);
    let calls = 0;
    await expect(
      retryingWrite(async () => {
        calls += 1;
        throw status(429);
      }),
    ).rejects.toThrow("HTTP 429");
    expect(calls).toBe(WRITE_ATTEMPTS);
    // Full jitter: each wait is up to the doubled base, 500 ms first.
    expect(clock.slept).toHaveLength(WRITE_ATTEMPTS - 1);
    for (const [i, ms] of clock.slept.entries()) expect(ms).toBeLessThanOrEqual(500 * 2 ** i);
    calls = 0;
    await expect(
      retryingWrite(async () => {
        calls += 1;
        throw status(403);
      }),
    ).rejects.toThrow("HTTP 403");
    expect(calls).toBe(1);
  });

  it("tells transient failures from final ones", () => {
    for (const code of [408, 429, 500, 502, 503, 504])
      expect(isRetryableWriteError(status(code))).toBe(true);
    for (const code of [400, 401, 403, 404, 412])
      expect(isRetryableWriteError(status(code))).toBe(false);
    expect(isRetryableWriteError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(
      true,
    );
    expect(isRetryableWriteError(new Error("plain"))).toBe(false);
  });
});

/**
 * A clock that never waits: every sleep is recorded and returns at once,
 * and the time moves only when the test moves it.
 */
function testClock(): WriteClock & { at: number; slept: number[] } {
  const c = {
    at: 0,
    slept: [] as number[],
    now: () => c.at,
    sleep: async (ms: number) => {
      c.slept.push(ms);
    },
  };
  return c;
}

describe("bucketWrite", () => {
  it("paces the writes to one bucket at 1,000 a second, however many start at once", async () => {
    const clock = testClock();
    setWriteClockForTests(clock);
    await Promise.all(Array.from({ length: 5 }, () => bucketWrite("paced-bucket", async () => {})));
    // The first goes at once; each next one waits one more millisecond.
    expect(clock.slept).toEqual([1, 2, 3, 4]);
  });

  it("paces each bucket on its own", async () => {
    const clock = testClock();
    setWriteClockForTests(clock);
    await Promise.all([
      bucketWrite("bucket-one", async () => {}),
      bucketWrite("bucket-two", async () => {}),
    ]);
    expect(clock.slept).toEqual([]);
  });

  it("doubles the rate after 20 minutes of writing, and starts over after a pause", async () => {
    const clock = testClock();
    setWriteClockForTests(clock);
    const write = () => bucketWrite("ramp-bucket", async () => {});
    // Writing on, one write every 30 s (never idle a minute), for 20 minutes.
    for (clock.at = 0; clock.at <= 20 * 60_000; clock.at += 30_000) await write();
    clock.at = 20 * 60_000 + 1_000;
    clock.slept.length = 0;
    await Promise.all([write(), write(), write()]);
    // 2,000 a second now: half a millisecond apart.
    expect(clock.slept).toEqual([0.5, 1]);
    // A pause longer than a minute: back to 1,000 a second.
    clock.at += 61_000;
    clock.slept.length = 0;
    await Promise.all([write(), write()]);
    expect(clock.slept).toEqual([1]);
  });
});
