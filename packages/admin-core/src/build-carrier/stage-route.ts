// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — where a Stage builds: in the request of whoever asked for it,
 * or in a build carrier (maintainer decision 2026-12-17).
 *
 * A carrier job took 11 to 30 s to start on the 0.12.38-rc.1 cloud test
 * before a Stage could begin (its build then took 10 to 25 s for one page).
 * A Stage the admin's own child renders is that short, so it runs in the
 * caller's request, without a warning. Only a Stage that needs the render
 * job (`RENDER_JOB_FROM_PAGES` pages or more, docs/dev/render-job.md) runs
 * minutes, and goes through the carrier, which keeps it going when a tab
 * closes or an agent's call ends.
 *
 * The decision is made before the Stage merges anything, from what the
 * database already holds, in well under a second
 * (`deploy.stage_route`, ops/stage_route.ts): the pages the last Stage
 * built, the build record's state, the changes waiting for the Stage and
 * the pages that read them. It is an estimate of the plan, not the plan
 * (that runs after the merge): it counts the pages that read a changed
 * entity directly and leaves out what a changed page set reaches. Wrong
 * either way it costs time, never a build: a Stage estimated as large waits
 * for its carrier as every Stage did before, and one estimated as small
 * that renders in the job runs in the caller's request, which stops it when
 * that request ends, with the reason.
 */

import { RENDER_JOB_FROM_PAGES } from "../stage/pipeline/cloud-run-shard-launcher.js";

/** Pages a Stage builds again although no change reached them (the sample check). */
const SAMPLE_PAGES = 5;

/** What the route is decided from (ops/stage_route.ts reads it). */
export interface StageRouteFacts {
  /** How many staging targets the site has: a Stage builds the one. */
  readonly stagingTargets: number;
  /** The pages the last succeeded Stage built; null: no Stage succeeded yet. */
  readonly lastStagedPages: number | null;
  /** Pages the Stage's chats would add or change (an upper bound on new pages). */
  readonly pendingPages: number;
  /** "Build everything again". */
  readonly rebuildAll: boolean;
  /** Whether the Stage builds on the pipeline (no plugin active, the pipeline on). */
  readonly onPipeline: boolean;
  /**
   * Why the next Stage builds every page by its record (none yet, another
   * release's, of another run than staging serves); null: it plans from it.
   */
  readonly recordUnusable: string | null;
  /** A change waiting for the Stage that the record cannot follow page by page; null: none. */
  readonly unfollowed: string | null;
  /** The pages that read the waiting changes, counted up to the threshold. */
  readonly readers: number;
}

/** Where a Stage builds, and why (for the run's log). */
export interface StageRoute {
  readonly inRequest: boolean;
  readonly why: string;
}

/**
 * Decide the route from the facts (see the file comment). Pure.
 *
 * @example
 *   decideStageRoute({ stagingTargets: 1, lastStagedPages: 50_000, pendingPages: 1,
 *     rebuildAll: false, onPipeline: true, recordUnusable: null, unfollowed: null,
 *     readers: 1 }) // → { inRequest: true, why: "… reach about 1 of 50,001 pages …" }
 */
export function decideStageRoute(f: StageRouteFacts): StageRoute {
  const carrier = (why: string): StageRoute => ({ inRequest: false, why });
  const here = (why: string): StageRoute => ({ inRequest: true, why });
  const fmt = (n: number) => n.toLocaleString("en-US");
  if (f.stagingTargets !== 1) {
    return carrier(`the site has ${f.stagingTargets} staging targets; the Stage decides which`);
  }
  if (f.lastStagedPages === null) return carrier("the first Stage builds every page");
  const pages = f.lastStagedPages + f.pendingPages;
  if (pages + SAMPLE_PAGES < RENDER_JOB_FROM_PAGES) {
    return here(
      `the site has about ${fmt(pages)} pages, fewer than the ${fmt(RENDER_JOB_FROM_PAGES)} from which a Stage renders in the render job`,
    );
  }
  if (f.rebuildAll) return carrier(`"Build everything again" renders all ${fmt(pages)} pages`);
  if (!f.onPipeline) {
    return carrier(
      "an active plugin builds the Stage in the generator, whose reach is not estimated here",
    );
  }
  if (f.recordUnusable !== null) return carrier(`every page is built: ${f.recordUnusable}`);
  if (f.unfollowed !== null) return carrier(f.unfollowed);
  if (f.readers + SAMPLE_PAGES >= RENDER_JOB_FROM_PAGES) {
    return carrier(`the changes reach ${fmt(f.readers)} pages or more`);
  }
  return here(
    `the changes reach about ${fmt(f.readers)} of ${fmt(pages)} pages, fewer than the ${fmt(RENDER_JOB_FROM_PAGES)} from which a Stage renders in the render job`,
  );
}

export { RENDER_JOB_FROM_PAGES, SAMPLE_PAGES };
