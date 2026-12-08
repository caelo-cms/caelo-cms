// SPDX-License-Identifier: MPL-2.0

/**
 * S3 (#1876), review of #1952 — the staged page store's derived counts
 * under the state contract (docs/dev/state-and-changes.md): each commit
 * maintains how many of the store's pages name each chrome part
 * (`stage_chrome_parts.refs`, content_feed_commit.ts); these ops recount
 * it from its source and rebuild the store.
 *
 *   content_feed.check_store    recounts every part's references from the
 *                               store's rows and says what does not add up:
 *                               a miscounted or unnamed part, a part or own
 *                               facts set the store names but no Stage holds.
 *   content_feed.rebuild_store  empties the store, so the next Stage reads
 *                               every page again; full passes wait for it.
 *
 * The rebuild never runs under a Stage or a full pass: a Stage that read
 * the store before it would commit what it kept from a store that is gone,
 * and a pass that walked it would sweep every page as removed. It refuses
 * while a site build runs or a pass is due, and holds the lock every site
 * build's start takes shared ({@link holdFeedStoreStartLock}), so a build
 * that starts meanwhile waits for the empty store.
 */

import { defineOperation, OperationAbortError, type TransactionRunner } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";

/** The two-key advisory lock class of the staged page store's rebuild. */
const FEED_STORE_LOCK_CLASS = 1876;

/**
 * Held shared by every site build's start (`deploy.start_run`) for the
 * rest of its transaction: a rebuild of the store (exclusive) waits for a
 * starting build's row, and a build that starts during a rebuild waits for
 * the empty store.
 */
export async function holdFeedStoreStartLock(tx: TransactionRunner): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${FEED_STORE_LOCK_CLASS}::int, 0)`);
}

/** What a recount of the store found (all zero: the store adds up). */
const storeCheck = z.object({
  pages: z.number().int(),
  parts: z.number().int(),
  /** Parts whose count differs from the pages naming them (a named part the store lacks included). */
  miscounted: z.number().int(),
  /** Parts no page of the store names. */
  unnamed: z.number().int(),
  /** Parts whose facts no Stage's set holds. */
  lostParts: z.number().int(),
  /** Pages whose own facts no Stage's set holds. */
  lostFacts: z.number().int(),
});

/** Recounts the store (see the header); one statement, one snapshot. */
export async function checkFeedStore(tx: TransactionRunner): Promise<z.infer<typeof storeCheck>> {
  const [row] = (await tx.execute(sql`
    WITH named AS (
      SELECT h AS hash, count(*)::int AS n
      FROM stage_pages f CROSS JOIN LATERAL unnest(f.chrome_before || f.chrome_after) AS h
      GROUP BY h
    )
    SELECT
      (SELECT count(*) FROM stage_pages)::int AS pages,
      (SELECT count(*) FROM stage_chrome_parts)::int AS parts,
      (SELECT count(*) FROM named n LEFT JOIN stage_chrome_parts p ON p.hash = n.hash
        WHERE p.refs IS DISTINCT FROM n.n)::int AS miscounted,
      (SELECT count(*) FROM stage_chrome_parts p LEFT JOIN named n ON n.hash = p.hash
        WHERE n.hash IS NULL)::int AS unnamed,
      (SELECT count(*) FROM stage_chrome_parts p LEFT JOIN stage_chrome_part_sets s
         ON s.run_id = p.run_id AND s.hash = p.hash
        WHERE s.hash IS NULL)::int AS lost_parts,
      (SELECT count(*) FROM stage_pages f LEFT JOIN stage_page_sets s
         ON s.run_id = f.run_id AND s.page_id = f.page_id AND s.facts IS NOT NULL
        WHERE s.page_id IS NULL)::int AS lost_facts
  `)) as unknown as {
    pages: number;
    parts: number;
    miscounted: number;
    unnamed: number;
    lost_parts: number;
    lost_facts: number;
  }[];
  return {
    pages: row?.pages ?? 0,
    parts: row?.parts ?? 0,
    miscounted: row?.miscounted ?? 0,
    unnamed: row?.unnamed ?? 0,
    lostParts: row?.lost_parts ?? 0,
    lostFacts: row?.lost_facts ?? 0,
  };
}

export const contentFeedCheckStoreOp = defineOperation({
  name: "content_feed.check_store",
  // Why site-wide: a recount of every part's references reads every page
  // row of the store; it is the check the maintained counts answer to.
  readScope: "site",
  // Why system-only: the store is the host's bookkeeping (see stage_offer);
  // a person or the AI reads the feed's state through content_feed.status.
  actorScope: ["system"],
  readOnly: true,
  database: "cms_admin",
  input: z.object({}).strict(),
  output: storeCheck.extend({ ok: z.boolean() }),
  handler: async (_ctx, _input, tx) => {
    const c = await checkFeedStore(tx);
    return ok({
      ...c,
      ok: c.miscounted === 0 && c.unnamed === 0 && c.lostParts === 0 && c.lostFacts === 0,
    });
  },
});

export const contentFeedRebuildStoreOp = defineOperation({
  name: "content_feed.rebuild_store",
  // Why site-wide: it empties the whole store.
  readScope: "site",
  // Why system-only: see check_store; the next Stage reads every page.
  actorScope: ["system"],
  database: "cms_admin",
  input: z.object({}).strict(),
  output: z.object({ pages: z.number().int(), parts: z.number().int() }),
  handler: async (_ctx, _input, tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${FEED_STORE_LOCK_CLASS}::int, 0)`);
    // The plugins' rows locked: no pass becomes due before this commits.
    const [busy] = (await tx.execute(sql`
      WITH states AS (SELECT pass_digest FROM plugin_feed_states FOR UPDATE)
      SELECT
        (SELECT count(*) FROM states WHERE pass_digest IS NOT NULL)::int AS passes,
        (SELECT count(*) FROM deploy_runs
          WHERE status = 'running' AND build_kind = 'site'
            AND (lease_expires_at IS NULL OR lease_expires_at > clock_timestamp()))::int AS builds
    `)) as unknown as { passes: number; builds: number }[];
    if ((busy?.builds ?? 0) > 0 || (busy?.passes ?? 0) > 0)
      throw new OperationAbortError({
        kind: "HandlerError",
        operation: "content_feed.rebuild_store",
        message: `the staged page store is in use (${busy?.builds ?? 0} site builds running, ${busy?.passes ?? 0} full passes due): rebuild it once they ended (get_stage_status, content_feed.status)`,
        refusal: true,
      });
    const [counts] = (await tx.execute(sql`
      SELECT (SELECT count(*) FROM stage_pages)::int AS pages,
             (SELECT count(*) FROM stage_chrome_parts)::int AS parts
    `)) as unknown as { pages: number; parts: number }[];
    await tx.execute(sql`DELETE FROM stage_chrome_part_sets`);
    await tx.execute(sql`DELETE FROM stage_chrome_parts`);
    await tx.execute(sql`DELETE FROM stage_page_sets`);
    await tx.execute(sql`DELETE FROM stage_pages`);
    await tx.execute(sql`UPDATE stage_page_store SET parts_filled_run_id = NULL WHERE id = true`);
    return ok({ pages: counts?.pages ?? 0, parts: counts?.parts ?? 0 });
  },
});
