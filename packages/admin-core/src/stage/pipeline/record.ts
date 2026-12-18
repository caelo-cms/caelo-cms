// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the pipeline's record: what an
 * incremental Stage must look up, and nothing else
 * (`docs/dev/stage-pipeline.md`, "The record"; migration 1240).
 *
 * Per page one narrow row (its digests, the pack that holds its index, the
 * group of shared read keys it names), kept in the store by segment
 * (record-segments.ts); in Postgres its read keys outside that group, the
 * groups, and findings only for the pages that have one. Everything else
 * about a page lives in its pack index.
 *
 * **Generations.** A Postgres row is valid from `gen_from` until `gen_to`
 * (NULL: still valid). The record is the rows valid at the target's
 * committed generation, and the segment objects its state row names. A
 * Stage writes generation `gen + 1`: a page whose keys it rewrites gets new
 * key rows and its old ones are closed; a segment with a row it changed is
 * written under the Stage's run. {@link commitRecord} is one update of the
 * state row. A run that fails leaves rows and objects no reader sees, and
 * {@link openGeneration} removes the rows (by the run's chunk log) before
 * the next run writes. What a commit supersedes is collected afterwards
 * ({@link collectSuperseded}), by the same log.
 *
 * Every function here runs inside one transaction its caller opens; no
 * statement covers more than a chunk of pages.
 */

import { type TransactionRunner, textArray, uuidArray } from "@caelo-cms/query-api";
import type { PageSetPredicate, ReadKey } from "@caelo-cms/shared";
import {
  type Finding,
  type KeyGroup,
  type KeyState,
  planKeyRows,
  type RecordedPage,
  type RecordReader,
} from "@caelo-cms/static-generator";
import { sql } from "drizzle-orm";
import { pagesByGroup, type RecordRow, type RecordRows } from "./record-segments.js";

/** Rows one statement writes or reads at most. */
const ROWS_PER_STATEMENT = 5000;

/** What the committed Stage took over the whole site. */
export interface RecordFacts {
  /** The facts by read key (plan.ts `PlanBase.keyFacts`). */
  readonly keyFacts: Readonly<Record<string, string>>;
  /** The hash of each sitemap part it shipped, by file. */
  readonly siteFiles: Readonly<Record<string, string>>;
  /**
   * Per segment of the pages (store.ts `segmentOf`), the run whose object
   * holds what is kept of them: `faces`, the pages' set faces. A segment
   * no Stage wrote holds no page. Absent in a record of version 2, which
   * kept every page's faces in one object.
   */
  readonly segments?: {
    /** Absent after `stage_pipeline.rebuild`, which keeps only `record`. */
    readonly faces?: Readonly<Record<string, string>>;
    /**
     * Per segment, the run whose object holds its built pages' entries;
     * absent in a record of version 2, which kept them in one object.
     */
    readonly entries?: Readonly<Record<string, string>>;
    /** The run whose object holds the summary of every segment. */
    readonly summary?: string;
    /**
     * Per segment, the run whose object holds the record's rows of its
     * pages (record-segments.ts); absent in a record of an earlier version,
     * whose rows were in Postgres.
     */
    readonly record?: Readonly<Record<string, string>>;
  };
  /**
   * How many built pages name each key group: what a key of the group
   * reaches, for an estimate that reads no rows (`deploy.stage_route`).
   */
  readonly groupPages?: Readonly<Record<string, number>>;
}

/** The record's state for one target. */
export interface RecordState {
  /** The committed generation; 0: no Stage committed yet. */
  readonly gen: number;
  /** The Stage that committed it. */
  readonly runId: string | null;
  readonly siteKey: string | null;
  readonly siteKeyParts: Readonly<Record<string, string>>;
  readonly facts: RecordFacts;
  /** The code of the content read the kept content objects were written by; null: none kept. */
  readonly contentCode: string | null;
  /** Keys and prefixes of the store a committed Stage left to delete ({@link commitRecord}). */
  readonly purge: readonly string[];
}

/** One page's row of the record, as a plan reads every one of them. */
export interface RecordedRow extends RecordedPage {
  /** The digest of its files, of their paths, and of its stored read keys. */
  readonly filesDigest: string | null;
  readonly pathsDigest: string | null;
  readonly keysDigest: string | null;
  readonly keyGroup: string | null;
  readonly outputHash: string | null;
  /** The run and chunk whose kept pack index holds its entries; null chunk: not built. */
  readonly runId: string;
  readonly chunk: number | null;
  /** The run and chunk whose content object holds its own rows as last read; null: none kept. */
  readonly contentRun: string | null;
  readonly contentChunk: number | null;
}

/** One page a chunk's statement group writes. */
export interface IngestPage {
  readonly pageId: string;
  readonly faceDigest: string;
  readonly linkDigest: string;
  readonly built: boolean;
  readonly clock: boolean;
  readonly pageSets: readonly PageSetPredicate[] | null;
  readonly outputHash: string | null;
  readonly filesDigest: string | null;
  readonly pathsDigest: string | null;
  /** The read keys the record stores for it ({@link storedKeys}); null: not built. */
  readonly keys: readonly string[] | null;
  readonly keysDigest: string | null;
  readonly findings: readonly Finding[];
  /** The content object that holds its own rows as last read; null: none (not built). */
  readonly content: { readonly runId: string; readonly chunk: number } | null;
}

function jsonb(value: unknown): ReturnType<typeof sql> {
  return sql`(${JSON.stringify(value)}::text)::jsonb`;
}

const INSTANCE_KEY = "instance:";

/**
 * The read keys the record stores for a page: all a pack names for it
 * (`reads.keys`: its render's keys without the content instances it holds
 * by structure, `reads.held`) but its own `page:` key, whose only reader is
 * the page itself. The reader adds both back ({@link recordReader}): the
 * page for its own key, and the pages that hold a changed instance by
 * structure through the site's own data ({@link structuralReaders}).
 */
export function storedKeys(pageId: string, keys: readonly string[]): string[] {
  const own = `page:${pageId}`;
  return [...new Set(keys)].filter((k) => k !== own).sort();
}

/** How far up the reader follows "listed in the values of" (the renderer stops at 8). */
const MAX_PARENT_LEVELS = 16;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The pages that hold any of `instanceIds` by structure now: the pages an
 * instance is placed on, and the pages a parent that lists it in its values
 * is placed on, at any depth.
 *
 * At least the pages whose record left the key out for that reason: a page
 * that held the instance when it was built and holds it no longer lost a
 * placement or had a parent's values changed, and either is a changed key
 * that reaches the page by itself. `content_instance_refs` names every id
 * in an instance's values (migration 0458, maintained in the writer's
 * transaction), so a parent found there may not render the instance: such
 * a page is built once more than it had to be, never once less.
 */
