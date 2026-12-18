// SPDX-License-Identifier: MPL-2.0

/**
 * #2001 — the readers of a changed key, stored so that a site with a large
 * chrome writes a few rows per page, not one per key.
 *
 * Every page keeps its read keys as an array (`stage_page_deps.deps`, the
 * build record; `stage_reference_pages.keys`, the reference check). The
 * readers of a changed key cannot be found from the arrays: `&&` is not
 * leakproof, so under the row security every table forces Postgres
 * evaluates it row by row (#1964). They are found through rows instead,
 * an equality join a btree serves. #1964 stored one row per key and page;
 * a page that shows a mega menu, a footer and an article reads about 270
 * keys, and some 230 of them are the same on every page, so a first Stage
 * of 50,000 pages wrote 13.6 million rows per table in one statement and
 * hit the statement timeout (#2001).
 *
 * Here a page's keys are an exact union of two parts:
 *
 * - its **group**: a set of keys stored once for every page that names it
 *   (`*_key_groups` holds the set, `*_group_keys` one row per key), named
 *   by the page's row (`key_group`);
 * - its **own keys**: the rest, one row per key (`*_own_keys`).
 *
 * The readers of a key are the pages with an own row of it, and the pages
 * whose group holds it: two equality joins (`readersOf`). A group is only
 * ever a subset of the keys of each page that names it, and the own keys
 * are the page's keys outside its group, so the readers are exactly the
 * pages whose array holds the key, however the groups were chosen. How
 * they are chosen ({@link planKeyRows}) decides only how many rows are
 * written: the keys most pages of a write share form a group (the chrome,
 * also of one language or one section), and a page keeps its group while
 * it still fits, so a Stage that changes no key writes no row.
 *
 * Every write follows the arrays in the same transaction, a chunk of pages
 * at a time, and writes only what changed: a page whose keys stayed writes
 * nothing; a key the whole site gains (a menu entry) is one new group, not
 * a row per page. No statement reads or writes the whole site.
 */

import { createHash } from "node:crypto";
import {
  executeWithCustomPlan,
  type TransactionRunner,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import { type SQL, sql } from "drizzle-orm";

/** The two records whose keys are stored this way, with their tables. */
const SOURCES = {
  deps: {
    arrays: "stage_page_deps",
    column: "deps",
    own: "stage_page_dep_own_keys",
    groups: "stage_page_dep_key_groups",
    groupKeys: "stage_page_dep_group_keys",
  },
  references: {
    arrays: "stage_reference_pages",
    column: "keys",
    own: "stage_reference_own_keys",
    groups: "stage_reference_key_groups",
    groupKeys: "stage_reference_group_keys",
  },
} as const;

/** A record whose read keys are stored as groups and own rows. */
export type KeySource = keyof typeof SOURCES;

/** One own row: the page reads the key outside its group. */
export interface KeyRow {
  readonly pageId: string;
  readonly key: string;
}

/** A set of keys stored once, by the hash of its keys. */
export interface KeyGroup {
  readonly hash: string;
  /** Distinct and sorted. */
  readonly keys: readonly string[];
}

/** A page's rows before a write: its own keys and the group it names. */
export interface KeyState {
  readonly own: readonly string[];
  readonly group: string | null;
}

/** What a write of pages' arrays changes in the rows. */
export interface KeyRowsPlan {
  /** For each page the write sets an array of (or drops it): the group it names now. */
  readonly groupOf: ReadonlyMap<string, string | null>;
  /** Groups to store: chosen by at least one page, not held by the target yet. */
  readonly newGroups: readonly KeyGroup[];
  readonly ownAdds: readonly KeyRow[];
  readonly ownDrops: readonly KeyRow[];
  /** Groups a page named before the write and names no more (they go when no page names them). */
  readonly left: readonly string[];
}

/** Rows per statement: each array parameter stays small. */
const KEY_ROWS_CHUNK = 5000;

/** Pages per statement of a rebuild (`rebuildKeyRows`). */
const REBUILD_PAGES = 500;

/**
 * Pages whose own rows a drop reads per chunk (`dropKeyRowsOf`): about
 * 4,500 rows at a first Stage's 45 a page, so one statement a chunk.
 */
const DROP_PAGES = 100;

/**
 * The shares of a write's pages a key must be read by to be a candidate
 * for a group, coarsest first: the chrome of every page, then of one
 * language or one section, then of a small language. Each yields the
 * group candidates of {@link planKeyRows}; only those that save rows are
 * stored.
 */
const GROUP_SHARES = [0.5, 0.2, 0.05] as const;

/** The hash of a set of keys (distinct, sorted): a group's name. */
export function keyGroupHash(keys: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(keys)).digest("hex");
}

