// SPDX-License-Identifier: MPL-2.0

/**
 * Plugin health for `plugins.list` / `plugins.get` (issue #1008).
 *
 * A plugin's status says what the Owner decided; its health says what the
 * running servers make of that decision. The plugin host writes both inputs
 * (plugin-host `runtime-health.ts`): `plugin_runtime` — per instance,
 * loaded or failed to load, heartbeated — and `plugin_errors` — every
 * problem, folded by fingerprint. Only rows with a recent heartbeat count,
 * so instances that stopped drop out by themselves.
 *
 * #1361 — "recent" means the server served a request lately: the admin
 * runs on request-billed CPU, so an instance confirms its rows at request
 * start (`HEARTBEAT_REFRESH_MS`), never on a timer. A server that idled
 * longer than the live window counts neither as running nor as failing;
 * the one answering this read always counts itself, however long it idled
 * before, so idling never reads as "not running".
 *
 * The AI reads this through `list_plugins` / `get_plugin` and can explain a
 * failing plugin to the operator without a round trip; the Owner sees it on
 * /settings/plugins.
 *
 * A plugin found on disk that fails verification on its FIRST discovery
 * (missing or invalid signature, no built bundle) never gets a `plugins`
 * row — a row would be an installation, and the old loader's fake rows
 * are what overwrote Owner decisions. Its problem lives only in
 * `plugin_errors`; {@link readDiscoveryFailures} surfaces those orphan
 * records so the plugin does not silently vanish.
 */

import { hostInstanceId, LIVE_WINDOW_MS } from "@caelo-cms/plugin-host";
import { type TransactionRunner, textArray, uuidArray } from "@caelo-cms/query-api";
import { expectedPassEnd } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { draftPaceSinceSql } from "../content_feed_draft.js";

/**
 * - `running`: every live server that reported it has it loaded.
 * - `failing`: at least one live server failed to load it — `problem` says why.
 * - `awaiting_approval`: active, but its release asks for capabilities the
 *   Owner has not approved (#1267) or changes its manifest (#1332), so no
 *   server runs it until the release is approved at /settings/plugins —
 *   `awaitingCapabilities` names new capabilities, `awaitingRelease` says
 *   the manifest changed.
 * - `unreported`: active, but no live server has reported it yet (just
 *   activated, or every server is starting).
 * - `not_running`: not active, so no server runs it.
 */
export const pluginHealthState = z.enum([
  "running",
  "failing",
  "awaiting_approval",
  "unreported",
  "not_running",
]);

const pluginErrorReport = z.enum(["none", "local", "queued", "sent", "failed"]);

