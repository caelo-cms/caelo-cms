// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the pipeline's record in Postgres:
 * what an incremental Stage must look up, and nothing else
 * (`docs/dev/stage-pipeline.md`, "The record"; migration 1210).
 *
 * Per page one narrow row (its digests, the pack that holds its index, the
 * group of shared read keys it names) and its read keys outside that group;
 * findings only for the pages that have one. Everything else about a page
 * lives in its pack index.
 *
 * **Generations.** A row is valid from `gen_from` until `gen_to` (NULL:
 * still valid). The record is the rows valid at the target's committed
 * generation. A Stage writes generation `gen + 1`: a page it renders gets a
 * new row and its old one is closed; a page it keeps is not touched.
 * {@link commitRecord} is one update of the state row. A run that fails
 * leaves rows no reader sees, and {@link openGeneration} removes them (by
 * the run's chunk log) before the next run writes. What a commit supersedes
 * is collected afterwards ({@link collectSuperseded}), by the same log.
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

/** Rows one statement writes or reads at most. */
const ROWS_PER_STATEMENT = 5000;

/** Pages one statement of a whole-record read covers. */
const PAGES_PER_READ = 5000;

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
    readonly faces: Readonly<Record<string, string>>;
    /**
     * Per segment, the run whose object holds its built pages' entries;
     * absent in a record of version 2, which kept them in one object.
     */
    readonly entries?: Readonly<Record<string, string>>;
    /** The run whose object holds the summary of every segment. */
    readonly summary?: string;
  };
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

const ROW_TABLES = ["stage_pipeline_pages", "stage_pipeline_keys", "stage_pipeline_findings"];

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
 * below generation `gen`), by its chunk log, and the groups no page names
 * any more among `groups`.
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
  if (chunks.length === 50) return true;
  // The groups no page row names any more (each lookup by the group index).
  await tx.execute(sql`
    WITH gone AS (
      DELETE FROM stage_pipeline_key_groups g
      WHERE g.target_id = ${targetId}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM stage_pipeline_pages p
          WHERE p.target_id = g.target_id AND p.key_group = g.hash
        )
      RETURNING g.hash
    )
    DELETE FROM stage_pipeline_group_keys k USING gone
    WHERE k.target_id = ${targetId}::uuid AND k.hash = gone.hash
  `);
  return false;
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

