// SPDX-License-Identifier: MPL-2.0

/**
 * How a Stage's audit spends its job's run (#1906 review): the audit job
 * (`JOB_TIMING.quality_audit.maxRunSeconds`) runs the findings checks over
 * every page, then Lighthouse with the browser's pass over each audited
 * page, then the rendered checks and its reports. Every phase but the
 * findings checks has a ceiling that does not grow with the site, so they
 * are reserved first and the findings checks get the rest as a deadline
 * (checks/runner.ts): a check call that would run past it is not started,
 * and is a loud check error, instead of the job being killed mid-report.
 */

import { JOB_TIMING } from "../reporting-jobs/protocol.js";
import { auditTimeoutMs } from "./lighthouse-runner.js";
import { parallelAuditTimeoutMs } from "./parallel-runner.js";
import { MEDIAN_RUNS } from "./run-selection.js";

/**
 * What the audit keeps for its end: the rendered checks (each call at most
 * `MAX_CHECK_CALL_TIMEOUT_MS`, 5 minutes), the text findings, and the
 * reports that record the result (each at most its report timeout).
 */
export const AUDIT_FINISH_RESERVE_MS = 10 * 60_000;

/**
 * The longest Lighthouse may take for `pages` pages of `performanceRuns`
 * runs each, at any CPU the capacity ledger grants, down to one task: the
 * parallel tasks' first batch and the confirmation batch (runs up to
 * `MEDIAN_RUNS` per page), or the in-process child's own timeout, whichever
 * is longer. Pure.
 */
export function lighthouseCeilingMs(pages: number, performanceRuns: number): number {
  if (pages === 0) return 0;
  const first = Array.from({ length: pages * performanceRuns }, (_, k) => ({
    categories: k % performanceRuns === 0 ? ("all" as const) : ("performance" as const),
  }));
  const again = pages * Math.max(0, MEDIAN_RUNS - performanceRuns);
  const confirmation = Array.from({ length: again }, () => ({
    categories: "performance" as const,
  }));
  const parallel =
    parallelAuditTimeoutMs(first, 1) + (again > 0 ? parallelAuditTimeoutMs(confirmation, 1) : 0);
  const inProcess = auditTimeoutMs({
    pages: Array.from({ length: pages }, () => ({ pageId: "", url: "" })),
    performanceRuns,
  });
  return Math.max(parallel, inProcess);
}

/**
 * When the findings checks must have ended, for an audit that started at
 * `startedAt` (epoch ms): the job's run, less Lighthouse's ceiling and the
 * finish reserve. Pure.
 */
export function findingChecksDeadline(
  startedAt: number,
  pages: number,
  performanceRuns: number,
): number {
  return (
    startedAt +
    JOB_TIMING.quality_audit.maxRunSeconds * 1000 -
    lighthouseCeilingMs(pages, performanceRuns) -
    AUDIT_FINISH_RESERVE_MS
  );
}
