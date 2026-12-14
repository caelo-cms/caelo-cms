// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 D2 — the build's store of clean check verdicts (shared
 * `verdict-store.ts`, table `check_verdicts`, migration 1140): decision 4 of
 * the epic's second round, the safety checks run once per distinct value and
 * template, remembered by fingerprint.
 *
 * Before the pages compose, the build reads every input the checks of
 * {@link VERDICT_CHECKS_FINGERPRINT} found clean: the table's rows of that
 * fingerprint, each a sorted run of SHA-256 keys (32 bytes each: about
 * 32 MB for a million), and installs the store for its run. A check asks it
 * before it parses: a key it holds is clean without a parse. A key the check
 * works out clean is kept for later.
 *
 * Why runs and not a row per key: the build only ever reads the memo whole,
 * so a row per key bought nothing and cost a B-tree insert each, about six
 * buffers per key (a first Stage of 3,620 pages stored 18,335 keys: 112,000
 * buffers, a quarter of the Stage). One row per write holds the same keys in
 * a few hundred buffers. Duplicates across runs are harmless (a set read);
 * a compaction merges them.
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
 * no check). A problem is never stored. A run is searched by exact match
 * only, so a run that were not sorted could only miss a key, never answer
 * one it does not hold.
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
/** Keys one stored run holds at most (8 MiB); a larger write is several runs. */
const RUN_KEYS_MAX = 262_144;
/** Stored runs a build reads before it merges them into one (its lookups search each run). */
const RUNS_MAX = 16;

