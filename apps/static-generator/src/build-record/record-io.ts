// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B and E (#1878, #1881) — the build record in the
 * database: what a Stage reads to plan and what it writes for the next.
 *
 * Every read here is scoped to what the plan needs: the per-page digests
 * (one statement, every page of the record: the faces are compared for all
 * of them), the stored set faces of changed pages, the readers of changed
 * keys (one indexed join), the clock pages and the page-set readers. The
 * record a build writes goes into `stage_page_records_pending` under its
 * run; `deploy.finish_trigger` makes it the record when the Stage succeeds
 * (admin-core `stage/build-record.ts`), so a failed Stage never leaves a
 * record that claims files nobody published.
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

/** The record's state and per-page digests, or null when the target has none. */
export async function loadRecordBase(
  tx: TransactionRunner,
  targetId: string,
): Promise<{
  base: PlanBase;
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
  if (!s) return null;
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id, face_digest, link_digest, built
    FROM stage_page_records WHERE target_id = ${targetId}::uuid
  `)) as unknown as { page_id: string; face_digest: string; link_digest: string; built: boolean }[];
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
    recorded: new Map(
      rows.map((r) => [
        r.page_id,
        { faceDigest: r.face_digest, linkDigest: r.link_digest, built: r.built },
      ]),
    ),
  };
}

/** What the Stage's change consumer collected for the target, and up to which mark. */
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

/** One row of the record a build writes (stage_page_records_pending). */
export interface PendingRecordRow {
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
}

/** Rows per insert: bounded so one statement's parameter stays small. */
const PENDING_CHUNK = 500;

/** Write rows of the record this run built (pending until its Stage finishes). */
export async function writePendingRecords(
  tx: TransactionRunner,
  runId: string,
  targetId: string,
  rows: readonly PendingRecordRow[],
): Promise<void> {
  for (let at = 0; at < rows.length; at += PENDING_CHUNK) {
    const chunk = rows.slice(at, at + PENDING_CHUNK).map((r) => ({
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
    }));
    await tx.execute(sql`
      INSERT INTO stage_page_records_pending
        (run_id, target_id, page_id, removed, face_digest, link_digest, set_face, built, files,
         deps, page_sets, clock, entries)
      SELECT ${runId}::uuid, ${targetId}::uuid, r.page_id, r.removed, r.face_digest,
             r.link_digest, r.set_face, r.built, r.files, r.deps, r.page_sets, r.clock, r.entries
      FROM jsonb_to_recordset((${JSON.stringify(chunk)}::text)::jsonb) AS r(
        page_id uuid, removed boolean, face_digest text, link_digest text, set_face jsonb,
        built boolean, files jsonb, deps text[], page_sets jsonb, clock boolean, entries jsonb)
      ON CONFLICT (run_id, page_id) DO UPDATE SET
        removed = EXCLUDED.removed, face_digest = EXCLUDED.face_digest,
        link_digest = EXCLUDED.link_digest,
        set_face = EXCLUDED.set_face, built = EXCLUDED.built, files = EXCLUDED.files,
        deps = EXCLUDED.deps, page_sets = EXCLUDED.page_sets, clock = EXCLUDED.clock,
        entries = EXCLUDED.entries
    `);
  }
}

/** A built page of the record that this build keeps: its files and entries. */
export interface KeptPage {
  readonly pageId: string;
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
      SELECT page_id::text AS page_id, entries->'observed' AS observed FROM stage_page_records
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
      SELECT page_id::text AS page_id, files, entries FROM stage_page_records
      WHERE target_id = ${targetId}::uuid AND built AND page_id > ${after}::uuid
      ORDER BY page_id LIMIT ${KEPT_CHUNK}
    `)) as unknown as { page_id: string; files: KeptPage["files"]; entries: unknown }[];
    if (rows.length === 0) return;
    after = rows[rows.length - 1]?.page_id ?? after;
    yield rows
      .filter((r) => keep.has(r.page_id))
      .map((r) => ({ pageId: r.page_id, files: r.files, entries: r.entries }));
    if (rows.length < KEPT_CHUNK) return;
  }
}
