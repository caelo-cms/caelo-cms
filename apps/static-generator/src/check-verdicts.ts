// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D2 — the build's store of clean check verdicts (shared
 * `verdict-store.ts`, table `check_verdicts`, migration 1140): decision 4 of
 * the epic's second round, the safety checks run once per distinct value and
 * template, remembered by fingerprint.
 *
 * Before the pages compose, the build reads every input the checks of
 * {@link VERDICT_CHECKS_FINGERPRINT} found clean, as one sorted run of
 * SHA-256 keys (32 bytes each: about 32 MB for a million, read as one
 * value), and installs the store for its run. A check asks it before it
 * parses: a key it holds is clean without a parse. A key the check works out
 * clean is kept for later.
 *
 * The build writes nothing in its own transaction, which holds for the whole
 * build (#1271): a write there would hold row locks another build (a Stage
 * next to an Owner's production build) could wait on, or deadlock with.
 * Instead {@link BuildVerdicts.finish} hands back what to write, and the
 * generator writes it after its build in short transactions of their own
 * ({@link storeVerdicts}). A failure there never fails the build, which has
 * committed ({@link storeVerdictsAfterBuild}): the generator reports it, and
 * the next build checks what was not stored.
 *
 * The key is SHA-256 of the check's name, the fingerprint and the input,
 * the whole input each check reads (`verdict-store.ts` says why that skips
 * no check). A problem is never stored.
 */

import { type TransactionRunner, textArray } from "@caelo-cms/query-api";
import {
  useVerdictStore,
  VERDICT_CHECKS_FINGERPRINT,
  type VerdictCheck,
  type VerdictStore,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

const KEY_BYTES = 32;

/** The key of `check`'s verdict on `input`. */
export function verdictKey(check: VerdictCheck, input: string): Buffer {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${check}\u0000${VERDICT_CHECKS_FINGERPRINT}\u0000`);
  hasher.update(input);
  return hasher.digest() as Buffer;
}

/** What a build leaves to store after it ({@link storeVerdicts}). */
export interface VerdictWrites {
  /** Keys the checks found clean in this build that were not stored, base64. */
  readonly added: readonly string[];
  /** Stored keys this build of every page did not use, base64 (empty unless pruning). */
  readonly unused: readonly string[];
  /** The build rendered every page: the keys of other fingerprints go too. */
  readonly everyPage: boolean;
  readonly stats: { readonly loaded: number; readonly hits: number };
}

/** The store of one build run. */
export class BuildVerdicts implements VerdictStore {
  /** The stored keys, sorted, back to back. */
  readonly #keys: Buffer;
  readonly #count: number;
  /** Which stored keys this run used (one bit each). */
  readonly #used: Uint8Array;
  #hits = 0;
  /** Keys worked out clean in this run, base64. */
  readonly #added = new Set<string>();
  /** The last key worked out (a miss is asked, then stored with the same input). */
  #lastInput: string | null = null;
  #lastCheck: VerdictCheck | null = null;
  #lastKey: Buffer | null = null;

  private constructor(keys: Buffer) {
    this.#keys = keys;
    this.#count = keys.length / KEY_BYTES;
    this.#used = new Uint8Array(Math.ceil(this.#count / 8));
  }

  /** The clean verdicts the checks of this fingerprint found, installed for this process. */
  static async open(tx: TransactionRunner): Promise<BuildVerdicts> {
    const rows = (await tx.execute(sql`
      SELECT string_agg(input_hash, ''::bytea ORDER BY input_hash) AS keys
      FROM check_verdicts
      WHERE checks = ${VERDICT_CHECKS_FINGERPRINT}
    `)) as unknown as { keys: Uint8Array | null }[];
    const raw = rows[0]?.keys ?? null;
    const keys = raw === null ? Buffer.alloc(0) : Buffer.from(raw);
    if (keys.length % KEY_BYTES !== 0) {
      throw new Error(
        `check_verdicts holds a key that is not ${KEY_BYTES} bytes long; empty it with the check_verdicts.rebuild op and Stage again`,
      );
    }
    const store = new BuildVerdicts(keys);
    useVerdictStore(store);
    return store;
  }

  knownClean(check: VerdictCheck, input: string): boolean {
    const at = this.#find(this.#key(check, input));
    if (at === -1) return false;
    const byte = at >> 3;
    const bit = 1 << (at & 7);
    if (((this.#used[byte] as number) & bit) === 0) {
      this.#used[byte] = (this.#used[byte] as number) | bit;
      this.#hits += 1;
    }
    return true;
  }

  clean(check: VerdictCheck, input: string): void {
    const key = this.#key(check, input);
    if (this.#find(key) === -1) this.#added.add(key.toString("base64"));
  }

  /**
   * Uninstall the store and say what to write after the build: the keys
   * worked out, and on a build of every page (`everyPage`) the stored keys
   * it did not use once they are at least half of what it read.
   */
  finish(everyPage: boolean): VerdictWrites {
    useVerdictStore(null);
    const unusedCount = this.#count - this.#hits;
    const prune = everyPage && unusedCount > 0 && unusedCount >= this.#hits + this.#added.size;
    const unused: string[] = [];
    if (prune) {
      for (let at = 0; at < this.#count; at += 1) {
        if (((this.#used[at >> 3] as number) & (1 << (at & 7))) !== 0) continue;
        unused.push(this.#keys.subarray(at * KEY_BYTES, (at + 1) * KEY_BYTES).toString("base64"));
      }
    }
    return {
      added: [...this.#added],
      unused,
      everyPage,
      stats: { loaded: this.#count, hits: this.#hits },
    };
  }

  /** The key of a check's input; the last one is kept (a miss is asked, then stored). */
  #key(check: VerdictCheck, input: string): Buffer {
    if (this.#lastKey !== null && this.#lastCheck === check && this.#lastInput === input) {
      return this.#lastKey;
    }
    const key = verdictKey(check, input);
    this.#lastInput = input;
    this.#lastCheck = check;
    this.#lastKey = key;
    return key;
  }

  /** The index of `key` among the stored keys, or -1 (binary search). */
  #find(key: Buffer): number {
    let lo = 0;
    let hi = this.#count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = this.#keys.compare(key, 0, KEY_BYTES, mid * KEY_BYTES, (mid + 1) * KEY_BYTES);
      if (c === 0) return mid;
      // `compare` orders the stored slice against `key`: positive when the slice sorts after it.
      if (c > 0) hi = mid - 1;
      else lo = mid + 1;
    }
    return -1;
  }
}

/** Base64 keys sorted by their bytes (the order Postgres sorts `bytea` in). */
function sortedKeys(keys: readonly string[]): string[] {
  return keys
    .map((k) => Buffer.from(k, "base64"))
    .sort(Buffer.compare)
    .map((b) => b.toString("base64"));
}

const INSERT_CHUNK = 20_000;
const DELETE_CHUNK = 10_000;
/** At most this many deletion chunks a build makes; the rest wait for the next one. */
const DELETE_CHUNKS_PER_BUILD = 50;

/** Run `fn` in a short transaction of its own. */
export type VerdictTransaction = <T>(fn: (tx: TransactionRunner) => Promise<T>) => Promise<T>;

/**
 * Write what a build left (`writes`), after the build, each chunk in a
 * short transaction of its own (`inTx`): the new keys in key order with
 * `ON CONFLICT DO NOTHING`; then, on a build of every page, its unused keys
 * and the keys of other fingerprints, at most {@link DELETE_CHUNK} rows per
 * statement and {@link DELETE_CHUNKS_PER_BUILD} statements per build, each
 * skipping a row another transaction holds (`SKIP LOCKED`). The deletions
 * are optional (a stale key is only space, an unused one only a later
 * check), so they never wait on a concurrent build or a rebuild; the
 * inserts take their locks in key order, so two writers never deadlock. A
 * committed chunk stays, so a large deletion after a new fingerprint makes
 * progress across builds instead of repeating.
 */
export async function storeVerdicts(
  inTx: VerdictTransaction,
  writes: VerdictWrites,
): Promise<void> {
  const added = sortedKeys(writes.added);
  for (let i = 0; i < added.length; i += INSERT_CHUNK) {
    const chunk = added.slice(i, i + INSERT_CHUNK);
    await inTx((tx) =>
      tx.execute(sql`
        INSERT INTO check_verdicts (checks, input_hash)
        SELECT ${VERDICT_CHECKS_FINGERPRINT}, decode(t.k, 'base64')
        FROM unnest(${textArray(chunk)}) WITH ORDINALITY AS t(k, n)
        ORDER BY t.n
        ON CONFLICT DO NOTHING
      `),
    );
  }
  if (!writes.everyPage) return;
  let chunks = 0;
  const unused = sortedKeys(writes.unused);
  for (let i = 0; i < unused.length && chunks < DELETE_CHUNKS_PER_BUILD; i += DELETE_CHUNK) {
    chunks += 1;
    const chunk = unused.slice(i, i + DELETE_CHUNK);
    await inTx((tx) =>
      tx.execute(sql`
        WITH doomed AS (
          SELECT c.ctid AS row FROM check_verdicts c
          WHERE c.checks = ${VERDICT_CHECKS_FINGERPRINT}
            AND c.input_hash IN (SELECT decode(k, 'base64') FROM unnest(${textArray(chunk)}) AS k)
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM check_verdicts WHERE ctid IN (SELECT row FROM doomed)
      `),
    );
  }
  // Keys of another fingerprint: checks that no longer run.
  while (chunks < DELETE_CHUNKS_PER_BUILD) {
    chunks += 1;
    const rows = (await inTx((tx) =>
      tx.execute(sql`
        WITH doomed AS (
          SELECT c.ctid AS row FROM check_verdicts c
          WHERE c.checks < ${VERDICT_CHECKS_FINGERPRINT} OR c.checks > ${VERDICT_CHECKS_FINGERPRINT}
          LIMIT ${DELETE_CHUNK}
          FOR UPDATE SKIP LOCKED
        ),
        gone AS (DELETE FROM check_verdicts WHERE ctid IN (SELECT row FROM doomed) RETURNING 1)
        SELECT count(*)::int AS n FROM gone
      `),
    )) as unknown as { n: number }[];
    if ((rows[0]?.n ?? 0) < DELETE_CHUNK) break;
  }
}

/** What storing a build's verdicts came to. */
export type VerdictsStored =
  | { readonly stored: true }
  | { readonly stored: false; readonly error: string };

/**
 * {@link storeVerdicts} after a build that committed: a failure (a statement
 * or lock timeout, a lost connection) is returned, never thrown. The build
 * stands; the next build checks what this one could not store.
 */
export async function storeVerdictsAfterBuild(
  inTx: VerdictTransaction,
  writes: VerdictWrites,
): Promise<VerdictsStored> {
  try {
    await storeVerdicts(inTx, writes);
    return { stored: true };
  } catch (e) {
    return { stored: false, error: e instanceof Error ? e.message : String(e) };
  }
}