interface PlannedPage {
  readonly id: string;
  readonly keys: ReadonlySet<string>;
  readonly ownBefore: ReadonlySet<string>;
  readonly groupBefore: string | null;
  /** Its keys are the ones the record holds: its row is rewritten only for a new group. */
  readonly same: boolean;
}

/**
 * The rows page `p` writes when it names `g` (null: none): the own rows it
 * gains and loses, and its own row when only its group changes (a page
 * whose keys changed rewrites that row anyway).
 */
function writesWith(p: PlannedPage, g: { hash: string; set: ReadonlySet<string> } | null): number {
  let n = 0;
  let keptOwn = 0;
  for (const k of p.keys) {
    if (g?.set.has(k)) continue;
    if (p.ownBefore.has(k)) keptOwn += 1;
    else n += 1;
  }
  n += p.ownBefore.size - keptOwn;
  return n + (p.same && (g?.hash ?? null) !== p.groupBefore ? 1 : 0);
}

/** Whether the keys a page's rows hold (its own and its group's) are `keys`. */
function sameKeys(
  was: KeyState,
  pool: ReadonlyMap<string, { readonly set: ReadonlySet<string> }>,
  keys: ReadonlySet<string>,
): boolean {
  const held = new Set(was.own);
  for (const k of (was.group === null ? undefined : pool.get(was.group))?.set ?? []) held.add(k);
  if (held.size !== keys.size) return false;
  for (const k of held) if (!keys.has(k)) return false;
  return true;
}

function fits(g: { set: ReadonlySet<string> }, keys: ReadonlySet<string>): boolean {
  for (const k of g.set) if (!keys.has(k)) return false;
  return true;
}

/**
 * Plan the rows of a write (pure). `now` holds each page the write sets
 * the array of (null: the page holds none any more); `before`, the
 * record's state of those pages as the rows hold it (a page absent from it
 * has no own row and names no group: new, or after the rows were wiped);
 * `groups`, the target's groups that may apply (at least every group
 * `before` names).
 *
 * Each page names the group that makes it write the fewest rows, among the
 * target's groups that are a subset of its keys and the candidates this
 * write proposes: for each share of {@link GROUP_SHARES}, the keys of a
 * page that at least that share of the write's pages read, where two or
 * more pages have the same such keys. A candidate is stored only when the
 * own rows it saves outnumber its own rows: the rows this write saves,
 * times the chunks of `writePages` like it (the later chunks of a build find the
 * group stored and name it too). A page keeps its group while no other
 * saves a row.
 *
 * @param writePages the pages of the whole write this one is a chunk of (a
 *   build's, a check's, a rebuild's); this write's own when absent.
 * @throws when `before` names a group `groups` does not hold: the record
 *   and its rows disagree, and a diff against them would be wrong.
 */
