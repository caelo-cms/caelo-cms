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
 * while a site build runs or a pass is due, then takes, without waiting
 * for any, the lock every site build's start takes shared
 * ({@link holdFeedStoreStartLock}), the plugins' feed states and the
 * store's tables, and checks again: a build that starts meanwhile waits
 * for the empty store. It empties the tables with TRUNCATE.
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
    const refuse = (why: string): never => {
      throw new OperationAbortError({
        kind: "HandlerError",
        operation: "content_feed.rebuild_store",
        message: `the staged page store is in use (${why}): rebuild it once that ended (get_stage_status, content_feed.status)`,
        refusal: true,
      });
    };
    // What would read the store meanwhile: a site build (its commit) or a
    // full pass (its sweep would take every page for removed).
    const inUse = async (): Promise<string | null> => {
      // One row per subscribing plugin: read whole and counted here (a
      // filter on it would be an unindexed scan of a table this small).
      const [busy] = (await tx.execute(sql`
        SELECT
          (SELECT coalesce(array_agg(pass_digest), '{}') FROM plugin_feed_states) AS passes,
          (SELECT count(*) FROM deploy_runs
            WHERE status = 'running' AND build_kind = 'site'
              AND (lease_expires_at IS NULL OR lease_expires_at > clock_timestamp()))::int AS builds
      `)) as unknown as { passes: (string | null)[]; builds: number }[];
      const builds = busy?.builds ?? 0;
      const passes = (busy?.passes ?? []).filter((d) => d !== null).length;
      return builds > 0 || passes > 0
        ? `${builds} site builds running, ${passes} full passes due`
        : null;
    };
    const first = await inUse();
    if (first !== null) refuse(first);
    // Then the locks, none waited for (review of #1952: a lock taken while
    // a Stage commits could deadlock with it): the build starts' lock, the
    // plugins' feed states (no pass becomes due before this commits) and
    // the store's tables. One taken elsewhere refuses, to be tried again.
    await tx.execute(sql`SAVEPOINT caelo_rebuild_store`);
    try {
      const [lock] = (await tx.execute(
        sql`SELECT pg_try_advisory_xact_lock(${FEED_STORE_LOCK_CLASS}::int, 0) AS got`,
      )) as unknown as { got: boolean }[];
      if (lock?.got !== true) throw new Error("a site build is starting");
      await tx.execute(sql`LOCK TABLE plugin_feed_states IN SHARE MODE NOWAIT`);
      await tx.execute(
        sql`LOCK TABLE stage_pages, stage_page_sets, stage_chrome_parts, stage_chrome_part_sets IN ACCESS EXCLUSIVE MODE NOWAIT`,
      );
    } catch (e) {
      await tx.execute(sql`ROLLBACK TO SAVEPOINT caelo_rebuild_store`);
      refuse(
        e instanceof Error && e.message === "a site build is starting"
          ? e.message
          : "a Stage or a pass holds it",
      );
    }
    await tx.execute(sql`RELEASE SAVEPOINT caelo_rebuild_store`);
    // Under the locks: a build that started or a pass that came due before them.
    const again = await inUse();
    if (again !== null) refuse(again);
    const [counts] = (await tx.execute(sql`
      SELECT (SELECT count(*) FROM stage_pages)::int AS pages,
             (SELECT count(*) FROM stage_chrome_parts)::int AS parts
    `)) as unknown as { pages: number; parts: number }[];
    // TRUNCATE (the tables' owner runs the admin, as it runs the
    // migrations): constant time and next to no WAL at 50,000 pages, where
    // a DELETE wrote every row's dead version (about 1.3 GB). Row-level
    // security does not apply to it; nothing but these system tables goes.
    await tx.execute(
      sql`TRUNCATE stage_pages, stage_page_sets, stage_chrome_parts, stage_chrome_part_sets`,
    );
    await tx.execute(sql`UPDATE stage_page_store SET parts_filled_run_id = NULL WHERE id = true`);
    return ok({ pages: counts?.pages ?? 0, parts: counts?.parts ?? 0 });
  },
});
