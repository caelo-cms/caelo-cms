// SPDX-License-Identifier: MPL-2.0

/**
 * Read tools for the operator dashboards the agent could not see (agent-tool
 * parity, part 2): AI spend, a plugin's detail + AI spend against its cap,
 * the public gateway's traffic, request log and rate-limit profiles, the
 * email transport, filed bug reports and the media CDN settings.
 *
 * Every one is a pure read over an op that already admits the AI actor; the
 * operator panels render the same ops. They exist so "what did we spend on
 * AI this month?", "is the contact form being hammered?" or "is email set
 * up?" get answered in the chat instead of sending the operator to a panel.
 * Several return raw values that must not enter the transcript (a plugin's
 * full source, email transport config), so those set `includeValue: false`
 * and render only what the model needs.
 */

import { runningModuleTemplates } from "@caelo-cms/plugin-host";
import { execute } from "@caelo-cms/query-api";
import { describeFeedWait, type ExecutionContext, siteData } from "@caelo-cms/shared";
import { z } from "zod";
import type { listBugReportsOp } from "../../ops/ai/bug-reports.js";
import { updateOffered } from "../../ops/content/module-templates.js";
import type { contentFeedStatusOp } from "../../ops/content_feed_pass.js";
import type { getEmailConfigOp } from "../../ops/email_config.js";
import type {
  listGatewayAnalyticsOp,
  listGatewayRequestsOp,
  listRateLimitProfilesOp,
} from "../../ops/gateway.js";
import type { mediaGetSettingsOp } from "../../ops/media.js";
import {
  awaitingApprovalReason,
  collectTableProblems,
  externalSourceProblems,
} from "../../ops/plugins/health.js";
import { externalSourceLines } from "../../ops/plugins/manifest-changes.js";
import type { getPluginOp } from "../../ops/plugins/registry.js";
import type { aggregateAiCallsOp, aggregatePluginAiSpendOp } from "../../ops/security/ai_calls.js";
import type { aggregateAuditByOpPrefixOp } from "../../ops/security/ai_calls_by_op.js";
import { describeError, toolError } from "./_describe-error.js";
import { makeListReadTool } from "./_list-read-tool.js";
import { makeReadTool } from "./_make-read-tool.js";
import type { ToolContext, ToolDefinitionWithHandler } from "./dispatch.js";
import { copiesLine, templateCopies, UPDATE_OFFER_STEPS } from "./list-module-templates.js";

type OpValue<O extends { output: z.ZodType }> = z.infer<O["output"]>;

const noInput = z.object({}).strict();

/** Microcents (1e-8 USD) → "$1.23"; null → "uncapped". */
function usdFromMicrocents(microcents: number | null): string {
  return microcents === null ? "uncapped" : `$${(microcents / 100_000_000).toFixed(2)}`;
}

const usd = (v: number): string => `$${v.toFixed(2)}`;

// ─── AI spend ────────────────────────────────────────────────────────

const aiSpendInput = z
  .object({
    sinceDays: z
      .number()
      .int()
      .min(1)
      .max(365)
      .optional()
      .describe("Days back from now (default 30)."),
  })
  .strict();
type AiSpendInput = z.infer<typeof aiSpendInput>;