export function planKeyRows(
  now: ReadonlyMap<string, readonly string[] | null>,
  before: ReadonlyMap<string, KeyState>,
  groups: ReadonlyMap<string, KeyGroup>,
  writePages: number = now.size,
): KeyRowsPlan {
  const chunks = now.size === 0 ? 1 : Math.max(1, writePages / now.size);
  const pool = new Map<
    string,
    { hash: string; set: ReadonlySet<string>; keys: readonly string[] }
  >();
  for (const g of groups.values())
    pool.set(g.hash, { hash: g.hash, set: new Set(g.keys), keys: g.keys });
  const pages: PlannedPage[] = [];
  const gone: PlannedPage[] = [];
  for (const [id, keys] of now) {
    const was = before.get(id);
    let ownBefore: ReadonlySet<string> = new Set();
    if (was) {
      const g = was.group === null ? null : pool.get(was.group);
      if (was.group !== null && !g) {
        throw new Error(
          `the record of page ${id} names key group ${was.group}, which the target does not hold: its rows disagree with the record. Next step: stage_build.rebuild_read_keys writes them anew from the arrays`,
        );
      }
      ownBefore = new Set(was.own);
    }
    const set = new Set(keys ?? []);
    const p: PlannedPage = {
      id,
      keys: set,
      ownBefore,
      groupBefore: was?.group ?? null,
      same: was !== undefined && sameKeys(was, pool, set),
    };
    (keys === null ? gone : pages).push(p);
  }

  type Choice = { hash: string | null; writes: number };
  const choose = (
    p: PlannedPage,
    among: Iterable<{ hash: string; set: ReadonlySet<string> }>,
  ): Choice => {
    let best: Choice = { hash: null, writes: writesWith(p, null) };
    let bestSize = 0;
    for (const g of among) {
      if (!fits(g, p.keys)) continue;
      const w = writesWith(p, g);
      // Fewer writes; then the group the page names already; then the larger.
      const better =
        w < best.writes ||
        (w === best.writes &&
          best.hash !== p.groupBefore &&
          (g.hash === p.groupBefore || g.set.size > bestSize));
      if (better) {
        best = { hash: g.hash, writes: w };
        bestSize = g.set.size;
      }
    }
    return best;
  };
  const choice = new Map(pages.map((p) => [p.id, choose(p, pool.values())]));

  // The candidates: per share, the pages' keys read by at least that share
  // of the write, where two pages or more have the same. Pages are told
  // apart by an order-free digest of those keys (a sum and an xor of each
  // key's number), not by the keys themselves: a write of 500 pages would
  // otherwise build three strings of every page's keys. Two pages a digest
  // wrongly puts together only propose a candidate that one of them does
  // not hold, and `fits` keeps it from that page.
  const counts = new Map<string, { n: number; id: number }>();
  for (const p of pages)
    for (const k of p.keys) {
      const c = counts.get(k);
      if (c) c.n += 1;
      else counts.set(k, { n: 1, id: Math.imul(counts.size + 1, 0x9e3779b1) >>> 0 });
    }
  const candidates = new Map<
    string,
    { hash: string; set: ReadonlySet<string>; keys: readonly string[] }
  >();
  if (pages.length >= 2) {
    for (const share of GROUP_SHARES) {
      const least = Math.max(2, Math.ceil(share * pages.length));
      const bySignature = new Map<string, { page: PlannedPage; n: number }>();
      for (const p of pages) {
        let sum = 0;
        let xor = 0;
        let size = 0;
        for (const k of p.keys) {
          const c = counts.get(k) as { n: number; id: number };
          if (c.n < least) continue;
          sum = (sum + c.id) >>> 0;
          xor = (xor ^ c.id) >>> 0;
          size += 1;
        }
        if (size === 0) continue;
        const sig = `${size}:${sum}:${xor}`;
        const at = bySignature.get(sig);
        if (at) at.n += 1;
        else bySignature.set(sig, { page: p, n: 1 });
      }
      for (const { page, n } of bySignature.values()) {
        if (n < 2) continue;
        const keys = [...page.keys].filter((k) => (counts.get(k)?.n ?? 0) >= least).sort();
        const hash = keyGroupHash(keys);
        if (!pool.has(hash) && !candidates.has(hash))
          candidates.set(hash, { hash, set: new Set(keys), keys });
      }
    }
  }
  // Store a candidate while one saves more own rows than it costs; the
  // best first, and the pages choose again with it.
  const added = new Set<string>();
  for (;;) {
    let pick: { hash: string; set: ReadonlySet<string>; keys: readonly string[] } | null = null;
    let pickGain = 0;
    for (const c of candidates.values()) {
      let saved = 0;
      let takers = 0;
      for (const p of pages) {
        if (!fits(c, p.keys)) continue;
        const was = choice.get(p.id) as Choice;
        const w = writesWith(p, c);
        if (w < was.writes) {
          saved += was.writes - w;
          takers += 1;
        }
      }
      // Its rows: one per key and the group's own, against what it saves in
      // this write and in the write's other chunks, as far as the share of
      // this write's pages that take it says they are like it (a group a
      // few pages take by chance saves nothing in the next chunk).
      const repeat = 1 + (chunks - 1) * (takers / pages.length);
      const gain = saved * repeat - (c.keys.length + 1);
      if (
        gain > pickGain ||
        (gain === pickGain && gain > 0 && pick !== null && c.hash < pick.hash)
      ) {
        pick = c;
        pickGain = gain;
      }
    }
    if (pick === null) break;
    candidates.delete(pick.hash);
    pool.set(pick.hash, pick);
    added.add(pick.hash);
    for (const p of pages) {
      if (!fits(pick, p.keys)) continue;
      const was = choice.get(p.id) as Choice;
      const w = writesWith(p, pick);
      if (w < was.writes) choice.set(p.id, { hash: pick.hash, writes: w });
    }
  }

  const groupOf = new Map<string, string | null>();
  const ownAdds: KeyRow[] = [];
  const ownDrops: KeyRow[] = [];
  const used = new Set<string>();
  const left = new Set<string>();
  for (const p of pages) {
    const hash = choice.get(p.id)?.hash ?? null;
    groupOf.set(p.id, hash);
    if (hash !== null) used.add(hash);
    const set = hash === null ? null : (pool.get(hash)?.set ?? null);
    for (const k of p.keys)
      if (!set?.has(k) && !p.ownBefore.has(k)) ownAdds.push({ pageId: p.id, key: k });
    for (const k of p.ownBefore)
      if (set?.has(k) || !p.keys.has(k)) ownDrops.push({ pageId: p.id, key: k });
    if (p.groupBefore !== null && p.groupBefore !== hash) left.add(p.groupBefore);
  }
  for (const p of gone) {
    groupOf.set(p.id, null);
    for (const k of p.ownBefore) ownDrops.push({ pageId: p.id, key: k });
    if (p.groupBefore !== null) left.add(p.groupBefore);
  }
  const newGroups = [...added]
    .filter((h) => used.has(h))
    .sort()
    .map((h) => {
      const g = pool.get(h) as { hash: string; keys: readonly string[] };
      return { hash: g.hash, keys: g.keys };
    });
  for (const h of used) left.delete(h);
  return { groupOf, newGroups, ownAdds, ownDrops, left: [...left].sort() };
}