async function structuralReaders(
  tx: TransactionRunner,
  instanceIds: readonly string[],
): Promise<Set<string>> {
  const seen = new Set(instanceIds.filter((id) => UUID.test(id)));
  let frontier = [...seen];
  for (let level = 0; level < MAX_PARENT_LEVELS && frontier.length > 0; level += 1) {
    const next: string[] = [];
    for (let at = 0; at < frontier.length; at += ROWS_PER_STATEMENT) {
      const rows = (await tx.execute(sql`
        SELECT DISTINCT r.content_instance_id::text AS parent
        FROM content_instance_refs r
        WHERE r.ref_kind = 'id'
          AND r.ref = ANY(${textArray(frontier.slice(at, at + ROWS_PER_STATEMENT))})
      `)) as unknown as { parent: string }[];
      for (const r of rows) {
        if (seen.has(r.parent)) continue;
        seen.add(r.parent);
        next.push(r.parent);
      }
    }
    frontier = next;
  }
  const pages = new Set<string>();
  const ids = [...seen];
  for (let at = 0; at < ids.length; at += ROWS_PER_STATEMENT) {
    const rows = (await tx.execute(sql`
      SELECT DISTINCT pm.page_id::text AS page_id
      FROM page_modules pm
      WHERE pm.content_instance_id = ANY(${uuidArray(ids.slice(at, at + ROWS_PER_STATEMENT))})
    `)) as unknown as { page_id: string }[];
    for (const r of rows) pages.add(r.page_id);
  }
  return pages;
}

/**
 * Whether a Stage of the pipeline has committed a record for the target: a
 * Stage that plans from it checks the pages it builds (their meta
 * descriptions) itself, by reach.
 */
export async function hasPipelineRecord(tx: TransactionRunner, targetId: string): Promise<boolean> {
  const rows = (await tx.execute(sql`
    SELECT 1 AS one FROM stage_pipeline_state
    WHERE target_id = ${targetId}::uuid AND gen > 0 AND run_id IS NOT NULL
  `)) as unknown as unknown[];
  return rows.length > 0;
}

