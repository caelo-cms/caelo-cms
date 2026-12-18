// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1288 — where a Stage's build stands, in one shape for every
 * surface: the `deploy.stage_status` op returns it, the `get_stage_status`
 * AI / MCP tool and the "still running" answers of `stage_changes` and
 * `get_quality_audit` print it, and Settings → Deployments and the Live
 * Edit Staging menu show it.
 *
 * The time left is an estimate with its basis named, never a default
 * number (CLAUDE.md §2): `eta` is null with `etaUnavailable` saying why
 * when nothing measured supports one.
 */

import { z } from "zod";
import { describeFeedWait } from "./feed-wait.js";

/** Where a Stage run is: waiting, its three steps, or its end. */
export const stagePhaseSchema = z.enum([
  "queued",
  "preparing",
  "building",
  "publishing",
  "succeeded",
  "failed",
]);
export type StagePhase = z.infer<typeof stagePhaseSchema>;

/**
 * What an estimate of the time left rests on:
 * - `this_run_rate`: the pages per second this run has built so far;
 * - `last_successful_run`: how long the recent successful Stages took.
 */
export const stageEtaBasisSchema = z.enum(["this_run_rate", "last_successful_run"]);
export type StageEtaBasis = z.infer<typeof stageEtaBasisSchema>;

/** An estimate of the time a running Stage still needs. */
export const stageEtaSchema = z.object({
  remainingMs: z.number().int().nonnegative(),
  basis: stageEtaBasisSchema,
  /** False when no successful Stage recorded how long publishing takes: the estimate covers the pages only. */
  includesPublish: z.boolean(),
});
export type StageEta = z.infer<typeof stageEtaSchema>;