/**
 * The record's state of `pageIds` (their arrays and groups), as a write
 * that replaces them reads it first. A page without an array is left out.
 */
export async function keyStatesOf(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  pageIds: readonly string[],
): Promise<Map<string, KeyState>> {
  const out = new Map<string, KeyState>();
  if (pageIds.length === 0) return out;
  const { arrays, own } = SOURCES[source];
  // The rows themselves, by their primary key's page prefix: a write diffs
  // against what the rows hold, and never reads (or detoasts) the arrays.
  const owned = new Map<string, string[]>();
  for (const r of (await tx.execute(sql`
    SELECT page_id::text AS page_id, key FROM ${sql.raw(own)}
    WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(pageIds)})
  `)) as unknown as { page_id: string; key: string }[]) {
    const list = owned.get(r.page_id) ?? [];
    list.push(r.key);
    owned.set(r.page_id, list);
  }
  const named = new Map<string, string>();
  for (const r of (await tx.execute(sql`
    SELECT page_id::text AS page_id, key_group FROM ${sql.raw(arrays)}
    WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(pageIds)})
      AND key_group IS NOT NULL
  `)) as unknown as { page_id: string; key_group: string }[])
    named.set(r.page_id, r.key_group);
  for (const id of new Set([...owned.keys(), ...named.keys()]))
    out.set(id, { own: owned.get(id) ?? [], group: named.get(id) ?? null });
  return out;
}

/**
 * The target's groups a write may name: those `hashes` names (the pages'
 * groups before it) and every group that holds one of `probe` (the keys
 * its pages share). Each through its primary key.
 */
async function groupsFor(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  probe: readonly string[],
  hashes: readonly string[],
): Promise<Map<string, KeyGroup>> {
  const out = new Map<string, KeyGroup>();
  if (probe.length === 0 && hashes.length === 0) return out;
  const { groups, groupKeys } = SOURCES[source];
  const rows = (await executeWithCustomPlan(
    tx,
    sql`
      SELECT g.hash, g.keys FROM ${sql.raw(groups)} g
      WHERE g.target_id = ${targetId}::uuid AND g.hash IN (
        SELECT ${sql.raw("k")}.hash FROM ${sql.raw(groupKeys)} k
        WHERE k.target_id = ${targetId}::uuid AND k.key = ANY(${textArray(probe)})
        UNION
        SELECT unnest(${textArray(hashes)})
      )
    `,
  )) as unknown as { hash: string; keys: string[] }[];
  for (const r of rows) out.set(r.hash, { hash: r.hash, keys: r.keys });
  return out;
}

/**
 * The keys a write's groups are looked up by: those at least two of its
 * pages read (the candidates' keys), or every key of a write of one page.
 */