const pluginErrorSummary = z.object({
  phase: z.string(),
  /** transient (retried), plugin (the plugin's own code), core (Caelo; reported). */
  errorClass: z.enum(["transient", "plugin", "core"]),
  message: z.string(),
  occurrences: z.number().int(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  /**
   * What became of the bug report of a `core` problem: `none` (not filed),
   * `local` (recorded on this site only — bug forwarding is off), `queued`
   * (waiting to be sent to the Caelo team), `sent` (the Caelo team has it),
   * `failed` (sending failed; it stays recorded here). Only `sent` means
   * the team was told.
   */
  report: pluginErrorReport,
});

/**
 * #1390 — the plugin's change consumer is waiting out a failure backoff on
 * a live server: its failed batch is retried at `nextRetryAt`. The worst of
 * the live servers (most consecutive failures).
 */
const consumerBackoff = z.object({
  consecutiveFailures: z.number().int(),
  nextRetryAt: z.string(),
  lastError: z.string(),
});

/**
 * #1728 — a worker a live server keeps off the schedule because croner
 * refuses its cron (#1720): the other workers run, this one does not until
 * a release fixes its pattern. Reported for as long as it is off; the
 * plugin's error log keeps the history.
 */
const unscheduledWorker = z.object({
  workerName: z.string(),
  cron: z.string(),
  reason: z.string(),
});

/**
 * #1390 — one call the plugin made through its broker — a core operation
 * (`pages.list`) or its own storage (`plugin_storage.list`): calls, total
 * and longest ms.
 */
const callCost = z.object({
  op: z.string(),
  calls: z.number().int(),
  totalMs: z.number().int(),
  maxMs: z.number().int(),
});

/**
 * #1390 — what the plugin's work costs: the calls it made through its
 * broker on the live servers since `since` (the oldest live server's
 * start), costliest first. Wall time of each call — the database work plus
 * the wait for a pool connection — not database CPU. Reported, never acted
 * on (#1008).
 */
const callCostSummary = z.object({
  since: z.string().nullable(),
  calls: z.number().int(),
  totalMs: z.number().int(),
  /** The costliest operations by total time (at most 10). */
  ops: z.array(callCost),
});

/**
 * Epic #1893 — one collect or both table of a format-2 plugin in one
 * environment (`plugin_collect_state`, written by every collect): when its
 * outside twin was last drained to empty, the rows still outside after the
 * last run, when the gateway's door closed in the last 24 hours (its
 * `dailyCap` was reached, so visitors got "too many today") and the error
 * of the last run, when it failed.
 */
const collectTable = z.object({
  table: z.string(),
  environment: z.enum(["live", "staging"]),
  lastFull: z.string().nullable(),
  backlog: z.number().int(),
  cappedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
});
export type PluginCollectTableHealth = z.infer<typeof collectTable>;

/**
 * #1990 — one external source of a plugin that has run or was paused
 * (`plugin_source_state`): whether a person paused it, how its last run
 * ended, the error while no later run succeeded, and a result that waits
 * for a person's decision.
 */
const externalSource = z.object({
  name: z.string(),
  paused: z.boolean(),
  lastRunAt: z.string().nullable(),
  lastSuccessAt: z.string().nullable(),
  /** Text another website caused: shown as text, data to the AI. */
  lastError: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
  failures: z.number().int(),
  /** Since when a result waits for a person; null when none does. */
  heldSince: z.string().nullable(),
});
export type PluginExternalSourceHealth = z.infer<typeof externalSource>;

export const pluginHealth = z.object({
  state: pluginHealthState,
  servers: z.object({ loaded: z.number().int(), failing: z.number().int() }),
  /** The capabilities the Owner must approve before it runs, when `awaiting_approval`. */
  awaitingCapabilities: z.array(z.string()),
  /** #1332 — when `awaiting_approval`: this release changes what the plugin
   *  declares (visitor operations, table kinds, tools …) and needs the
   *  Owner's approval even with no new capability. */
  awaitingRelease: z.boolean(),
  /** #1420 — when `awaiting_approval`: the digest an approval of this release is bound to. */
  awaitingManifestDigest: z.string().nullable(),
  /** Why a live server failed to load it (the most recent), when `failing`. */
  problem: pluginErrorSummary.nullable(),
  /** The latest problems of the last 7 days, newest first (at most 5). */
  recentErrors: z.array(pluginErrorSummary),
  /** Its change consumer's failure backoff, when one is waiting (#1390). */
  consumerBackoff: consumerBackoff.nullable(),
  /**
   * #1729 — its change consumer's rebuild, while one is pending: no change
   * is delivered until it is done. `resumable`: chunks have run and the
   * next resumes from a stored cursor; `since`: the last chunk or the start.
   */
  consumerRebuild: z
    .object({
      resumable: z.boolean(),
      since: z.string(),
      /**
       * #1998 — its draft feed's full pass: items done of about `total`
       * (an upper bound), why it runs, and when it is expected to end at
       * the pace it kept so far (null before its first chunk).
       */
      done: z.number().int(),
      total: z.number().int(),
      reason: z.enum(["new", "version", "settings", "request"]).nullable(),
      expectedEndAt: z.string().nullable(),
    })
    .nullable(),
  /** #1728 — workers a live server keeps off the schedule, for as long as they are off. */
  unscheduledWorkers: z.array(unscheduledWorker),
  /** The core operations it called and their time (#1390). */
  callCost: callCostSummary,
  /** Epic #1893 — its collect and both tables, per environment. */
  collectTables: z.array(collectTable),
  /** #1990 — its external sources that have run or were paused. */
  externalSources: z.array(externalSource),
});
export type PluginHealth = z.infer<typeof pluginHealth>;

/**
 * What an `awaiting_approval` plugin waits for, as one clause ("its release
 * asks for …"), for the AI tools that report it (#1267, #1332).
 */
export function awaitingApprovalReason(
  h: Pick<PluginHealth, "awaitingCapabilities" | "awaitingRelease">,
): string {
  const parts: string[] = [];
  if (h.awaitingCapabilities.length > 0) {
    parts.push(
      `asks for capabilities the Owner has not approved (${h.awaitingCapabilities.join(", ")})`,
    );
  }
  if (h.awaitingRelease) {
    parts.push(
      "changes what it declares (its visitor operations, table permissions, tools or other manifest entries) since the Owner last approved it",
    );
  }
  return `its release ${parts.join(" and ")}`;
}

/** A plugin found on disk that could not be verified, so it is not installed. */
export const pluginDiscoveryFailure = pluginErrorSummary.extend({ slug: z.string() });
type PluginDiscoveryFailure = z.infer<typeof pluginDiscoveryFailure>;

/**
 * The runtime rows (aliased `r`) of the servers that count: those that
 * confirmed them within the live window — they served a request lately —
 * and the one running this read, which is up whatever its heartbeat says
 * (#1361).
 */
function liveServer(r: SQL): SQL {
  return sql`(${r}.heartbeat_at > now() - ${LIVE_WINDOW_MS}::int * interval '1 millisecond'
              OR ${r}.instance_id = ${hostInstanceId()})`;
}
const RECENT_WINDOW = "7 days";
const RECENT_LIMIT = 5;
const COST_OPS_LIMIT = 10;

interface ErrorRow {
  plugin_slug: string;
  phase: string;
  error_class: "transient" | "plugin" | "core";
  message: string;
  occurrences: number;
  first_seen_at: string | Date;
  last_seen_at: string | Date;
  report: z.infer<typeof pluginErrorReport>;
}

/**
 * The `report` column for `plugin_errors` rows aliased `e`: read from the
 * linked bug report's forwarding state (migration 0329), so "reported"
 * never claims the Caelo team was told when the report stayed on this site.
 */
function reportState(errors: SQL): SQL {
  return sql`coalesce((
    SELECT CASE b.forwarding_state WHEN 'local_only' THEN 'local' ELSE b.forwarding_state END
    FROM ai_bug_reports b WHERE b.id = ${errors}.bug_report_id
  ), 'none')`;
}

function iso(v: string | Date): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function summary(r: ErrorRow): z.infer<typeof pluginErrorSummary> {
  return {
    phase: r.phase,
    errorClass: r.error_class,
    message: r.message,
    occurrences: r.occurrences,
    firstSeenAt: iso(r.first_seen_at),
    lastSeenAt: iso(r.last_seen_at),
    report: r.report,
  };
}

function costSummary(
  rows: ReadonlyArray<{
    op: string;
    calls: number;
    total_ms: number;
    max_ms: number;
    since: string | Date | null;
  }>,
): z.infer<typeof callCostSummary> {
  const ops = rows
    .map((r) => ({
      op: r.op,
      calls: Math.round(r.calls),
      totalMs: Math.round(r.total_ms),
      maxMs: Math.round(r.max_ms),
    }))
    .sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls);
  const sinces = rows.flatMap((r) => (r.since === null ? [] : [iso(r.since)])).sort();
  return {
    since: sinces[0] ?? null,
    calls: ops.reduce((n, o) => n + o.calls, 0),
    totalMs: ops.reduce((n, o) => n + o.totalMs, 0),
    ops: ops.slice(0, COST_OPS_LIMIT),
  };
}