/** One Stage run (a staging site build) as every status surface shows it. */
export const stageStatusRunSchema = z.object({
  runId: z.string(),
  targetName: z.string(),
  status: z.enum(["queued", "running", "succeeded", "failed"]),
  phase: stagePhaseSchema,
  pagesDone: z.number().int().nonnegative().nullable(),
  pagesTotal: z.number().int().nonnegative().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  /** Run time so far (running) or in total (finished). */
  elapsedMs: z.number().int().nonnegative(),
  /** The failure reason of a failed run. */
  error: z.string().nullable(),
  /** The step a failed run stopped in (`generator`, `publish` …), when recorded. */
  failedPhase: z.string().nullable(),
  eta: stageEtaSchema.nullable(),
  /** Why there is no estimate for a queued or running run; null otherwise. */
  etaUnavailable: z.string().nullable(),
  /**
   * Epic #1872 — what a run that has not started building waits for (the
   * Stage before it still levelling the staging slot it refills, a Publish
   * live copying it). Absent when it waits for nothing.
   */
  waitingFor: z.string().optional(),
  /**
   * #1648 — the search indexes (plugin collections) this Stage built, once
   * its build succeeded: Publish live waits for every one to be ready.
   * Absent for a run that has none (no plugin keeps a collection) or no row yet.
   */
  searchIndexes: z
    .array(
      z.object({
        plugin: z.string(),
        collection: z.string(),
        state: z.enum(["pending", "ready", "failed", "waiting"]),
        error: z.string().nullable(),
        /**
         * #1843 — a waiting index: the plugin re-reading every page (its
         * full pass) it waits for, with its progress, or the error its
         * pass failed with (it retries on every scheduler tick).
         */
        waitsFor: z
          .object({
            slug: z.string(),
            reason: z.enum(["new", "version", "settings", "request", "stage"]).nullable(),
            done: z.number().int().nonnegative(),
            total: z.number().int().nonnegative(),
            error: z.string().nullable(),
          })
          .optional(),
        /**
         * #1776 — a pending index whose job waits for CPU (the capacity
         * ledger's reason, "waits for 2 vCPU: …"). Absent once it runs.
         */
        waitingForCpu: z.string().optional(),
        /**
         * A pending index that embeds passages (semantic search): how many
         * of how many, on how many tasks, and the time left from its pace
         * (null before it can be measured). Absent while it embeds nothing.
         */
        progress: z
          .object({
            embedded: z.number().int().nonnegative(),
            toEmbed: z.number().int().nonnegative(),
            tasks: z.number().int().positive(),
            remainingMs: z.number().int().nonnegative().nullable(),
            /**
             * The project's Cloud Run CPU quota keeps the build on fewer
             * tasks than it would run: how many, the quota, the quota
             * that gives it them, and where.
             */
            limit: z
              .object({
                wantedTasks: z.number().int().positive(),
                quotaVcpu: z.number().int().nonnegative(),
                quotaNeededVcpu: z.number().int().positive(),
                projectId: z.string(),
                region: z.string(),
              })
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});
export type StageStatusRun = z.infer<typeof stageStatusRunSchema>;

/** The quota metric of Cloud Run's regional CPU limit (admin-core run-capacity.ts). */
export const RUN_CPU_QUOTA_METRIC = "run.googleapis.com/cpu_allocation";

/** A duration for people: "45 s", "1 min 40 s", "12 min", "2 h 5 min". */
export function formatStageDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  const rest = s % 60;
  // A large search index on a small CPU quota takes hours (#1764).
  if (min >= 60)
    return min % 60 === 0 ? `${min / 60} h` : `${Math.floor(min / 60)} h ${min % 60} min`;
  if (min >= 10 || rest === 0) return `${min} min`;
  return `${min} min ${rest} s`;
}

const BASIS_TEXT: Record<StageEtaBasis, string> = {
  this_run_rate: "from this run's pace",
  last_successful_run: "from recent successful Stages",
};

/** "about 1 min 40 s left (from this run's pace)", or why there is no estimate. */
export function describeStageEta(run: Pick<StageStatusRun, "eta" | "etaUnavailable">): string {
  if (run.eta) {
    const pagesOnly = run.eta.includesPublish ? "" : ", pages only — publishing time unknown";
    return `about ${formatStageDuration(run.eta.remainingMs)} left (${BASIS_TEXT[run.eta.basis]}${pagesOnly})`;
  }
  return `no estimate: ${run.etaUnavailable ?? "nothing measured yet"}`;
}

/**
 * One line for people and the AI, e.g. "Building pages 812 of 1,904 —
 * about 1 min 40 s left (from this run's pace)" or "Failed in generator
 * after 1 min 34 s: <reason>".
 */
type SearchIndexStatus = NonNullable<StageStatusRun["searchIndexes"]>[number];

/**
 * A pending index's embedding for people and the AI: "semantic search
 * 2,400 of 5,152 passages on 4 tasks, about 3 min left"; "" while it
 * embeds nothing. When the project's CPU quota keeps it narrow, it says
 * so and what would make it faster, so the AI can tell the operator
 * without another look.
 */
export function describeSearchIndexProgress(p: SearchIndexStatus["progress"]): string {
  if (!p || p.toEmbed === 0) return "";
  const n = (v: number) => v.toLocaleString("en-US");
  const tasks = p.tasks > 1 ? ` on ${p.tasks} tasks` : p.limit ? " on 1 task" : "";
  const left =
    p.embedded >= p.toEmbed
      ? "writing the index"
      : p.remainingMs === null
        ? "time left not measured yet"
        : `about ${formatStageDuration(p.remainingMs)} left`;
  const limit = p.limit
    ? ` (the Cloud Run CPU quota of project ${p.limit.projectId}, ${p.limit.quotaVcpu} vCPU in ${p.limit.region}, keeps it below the ${p.limit.wantedTasks} tasks it would run; raised to ${p.limit.quotaNeededVcpu} vCPU in the Google Cloud console's Quotas page, "${RUN_CPU_QUOTA_METRIC}", it runs on ${p.limit.wantedTasks} between quality checks from the next Stage on; Settings → Deployments → Job capacity has the steps)`
    : "";
  return `semantic search ${n(p.embedded)} of ${n(p.toEmbed)} passages${tasks}${limit}, ${left}`;
}

/** One pending index: "site-search/pages: semantic search 2,400 of 5,152 passages …". */
export function describePendingSearchIndex(i: SearchIndexStatus): string {
  const name = `${i.plugin}/${i.collection}`;
  if (i.waitingForCpu) return `${name}: not started yet, its job ${i.waitingForCpu}`;
  const progress = describeSearchIndexProgress(i.progress);
  return progress ? `${name}: ${progress}` : name;
}

/** The search indexes' part of a succeeded Stage's line ("" without any). */
function describeSearchIndexes(run: StageStatusRun): string {
  const indexes = run.searchIndexes ?? [];
  if (indexes.length === 0) return "";
  const failed = indexes.filter((i) => i.state === "failed");
  const pending = indexes.filter((i) => i.state === "pending");
  const waiting = indexes.filter((i) => i.state === "waiting");
  if (failed.length > 0)
    return `; search index FAILED (${failed.map((i) => `${i.plugin}/${i.collection}: ${i.error ?? "no reason recorded"}`).join("; ")}) — Publish live is refused until a Stage builds it`;
  if (waiting.length > 0)
    return `; search index waits (${waiting.map(describeWaitingSearchIndex).join("; ")}) — it is built when that is done, and Publish live waits for it; no new Stage is needed`;
  if (pending.length > 0)
    return `; search index still building (${pending.map(describePendingSearchIndex).join("; ")}) — Publish live waits for it`;
  return "; search index ready";
}

/** One waiting index: "site-search/pages: site-search is re-checking 331 pages …". */
export function describeWaitingSearchIndex(i: SearchIndexStatus): string {
  const name = `${i.plugin}/${i.collection}`;
  const w = i.waitsFor;
  if (!w) return `${name}: waits for ${i.plugin} to re-check every page`;
  if (w.error)
    return `${name}: waits for ${w.slug}, whose re-check of every page failed (${w.error}) and retries on every scheduler tick — get_plugin shows its health`;
  return `${name}: waits for ${describeFeedWait([w])}`;
}

/** Whether a succeeded Stage still waits for a search index (Publish live is closed until then). */
export function searchIndexPending(run: StageStatusRun): boolean {
  return (run.searchIndexes ?? []).some((i) => i.state === "pending" || i.state === "waiting");
}

export function describeStageRun(run: StageStatusRun): string {
  const n = (v: number) => v.toLocaleString("en-US");
  switch (run.phase) {
    case "queued":
      return `Queued — ${describeStageEta(run)}`;
    case "preparing":
      return run.waitingFor
        ? `Waiting before the build (${formatStageDuration(run.elapsedMs)} so far): ${run.waitingFor}`
        : `Preparing the build (${formatStageDuration(run.elapsedMs)} so far) — ${describeStageEta(run)}`;
    case "building":
      return `Building pages ${n(run.pagesDone ?? 0)} of ${n(run.pagesTotal ?? 0)} — ${describeStageEta(run)}`;
    case "publishing":
      return `All ${n(run.pagesTotal ?? 0)} pages built, publishing to staging — ${describeStageEta(run)}`;
    case "succeeded":
      return `Succeeded in ${formatStageDuration(run.elapsedMs)}${run.pagesTotal === null ? "" : ` (${n(run.pagesTotal)} pages)`}${describeSearchIndexes(run)}`;
    case "failed":
      return `Failed${run.failedPhase ? ` in ${run.failedPhase}` : ""} after ${formatStageDuration(run.elapsedMs)}: ${run.error ?? "no reason recorded"}`;
  }
}
