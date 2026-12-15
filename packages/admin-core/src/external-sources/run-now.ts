// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — the runs of an external source a person or the AI starts
 * (docs/plugin-external-sources.md): "fetch now", a trial run, and the run
 * that applies a held result a person just confirmed.
 *
 * Each is first an audited operation in a short transaction (who asked,
 * for which source), then the run itself outside any transaction: it makes
 * an outbound request and calls plugin code, neither of which belongs
 * inside one. The run happens in the caller's request and answers when it
 * is done (CLAUDE.md §11.B: the admin works inside requests).
 */

import {
  declaredSource,
  hostInfra,
  loadedPlugins,
  runPluginSource,
  type SourceRunResult,
} from "@caelo-cms/plugin-host";
import {
  type DatabaseAdapter,
  execute,
  type OperationRegistry,
  type QueryError,
} from "@caelo-cms/query-api";
import type { ExecutionContext, Result } from "@caelo-cms/shared";
import { err, ok } from "@caelo-cms/shared";

interface RunDeps {
  readonly registry: OperationRegistry;
  readonly adapter: DatabaseAdapter;
}

interface RunTarget {
  readonly pluginSlug: string;
  readonly source: string;
}

async function runAfter(
  deps: RunDeps,
  ctx: ExecutionContext,
  op: string,
  input: unknown,
  target: RunTarget,
  dryRun: boolean,
): Promise<Result<SourceRunResult, QueryError>> {
  const requested = await execute(deps.registry, deps.adapter, ctx, op, input);
  if (!requested.ok) return err(requested.error);
  const plugin = loadedPlugins.bySlug(target.pluginSlug);
  const source = plugin ? declaredSource(plugin, target.source) : undefined;
  // The operation just found both; a plugin unloaded in between is a failed run.
  if (!plugin || !source)
    return ok({
      outcome: "failed",
      message: `plugin "${target.pluginSlug}" stopped running before the run could start; reload it (reload_plugin) and try again`,
    });
  return ok(await runPluginSource(hostInfra(), plugin, source, { trigger: "manual", dryRun }));
}

/**
 * Fetch a source now, or try it without writing (`dryRun`). Resolves with
 * how the run ended; the error is the refusal of the request itself (no
 * such plugin or source).
 */
export function runSourceNow(
  deps: RunDeps,
  ctx: ExecutionContext,
  target: RunTarget & { readonly dryRun: boolean },
): Promise<Result<SourceRunResult, QueryError>> {
  return runAfter(deps, ctx, "plugin_sources.request_run", target, target, target.dryRun);
}

/**
 * A person confirms the held result `digest` and `reader` name (the
 * document, and the reader whose counts they saw); the run that applies it
 * follows at once. Should the document or the reader have changed since,
 * that run judges the result anew (and may hold it again).
 */
export function confirmHeldSource(
  deps: RunDeps,
  ctx: ExecutionContext,
  target: RunTarget & { readonly digest: string; readonly reader: string },
): Promise<Result<SourceRunResult, QueryError>> {
  return runAfter(deps, ctx, "plugin_sources.confirm_held", target, target, false);
}

/** One line for a person or the AI on how a run ended. */
export function describeSourceRun(source: string, r: SourceRunResult): string {
  switch (r.outcome) {
    case "paused":
      return `"${source}" is paused; nothing was fetched.`;
    case "unchanged":
      return `"${source}": the document has not changed since the last run; the table already equals it.`;
    case "applied":
      return r.changed
        ? `"${source}": ${r.counts.inserted} new, ${r.counts.updated} changed and ${r.counts.removed} removed; the table now holds ${r.counts.result} rows.`
        : `"${source}": the document was read again and stands for the same ${r.counts.result} rows; nothing was written.`;
    case "held":
      return `"${source}": the result is held and nothing was written. It would leave ${r.summary.result} of ${r.summary.stored} rows (${r.summary.removed} removed). The operator decides whether to apply it (Settings → Plugins, or an approval card).`;
    case "discarded":
      return `"${source}": still the document whose result a person discarded; it is skipped until the document changes.`;
    case "superseded":
      return `"${source}": another fetch of this source finished first, so this one wrote nothing; the table holds that fetch's result.`;
    case "dry-run":
      return `"${source}" trial run, nothing written: a run would add ${r.counts.inserted}, change ${r.counts.updated} and remove ${r.counts.removed} of ${r.counts.stored} rows (the document stands for ${r.counts.result})${r.wouldHold ? "; that result would be held for a person's decision" : ""}.`;
    case "failed":
      return `"${source}" failed: ${r.message}`;
  }
}
