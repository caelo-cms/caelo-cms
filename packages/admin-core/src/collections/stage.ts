// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1644 (R1 #1647, R2 #1648) — what a Stage does for page output and
 * collections once its build is recorded: commit the content feed's deliveries,
 * plan the run's collection releases and start the index job; and what it
 * undoes when the build fails.
 *
 * Both steps run after `deploy.finish_trigger`, as the system, in their own
 * transactions. An admin that dies between them leaves deliveries pending
 * (the next Stage sends those pages again) or a run without collection
 * releases (Publish live refuses it and asks for a new Stage): never a run
 * that serves an index it did not build.
 */

import { forgetFeedStageRun } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { EMBEDDING_MODEL_IDS, type ExecutionContext, embeddingModel } from "@caelo-cms/shared";
import { describeError } from "../ai/tools/_describe-error.js";
import type { AdminJobDeps } from "../reporting-jobs/kind.js";
import { startReportingJob } from "../reporting-jobs/launcher.js";
import { activeCollections } from "./ops.js";

/** Observers whose page output failed in this Stage, as the build reported them. */
export interface FailedObserver {
  readonly pluginId: string;
  readonly error: string;
}

/** The value at a dotted config path (`semantic.model`), or undefined. */
function valueAt(values: Record<string, unknown>, path: string): unknown {
  let at: unknown = values;
  for (const part of path.split(".")) {
    if (typeof at !== "object" || at === null) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

/**
 * #1650 — the embedding model each collection's configuration names for
 * this Stage (its `vectorModelConfig` leaf), read once per plugin on main,
 * which the Stage just built. A model the catalog no longer has fails that
 * plugin's index loudly instead of indexing without vectors.
 */
async function configuredVectorModels(
  deps: AdminJobDeps,
  sys: ExecutionContext,
): Promise<{
  models: { pluginId: string; collection: string; model: string | null }[];
  failed: FailedObserver[];
}> {
  const models: { pluginId: string; collection: string; model: string | null }[] = [];
  const failed: FailedObserver[] = [];
  const bySlug = new Map<string, Record<string, unknown> | Error>();
  for (const c of activeCollections()) {
    const path = c.decl.vectorModelConfig;
    if (path === undefined) continue;
    let values = bySlug.get(c.slug);
    if (values === undefined) {
      const r = await execute(deps.registry, deps.adapter, sys, "plugin_config.get", {
        pluginSlug: c.slug,
      });
      values = r.ok
        ? (r.value as { values: Record<string, unknown> }).values
        : new Error(describeError(r.error));
      bySlug.set(c.slug, values);
    }
    if (values instanceof Error) {
      failed.push({
        pluginId: c.pluginId,
        error: `its configuration could not be read for the embedding model (${values.message})`,
      });
      continue;
    }
    const model = valueAt(values, path);
    if (model === null || model === undefined) {
      models.push({ pluginId: c.pluginId, collection: c.collection, model: null });
    } else if (typeof model === "string" && embeddingModel(model)) {
      models.push({ pluginId: c.pluginId, collection: c.collection, model });
    } else {
      failed.push({
        pluginId: c.pluginId,
        error: `its configuration (${path}) names the embedding model ${JSON.stringify(model)}, which this release's catalog does not have (${EMBEDDING_MODEL_IDS.join(", ")}): pick one in Settings → Plugin settings, or turn semantic search off, and Stage again`,
      });
    }
  }
  return { models, failed };
}

/**
 * After a successful Stage: plan the index and commit the page output (one
 * transaction, Stages in build order), start the index job. Returns a note
 * for the run, or null. A finish that fails leaves nothing recorded, so the
 * next Stage delivers those pages again.
 */
export async function afterStageBuild(
  deps: AdminJobDeps,
  sys: ExecutionContext,
  runId: string,
  failed: readonly FailedObserver[],
  /** #1843 — plugins the build skipped because they were catching up. */
  waiting: readonly string[] = [],
): Promise<string | null> {
  const vectors = await configuredVectorModels(deps, sys);
  const failures = [
    ...failed,
    ...vectors.failed.filter((v) => !failed.some((f) => f.pluginId === v.pluginId)),
  ];
  // One transaction, one Stage at a time in build order: the plan (a failed
  // plugin's writes discarded, so it records nothing of the run) and the
  // commit of what the feed delivered. A Stage a newer one
  // finished before is superseded and records nothing.
  const finished = await execute(deps.registry, deps.adapter, sys, "collections.finish_stage", {
    runId,
    failed: failures.map((f) => ({ pluginId: f.pluginId, error: f.error.slice(0, 2000) })),
    vectorModels: vectors.models,
    waiting: waiting.filter((id) => !failures.some((f) => f.pluginId === id)),
  });
  if (!finished.ok) {
    // Nothing of the run counts: its writes never reach an index and its
    // pages come again with the next Stage.
    await afterFailedStage(deps, sys, runId);
    // Review of #1952 — never expected (the content feed's commit throws
    // only on a fault of its own bookkeeping): into the bug intake, where
    // the operator and the AI (list_bug_reports) see it, not a log line.
    const filed = await execute(deps.registry, deps.adapter, sys, "ai_bug_reports.create", {
      title: "A Stage's page output and search index could not be committed",
      whatHappened:
        `collections.finish_stage failed for Stage ${runId}: ${describeError(finished.error)}`.slice(
          0,
          4000,
        ),
      expected:
        "A succeeded Stage commits what the content feed delivered and plans its search index; its plugins' data and findings count.",
      suspectedTool: "deploy.trigger",
      severity: "degraded",
      kind: "defect",
      source: "auto",
    }).catch((e: unknown) => ({ ok: false as const, error: e }));
    if (!filed.ok)
      console.error("[collections] could not file the failed commit", {
        runId,
        error: filed.error,
      });
    return `the search index of this Stage could not be planned (${describeError(finished.error)}); Stage again`;
  }
  const { pending, superseded } = finished.value as { pending: number; superseded: boolean };
  if (superseded)
    return "a newer Stage finished first and indexes these pages; this Stage's search index is superseded";
  // #1843 — a release waits for a plugin's full pass: the pass's end
  // starts the run's index job (releaseWaitingCollections), not this Stage.
  if ((finished.value as { waiting: number }).waiting > 0) return null;
  if (pending === 0) return null;
  // Never fails the Stage: the releases are planned, and a start that went
  // wrong is retried by the scheduler tick's backstop (collections.unstarted_runs).
  try {
    const r = await startReportingJob(deps, "collection_index", runId);
    if (r.outcome === "launch-failed" || r.outcome === "given-up")
      console.error(`[collections] run ${runId}: ${r.outcome}: ${r.message}`);
  } catch (e) {
    console.error(
      `[collections] run ${runId}: the index job did not start (the next scheduler tick starts it):`,
      e instanceof Error ? e.message : e,
    );
  }
  return null;
}

/** After a failed Stage: its page output never happened, nor what feed handlers wrote from it. */
export async function afterFailedStage(
  deps: AdminJobDeps,
  sys: ExecutionContext,
  runId: string,
  opts: { readonly stopped?: boolean } = {},
): Promise<void> {
  // #1843 review (X8) — its content-feed state in the host goes with it.
  forgetFeedStageRun(runId);
  // Review of #1883 — a Stage that stopped cleanly is continued by the
  // next one, which takes over what it delivered (`content_feed.adopt_runs`)
  // or, when it does not continue it, discards it.
  if (opts.stopped) return;
  for (const op of ["content_feed.discard_run", "collections.discard_run_changes"] as const) {
    const r = await execute(deps.registry, deps.adapter, sys, op, { runId });
    if (!r.ok)
      console.error(`[deploy] could not discard the failed Stage's page output (${op})`, {
        runId,
        error: describeError(r.error),
      });
  }
}