/** The record's state; a target without a row has none yet (generation 0). */
export async function loadState(tx: TransactionRunner, targetId: string): Promise<RecordState> {
  const rows = (await tx.execute(sql`
    SELECT gen::text AS gen, run_id::text AS run_id, site_key, site_key_parts, facts,
           content_code, purge
    FROM stage_pipeline_state WHERE target_id = ${targetId}::uuid
  `)) as unknown as {
    gen: string;
    run_id: string | null;
    site_key: string | null;
    site_key_parts: Record<string, string>;
    facts: Partial<RecordFacts>;
    content_code: string | null;
    purge: string[];
  }[];
  const row = rows[0];
  return {
    gen: row ? Number(row.gen) : 0,
    runId: row?.run_id ?? null,
    siteKey: row?.site_key ?? null,
    siteKeyParts: row?.site_key_parts ?? {},
    facts: {
      keyFacts: row?.facts.keyFacts ?? {},
      siteFiles: row?.facts.siteFiles ?? {},
      ...(row?.facts.segments ? { segments: row.facts.segments } : {}),
      ...(row?.facts.groupPages ? { groupPages: row.facts.groupPages } : {}),
    },
    contentCode: row?.content_code ?? null,
    purge: row?.purge ?? [],
  };
}

/** The chunks of a run's log, a few at a time. */
async function logChunks(
  tx: TransactionRunner,
  runId: string,
): Promise<{ chunk: number; pageIds: string[] }[]> {
  return (
    (await tx.execute(sql`
      SELECT chunk, page_ids::text[] AS page_ids FROM stage_pipeline_run_chunks
      WHERE run_id = ${runId}::uuid ORDER BY chunk LIMIT 50
    `)) as unknown as { chunk: number; page_ids: string[] }[]
  ).map((r) => ({ chunk: r.chunk, pageIds: r.page_ids }));
}

/** The record's rows in Postgres that are kept by generation. */
const ROW_TABLES = ["stage_pipeline_keys", "stage_pipeline_findings"];

/**
 * Remove what run `runId` wrote beyond generation `gen` (it did not
 * commit): its new rows go, the rows it closed are open again.
 *
 * @returns whether the log holds more chunks (call again in a new transaction).
 */
export async function discardRun(
  tx: TransactionRunner,
  targetId: string,
  runId: string,
  gen: number,
): Promise<boolean> {
  const chunks = await logChunks(tx, runId);
  for (const { chunk, pageIds } of chunks) {
    for (const table of ROW_TABLES) {
      await tx.execute(sql`
        DELETE FROM ${sql.raw(table)}
        WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(pageIds)})
          AND gen_from > ${gen}
      `);
      await tx.execute(sql`
        UPDATE ${sql.raw(table)} SET gen_to = NULL
        WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(pageIds)})
          AND gen_to > ${gen}
      `);
    }
    await tx.execute(sql`
      DELETE FROM stage_pipeline_run_chunks WHERE run_id = ${runId}::uuid AND chunk = ${chunk}
    `);
  }
  return chunks.length === 50;
}

/**
 * Collect the rows the committed run `runId` superseded (closed at or
 * below generation `gen`), by its chunk log.
 *
 * @returns whether the log holds more chunks (call again in a new transaction).
 */
export async function collectSuperseded(
  tx: TransactionRunner,
  targetId: string,
  runId: string,
  gen: number,
): Promise<boolean> {
  const chunks = await logChunks(tx, runId);
  for (const { chunk, pageIds } of chunks) {
    for (const table of ROW_TABLES) {
      await tx.execute(sql`
        DELETE FROM ${sql.raw(table)}
        WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(pageIds)})
          AND gen_to <= ${gen}
      `);
    }
    await tx.execute(sql`
      DELETE FROM stage_pipeline_run_chunks WHERE run_id = ${runId}::uuid AND chunk = ${chunk}
    `);
  }
  return chunks.length === 50;
}

/**
 * Remove the key groups `hashes` of the target, which no row of the record
 * being committed names (the Stage that commits it says which), in the
 * commit's transaction: each group's keys with it. A group a later Stage
 * needs again it stores anew.
 */
export async function collectGroups(
  tx: TransactionRunner,
  targetId: string,
  hashes: readonly string[],
): Promise<void> {
  for (let at = 0; at < hashes.length; at += ROWS_PER_STATEMENT) {
    const slice = textArray(hashes.slice(at, at + ROWS_PER_STATEMENT));
    await tx.execute(sql`
      DELETE FROM stage_pipeline_group_keys
      WHERE target_id = ${targetId}::uuid AND hash = ANY(${slice})
    `);
    await tx.execute(sql`
      DELETE FROM stage_pipeline_key_groups
      WHERE target_id = ${targetId}::uuid AND hash = ANY(${slice})
    `);
  }
}

