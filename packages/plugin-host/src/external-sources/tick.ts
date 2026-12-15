// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — the scheduler tick's work on external sources
 * (docs/dev/scheduler-tick.md, docs/plugin-external-sources.md).
 *
 * `core:plugin-sources` runs every source of an active plugin that is due:
 * at its schedule's next occurrence after its last run, and no sooner than
 * 14 minutes after that run started (plugin-sandbox `nextSourceRun`: a
 * declared schedule's occurrences are at least 15 minutes apart, and the
 * minute less absorbs the tick's own delay). A source that
 * never ran is due at once, so a plugin's data arrives with its activation.
 * Sources run one after the other until the tick's slice is spent; one
 * left over stays due and goes first next time (longest wait first).
 *
 * The task is idle, and not even claimed, while no active plugin declares
 * a source ({@link pluginSourcesIdle}). A run that fails is recorded on its
 * source and named in the task's summary; it does not fail the task, since
 * another website being down is no fault of this install.
 */

import { nextSourceRun, parseWorkerCron } from "@caelo-cms/plugin-sandbox";
import type { PluginExternalSource } from "@caelo-cms/plugin-sdk";
import { isPluginDisabled, type LoadedPlugin, loadedPlugins } from "../dispatch.js";
import { readSourceStates, runPluginSource, type SourceRunInfra } from "./run.js";

/** One declared source of a running plugin. */
export interface RunningSource {
  readonly plugin: LoadedPlugin;
  readonly source: PluginExternalSource;
}

/** Every external source of every active plugin this process loaded. */
export function runningSources(): RunningSource[] {
  const out: RunningSource[] = [];
  for (const plugin of loadedPlugins.all()) {
    if (isPluginDisabled(plugin.slug)) continue;
    for (const source of plugin.definition.externalSources ?? []) out.push({ plugin, source });
  }
  return out;
}

/** True while no active plugin declares a source: the tick skips the task. */
export function pluginSourcesIdle(): boolean {
  return runningSources().length === 0;
}

/**
 * When `source` is due, given when it last ran: the epoch for one that
 * never ran, null for a schedule that has no further occurrence or cannot
 * be parsed (reported by the caller).
 */
export function sourceDueAt(
  source: Pick<PluginExternalSource, "schedule">,
  lastRunAt: Date | null,
): Date | { readonly problem: string } | null {
  const parsed = parseWorkerCron(source.schedule);
  if (!parsed.ok) return { problem: parsed.problem };
  try {
    return lastRunAt === null ? new Date(0) : nextSourceRun(parsed.pattern, lastRunAt);
  } finally {
    parsed.pattern.stop();
  }
}

/** What one tick did, as lines for the task's answer. */
export interface SourceTickReport {
  readonly lines: string[];
}

/** One `core:plugin-sources` run: every due source until `deadline`. */
export async function runPluginSources(
  infra: SourceRunInfra,
  opts: { readonly deadline: number; readonly now?: () => number },
): Promise<SourceTickReport> {
  const now = opts.now ?? Date.now;
  const sources = runningSources();
  if (sources.length === 0) return { lines: [] };
  const states = await readSourceStates(
    infra,
    sources.map((s) => s.plugin.pluginId),
  );
  const lines: string[] = [];
  const due: Array<RunningSource & { readonly at: number }> = [];
  for (const s of sources) {
    const state = states.get(`${s.plugin.pluginId}/${s.source.name}`);
    if (state?.paused) continue;
    const at = sourceDueAt(s.source, state?.last_run_at ? new Date(state.last_run_at) : null);
    if (at === null) continue;
    if (!(at instanceof Date)) {
      lines.push(`${s.plugin.slug}/${s.source.name}: schedule not accepted (${at.problem})`);
      continue;
    }
    if (at.getTime() <= now()) due.push({ ...s, at: at.getTime() });
  }
  due.sort((a, b) => a.at - b.at);
  let waiting = 0;
  for (const s of due) {
    if (now() >= opts.deadline) {
      waiting++;
      continue;
    }
    const name = `${s.plugin.slug}/${s.source.name}`;
    const r = await runPluginSource(infra, s.plugin, s.source, { trigger: "schedule" });
    if (r.outcome === "applied" && r.changed)
      lines.push(
        `${name}: ${r.counts.inserted} new, ${r.counts.updated} changed, ${r.counts.removed} removed`,
      );
    else if (r.outcome === "held") lines.push(`${name}: result held for a person's decision`);
    else if (r.outcome === "failed") lines.push(`${name}: failed (${r.message.slice(0, 200)})`);
  }
  if (waiting > 0) lines.push(`${waiting} source(s) wait for the next tick`);
  return { lines };
}
