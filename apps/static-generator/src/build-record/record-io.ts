// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B and E (#1878, #1881) — the build record in the
 * database: what a Stage reads to plan and what it writes for the next.
 *
 * Every read here is scoped to what the plan needs: the per-page digests
 * (one statement, every page of the record: the faces are compared for all
 * of them), the stored set faces of changed pages, the readers of changed
 * keys (one indexed join), the clock pages and the page-set readers.
 *
 * #1883 — a build writes the rows of each chunk of pages directly, as the
 * chunk commits, under its run; `stage_build_progress` says what the build
 * planned. A build that stops before it ends leaves both: the next Stage
 * continues it (build-plan.ts), keeping what the stopped run built, and
 * `deploy.finish_trigger` clears the progress when a Stage ends.
 */

import {
  consumerRebuildState,
  type TransactionRunner,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import type { PageSetPredicate, ReadKey, StoredSetFace } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import type { ObservedOffer } from "../page-output.js";
import type { PlanBase, PlanChanges, RecordedPage, RecordReader } from "./plan.js";

/** The name of the Stage's change consumer for a target (`change_consumers.name`). */
export function stageConsumerName(targetId: string): string {
  return `core:stage-build/${targetId.toLowerCase()}`;
}

/**
 * Review of #1927 — why the record's build cannot be kept from because an
 * active plugin may not have run in it (#1008: such a build lacks what the
 * plugin renders, and a page kept from it would too), or null when every
 * active plugin ran. Unknown counts as not run.
 */
function withoutPlugins(runId: string, found: boolean, problems: unknown): string | null {
  if (!found)
    return `the run of the last Stage (build ${runId}) is gone, so whether every active plugin ran in it is unknown`;
  if (!Array.isArray(problems))
    return `the last Stage (build ${runId}) did not record whether every active plugin ran`;
  if (problems.length === 0) return null;
  const slugs = problems.map((p) =>
    typeof (p as { slug?: unknown }).slug === "string" ? (p as { slug: string }).slug : "a plugin",
  );
  return `the last Stage (build ${runId}) was built while ${slugs.join(", ")} did not run, so its pages lack what ${slugs.length === 1 ? "that plugin renders" : "those plugins render"} (#1008)`;
}

/**
 * The record's state and per-page digests, or null when the target has
 * neither. Review of #1883 — a target whose first Stage stopped has rows
 * and no state yet: its rows are returned with a null base, so the Stage
 * that continues that build keeps what it built.
 */
export async function loadRecordBase(
  tx: TransactionRunner,
  targetId: string,
): Promise<{
  /** The last Stage that ended; null when none has (a stopped first build's rows only). */
  base: PlanBase | null;
  recorded: Map<string, RecordedPage>;
  /** Review of #1927 — why the record cannot be planned from (a missing fact); null: it can. */
  unusable: string | null;
} | null> {
  const state = (await tx.execute(sql`
    SELECT s.base_run_id::text AS base_run_id, s.site_key, s.site_key_parts, s.plugin_reads,
           s.build_facts, r.id IS NOT NULL AS run_found, r.plugin_problems
    FROM stage_build_state s LEFT JOIN deploy_runs r ON r.id = s.base_run_id
    WHERE s.target_id = ${targetId}::uuid
  `)) as unknown as {
    base_run_id: string;
    site_key: string;
    site_key_parts: Record<string, string>;
    plugin_reads: PlanBase["pluginReads"];
    build_facts: { keyFacts?: Record<string, string>; siteFiles?: Record<string, string> };
    run_found: boolean;
    plugin_problems: unknown;
  }[];
  const s = state[0];
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id, face_digest, link_digest, built, run_id::text AS run_id
    FROM stage_page_records WHERE target_id = ${targetId}::uuid
  `)) as unknown as {
    page_id: string;
    face_digest: string;
    link_digest: string;
    built: boolean;
    run_id: string;
  }[];
  if (!s && rows.length === 0) return null;
  const recorded = new Map(
    rows.map((r) => [
      r.page_id,
      { faceDigest: r.face_digest, linkDigest: r.link_digest, built: r.built, runId: r.run_id },
    ]),
  );
  if (!s) return { base: null, recorded, unusable: null };
  return {
    base: {
      runId: s.base_run_id,
      siteKey: s.site_key,
      siteKeyParts: s.site_key_parts,
      pluginReads: s.plugin_reads,
      keyFacts: s.build_facts.keyFacts ?? {},
      siteFiles: s.build_facts.siteFiles ?? {},
    },
    // No default for a missing fact (CLAUDE.md §2): the Stage builds every
    // page and says why.
    unusable:
      s.build_facts.keyFacts === undefined || s.build_facts.siteFiles === undefined
        ? "the build record lacks the facts of its build (key facts, site files)"
        : withoutPlugins(s.base_run_id, s.run_found, s.plugin_problems),
    recorded,
  };
}

/**
 * Second review of #1883 — the runs among `runIds` (those the record's rows
 * name) that did not end with success and are not among `continued`: their
 * rows were written by a build that stopped, and no Stage keeps its files.
 * A run whose record is gone counts too (unknown is not ended). One read of
 * the runs, not of the rows.
 */
export async function runsNeitherEndedNorContinued(
  tx: TransactionRunner,
  runIds: readonly string[],
  continued: readonly string[],
): Promise<string[]> {
  const open = runIds.filter((id) => !continued.includes(id));
  if (open.length === 0) return [];
  const ended = new Set(
    (
      (await tx.execute(sql`
        SELECT id::text AS id FROM deploy_runs
        WHERE id = ANY(${uuidArray(open)}) AND status = 'succeeded'
      `)) as unknown as { id: string }[]
    ).map((r) => r.id),
  );
  return open.filter((id) => !ended.has(id)).sort();
}

/**
 * Review of #1883 — what the plugins' per-page calls of `runIds` read
 * (`stage_run_plugin_reads`), merged: a Stage that continues those runs
 * keeps their pages, so it plans with what those pages read.
 */
export async function loadRunPluginReads(
  tx: TransactionRunner,
  runIds: readonly string[],
): Promise<PlanBase["pluginReads"]> {
  if (runIds.length === 0) return {};
  const rows = (await tx.execute(sql`
    SELECT plugin_reads FROM stage_run_plugin_reads WHERE run_id = ANY(${uuidArray(runIds)})
  `)) as unknown as { plugin_reads: PlanBase["pluginReads"] }[];
  return mergeReads(rows.map((r) => r.plugin_reads));
}

/** Plugin reads merged: per plugin, the union of its tables and core operations. */
export function mergeReads(all: readonly PlanBase["pluginReads"][]): PlanBase["pluginReads"] {
  const out: Record<string, { slug: string; tables: Set<string>; coreOps: Set<string> }> = {};
  for (const reads of all) {
    for (const [id, r] of Object.entries(reads)) {
      const into = out[id] ?? { slug: r.slug, tables: new Set(), coreOps: new Set() };
      for (const t of r.tables) into.tables.add(t);
      for (const o of r.coreOps) into.coreOps.add(o);
      out[id] = into;
    }
  }
  return Object.fromEntries(
    Object.entries(out)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([id, r]) => [
        id,
        { slug: r.slug, tables: [...r.tables].sort(), coreOps: [...r.coreOps].sort() },
      ]),
  );
}

/** What the Stage's change consumer collected for the target, and up to which mark. */
export async function loadChanges(
  tx: TransactionRunner,
  targetId: string,
  keysThrough: string | null,
  /**
   * #1883 — continuing a stopped build: only keys noted again after the
   * mark it planned from (the stopped build planned from the others).
   */
  since: string | null = null,
): Promise<PlanChanges & { readonly throughSeq: string | null }> {
  const consumer = await consumerRebuildState(tx, stageConsumerName(targetId));
  // Review of #1927 — every key first noted up to the mark: one noted again
  // since still names a change made before the Stage's drain.
  const rows = (await tx.execute(sql`
    SELECT key, last_seq::text AS last FROM stage_changed_keys WHERE target_id = ${targetId}::uuid
      ${keysThrough === null ? sql`` : sql`AND first_seq <= ${keysThrough}::bigint`}
      ${since === null ? sql`` : sql`AND last_seq > ${since}::bigint`}
  `)) as unknown as { key: string; last: string }[];
  // What the Stage clears once it is staged: every key last noted up to the
  // mark (all of them read here), or, without a mark, up to the last read.
  let through: bigint | null = keysThrough === null ? null : BigInt(keysThrough);
  const keys: string[] = [];
  const full: string[] = [];
  for (const r of rows) {
    if (keysThrough === null) {
      const last = BigInt(r.last);
      if (through === null || last > through) through = last;
    }
    if (r.key.startsWith("full:")) full.push(r.key.slice("full:".length));
    else keys.push(r.key);
  }
  return {
    // No consumer row yet: nothing was ever drained, so nothing is known.
    // (A drain starts over at once and notes a full build; a pending
    // rebuild here means one began after the Stage's own drain.)
    rebuildPending: consumer?.rebuildPending ?? true,
    keys,
    fullBuild: full,
    throughSeq: through === null ? null : through.toString(),
  };
}

/**
 * Review of #1927 — per plugin, one page of the record that carries its
 * region and is among `kept` (the sample's plugin strata); by the read-key
 * index, one lookup per plugin.
 */
export async function placeholderPages(
  tx: TransactionRunner,
  targetId: string,
  pluginIds: readonly string[],
  kept: ReadonlySet<string>,
): Promise<string[]> {
  const out: string[] = [];
  for (const id of pluginIds) {
    const rows = (await tx.execute(sql`
      SELECT page_id::text AS page_id FROM stage_page_deps
      WHERE target_id = ${targetId}::uuid AND deps @> ${textArray([`placeholder:${id}`])}
      LIMIT 50
    `)) as unknown as { page_id: string }[];
    const keptHere = rows.map((r) => r.page_id).filter((p) => kept.has(p));
    if (keptHere.length > 0)
      out.push(keptHere[Math.floor(Math.random() * keptHere.length)] as string);
  }
  return out;
}

/** The database side of the planner's {@link RecordReader}. */
export function recordReader(tx: TransactionRunner, targetId: string): RecordReader {
  return {
    async setFaces(pageIds) {
      const out = new Map<string, StoredSetFace>();
      for (let at = 0; at < pageIds.length; at += 5000) {
        const rows = (await tx.execute(sql`
          SELECT page_id::text AS page_id, set_face FROM stage_page_records
          WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(pageIds.slice(at, at + 5000))})
        `)) as unknown as { page_id: string; set_face: StoredSetFace }[];
        for (const r of rows) out.set(r.page_id, r.set_face);
      }
      return out;
    },
    async readersOf(keys: readonly ReadKey[]) {
      const rows = (await tx.execute(sql`
        SELECT page_id::text AS page_id FROM stage_page_deps
        WHERE deps && ${textArray(keys)} AND target_id = ${targetId}::uuid
      `)) as unknown as { page_id: string }[];
      return new Set(rows.map((r) => r.page_id));
    },
    async clockPages() {
      const rows = (await tx.execute(sql`
        SELECT page_id::text AS page_id FROM stage_page_records
        WHERE target_id = ${targetId}::uuid AND clock
      `)) as unknown as { page_id: string }[];
      return new Set(rows.map((r) => r.page_id));
    },
    async pageSetReaders() {
      const rows = (await tx.execute(sql`
        SELECT page_id::text AS page_id, page_sets FROM stage_page_records
        WHERE target_id = ${targetId}::uuid AND page_sets IS NOT NULL
      `)) as unknown as { page_id: string; page_sets: PageSetPredicate[] }[];
      return new Map(rows.map((r) => [r.page_id, r.page_sets]));
    },
  };
}

/** One row of the record a build writes. */
export interface RecordRow {
  readonly pageId: string;
  readonly removed?: true;
  readonly faceDigest?: string;
  readonly linkDigest?: string;
  readonly setFace?: StoredSetFace;
  readonly built?: boolean;
  readonly files?: readonly { readonly path: string; readonly hash: string }[];
  readonly deps?: readonly string[];
  readonly pageSets?: readonly PageSetPredicate[] | null;
  readonly clock?: boolean;
  readonly entries?: unknown;
  /** #1883 — what the content feed was offered of it (its own column: read without the entries). */
  readonly observed?: unknown;
}

/** Rows per statement: bounded so one statement's parameter stays small. */
const RECORD_CHUNK = 500;

/**
 * #1883 — write rows of the record in the chunk's transaction, under the
 * run, in one statement per {@link RECORD_CHUNK} rows:
 * - the run's page changes (`stage_run_pages`), against the record as it
 *   was (added, changed, moved, same, removed);
 * - the page's row, rewritten only when it differs (a build of every page
 *   also stamps its run on every row, so its continuation knows them);
 * - its read keys, rewritten only when they changed (the planner's GIN
 *   index), dropped for a page that read none or is not built;
 * - a removed page's row and keys, deleted.
 */
export async function writeRecordRows(
  tx: TransactionRunner,
  write: { readonly runId: string; readonly targetId: string; readonly fullBuild: boolean },
  rows: readonly RecordRow[],
): Promise<void> {
  const { runId, targetId } = write;
  for (let at = 0; at < rows.length; at += RECORD_CHUNK) {
    const chunk = rows.slice(at, at + RECORD_CHUNK).map((r) => ({
      page_id: r.pageId,
      removed: r.removed === true,
      face_digest: r.faceDigest ?? null,
      link_digest: r.linkDigest ?? null,
      set_face: r.setFace ?? null,
      built: r.built ?? null,
      files: r.files ?? null,
      deps: r.deps ?? null,
      page_sets: r.pageSets ?? null,
      clock: r.clock ?? null,
      entries: r.entries ?? null,
      observed: r.observed ?? null,
    }));
    // Data-modifying parts of one statement see one snapshot: the page
    // changes compare with the record before this statement changes it.
    await tx.execute(sql`
      WITH r AS (
        SELECT * FROM jsonb_to_recordset((${JSON.stringify(chunk)}::text)::jsonb) AS r(
          page_id uuid, removed boolean, face_digest text, link_digest text, set_face jsonb,
          built boolean, files jsonb, deps text[], page_sets jsonb, clock boolean, entries jsonb,
          observed jsonb)
      ),
      changes AS (
        INSERT INTO stage_run_pages (run_id, page_id, change, output_hash)
        SELECT ${runId}::uuid, r.page_id,
               CASE WHEN r.removed THEN 'removed'
                    WHEN o.page_id IS NULL OR NOT o.built THEN 'added'
                    WHEN o.files = r.files THEN 'same'
                    WHEN (SELECT array_agg(f->>'path' ORDER BY f->>'path') FROM jsonb_array_elements(o.files) f)
                         IS DISTINCT FROM
                         (SELECT array_agg(f->>'path' ORDER BY f->>'path') FROM jsonb_array_elements(r.files) f)
                      THEN 'moved'
                    ELSE 'changed' END,
               CASE WHEN r.removed THEN NULL ELSE md5(r.files::text) END
        FROM r
        LEFT JOIN stage_page_records o ON o.target_id = ${targetId}::uuid AND o.page_id = r.page_id
        WHERE r.removed OR r.built
        ON CONFLICT (run_id, page_id) DO UPDATE SET
          change = EXCLUDED.change, output_hash = EXCLUDED.output_hash
      ),
      records AS (
        INSERT INTO stage_page_records AS x
          (target_id, page_id, run_id, face_digest, link_digest, set_face, built, files,
           page_sets, clock, entries, observed)
        SELECT ${targetId}::uuid, r.page_id, ${runId}::uuid, r.face_digest, r.link_digest,
               r.set_face, r.built, r.files, r.page_sets, r.clock, r.entries, r.observed
        FROM r WHERE NOT r.removed
        ON CONFLICT (target_id, page_id) DO UPDATE SET
          run_id = EXCLUDED.run_id, face_digest = EXCLUDED.face_digest,
          link_digest = EXCLUDED.link_digest, set_face = EXCLUDED.set_face,
          built = EXCLUDED.built, files = EXCLUDED.files,
          page_sets = EXCLUDED.page_sets, clock = EXCLUDED.clock, entries = EXCLUDED.entries,
          observed = EXCLUDED.observed
        -- A row as it was is left alone (a new row version and its index
        -- entries for nothing); a build of every page stamps its run.
        WHERE (x.face_digest, x.link_digest, x.set_face, x.built, x.files, x.page_sets,
               x.clock, x.entries, x.observed)
              IS DISTINCT FROM
              (EXCLUDED.face_digest, EXCLUDED.link_digest, EXCLUDED.set_face, EXCLUDED.built,
               EXCLUDED.files, EXCLUDED.page_sets, EXCLUDED.clock, EXCLUDED.entries,
               EXCLUDED.observed)
           OR (${write.fullBuild} AND x.run_id IS DISTINCT FROM EXCLUDED.run_id)
      ),
      deps AS (
        INSERT INTO stage_page_deps AS d (target_id, page_id, deps)
        SELECT ${targetId}::uuid, r.page_id, r.deps FROM r
        WHERE NOT r.removed AND r.built AND cardinality(r.deps) > 0
        ON CONFLICT (target_id, page_id) DO UPDATE SET deps = EXCLUDED.deps
        WHERE d.deps IS DISTINCT FROM EXCLUDED.deps
      ),
      undeps AS (
        DELETE FROM stage_page_deps d USING r
        WHERE d.target_id = ${targetId}::uuid AND d.page_id = r.page_id
          AND (r.removed OR NOT r.built OR cardinality(r.deps) = 0)
      ),
      gone AS (
        DELETE FROM stage_page_records x USING r
        WHERE x.target_id = ${targetId}::uuid AND x.page_id = r.page_id AND r.removed
      )
      SELECT 1
    `);
  }
}

/** #1883 — the build of a target that has not ended (see migration 1150). */
export interface BuildProgress {
  /** Its runs, oldest first: the stopped ones and the one continuing them. */
  readonly runIds: readonly string[];
  readonly siteKey: string;
  /**
   * The changed-key mark the build's FIRST run planned from (review of
   * #1883): a run that continues it plans every key noted after it, so a
   * change to a page an earlier run built reaches that page.
   */
  readonly keysThrough: string | null;
  readonly fullBuild: boolean;
  /** The key facts the first run planned with: a build of every page compares them with now. */
  readonly keyFacts: Readonly<Record<string, string>>;
}

/** The target's unfinished build, or null. */
export async function loadProgress(
  tx: TransactionRunner,
  targetId: string,
): Promise<BuildProgress | null> {
  const rows = (await tx.execute(sql`
    SELECT run_ids::text[] AS run_ids, site_key, keys_through::text AS keys_through, full_build,
           key_facts
    FROM stage_build_progress WHERE target_id = ${targetId}::uuid
  `)) as unknown as {
    run_ids: string[];
    site_key: string;
    keys_through: string | null;
    full_build: boolean;
    key_facts: Record<string, string>;
  }[];
  const p = rows[0];
  return p
    ? {
        runIds: p.run_ids,
        siteKey: p.site_key,
        keysThrough: p.keys_through,
        fullBuild: p.full_build,
        keyFacts: p.key_facts,
      }
    : null;
}

/**
 * #1883 — record what this build plans, before it builds a page: the next
 * Stage continues from it should this one stop. An incremental build
 * lists its pages; a build of every page needs no list. The caller passes
 * the lineage's first mark and key facts when it continues a build, its
 * own when it starts one (review of #1883).
 */
export async function writeProgress(
  tx: TransactionRunner,
  targetId: string,
  progress: BuildProgress & { readonly pages: readonly string[] },
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO stage_build_progress AS p
      (target_id, run_ids, site_key, keys_through, full_build, key_facts)
    VALUES (${targetId}::uuid, ${uuidArray(progress.runIds)}, ${progress.siteKey},
            ${progress.keysThrough === null ? sql`NULL` : sql`${progress.keysThrough}::bigint`},
            ${progress.fullBuild}, (${JSON.stringify(progress.keyFacts)}::text)::jsonb)
    ON CONFLICT (target_id) DO UPDATE SET
      run_ids = EXCLUDED.run_ids, site_key = EXCLUDED.site_key,
      keys_through = EXCLUDED.keys_through, full_build = EXCLUDED.full_build,
      key_facts = EXCLUDED.key_facts, started_at = clock_timestamp()
  `);
  await tx.execute(sql`DELETE FROM stage_build_progress_pages WHERE target_id = ${targetId}::uuid`);
  if (progress.fullBuild) return;
  for (let at = 0; at < progress.pages.length; at += 5000) {
    await tx.execute(sql`
      INSERT INTO stage_build_progress_pages (target_id, page_id)
      SELECT ${targetId}::uuid, p FROM unnest(${uuidArray(progress.pages.slice(at, at + 5000))}) AS p
      ON CONFLICT DO NOTHING
    `);
  }
}

