// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1107 — `pages.first_published_at` (docs/lists.md §5): the moment a
 * page first went live. Page queries order "latest news" by it, so it is
 * set by Publish live (a successful production build or promote) and by
 * nothing else — never by the AI, never by a Stage.
 *
 * The pages stamped are the live, published pages that existed when the
 * shipped build was rendered (`builtAt`): a page created or published after
 * that build is not in it and is stamped by the next Publish live.
 *
 * The value is the date that build showed as the page's first publication
 * (#1954): its last content change, never later than the build's run start
 * (`notLiveDate`), so a new article's date and its place in "latest news"
 * in the shipped HTML match what is stored (#1121 review). For a page the
 * build recorded (an indexable page 1) that is the `changed_at` of its
 * `added` change: what the Stage recorded (`staged_page_changes`) for a
 * Publish live, what the build reported for an Owner's production build.
 * Any other page (noindex, the not-found page) gets
 * `least(updated_at, started_at)` now, which is the date the build showed
 * unless the page was edited between the build and Publish live: a noindex
 * page edited then stores a date up to that edit later than it showed.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { jsonbParam } from "../../sql-helpers.js";

/** Where the dates a build showed for the pages it published first are read. */
export type FirstPublishedDates =
  /** What the Stage recorded for Publish live (`staged_page_changes`). */
  | { readonly from: "staged" }
  /** What an Owner's production build reported, which no Stage recorded. */
  | {
      readonly from: "build";
      readonly changes: readonly {
        readonly pageId: string;
        readonly kind: string;
        readonly changedAt: string;
      }[];
    };

/** The pages a stamp may touch: published main-line pages never live, in the shipped build. */
const STAMPABLE = sql`p.first_published_at IS NULL
       AND p.chat_branch_id IS NULL
       AND p.deleted_at IS NULL
       AND p.status = 'published'`;

/**
 * Stamp every page the shipped build contains that was never live before,
 * with the date the build showed for it (see the file header).
 *
 * @returns the pages stamped, with their path: the pages this release ships
 *   for the first time (#1517: they take their URL over from a redirect
 *   rule, `takeOverRedirectsOnFirstPublishedPages`).
 */
export async function stampFirstPublished(
  tx: TransactionRunner,
  builtAtRunId: string,
  dates: FirstPublishedDates,
): Promise<{ id: string; path: string }[]> {
  // The recorded pages: the date their `added` change carries.
  const recorded =
    dates.from === "staged"
      ? sql`SELECT c.page_id, c.changed_at FROM staged_page_changes c
             WHERE c.run_id = r.id AND c.kind = 'added'
            UNION ALL
            -- Epic #1872 — a Stage the pipeline built keeps its changes by
            -- generation (stage/pipeline/staged-changes.ts).
            SELECT c.page_id, c.changed_at
              FROM stage_pipeline_gens g
              JOIN stage_pipeline_changes c
                ON c.target_id = g.target_id AND c.gen_from <= g.gen
               AND (c.gen_to IS NULL OR c.gen_to > g.gen)
             WHERE g.run_id = r.id AND c.kind = 'added'`
      : sql`SELECT x.page_id, x.changed_at
              FROM jsonb_to_recordset(${jsonbParam(
                dates.changes
                  .filter((c) => c.kind === "added")
                  .map((c) => ({ page_id: c.pageId, changed_at: c.changedAt })),
              )}) AS x(page_id uuid, changed_at timestamptz)`;
  const shown = (await tx.execute(sql`
    UPDATE pages p
       SET first_published_at = s.changed_at
      FROM deploy_runs r CROSS JOIN LATERAL (${recorded}) s
     WHERE r.id = ${builtAtRunId}::uuid
       AND s.page_id = p.id
       AND ${STAMPABLE}
       AND p.created_at <= r.started_at
    RETURNING p.id::text AS id, p.current_path AS path
  `)) as unknown as { id: string; path: string }[];
  // Every other page of the build: what it showed, as far as it is known
  // now (the file header); in milliseconds, as the build's dates are.
  const rest = (await tx.execute(sql`
    UPDATE pages p
       SET first_published_at = date_trunc('milliseconds', least(p.updated_at, r.started_at))
      FROM deploy_runs r
     WHERE r.id = ${builtAtRunId}::uuid
       AND ${STAMPABLE}
       AND p.created_at <= r.started_at
    RETURNING p.id::text AS id, p.current_path AS path
  `)) as unknown as { id: string; path: string }[];
  return [...shown, ...rest];
}

/**
 * `deploy_runs.started_at` of `runId` as ISO: the build's run start
 * (`publishAt`), the latest date it shows for content that is not live yet
 * (#1954, `notLiveDate`). Throws when the run does not exist — a build
 * always runs inside a recorded run.
 */
export async function deployRunStartedAt(tx: TransactionRunner, runId: string): Promise<string> {
  const rows = (await tx.execute(sql`
    SELECT started_at FROM deploy_runs WHERE id = ${runId}::uuid
  `)) as unknown as { started_at: string | Date }[];
  const v = rows[0]?.started_at;
  if (v === undefined)
    throw new Error(`deploy run ${runId} not found — cannot date first publication`);
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}