/** The cost dashboard's spend breakdown, plus where the AI's own activity went. */
export const getAiSpendTool: ToolDefinitionWithHandler<AiSpendInput> = {
  name: "get_ai_spend",
  description:
    "Report AI spend over a window: total cost + tokens, text vs image, per provider/model, per source (plugin, person, subagent), recent days, admin domains the AI's tool calls hit (op counts + failures). Use for what AI costs, why a budget warned, which feature is expensive. " +
    "Caps -> `get_ai_budgets`; one plugin vs its cap -> `get_plugin`.",
  schema: aiSpendInput,
  inputSchema: z.toJSONSchema(aiSpendInput) as Record<string, unknown>,
  handler: async (ctx, input, toolCtx) => {
    const since = new Date(Date.now() - (input.sinceDays ?? 30) * 86_400_000).toISOString();
    const spend = await execute(toolCtx.registry, toolCtx.adapter, ctx, "ai_calls.aggregate", {
      since,
    });
    if (!spend.ok) {
      return toolError(spend.error, `ai_calls.aggregate failed: ${describeError(spend.error)}`);
    }
    const v = spend.value as OpValue<typeof aggregateAiCallsOp>;
    const lines = [
      `AI spend since ${since.slice(0, 10)}: ${usd(v.totals.costUsd)} over ${v.totals.calls} calls ` +
        `(${v.totals.inputTokens} input / ${v.totals.outputTokens} output / ${v.totals.cachedTokens} cached tokens)`,
    ];
    if (v.perOperationType.length > 0) {
      lines.push(
        `by type: ${v.perOperationType.map((t) => `${t.operationType} ${usd(t.costUsd)} (${t.calls})`).join("; ")}`,
      );
    }
    for (const p of v.perProvider.slice(0, 10)) {
      lines.push(
        `model ${p.provider}/${p.model} (${p.operationType}): ${usd(p.costUsd)} (${p.calls} calls)`,
      );
    }
    for (const a of v.perAttribution.slice(0, 10)) {
      lines.push(`source ${a.kind} ${a.label}: ${usd(a.costUsd)} (${a.calls} calls)`);
    }
    for (const d of v.perDay.slice(-7)) {
      lines.push(`day ${d.day}: ${usd(d.costUsd)} (${d.calls} calls)`);
    }
    const activity = await execute(
      toolCtx.registry,
      toolCtx.adapter,
      ctx,
      "audit_events.aggregate_by_op_prefix",
      { sinceIso: since },
    );
    if (activity.ok) {
      const rows = (activity.value as OpValue<typeof aggregateAuditByOpPrefixOp>).rows;
      if (rows.length > 0) {
        lines.push(
          `AI activity by domain (ops run, failures): ${rows
            .slice(0, 15)
            .map((r) => `${r.opPrefix} ${r.opCount}/${r.failureCount}`)
            .join(", ")}`,
        );
      }
    } else {
      lines.push(`AI activity by domain unavailable: ${describeError(activity.error)}`);
    }
    return { ok: true, content: lines.join("\n"), value: v };
  },
};

// ─── plugin detail ───────────────────────────────────────────────────

const getPluginInput = z
  .object({ slug: z.string().min(1).max(120).describe("As `list_plugins` shows it.") })
  .strict();
type GetPluginInput = z.infer<typeof getPluginInput>;

/** Names from a manifest array of `{ name }` objects (tools, skills). */
function names(list: unknown): string[] {
  return Array.isArray(list)
    ? list.flatMap((e) =>
        e && typeof e === "object" && typeof (e as { name?: unknown }).name === "string"
          ? [(e as { name: string }).name]
          : [],
      )
    : [];
}

/**
 * What became of a core problem's bug report, in words the AI can repeat
 * to the operator without claiming the Caelo team was told when it was not.
 */
const REPORT_WORDS: Record<string, string> = {
  local: "recorded on this site, not sent (bug forwarding is off)",
  queued: "recorded on this site, about to be sent to the Caelo team",
  sent: "sent to the Caelo team",
  failed: "recorded on this site, sending it to the Caelo team failed",
};

/** One plugin error as one line: phase, class, report, count, when, message. Exported for its test. */
export function formatPluginError(e: {
  phase: string;
  errorClass: string;
  message: string;
  occurrences: number;
  lastSeenAt: string;
  report: string;
}): string {
  const report = REPORT_WORDS[e.report];
  return `[${e.phase}, ${e.errorClass}${report ? `, ${report}` : ""}] ${e.occurrences}x, last ${e.lastSeenAt}: ${e.message}`;
}

/** A manifest's `consentPurposes`, one `key (category): cookie, …` entry each. */
function consentPurposesLine(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return "(none)";
  return raw
    .map((p: { key?: unknown; category?: unknown; cookies?: unknown }) => {
      const cookies = Array.isArray(p.cookies)
        ? p.cookies.map((c: { name?: unknown }) => String(c?.name ?? "")).join(", ")
        : "";
      return `${String(p.key)} (${String(p.category)}): ${cookies || "no cookies"}`;
    })
    .join("; ");
}

/**
 * #1390 — the plugin's background cost lines: its change consumer's failure
 * backoff, and the time of the calls it made through its broker (core
 * operations and its own storage, pool wait included). Facts for the
 * operator; nothing here switches the plugin off or slows it down.
 */