export function probeKeys(now: ReadonlyMap<string, readonly string[] | null>): string[] {
  const counts = new Map<string, number>();
  let pages = 0;
  for (const keys of now.values()) {
    if (keys === null) continue;
    pages += 1;
    for (const k of new Set(keys)) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const least = pages < 2 ? 1 : 2;
  return [...counts]
    .filter(([, n]) => n >= least)
    .map(([k]) => k)
    .sort();
}

/**
 * Read what a write needs and plan its rows ({@link planKeyRows}). Call it
 * before the statement that writes the arrays, which sets each page's
 * `key_group` to {@link KeyRowsPlan.groupOf}; then {@link applyKeyRows}.
 *
 * @param before the record's state of the pages ({@link keyStatesOf});
 *   pass an empty map when the target holds no rows of them (a rebuild
 *   after a wipe).
 * @param writePages the pages of the whole write this is a chunk of
 *   ({@link planKeyRows}).
 */
export async function prepareKeyRows(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  now: ReadonlyMap<string, readonly string[] | null>,
  before: ReadonlyMap<string, KeyState>,
  writePages: number = now.size,
): Promise<KeyRowsPlan> {
  const named = [
    ...new Set([...before.values()].flatMap((s) => (s.group === null ? [] : [s.group]))),
  ];
  const groups = await groupsFor(tx, source, targetId, probeKeys(now), named);
  return planKeyRows(now, before, groups, writePages);
}

/** Sort own rows in their primary key's order (page, then key): a page's rows share its leaf. */
function inKeyOrder(rows: readonly KeyRow[]): KeyRow[] {
  return [...rows].sort((a, b) =>
    a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
}

/** Insert own rows, a chunk at a time, in the index's order. */
async function insertOwn(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  rows: readonly KeyRow[],
): Promise<void> {
  const own = sql.raw(SOURCES[source].own);
  const sorted = inKeyOrder(rows);
  for (let at = 0; at < sorted.length; at += KEY_ROWS_CHUNK) {
    const slice = sorted.slice(at, at + KEY_ROWS_CHUNK);
    // A plain insert: the rows are a diff against what the page's own rows
    // hold (read by its primary key's prefix), so none exists already; a
    // conflict check would double the insert's cost (a speculative insert
    // per row), and a duplicate is a defect that must fail.
    await tx.execute(sql`
      INSERT INTO ${own} (target_id, page_id, key)
      SELECT ${targetId}::uuid, x.page_id, x.key
      FROM unnest(${uuidArray(slice.map((r) => r.pageId))}, ${textArray(slice.map((r) => r.key))})
        AS x(page_id, key)
    `);
  }
}

/** Delete own rows, a chunk at a time. */
async function deleteOwn(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  rows: readonly KeyRow[],
): Promise<void> {
  const own = sql.raw(SOURCES[source].own);
  for (let at = 0; at < rows.length; at += KEY_ROWS_CHUNK) {
    const slice = rows.slice(at, at + KEY_ROWS_CHUNK);
    await executeWithCustomPlan(
      tx,
      sql`
        DELETE FROM ${own} o
        USING unnest(${textArray(slice.map((r) => r.key))}, ${uuidArray(slice.map((r) => r.pageId))})
          AS x(key, page_id)
        WHERE o.target_id = ${targetId}::uuid AND o.key = x.key AND o.page_id = x.page_id
      `,
    );
  }
}

/** Store groups: the set, and one row per key in the index's order. */
async function insertGroups(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  groups: readonly KeyGroup[],
): Promise<void> {
  if (groups.length === 0) return;
  const { groups: table, groupKeys } = SOURCES[source];
  await tx.execute(sql`
    INSERT INTO ${sql.raw(table)} (target_id, hash, keys)
    SELECT ${targetId}::uuid, g.hash, g.keys
    FROM jsonb_to_recordset((${JSON.stringify(groups)}::text)::jsonb) AS g(hash text, keys text[])
    ON CONFLICT DO NOTHING
  `);
  const rows = groups
    .flatMap((g) => g.keys.map((key) => ({ key, hash: g.hash })))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.hash < b.hash ? -1 : 1));
  for (let at = 0; at < rows.length; at += KEY_ROWS_CHUNK) {
    const slice = rows.slice(at, at + KEY_ROWS_CHUNK);
    await executeWithCustomPlan(
      tx,
      sql`
        INSERT INTO ${sql.raw(groupKeys)} (target_id, key, hash)
        SELECT ${targetId}::uuid, x.key, x.hash
        FROM unnest(${textArray(slice.map((r) => r.key))}, ${textArray(slice.map((r) => r.hash))})
          AS x(key, hash)
        ON CONFLICT DO NOTHING
      `,
    );
  }
}

/**
 * Delete the groups of `hashes` that no page names any more, with their
 * rows. Run after the statement that moved the pages' `key_group`.
 */
async function dropUnnamedGroups(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  hashes: readonly string[],
): Promise<void> {
  if (hashes.length === 0) return;
  const { arrays, groups, groupKeys } = SOURCES[source];
  // Whether a page still names it: one probe per group, by its hash as a
  // value (a join's estimate from the column's few distinct values would
  // read every page's row; a group many pages name is found at once).
  const unnamed: string[] = [];
  for (const hash of hashes) {
    const [r] = (await executeWithCustomPlan(
      tx,
      sql`
        SELECT EXISTS (
          SELECT 1 FROM ${sql.raw(arrays)}
          WHERE target_id = ${targetId}::uuid AND key_group = ${hash}
        ) AS named
      `,
    )) as unknown as { named: boolean }[];
    if (r?.named !== true) unnamed.push(hash);
  }
  if (unnamed.length === 0) return;
  // Review of #2002 — their key rows by the primary key, at most
  // KEY_ROWS_CHUNK a statement (a group holds hundreds of keys, and a write
  // can leave many), then the sets themselves (one row each).
  const sets = (await tx.execute(sql`
    SELECT hash, keys FROM ${sql.raw(groups)}
    WHERE target_id = ${targetId}::uuid AND hash = ANY(${textArray(unnamed)})
  `)) as unknown as { hash: string; keys: string[] }[];
  const rows = sets
    .flatMap((g) => g.keys.map((key) => ({ key, hash: g.hash })))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.hash < b.hash ? -1 : 1));
  for (let at = 0; at < rows.length; at += KEY_ROWS_CHUNK) {
    const slice = rows.slice(at, at + KEY_ROWS_CHUNK);
    await executeWithCustomPlan(
      tx,
      sql`
        DELETE FROM ${sql.raw(groupKeys)} k
        USING unnest(${textArray(slice.map((r) => r.key))}, ${textArray(slice.map((r) => r.hash))})
          AS x(key, hash)
        WHERE k.target_id = ${targetId}::uuid AND k.key = x.key AND k.hash = x.hash
      `,
    );
  }
  await tx.execute(sql`
    DELETE FROM ${sql.raw(groups)}
    WHERE target_id = ${targetId}::uuid AND hash = ANY(${textArray(unnamed)})
  `);
}

