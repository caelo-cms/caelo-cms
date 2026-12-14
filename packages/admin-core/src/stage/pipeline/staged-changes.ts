// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what a Stage changes against the live
 * record, kept by generation (migration 1212; docs/dev/stage-pipeline.md,
 * "The record"; docs/dev/search-engine-feed.md for what the set is).
 *
 * A Stage keeps every page that differs from what is live, for the Publish
 * live that ships it. The generator's Stage writes that set whole
 * (`staged_page_changes`, a row per page and run). A pipeline Stage writes
 * only what moved since the Stage before: a row is valid from `gen_from`
 * until `gen_to`, and a Stage of generation `gen` closes a page's row and
 * writes a new one only when the page's change is another one.
 *
 * Which pages can have another change than before: the ones the Stage
 * rendered or dropped, as long as the live record is the one the Stage
 * before compared with (a kept page shows what it showed, and live is what
 * it was). When the live record moved (a Publish live or a rollback in
 * between) or the Stage rendered every page, every page's change is
 * compared.
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import type { BuildSearchFeed, PageChange } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

const INSERT_BATCH = 2_000;

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

/** One change as its row holds it, for comparing. */
function rowKey(c: PageChange): string {
  return JSON.stringify([
    c.kind,
    c.url,
    c.fingerprint,
    c.fingerprintVersion,
    c.pluginFingerprint,
    c.title,
    c.summary,
    c.prevUrl,
    iso(c.changedAt),
  ]);
}

interface ChangeRow {
  page_id: string;
  kind: PageChange["kind"];
  url: string | null;
  fingerprint: string | null;
  fingerprint_version: number | string;
  plugin_fingerprint: string | null;
  title: string | null;
  summary: string | null;
  prev_url: string | null;
  changed_at: string | Date;
}

const changeOf = (r: ChangeRow): PageChange => ({
  pageId: r.page_id,
  kind: r.kind,
  url: r.url,
  fingerprint: r.fingerprint,
  fingerprintVersion: Number(r.fingerprint_version),
  pluginFingerprint: r.plugin_fingerprint,
  title: r.title,
  summary: r.summary,
  prevUrl: r.prev_url,
  changedAt: iso(r.changed_at),
});

const COLUMNS = sql`c.page_id::text AS page_id, c.kind, c.url, c.fingerprint, c.fingerprint_version,
       c.plugin_fingerprint, c.title, c.summary, c.prev_url, c.changed_at`;

/**
 * Record what the Stage of run `runId` (generation `gen`) changes against
 * live, in the transaction that commits the Stage.
 *
 * @param args.touched the pages the Stage rendered or dropped; null: every
 *   page is compared (it rendered every page).
 */
