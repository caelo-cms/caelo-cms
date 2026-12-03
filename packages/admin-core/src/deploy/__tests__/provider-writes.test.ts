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
  WRITE_ATTEMPTS,
} from "../provider-writes.js";

const status = (code: number) => Object.assign(new Error(`HTTP ${code}`), { code });

afterEach(() => {
  setWriteBackoffForTests(null);
  setBucketWriteRateForTests(null);
});

describe("retryingWrite", () => {
  it("retries a 429, a 503 and a dropped connection, then succeeds", async () => {
    setWriteBackoffForTests(1);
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
    setWriteBackoffForTests(1);
    let calls = 0;
    await expect(
      retryingWrite(async () => {
        calls += 1;
        throw status(429);
      }),
    ).rejects.toThrow("HTTP 429");
    expect(calls).toBe(WRITE_ATTEMPTS);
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

describe("bucketWrite", () => {
  it("paces the writes to one bucket at its rate, however many run at once", async () => {
    setBucketWriteRateForTests(500);
    const started = performance.now();
    await Promise.all(
      Array.from({ length: 50 }, () => bucketWrite("paced-bucket", async () => {})),
    );
    // 50 writes at 500 a second: the last one starts about 98 ms after the first.
    expect(performance.now() - started).toBeGreaterThanOrEqual(90);
  });

  it("paces each bucket on its own", async () => {
    // 10 a second: a second write to one bucket waits 100 ms, to another none.
    setBucketWriteRateForTests(10);
    const started = performance.now();
    await Promise.all([
      bucketWrite("bucket-one", async () => {}),
      bucketWrite("bucket-two", async () => {}),
    ]);
    expect(performance.now() - started).toBeLessThan(60);
  });
});