/**
 * Write a plan's rows, after the statement that wrote the arrays and the
 * pages' `key_group`: its new groups, its own rows lost and gained, and the
 * groups no page names any more.
 */
export async function applyKeyRows(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  plan: KeyRowsPlan,
): Promise<void> {
  await insertGroups(tx, source, targetId, plan.newGroups);
  await deleteOwn(tx, source, targetId, plan.ownDrops);
  await insertOwn(tx, source, targetId, plan.ownAdds);
  await dropUnnamedGroups(tx, source, targetId, plan.left);
}

/**
 * The rows of pages whose arrays a statement deleted (its `RETURNING
 * page_id, key_group`): their own rows, a chunk of pages at a time by their
 * primary key's page prefix and never more than {@link KEY_ROWS_CHUNK} rows
 * a statement (a full build drops every page of the runs it does not keep,
 * a check every page that left its scope), and the groups no page names
 * any more.
 */
export async function dropKeyRowsOf(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  gone: readonly { readonly page_id: string; readonly key_group: string | null }[],
): Promise<void> {
  if (gone.length === 0) return;
  const own = sql.raw(SOURCES[source].own);
  const pages = [...new Set(gone.map((r) => r.page_id))].sort();
  for (let at = 0; at < pages.length; at += DROP_PAGES) {
    const chunk = uuidArray(pages.slice(at, at + DROP_PAGES));
    for (;;) {
      // By the rows' places (equality on `ctid` is leakproof, so row
      // security leaves the TID scan to it): a chunk's rows up to the bound.
      const [d] = (await tx.execute(sql`
        WITH d AS (
          DELETE FROM ${own}
          WHERE target_id = ${targetId}::uuid AND ctid = ANY(ARRAY(
            SELECT ctid FROM ${own}
            WHERE target_id = ${targetId}::uuid AND page_id = ANY(${chunk})
            LIMIT ${KEY_ROWS_CHUNK}
          ))
          RETURNING 1
        )
        SELECT count(*)::int AS n FROM d
      `)) as unknown as { n: number }[];
      if ((d?.n ?? 0) < KEY_ROWS_CHUNK) break;
    }
  }
  await dropUnnamedGroups(tx, source, targetId, [
    ...new Set(gone.flatMap((r) => (r.key_group === null ? [] : [r.key_group]))),
  ]);
}

/**
 * The own rows of `keys`, through the hash index on the key. A fence
 * (`OFFSET 0`) keeps the target's condition outside: with it inside,
 * Postgres 17 costs the page-keyed primary key as if `key = ANY` could skip
 * to each key (a few pages) and reads every own row of the target instead
 * (3,000 buffers for one row at 3,620 pages, where the hash index reads 3).
 */
function ownByKey(own: string, keys: readonly string[]): SQL {
  return sql`
    SELECT target_id, key, page_id FROM ${sql.raw(own)}
    WHERE key = ANY(${textArray(keys)}) OFFSET 0
  `;
}

/**
 * The groups holding any of `keys` (each with the keys of them it holds)
 * and, per group, the pages naming it: a fenced group lookup and, for each
 * group it finds, the pages by the group's hash (a lateral, fenced, so the
 * planner looks the hash up in `*_key_group_idx` per group; a plain join
 * would be estimated from the column's few distinct values and read every
 * page's row, also for a group a handful of pages name). Part of one
 * statement with the own rows (review of #2002): a check reading in two
 * would miss the pages a Stage moved from one group to another between
 * them.
 */
