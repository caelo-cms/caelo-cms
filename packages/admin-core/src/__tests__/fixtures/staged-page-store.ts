// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the staged page store as a committed Stage leaves it, for tests
 * that fill it by SQL instead of building pages: a Stage of the staging
 * target, the facts set it read of each page (`stage_page_fact_sets`) and
 * the store row that names the set (`stage_page_facts`). One place for the
 * store's shape, so a test seeds what the commit would have written.
 */

/** The statements a seed runs: a Bun SQL transaction as `sqlSystem` hands it. */
type Tx = Bun.SQL;

/** One staged page as a Stage read it. */
export interface StoredPage {
  readonly pageId: string;
  readonly sourceHash: string;
  readonly factsHash: string;
  readonly facts: unknown;
  readonly auditHash: string;
  readonly audit: unknown;
  /** Its placements with their counts; none by default. */
  readonly placements?: readonly (readonly [string, number])[];
}

/**
 * A succeeded Stage of the staging target, for seeded facts sets to belong
 * to.
 *
 * @returns the Stage's run id
 */
export async function seedStageRun(tx: Tx, actorId: string): Promise<string> {
  const [run] = (await tx`
    INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
    SELECT t.id, ${actorId}::uuid, 'succeeded', now(), now() FROM deploy_targets t
    WHERE t.name = 'staging' RETURNING id::text AS id`) as { id: string }[];
  if (!run) throw new Error("seedStageRun: no staging deploy target");
  return run.id;
}

/** `pages` in the store as Stage `runId` committed them: its facts sets and the rows naming them. */
export async function seedStoredPages(
  tx: Tx,
  runId: string,
  pages: readonly StoredPage[],
): Promise<void> {
  if (pages.length === 0) return;
  const rows = JSON.stringify(
    pages.map((p) => ({
      page_id: p.pageId,
      source_hash: p.sourceHash,
      facts_hash: p.factsHash,
      facts: p.facts,
      audit_hash: p.auditHash,
      audit_facts: p.audit,
      placements: p.placements ?? [],
    })),
  );
  await tx`
    INSERT INTO stage_page_fact_sets (run_id, page_id, source_hash, facts_hash, facts, audit_hash, audit_facts, placements)
    SELECT ${runId}::uuid, x.page_id, x.source_hash, x.facts_hash, x.facts, x.audit_hash, x.audit_facts, x.placements
    FROM jsonb_to_recordset(${rows}::text::jsonb)
      AS x(page_id uuid, source_hash text, facts_hash text, facts jsonb, audit_hash text, audit_facts jsonb, placements jsonb)`;
  await tx`
    INSERT INTO stage_page_facts (page_id, run_id, source_hash, facts_hash, audit_hash, placements)
    SELECT x.page_id, ${runId}::uuid, x.source_hash, x.facts_hash, x.audit_hash, x.placements
    FROM jsonb_to_recordset(${rows}::text::jsonb)
      AS x(page_id uuid, source_hash text, facts_hash text, audit_hash text, placements jsonb)`;
}

/** Empties the store: its rows, every Stage's facts sets and its chrome parts. */
export async function clearStagedPageStore(tx: Tx): Promise<void> {
  await tx`DELETE FROM stage_page_facts`;
  await tx`DELETE FROM stage_page_fact_sets`;
  await tx`DELETE FROM stage_chrome_parts`;
  await tx`DELETE FROM stage_chrome_part_sets`;
}