/**
 * Begin generation `gen + 1` for run `runId`: the state row is locked for
 * the transaction and names the run. A run that began before and did not
 * commit (this one included, when it builds a second time) is named in
 * `leftover`: the caller discards what it wrote ({@link discardRun}) before
 * it writes; `uncollected` names the committed run whose superseded rows
 * were not all collected.
 */
export async function openGeneration(
  tx: TransactionRunner,
  targetId: string,
  runId: string,
): Promise<{ state: RecordState; leftover: string | null; uncollected: string | null }> {
  await tx.execute(sql`
    INSERT INTO stage_pipeline_state (target_id) VALUES (${targetId}::uuid)
    ON CONFLICT (target_id) DO NOTHING
  `);
  const [before] = (await tx.execute(sql`
    SELECT building_run_id::text AS building, run_id::text AS run_id
    FROM stage_pipeline_state WHERE target_id = ${targetId}::uuid FOR UPDATE
  `)) as unknown as { building: string | null; run_id: string | null }[];
  await tx.execute(sql`
    UPDATE stage_pipeline_state SET building_run_id = ${runId}::uuid, updated_at = clock_timestamp()
    WHERE target_id = ${targetId}::uuid
  `);
  const state = await loadState(tx, targetId);
  const committed = before?.run_id ?? null;
  const pending =
    committed === null
      ? []
      : ((await tx.execute(sql`
          SELECT 1 AS one FROM stage_pipeline_run_chunks WHERE run_id = ${committed}::uuid LIMIT 1
        `)) as unknown as unknown[]);
  return {
    state,
    // The same run opening again (the Stage builds every page after its
    // sample check failed) left rows of its first attempt, like any other.
    leftover: before?.building ?? null,
    uncollected: pending.length > 0 ? committed : null,
  };
}

/**
 * The record's committed state for a reader outside the Stage (the quality
 * audit): the run whose Stage is the record, or null when there is none.
 */
export async function readCommittedRun(
  tx: TransactionRunner,
  targetId: string,
): Promise<{ readonly runId: string; readonly gen: number } | null> {
  const state = await loadState(tx, targetId);
  return state.runId === null || state.gen === 0 ? null : { runId: state.runId, gen: state.gen };
}

/**
 * The record's segments as its committed Stage left them, for a reader
 * outside the Stage (the quality audit), or null when there is no
 * committed record or it keeps no rows by segment (record-segments.ts
 * reads them; a Stage that is building writes other objects beside them,
 * which nothing names yet).
 */
export async function readCommittedSegments(
  tx: TransactionRunner,
  targetId: string,
): Promise<{
  readonly runId: string;
  readonly gen: number;
  readonly segments: Readonly<Record<string, string>>;
} | null> {
  const state = await loadState(tx, targetId);
  const segments = state.facts.segments?.record;
  if (state.runId === null || state.gen === 0 || segments === undefined) return null;
  return { runId: state.runId, gen: state.gen, segments };
}

/** The target's key groups (a handful: the sets of keys many pages share). */
export async function loadKeyGroups(
  tx: TransactionRunner,
  targetId: string,
): Promise<Map<string, KeyGroup>> {
  const rows = (await tx.execute(sql`
    SELECT hash, keys FROM stage_pipeline_key_groups WHERE target_id = ${targetId}::uuid
  `)) as unknown as { hash: string; keys: string[] }[];
  return new Map(rows.map((r) => [r.hash, { hash: r.hash, keys: r.keys }]));
}

/** The pages with a finding that still stands. */
export async function pagesWithFindings(
  tx: TransactionRunner,
  targetId: string,
): Promise<Set<string>> {
  const rows = (await tx.execute(sql`
    SELECT DISTINCT f.page_id::text AS page_id FROM stage_pipeline_findings f
    WHERE f.target_id = ${targetId}::uuid AND f.gen_to IS NULL
  `)) as unknown as { page_id: string }[];
  return new Set(rows.map((r) => r.page_id));
}

/**
 * The pages with key or finding rows that stand: what Postgres names of
 * the record when its page rows cannot be read.
 */