/**
 * #1883 — the pages an unfinished incremental build planned that none of
 * its runs built: the build that continues it builds them. Second review of
 * #1883 — built is what a run's page changes say (`stage_run_pages`, a row
 * for every page it built, `same` included, committed with the page's
 * record): a page a run built as its record already was keeps its row as
 * it was, under an earlier run, and asking the rows would build it again
 * at every run of the build.
 */
export async function progressRemainder(
  tx: TransactionRunner,
  targetId: string,
  runIds: readonly string[],
): Promise<string[]> {
  const rows = (await tx.execute(sql`
    SELECT p.page_id::text AS page_id FROM stage_build_progress_pages p
    WHERE p.target_id = ${targetId}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM stage_run_pages s
        WHERE s.run_id = ANY(${uuidArray(runIds)}) AND s.page_id = p.page_id)
  `)) as unknown as { page_id: string }[];
  return rows.map((r) => r.page_id);
}

/** A built page of the record that this build keeps: its files and entries. */
export interface KeptPage {
  readonly pageId: string;
  /** #1883 — the run whose build has its files. */
  readonly runId: string;
  readonly files: readonly { readonly path: string; readonly hash: string }[];
  readonly entries: unknown;
}

/** Rows per read of kept pages (keyset pages over the record). */
const KEPT_CHUNK = 2000;