/** The key of `check`'s verdict on `input`. */
export function verdictKey(check: VerdictCheck, input: string): Buffer {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${check}\u0000${VERDICT_CHECKS_FINGERPRINT}\u0000`);
  hasher.update(input);
  return hasher.digest() as Buffer;
}

/** What a build leaves to store after it ({@link storeVerdicts}). */
export interface VerdictWrites {
  /** Sorted runs of keys to store, one row each. */
  readonly runs: readonly Buffer[];
  /** Stored rows (ids) the runs replace: a compaction's, deleted where no one holds them. */
  readonly replaces: readonly string[];
  /** The build rendered every page: the rows of other fingerprints go too. */
  readonly everyPage: boolean;
  readonly stats: {
    /** Keys read (duplicates across runs counted). */
    readonly loaded: number;
    readonly hits: number;
    /** Keys the checks found clean in this build that were not stored. */
    readonly added: number;
  };
}

/** One stored run as the build reads it. */
interface StoredRun {
  readonly id: string;
  /** The run's keys, sorted, back to back. */
  readonly keys: Buffer;
  readonly count: number;
  /** Which keys this build used (one bit each). */
  readonly used: Uint8Array;
}

/** The store of one build run. */
export class BuildVerdicts implements VerdictStore {
  readonly #runs: readonly StoredRun[];
  #hits = 0;
  /** Keys worked out clean in this run and not stored, by base64. */
  readonly #added = new Map<string, Buffer>();
  /** The last key worked out (a miss is asked, then stored with the same input). */
  #lastInput: string | null = null;
  #lastCheck: VerdictCheck | null = null;
  #lastKey: Buffer | null = null;

  private constructor(runs: readonly StoredRun[]) {
    this.#runs = runs;
  }

  /** The clean verdicts the checks of this fingerprint found, installed for this process. */
  static async open(tx: TransactionRunner): Promise<BuildVerdicts> {
    return BuildVerdicts.over(await readVerdictRuns(tx));
  }

  /**
   * Epic #1872 (the Stage pipeline) — the store over runs already read,
   * installed for this process: a shard gets them from its bundle, the
   * coordinator from {@link readVerdictRuns}.
   */
  static over(
    stored: readonly VerdictRun[],
    opts: { readonly install?: boolean } = {},
  ): BuildVerdicts {
    const runs = stored.map((row) => {
      const keys = Buffer.from(row.keys);
      if (keys.length % KEY_BYTES !== 0) {
        throw new Error(
          `check_verdicts row ${row.id} holds a key that is not ${KEY_BYTES} bytes long; empty the table with the check_verdicts.rebuild op and Stage again`,
        );
      }
      const count = keys.length / KEY_BYTES;
      return { id: row.id, keys, count, used: new Uint8Array(Math.ceil(count / 8)) };
    });
    const store = new BuildVerdicts(runs);
    if (opts.install !== false) useVerdictStore(store);
    return store;
  }

  /**
   * Epic #1872 — what this process's checks did with the store: the keys
   * they found clean that it did not hold (sorted, back to back) and which
   * of its keys they asked for (one bit per key, run after run). A shard
   * reports it; the coordinator takes every shard's with {@link absorb}.
   */
  usage(): { readonly added: Buffer; readonly used: Buffer } {
    return {
      added: Buffer.concat([...this.#added.values()].sort(Buffer.compare)),
      used: Buffer.concat(this.#runs.map((run) => Buffer.from(run.used))),
    };
  }

  /** Take a {@link usage} another process reported over the same runs. */
  absorb(usage: { readonly added: Uint8Array; readonly used: Uint8Array }): void {
    const added = Buffer.from(usage.added);
    if (added.length % KEY_BYTES !== 0) {
      throw new Error(`a verdict report holds a key that is not ${KEY_BYTES} bytes long`);
    }
    const bytes = this.#runs.reduce((n, run) => n + run.used.length, 0);
    if (usage.used.length !== bytes) {
      throw new Error(
        `a verdict report marks ${usage.used.length} bytes of keys, the store it was made over holds ${bytes}`,
      );
    }
    for (let at = 0; at < added.length; at += KEY_BYTES) {
      const key = added.subarray(at, at + KEY_BYTES);
      if (this.#runs.some((run) => find(run.keys, run.count, key) !== -1)) continue;
      this.#added.set(key.toString("base64"), Buffer.from(key));
    }
    let offset = 0;
    for (const run of this.#runs) {
      for (let i = 0; i < run.used.length; i += 1) {
        const before = run.used[i] as number;
        const now = before | (usage.used[offset + i] as number);
        if (now === before) continue;
        this.#hits += bitCount(now & ~before);
        run.used[i] = now;
      }
      offset += run.used.length;
    }
  }

  knownClean(check: VerdictCheck, input: string): boolean {
    const key = this.#key(check, input);
    for (const run of this.#runs) {
      const at = find(run.keys, run.count, key);
      if (at === -1) continue;
      const byte = at >> 3;
      const bit = 1 << (at & 7);
      if (((run.used[byte] as number) & bit) === 0) {
        run.used[byte] = (run.used[byte] as number) | bit;
        this.#hits += 1;
      }
      return true;
    }
    return false;
  }

  clean(check: VerdictCheck, input: string): void {
    const key = this.#key(check, input);
    if (this.#runs.some((run) => find(run.keys, run.count, key) !== -1)) return;
    this.#added.set(key.toString("base64"), key);
  }

  /**
   * Uninstall the store and say what to write after the build: the keys
   * worked out, as a run of their own. A build of every page (`everyPage`)
   * whose stored keys it did not use are at least half of what it read
   * rewrites the stored runs as one, without them; a build that read
   * {@link RUNS_MAX} runs or more merges them all into one.
   */
  finish(everyPage: boolean): VerdictWrites {
    useVerdictStore(null);
    const loaded = this.#runs.reduce((n, run) => n + run.count, 0);
    const unusedCount = loaded - this.#hits;
    const prune = everyPage && unusedCount > 0 && unusedCount >= this.#hits + this.#added.size;
    const compact = prune || this.#runs.length >= RUNS_MAX;
    const added = [...this.#added.values()].sort(Buffer.compare);
    const sources = compact
      ? [...this.#runs.map((run) => (prune ? usedKeys(run) : run.keys)), Buffer.concat(added)]
      : [Buffer.concat(added)];
    return {
      runs: splitRun(mergeRuns(sources)),
      replaces: compact ? this.#runs.map((run) => run.id) : [],
      everyPage,
      stats: { loaded, hits: this.#hits, added: added.length },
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
}

/** One stored run of clean-verdict keys: its row id and its keys, sorted, back to back. */
export interface VerdictRun {
  readonly id: string;
  readonly keys: Uint8Array;
}

/** The stored runs of the current checks' fingerprint, oldest first. */
export async function readVerdictRuns(tx: TransactionRunner): Promise<VerdictRun[]> {
  return (await tx.execute(sql`
    SELECT id::text AS id, keys FROM check_verdicts
    WHERE checks = ${VERDICT_CHECKS_FINGERPRINT}
    ORDER BY id
  `)) as unknown as VerdictRun[];
}

/** How many bits of a byte are set. */
function bitCount(byte: number): number {
  let n = 0;
  for (let b = byte; b !== 0; b &= b - 1) n += 1;
  return n;
}

/** The index of `key` in a sorted run of `count` keys, or -1 (binary search, exact match only). */
function find(keys: Buffer, count: number, key: Buffer): number {
  let lo = 0;
  let hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = keys.compare(key, 0, KEY_BYTES, mid * KEY_BYTES, (mid + 1) * KEY_BYTES);
    if (c === 0) return mid;
    // `compare` orders the stored slice against `key`: positive when the slice sorts after it.
    if (c > 0) hi = mid - 1;
    else lo = mid + 1;
  }
  return -1;
}

/** The keys of `run` this build used, in order. */
function usedKeys(run: StoredRun): Buffer {
  const out: Buffer[] = [];
  for (let at = 0; at < run.count; at += 1) {
    if (((run.used[at >> 3] as number) & (1 << (at & 7))) === 0) continue;
    out.push(run.keys.subarray(at * KEY_BYTES, (at + 1) * KEY_BYTES));
  }
  return Buffer.concat(out);
}

/** Two sorted runs as one, each key once. */
function mergeTwo(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length + b.length);
  let i = 0;
  let j = 0;
  let n = 0;
  const put = (from: Buffer, at: number): void => {
    if (n > 0 && out.compare(from, at, at + KEY_BYTES, n - KEY_BYTES, n) === 0) return;
    from.copy(out, n, at, at + KEY_BYTES);
    n += KEY_BYTES;
  };
  while (i < a.length && j < b.length) {
    const c = a.compare(b, j, j + KEY_BYTES, i, i + KEY_BYTES);
    if (c <= 0) {
      put(a, i);
      i += KEY_BYTES;
      if (c === 0) j += KEY_BYTES;
    } else {
      put(b, j);
      j += KEY_BYTES;
    }
  }
  for (; i < a.length; i += KEY_BYTES) put(a, i);
  for (; j < b.length; j += KEY_BYTES) put(b, j);
  return out.subarray(0, n);
}

/** Sorted runs as one sorted run, each key once (merged pairwise). */
export function mergeRuns(runs: readonly Buffer[]): Buffer {
  let level = runs.filter((r) => r.length > 0);
  if (level.length === 0) return Buffer.alloc(0);
  if (level.length === 1) return mergeTwo(level[0] as Buffer, Buffer.alloc(0));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let k = 0; k < level.length; k += 2) {
      const b = level[k + 1];
      next.push(b === undefined ? (level[k] as Buffer) : mergeTwo(level[k] as Buffer, b));
    }
    level = next;
  }
  return level[0] as Buffer;
}

/** A sorted run as rows of at most {@link RUN_KEYS_MAX} keys; none when it is empty. */
function splitRun(run: Buffer): Buffer[] {
  const out: Buffer[] = [];
  const size = RUN_KEYS_MAX * KEY_BYTES;
  for (let at = 0; at < run.length; at += size) out.push(run.subarray(at, at + size));
  return out;
}

/** Rows of another fingerprint one statement deletes (each up to 8 MiB). */
const DELETE_ROWS = 8;
/** At most this many deletion statements a build makes; the rest wait for the next one. */
const DELETE_STATEMENTS_PER_BUILD = 50;

/** Run `fn` in a short transaction of its own. */
export type VerdictTransaction = <T>(fn: (tx: TransactionRunner) => Promise<T>) => Promise<T>;

/**
 * Write what a build left (`writes`), after the build, in one short
 * transaction of its own (`inTx`): the new runs; the rows they replace,
 * skipping a row another transaction holds (`SKIP LOCKED`: a concurrent
 * build's compaction of the same rows; a skipped row is only a duplicate);
 * and on a build of every page the rows of other fingerprints, at most
 * {@link DELETE_ROWS} a statement and {@link DELETE_STATEMENTS_PER_BUILD}
 * statements a build, skipping what another holds. An insert takes no lock
 * another writer waits on, and every deletion skips instead of waiting, so
 * two writers never wait on each other or deadlock. What a build could not
 * delete waits for the next one.
 */
export async function storeVerdicts(
  inTx: VerdictTransaction,
  writes: VerdictWrites,
): Promise<void> {
  if (writes.runs.length === 0 && writes.replaces.length === 0 && !writes.everyPage) return;
  await inTx(async (tx) => {
    for (const run of writes.runs) {
      await tx.execute(sql`
        INSERT INTO check_verdicts (checks, keys)
        VALUES (${VERDICT_CHECKS_FINGERPRINT}, decode(${run.toString("base64")}, 'base64'))
      `);
    }
    if (writes.replaces.length > 0) {
      await tx.execute(sql`
        WITH doomed AS (
          SELECT c.id FROM check_verdicts c
          WHERE c.id = ANY(${textArray([...writes.replaces])}::bigint[])
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM check_verdicts WHERE id IN (SELECT id FROM doomed)
      `);
    }
    if (!writes.everyPage) return;
    // Rows of another fingerprint: checks that no longer run.
    for (let statements = 0; statements < DELETE_STATEMENTS_PER_BUILD; statements += 1) {
      const rows = (await tx.execute(sql`
        WITH doomed AS (
          SELECT c.id FROM check_verdicts c
          WHERE c.checks < ${VERDICT_CHECKS_FINGERPRINT} OR c.checks > ${VERDICT_CHECKS_FINGERPRINT}
          LIMIT ${DELETE_ROWS}
          FOR UPDATE SKIP LOCKED
        ),
        gone AS (DELETE FROM check_verdicts WHERE id IN (SELECT id FROM doomed) RETURNING 1)
        SELECT count(*)::int AS n FROM gone
      `)) as unknown as { n: number }[];
      if ((rows[0]?.n ?? 0) < DELETE_ROWS) break;
    }
  });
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