export async function pagesWithRows(tx: TransactionRunner, targetId: string): Promise<string[]> {
  const rows = (await tx.execute(sql`
    SELECT f.page_id::text AS page_id FROM stage_pipeline_findings f
    WHERE f.target_id = ${targetId}::uuid AND f.gen_to IS NULL
    UNION
    SELECT k.page_id::text AS page_id FROM stage_pipeline_keys k
    WHERE k.target_id = ${targetId}::uuid AND k.gen_to IS NULL
  `)) as unknown as { page_id: string }[];
  return rows.map((r) => r.page_id);
}

/**
 * The planner's reads of the record (plan.ts `RecordReader`), at plan time:
 * no run is writing, so the record is the rows that are not closed and the
 * segments the state names.
 *
 * @param built the built pages of the record: a page's own `page:` key and
 *   the keys of the instances it holds by structure are not stored
 *   ({@link storedKeys}); their readers are found without a row.
 * @param setFaces the set faces the committed Stage kept (its faces object).
 * @param rows the record's page rows (record-segments.ts): which pages name
 *   a group, showed the clock or read page sets is answered from them.
 */
export function recordReader(
  tx: TransactionRunner,
  targetId: string,
  built: ReadonlySet<string>,
  setFaces: RecordReader["setFaces"],
  rows: RecordRows,
): RecordReader {
  let groups: Map<string, string[]> | null = null;
  return {
    setFaces,
    async readersOf(keys: readonly ReadKey[]) {
      const out = new Set<string>();
      const instances: string[] = [];
      for (const key of keys) {
        if (key.startsWith(INSTANCE_KEY)) instances.push(key.slice(INSTANCE_KEY.length));
        if (!key.startsWith("page:")) continue;
        const id = key.slice("page:".length);
        if (built.has(id)) out.add(id);
      }
      // The pages that hold a changed instance by structure store no key for it.
      for (const id of await structuralReaders(tx, instances)) if (built.has(id)) out.add(id);
      groups ??= pagesByGroup(rows);
      for (let at = 0; at < keys.length; at += ROWS_PER_STATEMENT) {
        const slice = keys.slice(at, at + ROWS_PER_STATEMENT);
        // The own rows are asked by key alone, behind a fence, and the
        // target and the generation are checked on the few rows that come
        // back (1197 says why the lookup is written this way); the groups
        // that hold a key are few, and their pages are the rows'.
        const own = (await tx.execute(sql`
          SELECT o.page_id::text AS page_id FROM (
            SELECT k.target_id, k.page_id, k.gen_to FROM stage_pipeline_keys k
            WHERE k.key = ANY(${textArray(slice)}) OFFSET 0
          ) o
          WHERE o.target_id = ${targetId}::uuid AND o.gen_to IS NULL
        `)) as unknown as { page_id: string }[];
        for (const r of own) if (built.has(r.page_id)) out.add(r.page_id);
        const named = (await tx.execute(sql`
          SELECT DISTINCT g.hash FROM stage_pipeline_group_keys g
          WHERE g.target_id = ${targetId}::uuid AND g.key = ANY(${textArray(slice)})
        `)) as unknown as { hash: string }[];
        for (const { hash } of named) {
          for (const id of groups.get(hash) ?? []) if (built.has(id)) out.add(id);
        }
      }
      return out;
    },
    async clockPages() {
      const out = new Set<string>();
      for (const [id, row] of rows) if (row.clock && built.has(id)) out.add(id);
      return out;
    },
    async pageSetReaders() {
      const out = new Map<string, readonly PageSetPredicate[]>();
      for (const [id, row] of rows) {
        if (row.pageSets !== null && built.has(id)) out.set(id, row.pageSets);
      }
      return out;
    },
  };
}

/** What a run holds of the record while it writes: the rows as it found them, and the groups. */
export interface RecordSession {
  readonly targetId: string;
  readonly runId: string;
  /** The generation this run writes. */
  readonly gen: number;
  /** The record's rows at plan time. */
  readonly recorded: RecordRows;
  /** The target's groups, with the ones this run stored. */
  readonly groups: Map<string, KeyGroup>;
  /** The pages with a finding that stood at plan time. */
  readonly withFindings: ReadonlySet<string>;
  /** The pages the whole run writes (a group pays off across its chunks). */
  readonly writePages: number;
}

/**
 * Whether a page was rendered to the files the record held: such pages are
 * counted on the run (`deploy_runs.build_plan.same`).
 */