/**
 * Every built page of the record the build keeps, in page-id order, a
 * chunk at a time: the site files are assembled from them.
 */
/**
 * #1881 — what the observers were offered of the kept pages, in chunks. A
 * kept page without one (built before an observer was active) is offered
 * with an empty hash, which no observer has received.
 */
export async function* keptOffers(
  tx: TransactionRunner,
  targetId: string,
  keep: ReadonlySet<string>,
): AsyncGenerator<[string, ObservedOffer][]> {
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = (await tx.execute(sql`
      SELECT page_id::text AS page_id, observed FROM stage_page_records
      WHERE target_id = ${targetId}::uuid AND built AND page_id > ${after}::uuid
      ORDER BY page_id LIMIT ${KEPT_CHUNK}
    `)) as unknown as { page_id: string; observed: ObservedOffer | null }[];
    if (rows.length === 0) return;
    after = rows[rows.length - 1]?.page_id ?? after;
    yield rows
      .filter((r) => keep.has(r.page_id))
      .map((r) => [r.page_id, r.observed ?? { hash: "", modules: [] }]);
    if (rows.length < KEPT_CHUNK) return;
  }
}

export async function* keptPages(
  tx: TransactionRunner,
  targetId: string,
  keep: ReadonlySet<string>,
): AsyncGenerator<KeptPage[]> {
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const rows = (await tx.execute(sql`
      SELECT page_id::text AS page_id, run_id::text AS run_id, files, entries
      FROM stage_page_records
      WHERE target_id = ${targetId}::uuid AND built AND page_id > ${after}::uuid
      ORDER BY page_id LIMIT ${KEPT_CHUNK}
    `)) as unknown as {
      page_id: string;
      run_id: string;
      files: KeptPage["files"];
      entries: unknown;
    }[];
    if (rows.length === 0) return;
    after = rows[rows.length - 1]?.page_id ?? after;
    yield rows
      .filter((r) => keep.has(r.page_id))
      .map((r) => ({ pageId: r.page_id, runId: r.run_id, files: r.files, entries: r.entries }));
    if (rows.length < KEPT_CHUNK) return;
  }
}
