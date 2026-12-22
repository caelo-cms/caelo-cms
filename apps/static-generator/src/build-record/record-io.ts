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
 * chunk commits, under its run; `stage_build_progress` names the runs of
 * the build, and each run's row (`stage_build_runs`, its face changes)
 * says what it saw when it began. A build that stops before it ends leaves
 * them: the next Stage continues it (build-plan.ts), keeping what the
 * stopped runs built, and `deploy.finish_trigger` clears them when a Stage
 * ends.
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
import {
  applyKeyRows,
  holdsKeyRows,
  holdsKeys,
  keyStatesOf,
  prepareKeyRows,
  readersOf,
  rebuildKeyRows,
} from "./key-rows.js";
import type {
  ChangedKey,
  PlanBase,
  PlanChanges,
  RecordedPage,
  RecordReader,
  SeenFace,
} from "./plan.js";
import { pickSample } from "./sample.js";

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
  /** #2001 — whether the Stage that ended last kept the keys' rows (`keyGroups`); null when none ended. */
  keyGroups: boolean | null;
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
    build_facts: {
      keyFacts?: Record<string, string>;
      siteFiles?: Record<string, string>;
      keyGroups?: boolean;
    };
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
  if (!s) return { base: null, recorded, unusable: null, keyGroups: null };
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
    keyGroups: s.build_facts.keyGroups === true,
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

/**
 * What the Stage's change consumer collected for the target, and up to
 * which mark: every key first noted up to it, with the number it was last
 * noted under (#1883: a page is planned by the keys its own build did not
 * see, build-plan.ts).
 */