function sameFiles(before: RecordRow | undefined, page: IngestPage): boolean {
  return page.built && before?.built === true && before.filesDigest === page.filesDigest;
}

/**
 * The statement group of one chunk: the read keys that changed, its
 * findings, and its line of the run's log, in the caller's transaction.
 * The chunk's page rows are answered, not written: the caller keeps them
 * for the record's segments once its transaction has committed.
 *
 * @param chunk the chunk's number; below zero for rows written outside a
 *   rendered chunk (pages that are not built).
 * @returns how many of its pages are the same files as recorded, and the
 *   pages' rows of the generation the run writes.
 */
export async function ingestChunk(
  tx: TransactionRunner,
  session: RecordSession,
  chunk: number,
  pages: readonly IngestPage[],
): Promise<{ readonly same: number; readonly rows: readonly (readonly [string, RecordRow])[] }> {
  if (pages.length === 0) return { same: 0, rows: [] };
  const { targetId, runId, gen, recorded } = session;
  const ids = pages.map((p) => p.pageId);
  await tx.execute(sql`
    INSERT INTO stage_pipeline_run_chunks (run_id, chunk, target_id, page_ids)
    VALUES (${runId}::uuid, ${chunk}, ${targetId}::uuid, ${uuidArray(ids)})
  `);

  // The read keys: only the pages whose stored keys moved.
  const now = new Map<string, readonly string[] | null>();
  for (const p of pages) {
    const before = recorded.get(p.pageId);
    if (before !== undefined && before.keysDigest === p.keysDigest && p.built) continue;
    if (before === undefined && !p.built) continue;
    now.set(p.pageId, p.built && p.keys !== null && p.keys.length > 0 ? p.keys : null);
  }
  const reread = [...now.keys()].filter((id) => recorded.get(id)?.built === true);
  const ownBefore = new Map<string, string[]>();
  if (reread.length > 0) {
    for (const r of (await tx.execute(sql`
      SELECT k.page_id::text AS page_id, k.key FROM stage_pipeline_keys k
      WHERE k.target_id = ${targetId}::uuid AND k.page_id = ANY(${uuidArray(reread)})
        AND k.gen_to IS NULL
    `)) as unknown as { page_id: string; key: string }[]) {
      const list = ownBefore.get(r.page_id) ?? [];
      list.push(r.key);
      ownBefore.set(r.page_id, list);
    }
  }
  const states = new Map<string, KeyState>();
  for (const id of reread) {
    states.set(id, { own: ownBefore.get(id) ?? [], group: recorded.get(id)?.keyGroup ?? null });
  }
  const plan =
    now.size === 0
      ? null
      : planKeyRows(now, states, session.groups, Math.max(session.writePages, now.size));
  const groupOf = (p: IngestPage): string | null =>
    plan?.groupOf.has(p.pageId)
      ? (plan.groupOf.get(p.pageId) ?? null)
      : p.built
        ? (recorded.get(p.pageId)?.keyGroup ?? null)
        : null;

  // The page rows of the generation the run writes.
  const rows = pages.map(
    (p) =>
      [
        p.pageId,
        {
          faceDigest: p.faceDigest,
          linkDigest: p.linkDigest,
          built: p.built,
          clock: p.clock,
          pageSets: p.pageSets,
          outputHash: p.outputHash,
          filesDigest: p.filesDigest,
          pathsDigest: p.pathsDigest,
          keysDigest: p.keysDigest,
          keyGroup: groupOf(p),
          runId,
          chunk: p.built ? chunk : null,
          contentRun: p.content?.runId ?? null,
          contentChunk: p.content?.chunk ?? null,
        },
      ] as const,
  );

  if (plan !== null) {
    for (const g of plan.newGroups) {
      await tx.execute(sql`
        INSERT INTO stage_pipeline_key_groups (target_id, hash, keys)
        VALUES (${targetId}::uuid, ${g.hash}, ${textArray(g.keys)})
        ON CONFLICT (target_id, hash) DO NOTHING
      `);
      for (let at = 0; at < g.keys.length; at += ROWS_PER_STATEMENT) {
        await tx.execute(sql`
          INSERT INTO stage_pipeline_group_keys (target_id, key, hash)
          SELECT ${targetId}::uuid, k, ${g.hash}
          FROM unnest(${textArray(g.keys.slice(at, at + ROWS_PER_STATEMENT))}) AS k
          ON CONFLICT (target_id, key, hash) DO NOTHING
        `);
      }
      session.groups.set(g.hash, g);
    }
    const inKeyOrder = (rows: readonly { pageId: string; key: string }[]) =>
      [...rows].sort((a, b) =>
        a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : a.key < b.key ? -1 : 1,
      );
    const drops = inKeyOrder(plan.ownDrops);
    for (let at = 0; at < drops.length; at += ROWS_PER_STATEMENT) {
      const slice = drops.slice(at, at + ROWS_PER_STATEMENT);
      await tx.execute(sql`
        UPDATE stage_pipeline_keys k SET gen_to = ${gen}
        FROM unnest(${uuidArray(slice.map((r) => r.pageId))}, ${textArray(slice.map((r) => r.key))})
          AS x(page_id, key)
        WHERE k.target_id = ${targetId}::uuid AND k.page_id = x.page_id AND k.key = x.key
          AND k.gen_to IS NULL
      `);
    }
    const adds = inKeyOrder(plan.ownAdds);
    for (let at = 0; at < adds.length; at += ROWS_PER_STATEMENT) {
      const slice = adds.slice(at, at + ROWS_PER_STATEMENT);
      await tx.execute(sql`
        INSERT INTO stage_pipeline_keys (target_id, page_id, key, gen_from)
        SELECT ${targetId}::uuid, x.page_id, x.key, ${gen}
        FROM unnest(${uuidArray(slice.map((r) => r.pageId))}, ${textArray(slice.map((r) => r.key))})
          AS x(page_id, key)
      `);
    }
  }

  // The findings: what stood for these pages is closed, what stands now is in.
  const hadFindings = ids.filter((id) => session.withFindings.has(id));
  if (hadFindings.length > 0) {
    await tx.execute(sql`
      UPDATE stage_pipeline_findings SET gen_to = ${gen}
      WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(hadFindings)})
        AND gen_to IS NULL
    `);
  }
  const findings = pages.flatMap((p) => p.findings.map((f, n) => ({ ...f, n })));
  for (let at = 0; at < findings.length; at += 500) {
    await tx.execute(sql`
      INSERT INTO stage_pipeline_findings
        (target_id, page_id, gen_from, n, consumer, code, severity, target_kind, target_ref,
         message, detail)
      SELECT ${targetId}::uuid, x.page_id, ${gen}, x.n, x.consumer, x.code, x.severity,
             x.target_kind, x.target_ref, x.message, x.detail
      FROM jsonb_to_recordset(${jsonb(
        findings.slice(at, at + 500).map((f) => ({
          page_id: f.pageId,
          n: f.n,
          consumer: f.consumer,
          code: f.code,
          severity: f.severity,
          target_kind: f.target?.kind ?? null,
          target_ref: f.target?.id ?? null,
          message: f.message,
          detail: f.detail ?? null,
        })),
      )}) AS x(page_id uuid, n integer, consumer text, code text, severity text,
               target_kind text, target_ref text, message text, detail jsonb)
    `);
  }

  let same = 0;
  for (const p of pages) if (sameFiles(recorded.get(p.pageId), p)) same += 1;
  return { same, rows };
}

