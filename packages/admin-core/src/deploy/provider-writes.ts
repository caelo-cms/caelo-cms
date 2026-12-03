// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 — the rules every write to a provider follows once hundreds run at
 * once (Stage slot writes, Publish live copies, Hosting uploads):
 *
 *   - **Retried when the provider says "later".** A 429, a 408, a 5xx or a
 *     dropped connection is retried up to {@link WRITE_ATTEMPTS} times, with
 *     exponential backoff and full jitter. The storage library retries
 *     neither `save` nor `copy` without preconditions, and Hosting uploads
 *     had no retry at all (firebase-tools retries 5 times).
 *   - **Paced per bucket.** Cloud Storage takes about 1,000 object writes a
 *     second per bucket at first and asks clients to grow no faster than
 *     doubling every 20 minutes (request-rate guidance), so the writes to
 *     one bucket start at {@link START_WRITES_PER_SECOND} and double after
 *     every {@link RAMP_MS} of continuous writing. A 50,000-object Publish
 *     live after a header change then takes about 50 s instead of a storm
 *     of 429s.
 */

/** Attempts per write, the first included. */
export const WRITE_ATTEMPTS = 5;
/** Object writes a second per bucket at first (Cloud Storage request-rate guidance). */
export const START_WRITES_PER_SECOND = 1_000;
/** Continuous writing after which a bucket's rate doubles (the guidance: at most every 20 minutes). */
const RAMP_MS = 20 * 60_000;
/** A pause after which a bucket counts as idle and starts over at the first rate. */
const IDLE_MS = 60_000;

let backoffBaseMs = 500;
let writesPerSecondOverride: number | null = null;

/** The time the pacing and the backoff read and wait on. */
export interface WriteClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const REAL_CLOCK: WriteClock = {
  now: () => performance.now(),
  sleep: (ms) => Bun.sleep(ms),
};
let clock: WriteClock = REAL_CLOCK;

/** Test seam — a clock of the test's own (the pace and the backoff without waiting); null restores the real one. */
export function setWriteClockForTests(testClock: WriteClock | null): void {
  clock = testClock ?? REAL_CLOCK;
  rates.clear();
}

/** Test seam — the first backoff (doubling per attempt); null restores 500 ms. */
export function setWriteBackoffForTests(ms: number | null): void {
  backoffBaseMs = ms ?? 500;
}

/** Test seam — a fixed write rate per bucket; null restores the ramp. */
export function setBucketWriteRateForTests(perSecond: number | null): void {
  writesPerSecondOverride = perSecond;
}

/** The HTTP status an error carries, from the storage library or our Hosting client. */
function statusOf(e: unknown): number | null {
  if (typeof e !== "object" || e === null) return null;
  const code = (e as { code?: unknown }).code;
  if (typeof code === "number") return code;
  const status = (e as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

/** Whether `e` says "try again later": a rate limit, a timeout, a server error, a dropped connection. */
export function isRetryableWriteError(e: unknown): boolean {
  const status = statusOf(e);
  if (status !== null) return status === 408 || status === 429 || status >= 500;
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    return ["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "EAI_AGAIN"].includes(code);
  }
  // fetch() rejects a dropped connection with a TypeError.
  return e instanceof TypeError;
}

/**
 * Run `write` until it succeeds, retrying what {@link isRetryableWriteError}
 * calls transient. `write` must be safe to run again: it creates its body
 * (a stream, a request) each time.
 */
export async function retryingWrite<T>(write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (e) {
      if (attempt >= WRITE_ATTEMPTS || !isRetryableWriteError(e)) throw e;
      // Full jitter: a random wait up to the doubled base.
      await clock.sleep(Math.random() * backoffBaseMs * 2 ** (attempt - 1));
    }
  }
}

/** The pace of writes to one bucket; see the module comment. */
class BucketWriteRate {
  #nextAt = 0;
  #busySince = 0;
  #lastAt = Number.NEGATIVE_INFINITY;

  /** Wait for this bucket's next write slot. */
  async take(): Promise<void> {
    const now = clock.now();
    if (now - this.#lastAt > IDLE_MS) this.#busySince = now;
    this.#lastAt = now;
    const perSecond =
      writesPerSecondOverride ??
      START_WRITES_PER_SECOND * 2 ** Math.floor((now - this.#busySince) / RAMP_MS);
    const at = Math.max(now, this.#nextAt);
    this.#nextAt = at + 1_000 / perSecond;
    if (at > now) await clock.sleep(at - now);
  }
}

const rates = new Map<string, BucketWriteRate>();

/**
 * Write to bucket `bucket` at its pace and with the retries: every Stage
 * slot write, Publish live copy and delete goes through this, so all the
 * writes one admin makes to a bucket share its rate.
 */
export async function bucketWrite<T>(bucket: string, write: () => Promise<T>): Promise<T> {
  let rate = rates.get(bucket);
  if (!rate) {
    rate = new BucketWriteRate();
    rates.set(bucket, rate);
  }
  const paced = rate;
  return retryingWrite(async () => {
    await paced.take();
    return write();
  });
}
