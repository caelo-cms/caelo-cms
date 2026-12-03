// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D2 — the build's store of clean check verdicts (shared
 * `verdict-store.ts`, table `check_verdicts`, migration 1140).
 *
 * Before the pages compose, the build loads every input the checks of
 * {@link VERDICT_CHECKS_VERSION} found clean, as one sorted run of SHA-256
 * keys (32 bytes each: about 32 MB for a million, read as one value), and
 * installs the store for its run. A check asks it before it parses: a key it
 * holds is clean without a parse. A key the check works out clean is kept
 * and stored after the pages (one statement). A build of every page then
 * knows which stored keys the site still uses: when the unused ones are at
 * least half of the table, it keeps only the used ones, so the table stays
 * within twice what the site needs. Keys of an older version are dropped
 * when the next build loads.
 *
 * The key is SHA-256 of the check's name, the version and the input, the
 * whole input each check reads (`verdict-store.ts` says why that skips no
 * check). A problem is never stored.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import { textArray } from "@caelo-cms/query-api";
import {
  useVerdictStore,
  VERDICT_CHECKS_VERSION,
  type VerdictCheck,
  type VerdictStore,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

const KEY_BYTES = 32;

/** The key of `check`'s verdict on `input`. */
export function verdictKey(check: VerdictCheck, input: string): Buffer {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${check}\u0000${VERDICT_CHECKS_VERSION}\u0000`);
  hasher.update(input);
  return hasher.digest() as Buffer;
}

/** How the build used the stored verdicts (its timings line). */
export interface VerdictStats {
  readonly loaded: number;
  readonly hits: number;
  readonly added: number;
  readonly pruned: boolean;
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

  /**
   * The clean verdicts the checks of this version found, installed for this
   * process; the keys of older versions go in the same statement (no
   * check of this version can use them).
   */
  static async open(tx: TransactionRunner): Promise<BuildVerdicts> {
    const rows = (await tx.execute(sql`
      WITH older AS (
        DELETE FROM check_verdicts WHERE version < ${VERDICT_CHECKS_VERSION} RETURNING 1
      )
      SELECT string_agg(input_hash, ''::bytea ORDER BY input_hash) AS keys,
             (SELECT count(*) FROM older)::int AS older
      FROM check_verdicts
      WHERE version = ${VERDICT_CHECKS_VERSION}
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
    const key = this.#key(check, input);
    const at = this.#find(key);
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
   * Store the keys this run worked out; on a build of every page (`full`),
   * keep only the used ones when the unused are at least half the table.
   * Uninstalls the store.
   */
  async finish(tx: TransactionRunner, full: boolean): Promise<VerdictStats> {
    useVerdictStore(null);
    const unused = this.#count - this.#hits;
    const prune = full && unused > 0 && unused >= this.#hits + this.#added.size;
    if (prune) {
      await tx.execute(sql`DELETE FROM check_verdicts WHERE version = ${VERDICT_CHECKS_VERSION}`);
      const used: string[] = [];
      for (let at = 0; at < this.#count; at += 1) {
        if (((this.#used[at >> 3] as number) & (1 << (at & 7))) === 0) continue;
        used.push(this.#keys.subarray(at * KEY_BYTES, (at + 1) * KEY_BYTES).toString("base64"));
      }
      await insertKeys(tx, used);
    }
    await insertKeys(tx, [...this.#added]);
    return { loaded: this.#count, hits: this.#hits, added: this.#added.size, pruned: prune };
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

/** Insert `keys` (base64) for this version, in chunks; a key stored meanwhile is skipped. */
async function insertKeys(tx: TransactionRunner, keys: readonly string[]): Promise<void> {
  const CHUNK = 20_000;
  for (let i = 0; i < keys.length; i += CHUNK) {
    await tx.execute(sql`
      INSERT INTO check_verdicts (version, input_hash)
      SELECT ${VERDICT_CHECKS_VERSION}, decode(k, 'base64')
      FROM unnest(${textArray(keys.slice(i, i + CHUNK))}) AS k
      ON CONFLICT DO NOTHING
    `);
  }
}