/** One built page of the committed record, as a reader outside the Stage sees it. */
export interface CommittedPage {
  readonly pageId: string;
  /** The run and chunk it was last rendered in: where what a consumer kept of it lies. */
  readonly runId: string;
  readonly chunk: number;
  /** The hash of its own file as staged. */
  readonly outputHash: string | null;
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
 * The built pages of the committed record, by page id: at most `limit`
 * after `after` (null: from the start). A Stage that is building writes
 * the next generation beside these rows; a reader here never sees it.
 */
export async function readCommittedPages(
  tx: TransactionRunner,
  targetId: string,
  after: string | null,
  limit: number,
): Promise<CommittedPage[]> {
  const rows = (await tx.execute(sql`
    SELECT p.page_id::text AS page_id, p.run_id::text AS run_id, p.chunk, p.output_hash
    FROM stage_pipeline_state s
    JOIN stage_pipeline_pages p ON p.target_id = s.target_id
    WHERE s.target_id = ${targetId}::uuid
      AND p.page_id > ${after ?? "00000000-0000-0000-0000-000000000000"}::uuid
      AND p.built AND p.chunk IS NOT NULL
      AND p.gen_from <= s.gen AND (p.gen_to IS NULL OR p.gen_to > s.gen)
    ORDER BY p.page_id
    LIMIT ${limit}
  `)) as unknown as {
    page_id: string;
    run_id: string;
    chunk: number;
    output_hash: string | null;
  }[];
  return rows.map((r) => ({
    pageId: r.page_id,
    runId: r.run_id,
    chunk: r.chunk,
    outputHash: r.output_hash,
  }));
}

/** Every page row of the record as a plan reads it, a page of pages per statement. */
export async function loadRecordedPages(
  tx: TransactionRunner,
  targetId: string,
): Promise<Map<string, RecordedRow>> {
  const out = new Map<string, RecordedRow>();
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = (await tx.execute(sql`
      SELECT p.page_id::text AS page_id, p.face_digest, p.link_digest, p.built, p.files_digest,
             p.paths_digest, p.keys_digest, p.key_group, p.output_hash, p.run_id::text AS run_id,
             p.chunk, p.content_run::text AS content_run, p.content_chunk
      FROM stage_pipeline_pages p
      WHERE p.target_id = ${targetId}::uuid AND p.page_id > ${after}::uuid AND p.gen_to IS NULL
      ORDER BY p.page_id
      LIMIT ${PAGES_PER_READ}
    `)) as unknown as {
      page_id: string;
      face_digest: string;
      link_digest: string;
      built: boolean;
      files_digest: string | null;
      paths_digest: string | null;
      keys_digest: string | null;
      key_group: string | null;
      output_hash: string | null;
      run_id: string;
      chunk: number | null;
      content_run: string | null;
      content_chunk: number | null;
    }[];
    for (const r of rows) {
      out.set(r.page_id, {
        faceDigest: r.face_digest,
        linkDigest: r.link_digest,
        built: r.built,
        filesDigest: r.files_digest,
        pathsDigest: r.paths_digest,
        keysDigest: r.keys_digest,
        keyGroup: r.key_group,
        outputHash: r.output_hash,
        runId: r.run_id,
        chunk: r.chunk,
        contentRun: r.content_run,
        contentChunk: r.content_chunk,
      });
    }
    const last = rows[rows.length - 1];
    if (rows.length < PAGES_PER_READ || last === undefined) break;
    after = last.page_id;
  }
  return out;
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
 * The planner's reads of the record (plan.ts `RecordReader`), at plan time:
 * no run is writing, so the record is the rows that are not closed.
 *
 * @param built the built pages of the record: a page's own `page:` key and
 *   the keys of the instances it holds by structure are not stored
 *   ({@link storedKeys}); their readers are found without a row.
 * @param setFaces the set faces the committed Stage kept (its faces object).
 */
export function recordReader(
  tx: TransactionRunner,
  targetId: string,
  built: ReadonlySet<string>,
  setFaces: RecordReader["setFaces"],
): RecordReader {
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
      for (let at = 0; at < keys.length; at += ROWS_PER_STATEMENT) {
        const slice = keys.slice(at, at + ROWS_PER_STATEMENT);
        // The own rows are asked by key alone, behind a fence, and the
        // target and the generation are checked on the few rows that come
        // back; the pages naming a group are looked up per group (1197 says
        // why each lookup is written this way).
        const rows = (await tx.execute(sql`
          SELECT o.page_id::text AS page_id FROM (
            SELECT k.target_id, k.page_id, k.gen_to FROM stage_pipeline_keys k
            WHERE k.key = ANY(${textArray(slice)}) OFFSET 0
          ) o
          WHERE o.target_id = ${targetId}::uuid AND o.gen_to IS NULL
          UNION
          SELECT p.page_id::text AS page_id
          FROM (
            SELECT DISTINCT g.hash FROM stage_pipeline_group_keys g
            WHERE g.target_id = ${targetId}::uuid AND g.key = ANY(${textArray(slice)}) OFFSET 0
          ) h
          CROSS JOIN LATERAL (
            SELECT q.page_id FROM stage_pipeline_pages q
            WHERE q.target_id = ${targetId}::uuid AND q.key_group = h.hash AND q.gen_to IS NULL
            OFFSET 0
          ) p
        `)) as unknown as { page_id: string }[];
        for (const r of rows) if (built.has(r.page_id)) out.add(r.page_id);
      }
      return out;
    },
    async clockPages() {
      const rows = (await tx.execute(sql`
        SELECT p.page_id::text AS page_id FROM stage_pipeline_pages p
        WHERE p.target_id = ${targetId}::uuid AND p.clock AND p.gen_to IS NULL
      `)) as unknown as { page_id: string }[];
      return new Set(rows.filter((r) => built.has(r.page_id)).map((r) => r.page_id));
    },
    async pageSetReaders() {
      const rows = (await tx.execute(sql`
        SELECT p.page_id::text AS page_id, p.page_sets FROM stage_pipeline_pages p
        WHERE p.target_id = ${targetId}::uuid AND p.page_sets IS NOT NULL AND p.gen_to IS NULL
      `)) as unknown as { page_id: string; page_sets: PageSetPredicate[] }[];
      return new Map(rows.filter((r) => built.has(r.page_id)).map((r) => [r.page_id, r.page_sets]));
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
  readonly recorded: ReadonlyMap<string, RecordedRow>;
  /** The target's groups, with the ones this run stored. */
  readonly groups: Map<string, KeyGroup>;
  /** The pages with a finding that stood at plan time. */
  readonly withFindings: ReadonlySet<string>;
  /** The pages the whole run writes (a group pays off across its chunks). */
  readonly writePages: number;
}

/**
 * How a page's files changed against the record, for the Publish live
 * review: `same` pages are counted on the run, not stored.
 */
function changeOf(
  before: RecordedRow | undefined,
  page: IngestPage,
): "added" | "changed" | "moved" | "same" | "removed" | null {
  const wasBuilt = before?.built === true;
  if (!page.built) return wasBuilt ? "removed" : null;
  if (!wasBuilt) return "added";
  if (before.filesDigest === page.filesDigest) return "same";
  return before.pathsDigest === page.pathsDigest ? "changed" : "moved";
}

/**
 * The statement group of one chunk: the chunk's page rows, the read keys
 * that changed, its findings, its page changes, and its line of the run's
 * log, in the caller's transaction.
 *
 * @param chunk the chunk's number; below zero for rows written outside a
 *   rendered chunk (pages that are not built).
 * @returns how many of its pages are the same files as recorded.
 */
export async function ingestChunk(
  tx: TransactionRunner,
  session: RecordSession,
  chunk: number,
  pages: readonly IngestPage[],
): Promise<{ readonly same: number }> {
  if (pages.length === 0) return { same: 0 };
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

  // The page rows: the old ones closed, the new ones in.
  if (ids.some((id) => recorded.has(id))) {
    await tx.execute(sql`
      UPDATE stage_pipeline_pages SET gen_to = ${gen}
      WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(ids)}) AND gen_to IS NULL
    `);
  }
  await tx.execute(sql`
    INSERT INTO stage_pipeline_pages
      (target_id, page_id, gen_from, face_digest, link_digest, built, clock, page_sets,
       output_hash, files_digest, paths_digest, keys_digest, key_group, run_id, chunk,
       content_run, content_chunk)
    SELECT ${targetId}::uuid, x.page_id, ${gen}, x.face_digest, x.link_digest, x.built, x.clock,
           x.page_sets::jsonb, x.output_hash, x.files_digest, x.paths_digest, x.keys_digest,
           x.key_group, ${runId}::uuid, CASE WHEN x.built THEN ${chunk}::integer END,
           x.content_run::uuid, x.content_chunk::integer
    FROM unnest(
      ${uuidArray(ids)},
      ${textArray(pages.map((p) => p.faceDigest))},
      ${textArray(pages.map((p) => p.linkDigest))},
      ${sql`${`{${pages.map((p) => (p.built ? "t" : "f")).join(",")}}`}::boolean[]`},
      ${sql`${`{${pages.map((p) => (p.clock ? "t" : "f")).join(",")}}`}::boolean[]`},
      ${nullableTextArray(pages.map((p) => (p.pageSets === null ? null : JSON.stringify(p.pageSets))))},
      ${nullableTextArray(pages.map((p) => p.outputHash))},
      ${nullableTextArray(pages.map((p) => p.filesDigest))},
      ${nullableTextArray(pages.map((p) => p.pathsDigest))},
      ${nullableTextArray(pages.map((p) => p.keysDigest))},
      ${nullableTextArray(pages.map(groupOf))},
      ${nullableTextArray(pages.map((p) => p.content?.runId ?? null))},
      ${nullableTextArray(pages.map((p) => (p.content === null ? null : String(p.content.chunk))))}
    ) AS x(page_id, face_digest, link_digest, built, clock, page_sets, output_hash, files_digest,
           paths_digest, keys_digest, key_group, content_run, content_chunk)
  `);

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

  // The page changes of the run (the Publish live review); `same` is counted.
  const changes = pages.flatMap((p) => {
    const change = changeOf(recorded.get(p.pageId), p);
    return change === null ? [] : [{ pageId: p.pageId, change, hash: p.filesDigest }];
  });
  const stored = changes.filter((c) => c.change !== "same");
  if (stored.length > 0) {
    await tx.execute(sql`
      INSERT INTO stage_run_pages (run_id, page_id, change, output_hash)
      SELECT ${runId}::uuid, x.page_id, x.change,
             CASE WHEN x.change = 'removed' THEN NULL ELSE x.hash END
      FROM unnest(
        ${uuidArray(stored.map((c) => c.pageId))},
        ${textArray(stored.map((c) => c.change))},
        ${nullableTextArray(stored.map((c) => c.hash))}
      ) AS x(page_id, change, hash)
      ON CONFLICT (run_id, page_id) DO UPDATE SET
        change = EXCLUDED.change, output_hash = EXCLUDED.output_hash
    `);
  }
  return { same: changes.length - stored.length };
}

/**
 * Close the rows of pages that left the site (deleted since the record):
 * no new row follows them.
 */
export async function closeGonePages(
  tx: TransactionRunner,
  session: RecordSession,
  chunk: number,
  pageIds: readonly string[],
): Promise<void> {
  if (pageIds.length === 0) return;
  const { targetId, runId, gen, recorded } = session;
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
  const removed = pageIds.filter((id) => recorded.get(id)?.built === true);
  if (removed.length > 0) {
    await tx.execute(sql`
      INSERT INTO stage_run_pages (run_id, page_id, change, output_hash)
      SELECT ${runId}::uuid, id, 'removed', NULL FROM unnest(${uuidArray(removed)}) AS id
      ON CONFLICT (run_id, page_id) DO UPDATE SET change = 'removed', output_hash = NULL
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
 * Take the content pointers off every row of the committed record that
 * run `runId` did not write: the kept objects they name were written by
 * another code of the content read ({@link RecordState.contentCode}).
 */
export async function forgetKeptContent(
  tx: TransactionRunner,
  targetId: string,
  runId: string,
): Promise<void> {
  await tx.execute(sql`
    UPDATE stage_pipeline_pages
    SET content_run = NULL, content_chunk = NULL
    WHERE target_id = ${targetId}::uuid AND content_run IS NOT NULL
      AND run_id <> ${runId}::uuid
  `);
}

/**
 * Empty the record of `targetId`: the next Stage builds every page (the
 * rebuild op). The kept objects the record named by segment go on its
 * purge list, as a commit's superseded ones do: no row names them now.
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
        site_key = NULL, site_key_parts = '{}'::jsonb, facts = '{}'::jsonb,
        updated_at = clock_timestamp()
    WHERE target_id = ${targetId}::uuid
  `);
}

/** A text array with NULLs, bound as one parameter. */
function nullableTextArray(values: readonly (string | null)[]): ReturnType<typeof sql> {
  const quoted = values.map((v) =>
    v === null ? "NULL" : `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
  );
  return sql`${`{${quoted.join(",")}}`}::text[]`;
}