function groupReaders(source: KeySource, targetId: string, keys: readonly string[]): SQL {
  const { arrays, groupKeys } = SOURCES[source];
  return sql`
    SELECT a.page_id, h.keys
    FROM (
      SELECT g.hash, array_agg(g.key) AS keys FROM ${sql.raw(groupKeys)} g
      WHERE g.target_id = ${targetId}::uuid AND g.key = ANY(${textArray(keys)})
      GROUP BY g.hash OFFSET 0
    ) h
    CROSS JOIN LATERAL (
      SELECT p.page_id FROM ${sql.raw(arrays)} p
      WHERE p.target_id = ${targetId}::uuid AND p.key_group = h.hash OFFSET 0
    ) a
  `;
}

/**
 * The pages whose keys hold any of `keys`: their own rows, the groups that
 * hold one, and the pages naming those groups, each once. Equality lookups,
 * leakproof under row security, so their indexes serve them: the read costs
 * the readers, not the site (and a page is listed once, however many of
 * its group's keys changed).
 */
export async function readersOf(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  keys: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (keys.length === 0) return out;
  const { own } = SOURCES[source];
  for (const r of (await tx.execute(sql`
    SELECT DISTINCT r.page_id::text AS page_id FROM (
      SELECT o.page_id FROM (${ownByKey(own, keys)}) o WHERE o.target_id = ${targetId}::uuid
      UNION ALL
      SELECT g.page_id FROM (${groupReaders(source, targetId, keys)}) g
    ) r
  `)) as unknown as { page_id: string }[])
    out.add(r.page_id);
  return out;
}

/**
 * {@link readersOf}, with the key each page reads: for a caller that needs
 * which key reached a page (the instances a stored issue names).
 */
export async function readerPairsOf(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  keys: readonly string[],
): Promise<KeyRow[]> {
  if (keys.length === 0) return [];
  const { own } = SOURCES[source];
  const out = new Map<string, KeyRow>();
  const add = (key: string, pageId: string): void => {
    out.set(`${key}\u0000${pageId}`, { key, pageId });
  };
  // One statement (review of #2002, see groupReaders): an own row's key, or
  // the keys of the group a page names.
  for (const r of (await tx.execute(sql`
    SELECT ARRAY[o.key] AS keys, o.page_id::text AS page_id FROM (${ownByKey(own, keys)}) o
    WHERE o.target_id = ${targetId}::uuid
    UNION ALL
    SELECT g.keys::text[], g.page_id::text FROM (${groupReaders(source, targetId, keys)}) g
  `)) as unknown as { keys: string[]; page_id: string }[])
    for (const key of r.keys) add(key, r.page_id);
  return [...out.values()];
}

/**
 * Whether the target holds any key rows of `source` (an own row or a
 * group): with none, a write of every page writes them once, in page order,
 * after the arrays ({@link rebuildKeyRows}), instead of chunk by chunk.
 */
export async function holdsKeyRows(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
): Promise<boolean> {
  const { own, groups } = SOURCES[source];
  const rows = (await tx.execute(sql`
    SELECT EXISTS (SELECT 1 FROM ${sql.raw(own)} WHERE target_id = ${targetId}::uuid)
        OR EXISTS (SELECT 1 FROM ${sql.raw(groups)} WHERE target_id = ${targetId}::uuid) AS has
  `)) as unknown as { has: boolean }[];
  return rows[0]?.has === true;
}

/**
 * Whether the target holds any keys of `source`: an array, an own row or a
 * group. With none, nothing needs vouching for (no record yet).
 */
export async function holdsKeys(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
): Promise<boolean> {
  const { arrays, own, groups } = SOURCES[source];
  const rows = (await tx.execute(sql`
    SELECT EXISTS (SELECT 1 FROM ${sql.raw(arrays)} WHERE target_id = ${targetId}::uuid)
        OR EXISTS (SELECT 1 FROM ${sql.raw(own)} WHERE target_id = ${targetId}::uuid)
        OR EXISTS (SELECT 1 FROM ${sql.raw(groups)} WHERE target_id = ${targetId}::uuid) AS has
  `)) as unknown as { has: boolean }[];
  return rows[0]?.has === true;
}

/**
 * Delete the target's rows of a table keyed `(target_id, <first>, <second>)`
 * a range of its primary key at a time: each statement walks forward from
 * the last row it deleted, so none reads what an earlier one deleted, and
 * none deletes more than {@link KEY_ROWS_CHUNK} rows.
 *
 * @param order the primary key's columns after `target_id`, each with its type
 */