export async function recordPipelineChanges(
  tx: TransactionRunner,
  args: {
    readonly runId: string;
    readonly targetId: string;
    readonly gen: number;
    readonly feed: BuildSearchFeed;
    readonly touched: readonly string[] | null;
  },
): Promise<void> {
  const { runId, targetId, gen, feed } = args;
  const [before] = (await tx.execute(sql`
    SELECT g.live_base::text AS live_base FROM stage_pipeline_gens g
    WHERE g.target_id = ${targetId}::uuid AND g.gen = ${gen - 1}
  `)) as unknown as { live_base: string | null }[];
  const sameLive =
    before !== undefined &&
    (before.live_base === null ? null : Number(before.live_base)) === feed.base;
  const scope = sameLive && args.touched !== null ? new Set(args.touched) : null;

  // The rows that hold now, of the pages that may have another change.
  const held = new Map<string, string>();
  const read = async (pages: readonly string[] | null): Promise<void> => {
    const rows = (await tx.execute(sql`
      SELECT ${COLUMNS} FROM stage_pipeline_changes c
      WHERE c.target_id = ${targetId}::uuid AND c.gen_to IS NULL
        ${pages === null ? sql`` : sql`AND c.page_id = ANY(${uuidArray(pages)})`}
    `)) as unknown as ChangeRow[];
    for (const r of rows) held.set(r.page_id, rowKey(changeOf(r)));
  };
  if (scope === null) await read(null);
  else {
    const ids = [...scope];
    for (let at = 0; at < ids.length; at += INSERT_BATCH) {
      await read(ids.slice(at, at + INSERT_BATCH));
    }
  }

  const close: string[] = [];
  const write: PageChange[] = [];
  const now = new Set<string>();
  for (const c of feed.changes) {
    if (scope !== null && !scope.has(c.pageId)) continue;
    now.add(c.pageId);
    const was = held.get(c.pageId);
    if (was === rowKey(c)) continue;
    if (was !== undefined) close.push(c.pageId);
    write.push(c);
  }
  // A page that had a change and has none now (it equals live again).
  for (const pageId of held.keys()) if (!now.has(pageId)) close.push(pageId);

  for (let at = 0; at < close.length; at += INSERT_BATCH) {
    await tx.execute(sql`
      UPDATE stage_pipeline_changes SET gen_to = ${gen}
      WHERE target_id = ${targetId}::uuid AND gen_to IS NULL
        AND page_id = ANY(${uuidArray(close.slice(at, at + INSERT_BATCH))})
    `);
  }
  for (let at = 0; at < write.length; at += INSERT_BATCH) {
    const batch = write.slice(at, at + INSERT_BATCH).map((c) => ({
      page_id: c.pageId,
      kind: c.kind,
      url: c.url,
      fingerprint: c.fingerprint,
      fingerprint_version: c.fingerprintVersion,
      plugin_fingerprint: c.pluginFingerprint,
      title: c.title,
      summary: c.summary,
      prev_url: c.prevUrl,
      changed_at: c.changedAt,
    }));
    await tx.execute(sql`
      INSERT INTO stage_pipeline_changes
        (target_id, page_id, gen_from, kind, url, fingerprint, fingerprint_version,
         plugin_fingerprint, title, summary, prev_url, changed_at)
      SELECT ${targetId}::uuid, x.page_id, ${gen}, x.kind, x.url, x.fingerprint,
             x.fingerprint_version, x.plugin_fingerprint, x.title, x.summary, x.prev_url,
             x.changed_at
      FROM jsonb_to_recordset((${JSON.stringify(batch)}::text)::jsonb) AS x(
        page_id uuid, kind text, url text, fingerprint text, fingerprint_version smallint,
        plugin_fingerprint text, title text, summary text, prev_url text, changed_at timestamptz
      )
    `);
  }
  await tx.execute(sql`
    INSERT INTO stage_pipeline_gens (run_id, target_id, gen, live_base)
    VALUES (${runId}::uuid, ${targetId}::uuid, ${gen}, ${feed.base})
  `);

  // The spans nothing reads any more: the two newest Stages keep theirs,
  // and so does a Stage a running Publish live ships.
  const [oldest] = (await tx.execute(sql`
    SELECT least(${gen - 1}, coalesce(min(g.gen), ${gen - 1}))::text AS gen
    FROM stage_pipeline_gens g
    WHERE g.target_id = ${targetId}::uuid
      AND g.run_id IN (
        SELECT r.promoted_from_run_id FROM deploy_runs r
        WHERE r.status = 'running' AND r.promoted_from_run_id IS NOT NULL
      )
  `)) as unknown as { gen: string }[];
  const keepFrom = Number(oldest?.gen ?? gen - 1);
  await tx.execute(sql`
    DELETE FROM stage_pipeline_changes
    WHERE target_id = ${targetId}::uuid AND gen_to IS NOT NULL AND gen_to <= ${keepFrom}
  `);
  await tx.execute(sql`
    DELETE FROM stage_pipeline_gens WHERE target_id = ${targetId}::uuid AND gen < ${keepFrom}
  `);
  await tx.execute(sql`
    UPDATE deploy_runs
    SET live_versions_base = ${feed.base},
        feed_url = ${feed.feedUrl},
        indexnow_key = ${feed.indexNowKey},
        page_changes_recorded = true
    WHERE id = ${runId}::uuid
  `);
}

/**
 * What the pipeline Stage of run `runId` changes against live, or null
 * when the run is no pipeline Stage (the generator's Stages keep theirs in
 * `staged_page_changes`).
 */
export async function readPipelineChanges(
  tx: TransactionRunner,
  runId: string,
): Promise<readonly PageChange[] | null> {
  const [stage] = (await tx.execute(sql`
    SELECT g.target_id::text AS target_id, g.gen::text AS gen
    FROM stage_pipeline_gens g WHERE g.run_id = ${runId}::uuid
  `)) as unknown as { target_id: string; gen: string }[];
  if (stage === undefined) return null;
  const gen = Number(stage.gen);
  const rows = (await tx.execute(sql`
    SELECT ${COLUMNS} FROM stage_pipeline_changes c
    WHERE c.target_id = ${stage.target_id}::uuid
      AND c.gen_from <= ${gen} AND (c.gen_to IS NULL OR c.gen_to > ${gen})
    ORDER BY c.page_id
  `)) as unknown as ChangeRow[];
  return rows.map(changeOf);
}