export function pluginBackgroundLines(
  h: {
    consumerBackoff: { consecutiveFailures: number; nextRetryAt: string; lastError: string } | null;
    /** #1729 — a pending rebuild of its change consumer; #1998: its pass's progress. */
    consumerRebuild?: {
      resumable: boolean;
      since: string;
      done?: number;
      total?: number;
      reason?: "new" | "version" | "settings" | "request" | null;
      expectedEndAt?: string | null;
    } | null;
    callCost: {
      since: string | null;
      calls: number;
      totalMs: number;
      ops: ReadonlyArray<{ op: string; calls: number; totalMs: number; maxMs: number }>;
    };
  },
  /** #1998 — the plugin, as its pass's line names it. */
  slug = "the plugin",
): string[] {
  const lines: string[] = [];
  const b = h.consumerBackoff;
  if (b) {
    lines.push(
      `change consumer backing off: failed ${b.consecutiveFailures}x in a row, retried at ${b.nextRetryAt} (other plugins unaffected): ${b.lastError}`,
    );
  }
  const r = h.consumerRebuild;
  if (r) {
    const since = `last progress ${r.since}${r.resumable ? ", resumes from its stored cursor" : ""}`;
    if (r.total !== undefined && r.total > 0 && r.reason) {
      // #1998 — its draft feed's pass, in the words the Stage audit's wait
      // uses: how far it is and when it is expected to end.
      const progress =
        describeFeedWait([
          {
            slug,
            reason: r.reason,
            done: r.done ?? 0,
            total: r.total,
            feed: "draft",
            expectedEndAt: r.expectedEndAt ?? null,
          },
        ]) + (r.expectedEndAt ? "" : " (its end is estimated after its first chunk)");
      lines.push(
        `change consumer: ${progress} (${since}). It runs on every scheduler tick in the time the tick has left; no site change reaches the plugin and a Stage's quality check waits for it (it starts on its own when the pass ends, no second Stage needed). Other plugins are unaffected.`,
      );
    } else {
      lines.push(
        `change consumer rebuilding (${since}): no site change reaches it until the rebuild is done (other plugins unaffected)`,
      );
    }
  }
  const c = h.callCost;
  if (c.calls === 0) {
    lines.push("broker call time: none recorded on the live servers");
  } else {
    const ops = c.ops
      .map((o) => `${o.op} ${o.calls}x ${o.totalMs} ms (max ${o.maxMs} ms)`)
      .join("; ");
    lines.push(
      `broker call time (core ops + own storage, incl. pool wait) since ${c.since ?? "server start"}: ${c.calls} calls, ${c.totalMs} ms — ${ops}`,
    );
  }
  return lines;
}

/** #1990 — the external sources a plugin declares, as get_plugin lists them. */
function externalSourceDeclarationLines(raw: unknown): string[] {
  return externalSourceLines(raw).map(
    (line) => `external source ${line} (list_plugin_sources: where it stands)`,
  );
}

/** One plugin's detail + its last-24h AI spend against its cap. */
/** #1646 — the batches a plugin declares, as get_plugin lists them. */
function batchesLine(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return "(none)";
  return raw
    .map((b) => {
      const x = b as {
        operation?: string;
        description?: string;
        triggers?: string[];
        schedule?: string;
        size?: string;
        pieces?: { maxTasks?: number };
      };
      const how = (x.triggers ?? [])
        .map((t) =>
          t === "operator" ? "start_plugin_batch" : t === "schedule" ? `schedule ${x.schedule}` : t,
        )
        .join(", ");
      // #1776 — the machine a task needs; Caelo decides when and how wide it runs.
      const machine = `machine ${x.size ?? "S"}${x.pieces?.maxTasks ? `, in pieces on up to ${x.pieces.maxTasks} tasks` : ""}`;
      return `${x.operation} (${how}; ${machine}): ${x.description ?? ""}`;
    })
    .join("; ");
}

/** #1843 — where a plugin stands in the content feed, for `get_plugin`. */
function contentFeedLine(
  s: OpValue<typeof contentFeedStatusOp>["plugins"][number] | undefined,
): string {
  if (!s) return "content feed: no state yet (the next scheduler tick starts its full pass)";
  switch (s.state) {
    case "caught_up":
      return "content feed: caught up — every Stage delivers it the pages that changed";
    case "catching_up":
      return `content feed: catching up in the background (${s.reason ?? "new"}): ${s.done} of ${s.total} pages; a Stage built meanwhile waits for it: that Stage's quality check and search index finish when the pass ends, no second Stage needed`;
    case "waiting_for_stage":
      return "content feed: waiting for the next Stage to read the pages, then it catches up in the background";
    case "failed":
      return `content feed: its full pass stopped at ${s.done} of ${s.total} pages: ${s.error ?? "unknown error"} (the next scheduler tick retries from there)`;
  }
}