/**
 * Close the key and finding rows of pages that left the site (deleted
 * since the record): no new row follows them, and the caller leaves their
 * page rows out of the record's segments.
 */
export async function closeGonePages(
  tx: TransactionRunner,
  session: RecordSession,
  chunk: number,
  pageIds: readonly string[],
): Promise<void> {
  if (pageIds.length === 0) return;
  const { targetId, runId, gen } = session;
  await tx.execute(sql`
    INSERT INTO stage_pipeline_run_chunks (run_id, chunk, target_id, page_ids)
    VALUES (${runId}::uuid, ${chunk}, ${targetId}::uuid, ${uuidArray(pageIds)})
  `);
  for (const table of ROW_TABLES) {
    await tx.execute(sql`
      UPDATE ${sql.raw(table)} SET gen_to = ${gen}
      WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(pageIds)})
        AND gen_to IS NULL
    `);
  }
}

/**
 * Commit generation `gen` as the record of `targetId`, built by `runId`:
 * one update of the state row. Refused when another run began meanwhile.
 */
export async function commitRecord(
  tx: TransactionRunner,
  args: {
    readonly targetId: string;
    readonly runId: string;
    readonly gen: number;
    readonly siteKey: { readonly key: string; readonly parts: Readonly<Record<string, string>> };
    readonly facts: RecordFacts;
    /** The code of the content read this Stage kept content by. */
    readonly contentCode: string;
    /**
     * Keys and prefixes of the store no row names once this generation is
     * the record. They join the target's purge list in the commit, so their
     * deletion survives a process that ends right after it ({@link purged}).
     */
    readonly purge: readonly string[];
  },
): Promise<void> {
  const rows = (await tx.execute(sql`
    UPDATE stage_pipeline_state
    SET gen = ${args.gen}, run_id = ${args.runId}::uuid, site_key = ${args.siteKey.key},
        site_key_parts = ${jsonb(args.siteKey.parts)}, facts = ${jsonb(args.facts)},
        content_code = ${args.contentCode},
        purge = purge || ${textArray(args.purge)},
        building_run_id = NULL, updated_at = clock_timestamp()
    WHERE target_id = ${args.targetId}::uuid AND building_run_id = ${args.runId}::uuid
      AND gen = ${args.gen - 1}
    RETURNING 1 AS one
  `)) as unknown as unknown[];
  if (rows.length !== 1) {
    throw new Error(
      `the Stage pipeline's record of target ${args.targetId} moved while build ${args.runId} wrote generation ${args.gen}: another Stage began meanwhile. Stage again.`,
    );
  }
}