export async function loadChanges(
  tx: TransactionRunner,
  targetId: string,
  keysThrough: string | null,
): Promise<PlanChanges & { readonly throughSeq: string | null }> {
  const consumer = await consumerRebuildState(tx, stageConsumerName(targetId));
  // Review of #1927 — every key first noted up to the mark: one noted again
  // since still names a change made before the Stage's drain.
  const rows = (await tx.execute(sql`
    SELECT key, last_seq::text AS last FROM stage_changed_keys WHERE target_id = ${targetId}::uuid
      ${keysThrough === null ? sql`` : sql`AND first_seq <= ${keysThrough}::bigint`}
  `)) as unknown as { key: string; last: string }[];
  // What the Stage clears once it is staged: every key last noted up to the
  // mark (all of them read here), or, without a mark, up to the last read.
  let through: bigint | null = keysThrough === null ? null : BigInt(keysThrough);
  const keys: ChangedKey[] = [];
  const full: ChangedKey<string>[] = [];
  for (const r of rows) {
    if (keysThrough === null) {
      const last = BigInt(r.last);
      if (through === null || last > through) through = last;
    }
    if (r.key.startsWith("full:")) full.push({ key: r.key.slice("full:".length), last: r.last });
    else keys.push({ key: r.key, last: r.last });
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
 * #2001 — whether the rows of the read keys (`key-rows.ts`: each page's
 * group and own keys) can be trusted to hold exactly the arrays
 * (`stage_page_deps`) they are derived from. A Caelo that keeps them writes
 * both in one transaction; one that predates them (v0.12.33 and before,
 * after a rollback) writes only the arrays. Every array was written by the
 * Stage that ended last or by a run of the build that has not ended; each
 * says whether it kept the rows (`build_facts.keyGroups`,
 * `stage_build_runs.key_groups`, migration 1197). When one did not, the
 * rows are rebuilt before anything reads or diffs them.
 *
 * @param ended whether the Stage that ended last kept the rows; null when
 *   none ended
 * @param unfinished whether every run of the build that has not ended kept
 *   them; null when there is no such build
 * @param holds whether the target holds any array or row (no Stage ended
 *   and no build unfinished, yet keys: nothing vouches for them)
 */
export function depKeyRowsInStep(
  ended: boolean | null,
  unfinished: boolean | null,
  holds: boolean,
): boolean {
  if (ended === null && unfinished === null) return !holds;
  return ended !== false && unfinished !== false;
}

/** #2001 — whether the target holds any read key of its build record: an array or a row. */
export async function holdsDepKeys(tx: TransactionRunner, targetId: string): Promise<boolean> {
  return holdsKeys(tx, "deps", targetId);
}

/** #2001 — whether the target holds any key row of its build record (an own row or a group). */
export async function holdsDepKeyRows(tx: TransactionRunner, targetId: string): Promise<boolean> {
  return holdsKeyRows(tx, "deps", targetId);
}

/** #2001 — whether every run of `runIds` kept the keys' rows (`stage_build_runs.key_groups`). */
export async function runsKeptKeyRows(
  tx: TransactionRunner,
  runIds: readonly string[],
): Promise<boolean> {
  if (runIds.length === 0) return true;
  const rows = (await tx.execute(sql`
    SELECT count(*) FILTER (WHERE key_groups)::int AS kept FROM stage_build_runs
    WHERE run_id = ANY(${uuidArray(runIds)})
  `)) as unknown as { kept: number }[];
  return (rows[0]?.kept ?? 0) === runIds.length;
}

/**
 * #2001 — write the target's key rows anew from its arrays (`key-rows.ts`),
 * a chunk of pages at a time: the rebuild a Stage runs when a writer since
 * did not keep them ({@link depKeyRowsInStep}). The rows then hold every
 * array of the target, so the marks say so: the Stage that ended last and
 * the runs of the build that has not ended (`runIds`) kept them now, and
 * neither the run that continues nor the next Stage rebuilds them again.
 */
export async function rebuildDepKeyRows(
  tx: TransactionRunner,
  targetId: string,
  runIds: readonly string[],
): Promise<void> {
  await rebuildKeyRows(tx, "deps", targetId);
  if (runIds.length > 0)
    await tx.execute(sql`
      UPDATE stage_build_runs SET key_groups = true
      WHERE run_id = ANY(${uuidArray(runIds)}) AND NOT key_groups
    `);
  await tx.execute(sql`
    UPDATE stage_build_state SET build_facts = build_facts || '{"keyGroups": true}'::jsonb
    WHERE target_id = ${targetId}::uuid
  `);
}

/** Kept pages a stratum lookup reads the record of (see {@link readerPages}). */
const STRATA_CANDIDATES = 500;

/**
 * One page of the record per key that reads it and is among `kept` (the
 * sample's strata: per declared source, one page that shows it). The
 * candidates are up to {@link STRATA_CANDIDATES} kept pages at random, read
 * by the record's primary key in one statement: a key on most pages (a
 * layout's language switcher) would make a lookup by the read-key index
 * gather every page that holds it. A key no candidate holds has no stratum
 * this Stage; another Stage draws other candidates.
 */
export async function readerPages(
  tx: TransactionRunner,
  targetId: string,
  keys: readonly ReadKey[],
  kept: ReadonlySet<string>,
): Promise<string[]> {
  const wanted = [...new Set(keys)].sort();
  if (wanted.length === 0 || kept.size === 0) return [];
  const candidates = pickSample([...kept], STRATA_CANDIDATES);
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id,
           ARRAY(SELECT unnest(deps) INTERSECT SELECT unnest(${textArray(wanted)})) AS hits
    FROM stage_page_deps
    WHERE target_id = ${targetId}::uuid AND page_id = ANY(${uuidArray(candidates)})
  `)) as unknown as { page_id: string; hits: string[] }[];
  const out = new Set<string>();
  for (const key of wanted) {
    const readers = rows.filter((r) => r.hits.includes(key)).map((r) => r.page_id);
    const [one] = pickSample(readers, 1);
    if (one !== undefined) out.add(one);
  }
  return [...out];
}

/**
 * The database side of the planner's {@link RecordReader}.
 *
 * @param keyRowsReady called before the readers of changed keys are read:
 *   brings the keys' rows in step with the arrays when a writer did not
 *   keep them (#1964, #2001).
 */
export function recordReader(
  tx: TransactionRunner,
  targetId: string,
  keyRowsReady: () => Promise<void> = async () => {},
): RecordReader {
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
      await keyRowsReady();
      // #1964, #2001 — equalities on the keys' rows (own rows, groups):
      // leakproof, so their indexes serve them under row security
      // (`deps && …` read every record).
      return readersOf(tx, "deps", targetId, keys);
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
 * - its read keys, rewritten only when they changed, dropped for a page
 *   that read none or is not built; #1964, #2001 — and the rows the
 *   planner's readers come from (`key-rows.ts`): the group each page
 *   names (`key_group`, set with its array) and its own keys outside it,
 *   only the ones that changed, a chunk of pages at a time;
 * - a removed page's row and keys, deleted.
 */
export async function writeRecordRows(
  tx: TransactionRunner,
  write: {
    readonly runId: string;
    readonly targetId: string;
    readonly fullBuild: boolean;
    /**
     * #2001 — false: the target holds no key rows yet (its first Stage, the
     * first after the update), and the Stage that ends this build of every
     * page writes them in page order from the arrays (`BuildRun`'s mark).
     */
    readonly keyRows: boolean;
    /** #2001 — how many pages the build writes in all: its chunks' key groups are planned for them. */
    readonly pages?: number;
  },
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
    // #2001 — the arrays this chunk replaces and the groups they name, and
    // the array each page holds once the statement below ran: none when
    // removed, not built or reading nothing; a row that does not say whether
    // it is built keeps its array and is left out.
    const now = new Map<string, readonly string[] | null>();
    for (const r of chunk) {
      if (r.removed || r.built === false) now.set(r.page_id, null);
      else if (r.built === true) now.set(r.page_id, (r.deps?.length ?? 0) > 0 ? r.deps : null);
    }
    const plan = write.keyRows
      ? await prepareKeyRows(
          tx,
          "deps",
          targetId,
          now,
          await keyStatesOf(tx, "deps", targetId, [...now.keys()]),
          Math.max(write.pages ?? 0, now.size),
        )
      : null;
    const withGroups = chunk.map((r) => ({
      ...r,
      key_group: plan?.groupOf.get(r.page_id) ?? null,
    }));
    // Data-modifying parts of one statement see one snapshot: the page
    // changes compare with the record before this statement changes it.
    await tx.execute(sql`
      WITH r AS (
        SELECT * FROM jsonb_to_recordset((${JSON.stringify(withGroups)}::text)::jsonb) AS r(
          page_id uuid, removed boolean, face_digest text, link_digest text, set_face jsonb,
          built boolean, files jsonb, deps text[], page_sets jsonb, clock boolean, entries jsonb,
          observed jsonb, key_group text)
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
        INSERT INTO stage_page_deps AS d (target_id, page_id, deps, key_group)
        SELECT ${targetId}::uuid, r.page_id, r.deps, r.key_group FROM r
        WHERE NOT r.removed AND r.built AND cardinality(r.deps) > 0
        ON CONFLICT (target_id, page_id) DO UPDATE SET
          deps = EXCLUDED.deps, key_group = EXCLUDED.key_group
        WHERE (d.deps, d.key_group) IS DISTINCT FROM (EXCLUDED.deps, EXCLUDED.key_group)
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
    if (plan !== null) await applyKeyRows(tx, "deps", targetId, plan);
  }
}

/** #1883 — the build of a target that has not ended (see migration 1150). */
export interface BuildProgress {
  /** Its runs, oldest first: the stopped ones and the one continuing them. */
  readonly runIds: readonly string[];
  readonly siteKey: string;
  /** Its first run built every page: no page of an earlier build is kept. */
  readonly fullBuild: boolean;
}

/** The target's unfinished build, or null. */
export async function loadProgress(
  tx: TransactionRunner,
  targetId: string,
): Promise<BuildProgress | null> {
  const rows = (await tx.execute(sql`
    SELECT run_ids::text[] AS run_ids, site_key, full_build
    FROM stage_build_progress WHERE target_id = ${targetId}::uuid
  `)) as unknown as { run_ids: string[]; site_key: string; full_build: boolean }[];
  const p = rows[0];
  return p ? { runIds: p.run_ids, siteKey: p.site_key, fullBuild: p.full_build } : null;
}

/** #1883 — what one run of an unfinished build planned with (`stage_build_runs`). */
export interface BuildRun {
  readonly runId: string;
  /** The changed-key mark it planned from; null: there was no key. */
  readonly keysThrough: string | null;
  readonly keyFacts: Readonly<Record<string, string>>;
  /**
   * #2001 — whether its chunks keep the key rows (`stage_build_runs.key_groups`):
   * false for a build of every page of a target that holds none yet, whose
   * rows the Stage that ends it writes in page order. Absent: they do.
   */
  readonly keyRows?: boolean;
}

/** #1883 — a page whose face, as a run began, differed from the face the run before saw. */
export interface FaceChange {
  readonly runId: string;
  readonly pageId: string;
  /** The face the run before saw (null: no such page). */
  readonly before: SeenFace | null;
  /** The face this run saw (null: the page was gone). */
  readonly after: SeenFace | null;
}

/** The rows of `runIds` in `stage_build_runs`, by run. */
export async function loadBuildRuns(
  tx: TransactionRunner,
  runIds: readonly string[],
): Promise<Map<string, BuildRun>> {
  if (runIds.length === 0) return new Map();
  const rows = (await tx.execute(sql`
    SELECT run_id::text AS run_id, keys_through::text AS keys_through, key_facts
    FROM stage_build_runs WHERE run_id = ANY(${uuidArray(runIds)})
  `)) as unknown as {
    run_id: string;
    keys_through: string | null;
    key_facts: Record<string, string>;
  }[];
  return new Map(
    rows.map((r) => [
      r.run_id,
      { runId: r.run_id, keysThrough: r.keys_through, keyFacts: r.key_facts },
    ]),
  );
}

interface StoredFace {
  readonly d: string;
  readonly l: string;
  readonly s: StoredSetFace;
}
const seenOf = (f: StoredFace | null): SeenFace | null =>
  f === null ? null : { digest: f.d, linkDigest: f.l, setFace: f.s };
const storedOf = (f: SeenFace | null): StoredFace | null =>
  f === null ? null : { d: f.digest, l: f.linkDigest, s: f.setFace };

/** The face changes `runIds` saw as they began. */
export async function loadFaceChanges(
  tx: TransactionRunner,
  runIds: readonly string[],
): Promise<FaceChange[]> {
  if (runIds.length === 0) return [];
  const rows = (await tx.execute(sql`
    SELECT run_id::text AS run_id, page_id::text AS page_id, face_before, face_after
    FROM stage_build_face_changes WHERE run_id = ANY(${uuidArray(runIds)})
  `)) as unknown as {
    run_id: string;
    page_id: string;
    face_before: StoredFace | null;
    face_after: StoredFace | null;
  }[];
  return rows.map((r) => ({
    runId: r.run_id,
    pageId: r.page_id,
    before: seenOf(r.face_before),
    after: seenOf(r.face_after),
  }));
}

/**
 * #1883 — which pages `runIds` built (`stage_run_pages`: a row for every
 * page a run built, one it built as its record already was included, in
 * the transaction that wrote the page's record), as [page, run] pairs.
 */
export async function loadRunBuilds(
  tx: TransactionRunner,
  runIds: readonly string[],
): Promise<[string, string][]> {
  if (runIds.length === 0) return [];
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id, run_id::text AS run_id FROM stage_run_pages
    WHERE run_id = ANY(${uuidArray(runIds)}) AND change <> 'removed'
  `)) as unknown as { page_id: string; run_id: string }[];
  return rows.map((r) => [r.page_id, r.run_id]);
}

/** Face changes per statement: bounded so one statement's parameter stays small. */
const FACE_CHUNK = 2000;

/**
 * #1883 — record a run of the build before it builds a page, in its first
 * transaction: the build's runs (this one last), the run's mark and facts,
 * and the faces it saw change. The next Stage continues from them should
 * this one stop. A run of another build no longer continued (one that
 * stopped before a build of every page began) goes, with its face changes.
 */
export async function writeProgress(
  tx: TransactionRunner,
  targetId: string,
  progress: BuildProgress & {
    readonly run: BuildRun;
    readonly faceChanges: readonly FaceChange[];
  },
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO stage_build_progress AS p (target_id, run_ids, site_key, full_build)
    VALUES (${targetId}::uuid, ${uuidArray(progress.runIds)}, ${progress.siteKey},
            ${progress.fullBuild})
    ON CONFLICT (target_id) DO UPDATE SET
      run_ids = EXCLUDED.run_ids, site_key = EXCLUDED.site_key,
      full_build = EXCLUDED.full_build, started_at = clock_timestamp()
  `);
  await tx.execute(sql`
    DELETE FROM stage_build_runs
    WHERE target_id = ${targetId}::uuid AND NOT (run_id = ANY(${uuidArray(progress.runIds)}))
  `);
  // A run's row is written once; a sample mismatch builds every page again
  // under the same run (stage_build.discard_run drops what it wrote first).
  // #2001 — whether the run's chunks keep the key rows (`key_groups`); the
  // rows of 1192 it never keeps, so their mark stays false for v0.12.33
  // after a rollback (`key_rows`, migration 1197).
  await tx.execute(sql`
    INSERT INTO stage_build_runs (run_id, target_id, keys_through, key_facts, key_rows, key_groups)
    VALUES (${progress.run.runId}::uuid, ${targetId}::uuid,
            ${progress.run.keysThrough === null ? sql`NULL` : sql`${progress.run.keysThrough}::bigint`},
            (${JSON.stringify(progress.run.keyFacts)}::text)::jsonb, false, ${progress.run.keyRows !== false})
    ON CONFLICT (run_id) DO UPDATE SET
      keys_through = EXCLUDED.keys_through, key_facts = EXCLUDED.key_facts,
      key_rows = false, key_groups = EXCLUDED.key_groups
  `);
  await tx.execute(sql`
    DELETE FROM stage_build_face_changes WHERE run_id = ${progress.run.runId}::uuid
  `);
  for (let at = 0; at < progress.faceChanges.length; at += FACE_CHUNK) {
    const chunk = progress.faceChanges.slice(at, at + FACE_CHUNK).map((c) => ({
      page_id: c.pageId,
      face_before: storedOf(c.before),
      face_after: storedOf(c.after),
    }));
    await tx.execute(sql`
      INSERT INTO stage_build_face_changes (run_id, page_id, face_before, face_after)
      SELECT ${progress.run.runId}::uuid, c.page_id, c.face_before, c.face_after
      FROM jsonb_to_recordset((${JSON.stringify(chunk)}::text)::jsonb)
        AS c(page_id uuid, face_before jsonb, face_after jsonb)
    `);
  }
}