async function wipeByKey(
  tx: TransactionRunner,
  table: string,
  order: readonly [readonly [string, "uuid" | "text"], readonly [string, "uuid" | "text"]],
  targetId: string,
): Promise<void> {
  const t = sql.raw(table);
  const [[first, firstType], [second, secondType]] = order;
  const cols = sql.raw(`${first}, ${second}`);
  // A row of the primary key's order, as a row comparison its index serves.
  const at = (r: { a: string; b: string }): SQL =>
    sql`(${r.a}::${sql.raw(firstType)}, ${r.b}::${sql.raw(secondType)})`;
  let after: { a: string; b: string } | null = null;
  for (;;) {
    const past = after === null ? sql`` : sql`AND (${cols}) > ${at(after)}`;
    const bound = (await tx.execute(sql`
      SELECT ${sql.raw(first)}::text AS a, ${sql.raw(second)}::text AS b FROM ${t}
      WHERE target_id = ${targetId}::uuid ${past}
      ORDER BY ${cols} OFFSET ${KEY_ROWS_CHUNK - 1} LIMIT 1
    `)) as unknown as { a: string; b: string }[];
    const upTo = bound[0] ?? null;
    await tx.execute(sql`
      DELETE FROM ${t}
      WHERE target_id = ${targetId}::uuid ${past}
        ${upTo === null ? sql`` : sql`AND (${cols}) <= ${at(upTo)}`}
    `);
    if (upTo === null) return;
    after = upTo;
  }
}

/**
 * Delete the target's rows of `source` (own rows, groups), a range at a
 * time. The pages' `key_group` is left as it was: the caller writes every
 * page's anew in the same transaction, each planned as a write of a page
 * with no rows (`before` empty), so none is read in between.
 */
export async function wipeKeyRows(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
): Promise<void> {
  const { own, groups, groupKeys } = SOURCES[source];
  await wipeByKey(
    tx,
    own,
    [
      ["page_id", "uuid"],
      ["key", "text"],
    ],
    targetId,
  );
  await wipeByKey(
    tx,
    groupKeys,
    [
      ["key", "text"],
      ["hash", "text"],
    ],
    targetId,
  );
  // A few rows: one per group.
  await tx.execute(sql`DELETE FROM ${sql.raw(groups)} WHERE target_id = ${targetId}::uuid`);
}

/**
 * Write the target's rows of `source` anew from its arrays: the
 * rebuild-from-source (CLAUDE.md §2), run when a writer since did not keep
 * them (a release before them, after a rollback), and the write of every
 * page's rows after a first build or check wrote the arrays alone. The rows
 * go first, a range at a time; then the arrays are read a chunk of pages at
 * a time, in page order, and each chunk's groups and own rows are planned
 * as a write of new pages and written with the pages' `key_group`. In page
 * order the own rows land in sequence in their page-keyed index.
 */
export async function rebuildKeyRows(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
): Promise<void> {
  const { arrays, column } = SOURCES[source];
  await wipeKeyRows(tx, source, targetId);
  const [count] = (await tx.execute(sql`
    SELECT count(*)::int AS n FROM ${sql.raw(arrays)} WHERE target_id = ${targetId}::uuid
  `)) as unknown as { n: number }[];
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    // Ordered by the column, not the text the select gives it (#1995).
    const rows = (await tx.execute(sql`
      SELECT a.page_id::text AS page_id, a.${sql.raw(column)} AS keys FROM ${sql.raw(arrays)} a
      WHERE a.target_id = ${targetId}::uuid AND a.page_id > ${after}::uuid
      ORDER BY a.page_id LIMIT ${REBUILD_PAGES}
    `)) as unknown as { page_id: string; keys: string[] }[];
    if (rows.length === 0) return;
    const plan = await prepareKeyRows(
      tx,
      source,
      targetId,
      new Map(rows.map((r) => [r.page_id, r.keys])),
      new Map(),
      count?.n ?? rows.length,
    );
    await setKeyGroups(tx, source, targetId, plan.groupOf);
    await applyKeyRows(tx, source, targetId, plan);
    if (rows.length < REBUILD_PAGES) return;
    after = rows[rows.length - 1]?.page_id as string;
  }
}

/** Set the pages' `key_group` (a rebuild's; a write sets it with the arrays). */
async function setKeyGroups(
  tx: TransactionRunner,
  source: KeySource,
  targetId: string,
  groupOf: ReadonlyMap<string, string | null>,
): Promise<void> {
  const rows = [...groupOf].map(([page_id, key_group]) => ({ page_id, key_group }));
  if (rows.length === 0) return;
  await tx.execute(sql`
    UPDATE ${sql.raw(SOURCES[source].arrays)} a SET key_group = x.key_group
    FROM jsonb_to_recordset((${JSON.stringify(rows)}::text)::jsonb) AS x(page_id uuid, key_group text)
    WHERE a.target_id = ${targetId}::uuid AND a.page_id = x.page_id
      AND a.key_group IS DISTINCT FROM x.key_group
  `);
}