/**
 * Take `keys` off the target's purge list: the store no longer holds them.
 * Keys another commit added meanwhile stay.
 */
export async function purged(
  tx: TransactionRunner,
  targetId: string,
  keys: readonly string[],
): Promise<void> {
  if (keys.length === 0) return;
  await tx.execute(sql`
    UPDATE stage_pipeline_state s
    SET purge = ARRAY(
      SELECT p FROM unnest(s.purge) AS p WHERE p <> ALL(${textArray(keys)})
    )
    WHERE s.target_id = ${targetId}::uuid
  `);
}

/**
 * The built pages whose own rows changed, by every key the Stage's change
 * consumer holds now (whatever its number): a page's own `page:` key, and
 * the content instances it holds by structure ({@link structuralReaders}).
 * A page that is not among them reads from Postgres what its kept content
 * object holds.
 */
export async function pagesWithOwnChanges(
  tx: TransactionRunner,
  targetId: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  const instances: string[] = [];
  // The target's changed keys are few (what changed since its last Stage),
  // and a Stage's plan reads them all as well.
  const rows = (await tx.execute(sql`
    SELECT c.key FROM stage_changed_keys c
    WHERE c.target_id = ${targetId}::uuid
      AND (c.key LIKE 'instance:%' OR c.key LIKE 'page:%')
  `)) as unknown as { key: string }[];
  for (const { key } of rows) {
    if (key.startsWith(INSTANCE_KEY)) instances.push(key.slice(INSTANCE_KEY.length));
    else out.add(key.slice("page:".length));
  }
  for (const id of await structuralReaders(tx, instances)) out.add(id);
  return out;
}

/**
 * Empty the record of `targetId`: the next Stage builds every page (the
 * rebuild op). The kept objects the record named by segment go on its
 * purge list, as a commit's superseded ones do: no row names them now.
 * Its page rows stay named (`facts.segments.record`): the next Stage reads
 * them to collect the objects they name (the packs and content objects of
 * earlier runs) and writes every segment anew, which puts these on the
 * purge list in its commit.
 */
export async function dropRecord(tx: TransactionRunner, targetId: string): Promise<void> {
  await tx.execute(sql`
    UPDATE stage_pipeline_state
    SET purge = purge || ARRAY(
          SELECT k FROM (
            SELECT 'faces/' || s.run || '/' || s.segment || '.json' AS k
            FROM jsonb_each_text(coalesce(facts->'segments'->'faces', '{}'::jsonb)) AS s(segment, run)
            UNION ALL
            SELECT 'entries/' || s.run || '/' || s.segment || '.jsonl'
            FROM jsonb_each_text(coalesce(facts->'segments'->'entries', '{}'::jsonb)) AS s(segment, run)
            UNION ALL
            SELECT 'entries/' || (facts->'segments'->>'summary') || '/summary.json'
            WHERE facts->'segments'->>'summary' IS NOT NULL

          ) AS named
          ORDER BY 1
        ),
        site_key = NULL, site_key_parts = '{}'::jsonb,
        facts = CASE WHEN facts->'segments'->'record' IS NULL THEN '{}'::jsonb
                     ELSE jsonb_build_object('segments',
                            jsonb_build_object('record', facts->'segments'->'record')) END,
        updated_at = clock_timestamp()
    WHERE target_id = ${targetId}::uuid
  `);
}