/** #1883 — the run no longer holds its lease: another run may build the target now. */
export class RunLeaseLost extends Error {
  override readonly name = "RunLeaseLost";
  constructor(readonly runId: string) {
    super(
      `build ${runId} lost its lease before a chunk of it committed (another Stage may have taken over its target), so nothing more of it is recorded. Stage again.`,
    );
  }
}

/**
 * #1883 — a chunk commits only while its run holds its lease. A run whose
 * heartbeat stopped for longer than the lease is marked failed by the next
 * run's start (deploy-run-lifecycle.ts), which then continues the build; a
 * chunk the stopped run committed after that would write the record under
 * a build another run plans from. Taken right before the commit, the run
 * row's share lock makes the takeover wait for the chunk, or the chunk see
 * the takeover.
 */
export async function assertRunHoldsLease(tx: TransactionRunner, runId: string): Promise<void> {
  const rows = (await tx.execute(sql`
    SELECT 1 AS held FROM deploy_runs
    WHERE id = ${runId}::uuid AND status = 'running'
      AND (lease_expires_at IS NULL OR lease_expires_at > clock_timestamp())
    FOR SHARE
  `)) as unknown as { held: number }[];
  if (rows.length === 0) throw new RunLeaseLost(runId);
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
      SELECT r.page_id::text AS page_id, r.observed FROM stage_page_records r
      WHERE r.target_id = ${targetId}::uuid AND r.built AND r.page_id > ${after}::uuid
      ORDER BY r.page_id LIMIT ${KEPT_CHUNK}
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
      SELECT r.page_id::text AS page_id, r.run_id::text AS run_id, r.files, r.entries
      FROM stage_page_records r
      WHERE r.target_id = ${targetId}::uuid AND r.built AND r.page_id > ${after}::uuid
      ORDER BY r.page_id LIMIT ${KEPT_CHUNK}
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
