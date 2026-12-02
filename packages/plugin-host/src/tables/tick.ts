// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the scheduler tick's work on plugin tables
 * (docs/dev/scheduler-tick.md, docs/plugin-tables.md):
 *
 * - `core:plugin-collect` (every 5 minutes, a 90-second slice): publishes
 *   what the drain after a write left (the publish-now backstop), drains
 *   each collect and both table whose outside twin is due — at its last
 *   full drain plus `within` less 15 minutes, so no visitor row stays
 *   outside longer than `within` — and expires the check values of both
 *   tables whose time ran out. A table it could not finish stays due and
 *   goes first next time (oldest full drain first).
 * - `core:plugin-retention` (daily): deletes live rows past
 *   `retention.live`, staging rows after 7 days, and rows soft-deleted
 *   more than a day ago; and the door counts of days past.
 *
 * Only active plugins this process loaded in manifest format 2 take part.
 */

import {
  checkColumns,
  durationMinutes,
  type PluginTableDecl,
  type PluginTables,
  tableDirectionKind,
  tableHasDraft,
  tableHasEnvironment,
} from "@caelo-cms/plugin-sdk";
import type { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { execute } from "@caelo-cms/query-api";
import { STAGING_RETENTION_DAYS } from "@caelo-cms/shared/plugin-tables";
import { isPluginDisabled, loadedPlugins } from "../dispatch.js";
import {
  type CollectSource,
  collectDueAfterMinutes,
  collectSources,
  drainTable,
  pluginTablesSchema,
  TABLES_SYSTEM_ACTOR_ID,
  tablesContext,
} from "./collect.js";
import { COLLECT_OPS, type CollectStateRow, registerCollectOps } from "./collect-ops.js";
import { format2Tables } from "./definition.js";
import { drainPublishNow, publishedTablesOf } from "./publish-now.js";

/** What the table work needs from the process. */
export interface TablesInfra {
  readonly adapter: DatabaseAdapter;
  readonly stagingAdapter?: DatabaseAdapter;
  readonly registry: OperationRegistry;
}

/** One format-2 table of a running plugin. */
export interface RunningTable {
  readonly pluginId: string;
  readonly slug: string;
  readonly table: string;
  readonly decl: PluginTableDecl;
}

/** Every table of every active format-2 plugin this process loaded. */
export function runningTables(): RunningTable[] {
  const out: RunningTable[] = [];
  for (const p of loadedPlugins.all()) {
    if (isPluginDisabled(p.slug)) continue;
    const tables = format2Tables(p.definition);
    if (!tables) continue;
    for (const [table, decl] of Object.entries(tables))
      out.push({ pluginId: p.pluginId, slug: p.slug, table, decl });
  }
  return out;
}

async function run<T>(
  infra: TablesInfra,
  adapter: DatabaseAdapter,
  pluginId: string | undefined,
  op: string,
  input: unknown,
): Promise<T> {
  registerCollectOps(infra.registry);
  const ctx = pluginId
    ? tablesContext(pluginId, "plugin-tables-tick")
    : {
        actorId: TABLES_SYSTEM_ACTOR_ID,
        actorKind: "system" as const,
        requestId: "plugin-tables-tick",
      };
  const r = await execute(infra.registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op}: ${"message" in r.error ? r.error.message : r.error.kind}`);
  return r.value as T;
}

/** The time-bound check values of a both table, as the expiry takes them. */
export function timedChecks(
  decl: PluginTableDecl,
): Array<{ column: string; minutes: number } | { column: string; until: string }> {
  if (!("both" in decl.direction)) return [];
  const out: Array<{ column: string; minutes: number } | { column: string; until: string }> = [];
  for (const [column, lifetime] of Object.entries(decl.direction.both.checks)) {
    if (lifetime === "row") continue;
    out.push(
      typeof lifetime === "string"
        ? { column, minutes: durationMinutes(lifetime) }
        : { column, until: lifetime.until },
    );
  }
  return out;
}

/** What one tick of the collect did, as lines for the task's answer. */
export interface CollectTickReport {
  readonly lines: string[];
  readonly failures: string[];
}

/**
 * One `core:plugin-collect` run: expire check values, then drain the due
 * tables until `deadline`.
 */
export async function runPluginCollect(
  infra: TablesInfra,
  opts: { readonly deadline: number; readonly now?: () => Date },
): Promise<CollectTickReport> {
  const now = opts.now ?? (() => new Date());
  const lines: string[] = [];
  const failures: string[] = [];
  const tables = runningTables();
  const sources = collectSources(infra);
  // The publish-now backstop: a change whose drain after the write failed
  // (or that another instance was publishing) goes out here.
  const publishing = new Map<string, { pluginId: string; slug: string; tables: PluginTables }>();
  for (const t of tables) {
    const kind = tableDirectionKind(t.decl);
    if (kind !== "publish-now" && kind !== "both") continue;
    const entry = publishing.get(t.pluginId) ?? { pluginId: t.pluginId, slug: t.slug, tables: {} };
    entry.tables = { ...entry.tables, [t.table]: t.decl };
    publishing.set(t.pluginId, entry);
  }
  for (const p of publishing.values()) {
    if (publishedTablesOf(p.tables).length === 0) continue;
    try {
      const r = await drainPublishNow(infra, p, { deadline: opts.deadline });
      if (r.written + r.deleted > 0 || r.more)
        lines.push(
          `${p.slug}: ${r.written} row(s) published, ${r.deleted} deleted outside${r.more ? ", more waiting" : ""}`,
        );
    } catch (thrown) {
      failures.push(`${p.slug} publish now: ${(thrown as Error).message}`);
    }
  }
  // Check values first: a session that ran out must stop working on time,
  // whatever the drains below cost.
  for (const t of tables) {
    const timed = timedChecks(t.decl);
    if (timed.length === 0) continue;
    for (const source of sources) {
      try {
        const r = await run<{ cleared: number; deleted: number }>(
          infra,
          source.adapter,
          t.pluginId,
          COLLECT_OPS.expire,
          {
            schema: pluginTablesSchema(t.slug),
            table: t.table,
            timed,
            checks: checkColumns(t.decl),
          },
        );
        if (r.cleared + r.deleted > 0)
          lines.push(
            `${t.slug}.${t.table} (${source.environment}): ${r.cleared} check value(s) expired, ${r.deleted} row(s) gone`,
          );
      } catch (thrown) {
        failures.push(
          `${t.slug}.${t.table} (${source.environment}) expiry: ${(thrown as Error).message}`,
        );
      }
    }
  }
  const collecting = tables.filter((t) => {
    const kind = tableDirectionKind(t.decl);
    return kind === "collect" || kind === "both";
  });
  if (collecting.length === 0) return { lines, failures };
  const states = await run<{ rows: CollectStateRow[] }>(
    infra,
    infra.adapter,
    undefined,
    COLLECT_OPS.states,
    { pluginIds: [...new Set(collecting.map((t) => t.pluginId))] },
  );
  const stateOf = new Map(
    states.rows.map((r) => [`${r.plugin_id}/${r.table_name}/${r.environment}`, r]),
  );
  const due: Array<{ t: RunningTable; source: CollectSource; lastFull: number }> = [];
  const at = now().getTime();
  for (const t of collecting) {
    for (const source of sources) {
      const state = stateOf.get(`${t.pluginId}/${t.table}/${source.environment}`);
      const lastFull = state?.last_full ? Date.parse(state.last_full) : 0;
      if (at >= lastFull + collectDueAfterMinutes(t.decl) * 60_000)
        due.push({ t, source, lastFull });
    }
  }
  due.sort((a, b) => a.lastFull - b.lastFull);
  for (const { t, source } of due) {
    if (Date.now() >= opts.deadline) {
      lines.push(`${due.length} table(s) were due; the rest wait for the next tick`);
      break;
    }
    try {
      const r = await drainTable({
        registry: infra.registry,
        adapter: infra.adapter,
        source,
        plugin: { pluginId: t.pluginId, slug: t.slug },
        table: t.table,
        decl: t.decl,
        deadline: opts.deadline,
        now,
      });
      if (r.collected + r.updated + r.dropped > 0 || !r.full)
        lines.push(
          `${t.slug}.${t.table} (${source.environment}): ${r.collected} collected, ${r.updated} updated, ${r.dropped} dropped${r.full ? "" : ", more waiting"}`,
        );
    } catch (thrown) {
      failures.push(`${t.slug}.${t.table} (${source.environment}): ${(thrown as Error).message}`);
    }
  }
  return { lines, failures };
}

/** The retention cut of a table in one environment, in minutes; null: keep. */
export function retentionMinutes(
  decl: PluginTableDecl,
  environment: "live" | "staging",
): number | null {
  const kind = tableDirectionKind(decl);
  if (kind !== "collect" && kind !== "both") return null;
  if (environment === "staging") return STAGING_RETENTION_DAYS * 24 * 60;
  const live = decl.retention?.live;
  if (live === undefined)
    throw new Error("retention: a collect or both table must declare retention.live");
  return live === "forever" ? null : durationMinutes(live);
}

/**
 * One `core:plugin-retention` run: per table and environment, delete in
 * batches until nothing more is due or `deadline` passes.
 */
export async function runPluginRetention(
  infra: TablesInfra,
  opts: { readonly deadline: number },
): Promise<CollectTickReport> {
  const lines: string[] = [];
  const failures: string[] = [];
  for (const t of runningTables()) {
    const schema = pluginTablesSchema(t.slug);
    const jobs: Array<{
      environment: "live" | "staging" | null;
      minutes: number | null;
      soft: boolean;
    }> = [];
    if (tableHasEnvironment(t.decl)) {
      for (const environment of ["live", "staging"] as const) {
        const minutes = retentionMinutes(t.decl, environment);
        if (minutes !== null) jobs.push({ environment, minutes, soft: false });
      }
    }
    if (!tableHasDraft(t.decl)) jobs.push({ environment: null, minutes: null, soft: true });
    for (const job of jobs) {
      try {
        let deleted = 0;
        for (;;) {
          const r = await run<{ deleted: number; more: boolean }>(
            infra,
            infra.adapter,
            t.pluginId,
            COLLECT_OPS.prune,
            {
              schema,
              table: t.table,
              environment: job.environment,
              olderThanMinutes: job.minutes,
              softDeleted: job.soft,
            },
          );
          deleted += r.deleted;
          if (!r.more || Date.now() >= opts.deadline) break;
        }
        if (deleted > 0)
          lines.push(
            `${t.slug}.${t.table}${job.environment ? ` (${job.environment})` : ""}: ${deleted} row(s) deleted`,
          );
      } catch (thrown) {
        failures.push(`${t.slug}.${t.table}: ${(thrown as Error).message}`);
      }
    }
  }
  for (const source of collectSources(infra)) {
    try {
      await run(infra, source.adapter, undefined, COLLECT_OPS.pruneDoor, {});
    } catch (thrown) {
      failures.push(`door counts (${source.environment}): ${(thrown as Error).message}`);
    }
  }
  return { lines, failures };
}