/**
 * Health of each plugin in `plugins`, keyed by slug.
 *
 * @param plugins the rows being returned: slug, status and the capabilities
 *   its release asks for that the Owner has not approved (#1306) — an active
 *   plugin with any does not load, which the servers alone cannot tell
 *   apart from "not reported yet".
 */
export async function readPluginHealth(
  tx: TransactionRunner,
  plugins: ReadonlyArray<{
    slug: string;
    status: string;
    unapprovedCapabilities: readonly string[];
    /** #1332 — the manifest is not the approved one. */
    releaseUnapproved: boolean;
    /** The digest of the manifest it asks to have approved. */
    manifestDigest: string | null;
  }>,
): Promise<Map<string, PluginHealth>> {
  const out = new Map<string, PluginHealth>();
  if (plugins.length === 0) return out;
  const slugs = plugins.map((p) => p.slug);
  const slugArray = textArray(slugs);

  const servers = (await tx.execute(sql`
    SELECT r.plugin_slug,
           count(*) FILTER (WHERE r.state = 'loaded')::int AS loaded,
           count(*) FILTER (WHERE r.state = 'error')::int AS failing
    FROM plugin_runtime r
    WHERE r.plugin_slug = ANY(${slugArray})
      AND ${liveServer(sql`r`)}
    GROUP BY r.plugin_slug
  `)) as unknown as { plugin_slug: string; loaded: number; failing: number }[];

  const problems = (await tx.execute(sql`
    SELECT DISTINCT ON (r.plugin_slug)
           r.plugin_slug, e.phase, e.error_class, e.message, e.occurrences,
           e.first_seen_at, e.last_seen_at, ${reportState(sql`e`)} AS report
    FROM plugin_runtime r
    JOIN plugin_errors e ON e.id = r.error_id
    WHERE r.plugin_slug = ANY(${slugArray})
      AND r.state = 'error'
      AND ${liveServer(sql`r`)}
    ORDER BY r.plugin_slug, e.last_seen_at DESC
  `)) as unknown as ErrorRow[];

  const recent = (await tx.execute(sql`
    SELECT plugin_slug, phase, error_class, message, occurrences,
           first_seen_at, last_seen_at, report
    FROM (
      SELECT plugin_slug, phase, error_class, message, occurrences,
             first_seen_at, last_seen_at, ${reportState(sql`plugin_errors`)} AS report,
             row_number() OVER (PARTITION BY plugin_slug ORDER BY last_seen_at DESC) AS n
      FROM plugin_errors
      WHERE plugin_slug = ANY(${slugArray})
        AND last_seen_at > now() - ${RECENT_WINDOW}::interval
    ) ranked
    WHERE n <= ${RECENT_LIMIT}
    ORDER BY plugin_slug, last_seen_at DESC
  `)) as unknown as ErrorRow[];

  const backoffs = (await tx.execute(sql`
    SELECT DISTINCT ON (r.plugin_slug) r.plugin_slug, r.consumer_backoff
    FROM plugin_runtime r
    WHERE r.plugin_slug = ANY(${slugArray})
      AND r.consumer_backoff IS NOT NULL
      AND ${liveServer(sql`r`)}
    ORDER BY r.plugin_slug, (r.consumer_backoff->>'consecutiveFailures')::int DESC NULLS LAST
  `)) as unknown as { plugin_slug: string; consumer_backoff: unknown }[];

  // #1728 — every live server's workers off the schedule, once each: servers
  // of one release agree, and during a rollout each pattern still counts.
  const unscheduled = (await tx.execute(sql`
    SELECT DISTINCT r.plugin_slug, w->>'workerName' AS worker_name, w->>'cron' AS cron,
           w->>'reason' AS reason
    FROM plugin_runtime r, jsonb_array_elements(r.unscheduled_workers) w
    WHERE r.plugin_slug = ANY(${slugArray})
      AND r.state = 'loaded'
      AND ${liveServer(sql`r`)}
    ORDER BY r.plugin_slug, worker_name, cron
  `)) as unknown as { plugin_slug: string; worker_name: unknown; cron: unknown; reason: unknown }[];

  // Summed over the live servers; each row is that server's total since it started.
  const costs = (await tx.execute(sql`
    SELECT r.plugin_slug, c.key AS op,
           sum((c.value->>'calls')::bigint)::float8 AS calls,
           sum((c.value->>'totalMs')::bigint)::float8 AS total_ms,
           max((c.value->>'maxMs')::bigint)::float8 AS max_ms,
           min(r.op_cost_since) AS since
    FROM plugin_runtime r, jsonb_each(r.op_cost) c
    WHERE r.plugin_slug = ANY(${slugArray})
      AND ${liveServer(sql`r`)}
    GROUP BY r.plugin_slug, c.key
  `)) as unknown as {
    plugin_slug: string;
    op: string;
    calls: number;
    total_ms: number;
    max_ms: number;
    since: string | Date | null;
  }[];

  // #1729 — consumers with a rebuild pending (change_consumers_plugin_idx).
  // A plugin has its draft feed's consumer (`feed:<id>`) and may have a
  // publish-now table's (`publish-now:<id>`); the draft feed's is the one
  // shown when both rebuild, since only its pass has a progress to show.
  const rebuildingRows = (await tx.execute(sql`
    SELECT p.slug AS plugin_slug, p.id::text AS plugin_id, c.name AS consumer,
           (c.rebuild_cursor IS NOT NULL) AS resumable, c.updated_at AS since
    FROM plugins p
    JOIN change_consumers c ON c.plugin_id = p.id
    WHERE p.slug = ANY(${slugArray}) AND c.rebuild_pending
  `)) as unknown as {
    plugin_slug: string;
    plugin_id: string;
    consumer: string;
    resumable: boolean;
    since: string | Date;
  }[];
  const isDraftFeed = (r: { consumer: string; plugin_id: string }) =>
    r.consumer === `feed:${r.plugin_id}`;
  const bySlug = new Map<string, (typeof rebuildingRows)[number]>();
  for (const r of rebuildingRows) {
    const had = bySlug.get(r.plugin_slug);
    if (!had || (!isDraftFeed(had) && isDraftFeed(r))) bySlug.set(r.plugin_slug, r);
  }
  const rebuilding = [...bySlug.values()];
  const draftPassing = rebuilding.filter(isDraftFeed);
  // #1998 — the draft feed's pass of those plugins, by its key: only read
  // while one rebuilds, so a plugin list at rest pays no statement for it.
  const passes =
    draftPassing.length === 0
      ? []
      : ((await tx.execute(sql`
    SELECT st.plugin_id::text AS plugin_id, st.pass_done AS done, st.pass_total AS total,
           st.pass_reason AS reason, ${draftPaceSinceSql}
    FROM plugin_draft_feed_states st
    WHERE st.plugin_id = ANY(${uuidArray(draftPassing.map((r) => r.plugin_id))})
      AND st.pass_digest IS NOT NULL
  `)) as unknown as {
          plugin_id: string;
          done: number;
          total: number;
          reason: "new" | "version" | "settings" | "request" | null;
          paceSinceMs: number | null;
          paceSinceDone: number;
          nowMs: number;
        }[]);
  const passOf = new Map(passes.map((p) => [p.plugin_id, p] as const));
  const rebuildBySlug = new Map(
    rebuilding.map((r) => {
      const pass = isDraftFeed(r) ? passOf.get(r.plugin_id) : undefined;
      return [
        r.plugin_slug,
        {
          resumable: r.resumable,
          since: new Date(r.since).toISOString(),
          done: Number(pass?.done ?? 0),
          total: Number(pass?.total ?? 0),
          reason: pass?.reason ?? null,
          expectedEndAt: pass
            ? expectedPassEnd(
                {
                  done: Number(pass.done),
                  total: Number(pass.total),
                  since: {
                    at: pass.paceSinceMs === null ? null : new Date(Number(pass.paceSinceMs)),
                    done: Number(pass.paceSinceDone),
                  },
                },
                Number(pass.nowMs),
              )
            : null,
        },
      ];
    }),
  );
  // Epic #1893 — one row per collect or both table and environment
  // (plugin_collect_state's primary key leads with plugin_id).
  const collect = (await tx.execute(sql`
    SELECT p.slug AS plugin_slug, s.table_name, s.environment,
           to_char(s.last_full AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_full,
           s.backlog,
           CASE WHEN s.capped_at > now() - interval '24 hours'
                THEN to_char(s.capped_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END
             AS capped_at,
           s.last_error,
           to_char(s.last_error_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_error_at
    FROM plugins p
    JOIN plugin_collect_state s ON s.plugin_id = p.id
    WHERE p.slug = ANY(${slugArray})
    ORDER BY p.slug, s.table_name, s.environment
  `)) as unknown as {
    plugin_slug: string;
    table_name: string;
    environment: "live" | "staging";
    last_full: string | null;
    backlog: number;
    capped_at: string | null;
    last_error: string | null;
    last_error_at: string | null;
  }[];
  const collectBySlug = new Map<string, PluginCollectTableHealth[]>();
  for (const c of collect) {
    collectBySlug.set(c.plugin_slug, [
      ...(collectBySlug.get(c.plugin_slug) ?? []),
      {
        table: c.table_name,
        environment: c.environment,
        lastFull: c.last_full,
        backlog: c.backlog,
        cappedAt: c.capped_at,
        lastError: c.last_error,
        lastErrorAt: c.last_error_at,
      },
    ]);
  }
  // #1990 — one row per external source that has run or was paused
  // (plugin_source_state's primary key leads with plugin_id). A source an
  // earlier version declared keeps its row; only the sources of the
  // current manifest are the plugin's health.
  const utc = (column: string) =>
    sql.raw(`to_char(s.${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
  const sources = (await tx.execute(sql`
    SELECT p.slug AS plugin_slug, s.source_name, s.paused, s.failures, s.last_error,
           ${utc("last_run_at")} AS last_run_at, ${utc("last_success_at")} AS last_success_at,
           ${utc("last_error_at")} AS last_error_at,
           CASE WHEN s.held_state = 'pending' THEN ${utc("held_at")} END AS held_since
    FROM plugins p
    JOIN plugin_source_state s ON s.plugin_id = p.id
    WHERE p.slug = ANY(${slugArray})
      AND EXISTS (
        SELECT 1
          FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(p.manifest_json->'externalSources') = 'array'
                      THEN p.manifest_json->'externalSources' ELSE '[]'::jsonb END) AS e
         WHERE e->>'name' = s.source_name)
    ORDER BY p.slug, s.source_name
  `)) as unknown as {
    plugin_slug: string;
    source_name: string;
    paused: boolean;
    failures: number;
    last_error: string | null;
    last_run_at: string | null;
    last_success_at: string | null;
    last_error_at: string | null;
    held_since: string | null;
  }[];
  const sourcesBySlug = new Map<string, PluginExternalSourceHealth[]>();
  for (const s of sources) {
    sourcesBySlug.set(s.plugin_slug, [
      ...(sourcesBySlug.get(s.plugin_slug) ?? []),
      {
        name: s.source_name,
        paused: s.paused,
        lastRunAt: s.last_run_at,
        lastSuccessAt: s.last_success_at,
        lastError: s.last_error,
        lastErrorAt: s.last_error_at,
        failures: s.failures,
        heldSince: s.held_since,
      },
    ]);
  }
  const serversBySlug = new Map(servers.map((s) => [s.plugin_slug, s]));
  const backoffBySlug = new Map(
    backoffs.flatMap((b) => {
      const parsed = consumerBackoff.safeParse(b.consumer_backoff);
      return parsed.success ? [[b.plugin_slug, parsed.data] as const] : [];
    }),
  );
  const problemBySlug = new Map(problems.map((p) => [p.plugin_slug, p]));
  const unscheduledBySlug = new Map<string, z.infer<typeof unscheduledWorker>[]>();
  for (const u of unscheduled) {
    const parsed = unscheduledWorker.safeParse({
      workerName: u.worker_name,
      cron: u.cron,
      reason: u.reason,
    });
    if (!parsed.success) continue;
    unscheduledBySlug.set(u.plugin_slug, [
      ...(unscheduledBySlug.get(u.plugin_slug) ?? []),
      parsed.data,
    ]);
  }
  for (const p of plugins) {
    const s = serversBySlug.get(p.slug) ?? { loaded: 0, failing: 0 };
    const problem = problemBySlug.get(p.slug);
    const state: PluginHealth["state"] =
      p.status !== "active"
        ? "not_running"
        : p.unapprovedCapabilities.length > 0 || p.releaseUnapproved
          ? "awaiting_approval"
          : s.failing > 0
            ? "failing"
            : s.loaded > 0
              ? "running"
              : "unreported";
    out.set(p.slug, {
      state,
      servers: { loaded: s.loaded, failing: s.failing },
      awaitingCapabilities: state === "awaiting_approval" ? [...p.unapprovedCapabilities] : [],
      awaitingRelease: state === "awaiting_approval" && p.releaseUnapproved,
      awaitingManifestDigest: state === "awaiting_approval" ? p.manifestDigest : null,
      problem: state === "failing" && problem ? summary(problem) : null,
      recentErrors: recent.filter((r) => r.plugin_slug === p.slug).map(summary),
      consumerBackoff: backoffBySlug.get(p.slug) ?? null,
      consumerRebuild: rebuildBySlug.get(p.slug) ?? null,
      unscheduledWorkers: unscheduledBySlug.get(p.slug) ?? [],
      callCost: costSummary(costs.filter((c) => c.plugin_slug === p.slug)),
      collectTables: collectBySlug.get(p.slug) ?? [],
      externalSources: sourcesBySlug.get(p.slug) ?? [],
    });
  }
  return out;
}

/**
 * The latest recent problem of every slug that has errors but no `plugins`
 * row: plugins found on disk that never verified, newest first. Once the
 * plugin verifies and gets its row, its old errors are its own history
 * (`recentErrors`) instead.
 *
 * @param slug only this slug (plugins.get), else every slug.
 */
export async function readDiscoveryFailures(
  tx: TransactionRunner,
  slug?: string,
): Promise<PluginDiscoveryFailure[]> {
  const rows = (await tx.execute(sql`
    SELECT * FROM (
      SELECT DISTINCT ON (e.plugin_slug)
             e.plugin_slug, e.phase, e.error_class, e.message, e.occurrences,
             e.first_seen_at, e.last_seen_at, ${reportState(sql`e`)} AS report
      FROM plugin_errors e
      WHERE NOT EXISTS (SELECT 1 FROM plugins p WHERE p.slug = e.plugin_slug)
        AND e.last_seen_at > now() - ${RECENT_WINDOW}::interval
        ${slug === undefined ? sql`` : sql`AND e.plugin_slug = ${slug}`}
      ORDER BY e.plugin_slug, e.last_seen_at DESC
    ) latest
    ORDER BY last_seen_at DESC
  `)) as unknown as ErrorRow[];
  return rows.map((r) => pluginDiscoveryFailure.parse({ slug: r.plugin_slug, ...summary(r) }));
}

/**
 * What `plugins.get` answers for a slug that is not installed but was
 * found and failed verification: says why and what fixes it.
 */
export function describeDiscoveryFailure(f: PluginDiscoveryFailure): string {
  return (
    `Plugin "${f.slug}" is not installed: Caelo found it on disk but could not verify it ` +
    `(${f.phase}, ${f.errorClass}, ${f.occurrences}x, last ${f.lastSeenAt}): ${f.message}. ` +
    "Nothing of it is loaded. Fix: rebuild the plugin (dist/index.js) and sign its manifest again, then redeploy or restart; " +
    "it then appears in /settings/plugins awaiting activation."
  );
}

/**
 * #1990 — the lines a person or the AI needs about a plugin's external
 * sources: a failing one, a held result, a paused one. A source that runs
 * has none. The error is text another website caused; callers that hand it
 * to the AI mark it as site data.
 */
export function externalSourceProblems(
  sources: readonly PluginExternalSourceHealth[],
  quote: (outside: string) => string = (text) => text,
): string[] {
  const out: string[] = [];
  for (const s of sources) {
    if (s.lastError)
      out.push(
        `source ${s.name}: failing since ${s.lastErrorAt ?? "an unknown time"} (${s.failures} run(s), last success ${s.lastSuccessAt ?? "never"}): ${quote(s.lastError.slice(0, 500))}; its rows stay as they were and the next scheduled run tries again`,
      );
    if (s.heldSince)
      out.push(
        `source ${s.name}: a result is held since ${s.heldSince} because it would empty the table or remove more than half of it; list_plugin_sources shows its counts; the operator decides (propose_apply_plugin_source_result, or Settings → Plugins)`,
      );
    if (s.paused) out.push(`source ${s.name}: paused; it fetches nothing until someone resumes it`);
  }
  return out;
}

/**
 * Epic #1893 — the lines a person or the AI needs about a plugin's collect
 * and both tables: a failed collect, rows outside after the last run, and
 * the door closed by `dailyCap`. A table with nothing to report has none.
 */
export function collectTableProblems(tables: readonly PluginCollectTableHealth[]): string[] {
  const out: string[] = [];
  for (const t of tables) {
    const where = `${t.table} (${t.environment})`;
    if (t.lastError)
      out.push(
        `${where}: the last collect failed at ${t.lastErrorAt ?? "an unknown time"}: ${t.lastError}; the next scheduler tick tries again`,
      );
    else if (t.backlog > 0)
      out.push(`${where}: ${t.backlog} visitor rows still outside after the last collect`);
    if (t.cappedAt)
      out.push(
        `${where}: its daily cap was reached at ${t.cappedAt}; visitors got "too many today" for the rest of that UTC day`,
      );
  }
  return out;
}