/**
 * Epic #1893 — a format-2 plugin's tables in one line: each with its
 * direction (where its rows come from and when they reach visitors) and
 * its daily cap of visitor inserts.
 */
function tablesLine(tables: object): string {
  const entries = Object.entries(tables as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const parts = entries.map(([name, raw]) => {
    const t = (raw ?? {}) as {
      direction?: Record<string, Record<string, unknown>>;
      dailyCap?: unknown;
    };
    const [kind, args] = Object.entries(t.direction ?? {})[0] ?? ["unknown", {}];
    const how =
      kind === "collect" || kind === "both"
        ? `${kind}: visitors write outside, collected within ${String(args.within)}`
        : kind === "publish"
          ? `publish: reaches visitors ${args.when === "release" ? "with Publish live" : "at once"}`
          : kind === "adminOnly"
            ? `admin only${args.draft ? ", with a draft" : ""}`
            : kind;
    return `${name} (${how}${typeof t.dailyCap === "number" ? `, at most ${t.dailyCap} visitor inserts a day` : ""})`;
  });
  return parts.join(", ") || "(none)";
}

/**
 * Epic #1893 — one line per module template: its copies, and UPDATE
 * OFFERED where a copy was made from another version than the running one.
 * A plugin that does not run shows the names its manifest declares.
 */
async function moduleTemplateLines(
  ctx: ExecutionContext,
  toolCtx: ToolContext,
  plugin: { readonly id: string; readonly slug: string },
  declared: readonly unknown[],
): Promise<string[]> {
  const running = runningModuleTemplates(plugin.slug);
  if (running.length === 0) {
    return [`module templates (not running): ${names(declared).join(", ")}`];
  }
  const copies = await templateCopies(ctx, toolCtx, [plugin.id]);
  if (!copies.ok) return [`module templates: copies unavailable (${copies.message})`];
  const lines = running.map(
    (t) =>
      `module template ${t.template.name}: ${copiesLine(t, copies.value.get(`${t.pluginId}/${t.template.name}`) ?? [])}`,
  );
  const offered = running.some((t) =>
    (copies.value.get(`${t.pluginId}/${t.template.name}`) ?? []).some((c) => updateOffered(c, t)),
  );
  if (offered) {
    lines.push(
      `update offered: list_module_templates shows the current template. ${UPDATE_OFFER_STEPS}`,
    );
  }
  return lines;
}

export const getPluginTool: ToolDefinitionWithHandler<GetPluginInput> = {
  name: "get_plugin",
  description:
    "Read one plugin in detail: version, tier, status, signature, health (loaded on the running servers? why not), recent errors, change-consumer backoff, time of its broker calls (core ops + own storage), validator findings, declared tools/skills/capabilities, required plugins + active plugins requiring it, what it asks visitors to consent to (purpose, category, cookies), its content-feed catch-up, AI spend last 24h vs its cap. Never returns source.\n" +
    "USE FOR: when `list_plugins`' summary isn't enough: why it fails or a submission was rejected, what an inactive plugin adds before `activate_plugin`, whether it nears its AI cap.\n" +
    "Errors: `core` = Caelo's fault; its line says whether the bug report was only recorded on this site or sent to the Caelo team -> repeat exactly, never say the team knows unless it says sent | `plugin` = the plugin's own code | `transient` = retried. Errors never switch a plugin off.",
  schema: getPluginInput,
  inputSchema: z.toJSONSchema(getPluginInput) as Record<string, unknown>,
  handler: async (ctx, input, toolCtx) => {
    const r = await execute(toolCtx.registry, toolCtx.adapter, ctx, "plugins.get", input);
    if (!r.ok) return toolError(r.error, `plugins.get failed: ${describeError(r.error)}`);
    const plugin = (r.value as OpValue<typeof getPluginOp>).plugin;
    if (!plugin) {
      return {
        ok: false,
        content: `No plugin "${input.slug}" — list_plugins shows the installed plugins and their slugs.`,
      };
    }
    const m = (plugin.manifestJson ?? {}) as Record<string, unknown>;
    const lines = [
      `${plugin.slug} v${plugin.version} — tier ${plugin.tier}, status ${plugin.status}, ${plugin.manifestSignature ? "release-signed" : "unsigned"}`,
      `tools: ${names(m.tools).join(", ") || "(none)"}`,
      `skills: ${names(m.skills).join(", ") || "(none)"}`,
      `requested capabilities: ${Array.isArray(m.requestedCapabilities) ? m.requestedCapabilities.join(", ") || "(none)" : "(none)"}`,
      `requires plugins: ${plugin.requiresPlugins.join(", ") || "(none)"} (each must be active first)`,
      `required by (active): ${plugin.requiredBy.join(", ") || "(none)"}`,
      `consent purposes: ${consentPurposesLine(m.consentPurposes)}`,
      `batches: ${batchesLine(m.batchOperations)}`,
      `collections: ${
        m.collections && typeof m.collections === "object"
          ? Object.keys(m.collections).join(", ") || "(none)"
          : "(none)"
      }${m.config ? "; has settings (get_plugin_config)" : ""}`,
    ];
    // Epic #1893 — its tables, each with where its rows come from.
    if (m.tables && typeof m.tables === "object") lines.push(`tables: ${tablesLine(m.tables)}`);
    // Epic #1893 — its ready-made modules and the library's copies of them.
    if (Array.isArray(m.moduleTemplates) && m.moduleTemplates.length > 0) {
      lines.push(...(await moduleTemplateLines(ctx, toolCtx, plugin, m.moduleTemplates)));
    }
    const h = plugin.health;
    lines.push(
      `health: ${h.state} (servers: ${h.servers.loaded} loaded, ${h.servers.failing} failing)`,
    );
    if (h.state === "awaiting_approval") {
      lines.push(
        `not running: ${awaitingApprovalReason(h)}. Call propose_approve_plugin_release (manifestDigest ${h.awaitingManifestDigest}) so the operator can approve it; reload_plugin cannot approve it, and Publish live refuses until then.`,
      );
    }
    if (h.problem) lines.push(`problem: ${formatPluginError(h.problem)}`);
    // #1728 — current state, unlike the 7-day error history below.
    for (const w of h.unscheduledWorkers) {
      lines.push(
        `worker off the schedule: ${w.workerName} (cron "${w.cron}": ${w.reason}). The plugin's other workers run; this one runs only after a release of the plugin fixes its pattern.`,
      );
    }
    // Epic #1893 — per collect or both table: last full collect, backlog, cap.
    for (const t of h.collectTables) {
      lines.push(
        `table ${t.table} (${t.environment}): last collected to empty ${t.lastFull ?? "never"}, ${t.backlog} rows outside`,
      );
    }
    for (const line of collectTableProblems(h.collectTables)) lines.push(`table problem: ${line}`);
    // #1990 — its external sources: what each fetches, and one that fails, is held or paused.
    lines.push(...externalSourceDeclarationLines(m.externalSources));
    for (const line of externalSourceProblems(h.externalSources, siteData))
      lines.push(`source problem: ${line}`);
    for (const e of h.recentErrors) lines.push(`recent error: ${formatPluginError(e)}`);
    lines.push(...pluginBackgroundLines(h, plugin.slug));
    if (plugin.rejectionReason) lines.push(`rejected: ${plugin.rejectionReason}`);
    for (const f of plugin.validationErrors) lines.push(`validator: ${JSON.stringify(f)}`);
    // #1843 — a plugin on the content feed catches up in the background.
    if (m.contentFeed) {
      const feed = await execute(toolCtx.registry, toolCtx.adapter, ctx, "content_feed.status", {
        plugins: [{ pluginId: plugin.id, slug: plugin.slug }],
      });
      lines.push(
        feed.ok
          ? contentFeedLine((feed.value as OpValue<typeof contentFeedStatusOp>).plugins[0])
          : `content feed: unavailable (${describeError(feed.error)})`,
      );
    }
    const spend = await execute(
      toolCtx.registry,
      toolCtx.adapter,
      ctx,
      "ai_calls.aggregate_per_plugin",
      { pluginId: plugin.id },
    );
    if (spend.ok) {
      const s = spend.value as OpValue<typeof aggregatePluginAiSpendOp>;
      lines.push(
        `AI spend last 24h: ${usdFromMicrocents(s.last24hMicrocents)} over ${s.last24hCalls} calls; cap ${usdFromMicrocents(s.capMicrocents)}` +
          // #1729 — an installed plugin's approved cap; the Owner can only set a lower one.
          (s.approvedCapMicrocents !== null
            ? ` (approved with this version ${usdFromMicrocents(s.approvedCapMicrocents)}, the Owner's ${usdFromMicrocents(s.ownerCapMicrocents)})`
            : "") +
          (s.capExceeded ? " — CAP REACHED (the plugin's AI calls are refused)" : ""),
      );
    } else {
      lines.push(`AI spend unavailable: ${describeError(spend.error)}`);
    }
    // No `value`: the op row carries the plugin's full source code.
    return { ok: true, content: lines.join("\n") };
  },
};

// ─── gateway ─────────────────────────────────────────────────────────

export const getGatewayAnalyticsTool = makeReadTool({
  name: "get_gateway_analytics",
  description:
    "Public API gateway traffic (visitor writes to plugin endpoints: forms, comments, signups) over a rolling window: requests, p95 latency, errors, throttled + honeypot-caught counts, overall and for the busiest (plugin, operation) pairs. " +
    "Use when a form may be spammed or an endpoint slow, and before `tune_rate_limit`. Individual requests -> `list_gateway_requests`.",
  opName: "gateway.list_analytics",
  input: z
    .object({
      windowSec: z
        .number()
        .int()
        .min(60)
        .max(86_400)
        .optional()
        .describe("Seconds (default 3600)."),
      topN: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  format: (value) => {
    const v = value as OpValue<typeof listGatewayAnalyticsOp>;
    const o = v.overall;
    return [
      `last ${v.windowSec}s: ${o.requests} requests, p95 ${o.p95Ms}ms, ${o.errorCount} errors, ${o.throttledCount} throttled, ${o.honeypotCount} honeypot`,
      ...v.perOp.map(
        (p) =>
          `${p.pluginSlug}.${p.operation}: ${p.requests} req, p95 ${p.p95Ms}ms, ${p.errorCount} errors, ${p.throttledCount} throttled`,
      ),
    ].join("\n");
  },
});

export const listGatewayRequestsTool = makeListReadTool<
  { pluginSlug?: string; onlyErrors?: boolean },
  OpValue<typeof listGatewayRequestsOp>["rows"][number]
>({
  name: "list_gateway_requests",
  description:
    "List recent public API gateway requests, newest first: plugin, operation, status, duration, body size, rate-limited/honeypot/captcha. Diagnose a failing or abused endpoint; totals -> `get_gateway_analytics`.",
  opName: "gateway.list_recent_requests",
  input: z
    .object({
      pluginSlug: z.string().min(1).max(120).optional(),
      onlyErrors: z.boolean().optional().describe("Only status >= 400."),
    })
    .strict(),
  paging: {
    kind: "offset",
    maxLimit: 200,
    // The op drops log rows that fail validation (cms_public is untrusted):
    // count them as read, so a dropped row never ends the list early.
    scanned: (value) => {
      const v = value as OpValue<typeof listGatewayRequestsOp>;
      return v.rows.length + v.droppedRows;
    },
  },
  rows: (value) => (value as OpValue<typeof listGatewayRequestsOp>).rows,
  label: "requests",
  columns: [
    { key: "at", value: (r) => r.createdAt },
    { key: "op", value: (r) => `${r.pluginSlug}.${r.operation}` },
    { key: "status", value: (r) => r.statusCode },
    { key: "ms", value: (r) => r.durationMs },
    { key: "bytes", value: (r) => r.bodyBytes },
    {
      key: "flags",
      value: (r) =>
        [
          r.wasRateLimited ? "throttled" : "",
          r.wasHoneypotCaught ? "honeypot" : "",
          r.captchaPassed ? "captcha" : "",
        ]
          .filter(Boolean)
          .join("|"),
    },
    { key: "error", value: (r) => r.errorKind ?? "" },
  ],
  emptyMessage: "No gateway requests recorded (for that filter).",
});

export const listRateLimitProfilesTool = makeListReadTool<
  Record<string, never>,
  OpValue<typeof listRateLimitProfilesOp>["profiles"][number]
>({
  name: "list_rate_limit_profiles",
  description:
    "List named rate-limit profiles (per-visitor max per window) + how many plugin endpoints use each. Read before `tune_rate_limit` so the proposal fits the limits in use.",
  opName: "gateway.list_rate_limit_profiles",
  // The op returns every row of a bounded domain: the tool pages in memory.
  paging: { kind: "complete" },
  input: noInput,
  rows: (value) => (value as OpValue<typeof listRateLimitProfilesOp>).profiles,
  label: "profiles",
  columns: [
    { key: "name", value: (p) => p.name },
    { key: "limit", value: (p) => `${p.perVisitorMax}/${p.windowSeconds}s` },
    { key: "usedBy", value: (p) => p.usedBy },
    { key: "description", value: (p) => p.description },
  ],
  emptyMessage:
    "No rate-limit profiles defined — every endpoint uses its own override or the default.",
});

// ─── email, bug reports, media settings ─────────────────────────────

export const getEmailConfigTool = makeReadTool({
  name: "get_email_config",
  description:
    'Read the site\'s email setup: transport, from-address, settings. Set credentials read "[redacted]" (you see THAT a key exists, never the key). ' +
    "Use before `propose_set_email_config`, or when a form/newsletter mail didn't arrive (then `send_test_email` checks delivery).",
  opName: "email_config.get",
  input: noInput,
  // The op redacts secrets for the AI actor (#588); keeping the raw value
  // out of the transcript is a second fence, not the only one.
  includeValue: false,
  format: (value) => {
    const c = (value as OpValue<typeof getEmailConfigOp>).config;
    if (c.transport === "none") return "Email is not set up (transport: none).";
    return `transport: ${c.transport}\nfrom: ${c.fromAddress || "(not set)"}\nsettings: ${JSON.stringify(c.config)}\nupdated: ${c.updatedAt}`;
  },
});

export const listBugReportsTool = makeListReadTool<
  { status?: "new" | "triaged" | "fixed" | "invalid"; kind?: "defect" | "suggestion" },
  OpValue<typeof listBugReportsOp>["reports"][number]
>({
  name: "list_bug_reports",
  description:
    "List reports filed against Caelo — defects (via `bug_report` or auto-captured by the chat) and suggestions (via `bug_report` kind=suggestion) — newest first. Call BEFORE `bug_report` to see whether it is already reported; `kind` narrows to one kind. " +
    "Forwarding column: local_only = this site only, the Caelo team has NOT seen it | queued = will be sent | sent = the team received it | failed = sending failed, stored here only. " +
    'local_only/failed reach the team only when the Owner clicks "Send unsent reports" on Settings → Detected bugs (sending turned on); you cannot send them. ' +
    "Never tell the operator the team knows unless forwarding is sent.",
  opName: "ai_bug_reports.list",
  input: z
    .object({
      status: z.enum(["new", "triaged", "fixed", "invalid"]).optional(),
      kind: z.enum(["defect", "suggestion"]).optional(),
    })
    .strict(),
  paging: {
    kind: "offset",
    maxLimit: 200,
    total: (value) => (value as OpValue<typeof listBugReportsOp>).total,
  },
  rows: (value) => (value as OpValue<typeof listBugReportsOp>).reports,
  label: "bug_reports",
  columns: [
    { key: "createdAt", value: (r) => r.createdAt },
    { key: "kind", value: (r) => r.kind },
    { key: "status", value: (r) => r.status },
    // A suggestion has no severity.
    { key: "severity", value: (r) => r.severity ?? "" },
    { key: "tool", value: (r) => r.suspectedTool ?? "" },
    { key: "forwarding", value: (r) => r.forwardingState },
    { key: "title", value: (r) => r.title },
  ],
  emptyMessage: "No bug reports filed (for that status and kind).",
});

export const getMediaSettingsTool = makeReadTool({
  name: "get_media_settings",
  description:
    "Read media CDN settings: whether heavily used images are copied to the CDN, from which usage count. Changing them = Owner decision (billing) at /settings/media.",
  opName: "media.get_settings",
  input: noInput,
  format: (value) => {
    const v = value as OpValue<typeof mediaGetSettingsOp>;
    return `CDN copy ${v.cdnCopyEnabled ? "enabled" : "disabled"}; threshold ${v.cdnUsageThreshold} uses`;
  },
});
