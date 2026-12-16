// SPDX-License-Identifier: MPL-2.0

/**
 * Unit tests for the agent-tool parity part-2 tools (operator dashboards,
 * history, content maintenance): Zod schema at the tool boundary + handler
 * logic (op inputs, result copy, what stays out of the transcript) against
 * STUB ops. Behaviour against Postgres is pinned in
 * `src/__tests__/agent-parity-tools-2.integration.test.ts`.
 *
 * The stub adapter runs the registered stub handler directly — `execute`
 * still does the real lookup, actorScope check and input validation.
 */

import { describe, expect, it } from "bun:test";
import {
  type DatabaseAdapter,
  defineOperation,
  type OperationDefinition,
  OperationRegistry,
} from "@caelo-cms/query-api";
import { type ExecutionContext, err } from "@caelo-cms/shared";
import { z } from "zod";

import {
  getPageSeoTool,
  listImportRunsTool,
  listMediaUsagesTool,
  listSkillPinDefaultsTool,
  listStaleSeoPagesTool,
  logImportEventsTool,
  refreshPagePathTool,
  setSkillPinDefaultsTool,
} from "../content-maintenance-tools.js";
import { type ToolContext, ToolRegistry, type ToolResult } from "../dispatch.js";
import {
  getModuleImpactTool,
  getSnapshotTool,
  listSnapshotsTool,
  listUnpublishedChangesTool,
} from "../history-tools.js";
import { createDefaultToolRegistry } from "../index.js";
import {
  getAiSpendTool,
  getEmailConfigTool,
  getGatewayAnalyticsTool,
  getMediaSettingsTool,
  getPluginTool,
  listBugReportsTool,
  listGatewayRequestsTool,
  listRateLimitProfilesTool,
} from "../operator-dashboard-tools.js";

const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-0000000000a1",
  actorKind: "ai",
  requestId: "agent-parity-tools-2-test",
};

const U1 = "11111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";

type Call = { op: string; input: unknown; ctx: ExecutionContext };

/** A registry of stub ops + a stub adapter that runs their handlers directly. */
function harness(
  stubs: Record<string, (input: never, ctx: ExecutionContext) => unknown>,
  extra: Partial<ToolContext> = {},
) {
  const calls: Call[] = [];
  const registry = new OperationRegistry();
  for (const [name, fn] of Object.entries(stubs)) {
    registry.register(
      defineOperation({
        name,
        readScope: "request",
        actorScope: ["human", "ai", "system"],
        database: "cms_admin",
        input: z.any(),
        output: z.any(),
        handler: async (ctx, input) => {
          calls.push({ op: name, input, ctx });
          const r = fn(input as never, ctx);
          return (r && typeof r === "object" && "ok" in r ? r : { ok: true, value: r }) as never;
        },
      }),
    );
  }
  const adapter = {
    runOperation: (op: OperationDefinition, ctx: ExecutionContext, input: unknown) =>
      op.handler(ctx, input, {} as never),
  } as unknown as DatabaseAdapter;
  const toolCtx: ToolContext = { adapter, registry, ...extra };
  return { calls, toolCtx };
}

async function run(
  tool: Parameters<ToolRegistry["register"]>[0],
  args: unknown,
  toolCtx: ToolContext,
): Promise<ToolResult> {
  const reg = new ToolRegistry();
  reg.register(tool);
  return reg.dispatch(tool.name, args, AI, toolCtx);
}

const NEW_TOOLS = [
  "get_ai_spend",
  "get_plugin",
  "get_gateway_analytics",
  "list_gateway_requests",
  "list_rate_limit_profiles",
  "get_email_config",
  "list_bug_reports",
  "get_media_settings",
  "list_snapshots",
  "get_snapshot",
  "get_module_impact",
  "list_unpublished_changes",
  "list_media_usages",
  "get_page_seo",
  "list_stale_seo_pages",
  "refresh_page_path",
  "list_import_runs",
  "log_import_events",
  "list_skill_pin_defaults",
  "set_skill_pin_defaults",
];

describe("registration", () => {
  it("every part-2 tool is in the default registry with a strict JSON Schema", () => {
    const tools = createDefaultToolRegistry();
    const byName = new Map(tools.list().map((t) => [t.name, t]));
    for (const name of NEW_TOOLS) {
      const t = byName.get(name);
      expect(t, name).toBeDefined();
      const schema = t?.inputSchema as { additionalProperties?: unknown } | undefined;
      expect(schema?.additionalProperties).toBe(false);
    }
  });
});

describe("get_ai_spend", () => {
  const AGG = {
    totals: { calls: 4, inputTokens: 100, outputTokens: 50, cachedTokens: 10, costUsd: 1.5 },
    perDay: [{ day: "2026-10-01", calls: 4, inputTokens: 100, outputTokens: 50, costUsd: 1.5 }],
    perProvider: [
      { provider: "anthropic", model: "m", operationType: "text", calls: 4, costUsd: 1.5 },
    ],
    perOperationType: [{ operationType: "text", calls: 4, costUsd: 1.5 }],
    perPlugin: [],
    perAttribution: [{ kind: "user", label: "o@x.test", calls: 4, costUsd: 1.5 }],
  };

  it("passes the window as `since` and renders spend + AI activity", async () => {
    const h = harness({
      "ai_calls.aggregate": () => AGG,
      "audit_events.aggregate_by_op_prefix": () => ({
        windowSinceIso: "x",
        rows: [{ opPrefix: "pages", opCount: 9, successRate: 1, failureCount: 0 }],
      }),
    });
    const before = Date.now();
    const r = await run(getAiSpendTool, { sinceDays: 7 }, h.toolCtx);
    expect(r.ok).toBe(true);
    const since = Date.parse((h.calls[0]?.input as { since: string } | undefined)?.since ?? "");
    expect(Math.round((before - since) / 86_400_000)).toBe(7);
    expect(r.content).toContain("$1.50 over 4 calls");
    expect(r.content).toContain("model anthropic/m");
    expect(r.content).toContain("pages 9/0");
  });

  it("rejects an out-of-range window before any op runs", async () => {
    const h = harness({ "ai_calls.aggregate": () => AGG });
    expect((await run(getAiSpendTool, { sinceDays: 0 }, h.toolCtx)).ok).toBe(false);
    expect((await run(getAiSpendTool, { since: "x" }, h.toolCtx)).ok).toBe(false);
    expect(h.calls).toHaveLength(0);
  });

  it("still reports spend when the activity breakdown fails", async () => {
    const h = harness({
      "ai_calls.aggregate": () => AGG,
      "audit_events.aggregate_by_op_prefix": () =>
        err({ kind: "HandlerError", operation: "audit", message: "boom" }),
    });
    const r = await run(getAiSpendTool, {}, h.toolCtx);
    expect(r.ok).toBe(true);
    expect(r.content).toContain("activity by domain unavailable");
  });
});

describe("get_plugin", () => {
  const PLUGIN = {
    id: U1,
    slug: "forms",
    version: "1.0.0",
    tier: 1,
    status: "active",
    manifestJson: {
      tools: [{ name: "list_form_submissions" }],
      skills: [{ name: "forms-skill" }],
      requestedCapabilities: ["email.send"],
      consentPurposes: [
        {
          key: "visitor_id",
          category: "functional",
          cookies: [{ name: "__session" }],
        },
      ],
    },
    requiresPlugins: ["consent-manager"],
    requiredBy: ["newsletter"],
    sourceCode: "SECRET_SOURCE_MARKER",
    validationErrors: [],
    manifestSignature: "sig",
    rejectionReason: null,
    health: {
      state: "failing",
      servers: { loaded: 1, failing: 1 },
      problem: {
        phase: "activate",
        errorClass: "plugin",
        message: "SMTP host refused",
        occurrences: 2,
        firstSeenAt: "2026-10-23T08:00:00.000Z",
        lastSeenAt: "2026-10-23T08:05:00.000Z",
        report: "none",
      },
      recentErrors: [],
      consumerBackoff: {
        consecutiveFailures: 4,
        nextRetryAt: "2026-11-03T10:00:08.000Z",
        lastError: "HandlerError: canceling statement due to statement timeout",
      },
      unscheduledWorkers: [
        { workerName: "weekly_digest", cron: "0 0 * * SUN6", reason: "CronPattern: Syntax error" },
      ],
      collectTables: [
        {
          table: "subscribers",
          environment: "live",
          lastFull: "2026-12-02T09:00:00.000Z",
          backlog: 0,
          cappedAt: "2026-12-02T10:15:00.000Z",
          lastError: null,
          lastErrorAt: null,
        },
      ],
      // #1990 — an external source whose fetch fails.
      externalSources: [
        {
          name: "updates",
          paused: false,
          lastRunAt: "2026-12-02T10:17:00.000Z",
          lastSuccessAt: "2026-12-02T09:17:00.000Z",
          lastError: "https://example.org/updates.json answered HTTP 503",
          lastErrorAt: "2026-12-02T10:17:00.000Z",
          failures: 2,
          heldSince: null,
        },
      ],
      callCost: {
        since: "2026-11-03T09:00:00.000Z",
        calls: 12,
        totalMs: 240_500,
        ops: [{ op: "content_instances.list", calls: 4, totalMs: 240_000, maxMs: 60_000 }],
      },
    },
  };

  it("renders detail + AI spend and never returns the source", async () => {
    const h = harness({
      "plugins.get": () => ({ plugin: PLUGIN }),
      "ai_calls.aggregate_per_plugin": () => ({
        pluginId: U1,
        capMicrocents: 100_000_000,
        last24hMicrocents: 100_000_000,
        last24hCalls: 3,
        capPct: 1,
        capExceeded: true,
      }),
    });
    const r = await run(getPluginTool, { slug: "forms" }, h.toolCtx);
    expect(r.ok).toBe(true);
    expect(r.content).toContain("list_form_submissions");
    expect(r.content).toContain("email.send");
    expect(r.content).toContain("CAP REACHED");
    // #1008 — health and why it is failing, so the AI can explain it.
    expect(r.content).toContain("health: failing (servers: 1 loaded, 1 failing)");
    // Epic #1893 — per collect table, and the door its daily cap closed.
    expect(r.content).toContain(
      "table subscribers (live): last collected to empty 2026-12-02T09:00:00.000Z, 0 rows outside",
    );
    expect(r.content).toContain("its daily cap was reached at 2026-12-02T10:15:00.000Z");
    // #1990 — a failing external source, the other website's text marked as site data.
    expect(r.content).toContain(
      "source problem: source updates: failing since 2026-12-02T10:17:00.000Z (2 run(s), last success 2026-12-02T09:17:00.000Z): <site-data>",
    );
    expect(r.content).toContain("problem: [activate, plugin] 2x");
    expect(r.content).toContain("SMTP host refused");
    // #1728 — a worker off the schedule, as current state (not the error history).
    expect(r.content).toContain(
      'worker off the schedule: weekly_digest (cron "0 0 * * SUN6": CronPattern: Syntax error).',
    );
    // #1390 — the consumer's backoff and the broker call time.
    expect(r.content).toContain(
      "change consumer backing off: failed 4x in a row, retried at 2026-11-03T10:00:08.000Z",
    );
    expect(r.content).toContain(
      "broker call time (core ops + own storage, incl. pool wait) since 2026-11-03T09:00:00.000Z: 12 calls, 240500 ms — content_instances.list 4x 240000 ms (max 60000 ms)",
    );
    // Dependencies both ways, and what it asks visitors to consent to.
    expect(r.content).toContain("requires plugins: consent-manager");
    expect(r.content).toContain("required by (active): newsletter");
    expect(r.content).toContain("consent purposes: visitor_id (functional): __session");
    expect(JSON.stringify(r)).not.toContain("SECRET_SOURCE_MARKER");
    expect(h.calls[1]?.input).toEqual({ pluginId: U1 });
  });

  it("says an active plugin waits for a capability approval and where the operator gives it (#1306)", async () => {
    const h = harness({
      "plugins.get": () => ({
        plugin: {
          ...PLUGIN,
          unapprovedCapabilities: ["change_journal"],
          health: {
            state: "awaiting_approval",
            servers: { loaded: 0, failing: 0 },
            awaitingCapabilities: ["change_journal"],
            awaitingManifestDigest: "a".repeat(64),
            problem: null,
            recentErrors: [],
            consumerBackoff: null,
            unscheduledWorkers: [],
            callCost: { since: null, calls: 0, totalMs: 0, ops: [] },
            collectTables: [],
            externalSources: [],
          },
        },
      }),
      "ai_calls.aggregate_per_plugin": () => ({
        pluginId: U1,
        capMicrocents: 100_000_000,
        last24hMicrocents: 0,
        last24hCalls: 0,
        capPct: 0,
        capExceeded: false,
      }),
    });
    const r = await run(getPluginTool, { slug: "forms" }, h.toolCtx);
    expect(r.content).toContain("health: awaiting_approval (servers: 0 loaded, 0 failing)");
    expect(r.content).toContain("Owner has not approved (change_journal)");
    expect(r.content).toContain(
      `propose_approve_plugin_release (manifestDigest ${"a".repeat(64)})`,
    );
    expect(r.content).toContain("reload_plugin cannot approve");
    expect(r.content).toContain("broker call time: none recorded");
    expect(r.content).not.toContain("backing off");
  });

  it("names list_plugins when the slug is unknown", async () => {
    const h = harness({ "plugins.get": () => ({ plugin: null }) });
    const r = await run(getPluginTool, { slug: "nope" }, h.toolCtx);
    expect(r.ok).toBe(false);
    expect(r.content).toContain("list_plugins");
  });
});

describe("gateway reads", () => {
  it("get_gateway_analytics forwards the window and renders per-op rows", async () => {
    const h = harness({
      "gateway.list_analytics": () => ({
        windowSec: 600,
        overall: { requests: 5, p95Ms: 20, errorCount: 1, throttledCount: 2, honeypotCount: 0 },
        perOp: [
          {
            pluginSlug: "forms",
            operation: "submit",
            requests: 5,
            p95Ms: 20,
            errorCount: 1,
            throttledCount: 2,
          },
        ],
        timeBuckets: [],
      }),
    });
    const r = await run(getGatewayAnalyticsTool, { windowSec: 600 }, h.toolCtx);
    expect(h.calls[0]?.input).toEqual({ windowSec: 600 });
    expect(r.content).toContain("forms.submit: 5 req");
    expect((await run(getGatewayAnalyticsTool, { windowSec: 5 }, h.toolCtx)).ok).toBe(false);
  });

  it("list_gateway_requests maps filters and pages server-side (#1538)", async () => {
    const h = harness({ "gateway.list_recent_requests": () => ({ rows: [], droppedRows: 0 }) });
    const r = await run(
      listGatewayRequestsTool,
      { pluginSlug: "forms", onlyErrors: true, limit: 20, offset: 10 },
      h.toolCtx,
    );
    expect(r.ok).toBe(true);
    // One row past the page says whether more exist.
    expect(h.calls[0]?.input).toEqual({
      pluginSlug: "forms",
      onlyErrors: true,
      offset: 10,
      limit: 21,
    });
    expect(r.content).toBe("No requests past offset 10.");
    const first = await run(listGatewayRequestsTool, {}, h.toolCtx);
    expect(first.content).toContain("No gateway requests");
  });

  // Regression (Copilot on #1539): the op drops log rows that fail
  // validation, so a page of `limit + 1` read rows came back with `limit`
  // valid ones and read as the end of the log.
  it("list_gateway_requests keeps paging past a dropped log row", async () => {
    const row = (i: number) => ({
      id: `r${i}`,
      pluginSlug: "forms",
      operation: "submit",
      statusCode: 200,
      durationMs: 5,
      bodyBytes: 10,
      wasRateLimited: false,
      wasHoneypotCaught: false,
      captchaPassed: true,
      errorKind: null,
      createdAt: `2026-11-09T10:00:${String(i).padStart(2, "0")}Z`,
    });
    // 11 rows read for limit 10 + 1, one of them invalid and dropped.
    const h = harness({
      "gateway.list_recent_requests": () => ({
        rows: Array.from({ length: 10 }, (_v, i) => row(i)),
        droppedRows: 1,
      }),
    });
    const r = await run(listGatewayRequestsTool, { limit: 10 }, h.toolCtx);
    expect(r.content).toContain("requests[10]");
    expect(r.content).toContain("# rows 1-10 — more exist; next: offset=10.");
    const allDropped = harness({
      "gateway.list_recent_requests": () => ({ rows: [], droppedRows: 11 }),
    });
    const empty = await run(listGatewayRequestsTool, { limit: 10 }, allDropped.toolCtx);
    expect(empty.content).toBe("No valid requests in rows 1-10 — more exist; next: offset=10.");
  });

  it("list_rate_limit_profiles renders TOON rows", async () => {
    const h = harness({
      "gateway.list_rate_limit_profiles": () => ({
        profiles: [
          {
            name: "strict",
            description: "forms",
            perVisitorMax: 5,
            windowSeconds: 60,
            usedBy: 2,
            updatedAt: "x",
          },
        ],
      }),
    });
    const r = await run(listRateLimitProfilesTool, {}, h.toolCtx);
    expect(r.content).toContain("strict,5/60s,2,forms");
  });
});

describe("email, bug reports, media settings", () => {
  it("get_email_config keeps the raw value out of the transcript", async () => {
    const h = harness({
      "email_config.get": () => ({
        config: {
          transport: "resend",
          fromAddress: "a@x.test",
          config: { apiKey: "[redacted]" },
          updatedAt: "x",
        },
      }),
    });
    const r = await run(getEmailConfigTool, {}, h.toolCtx);
    expect(r.content).toContain("transport: resend");
    expect(r.value).toBeUndefined();
    const none = harness({
      "email_config.get": () => ({
        config: { transport: "none", fromAddress: "", config: {}, updatedAt: "x" },
      }),
    });
    expect((await run(getEmailConfigTool, {}, none.toolCtx)).content).toContain("not set up");
  });

  it("list_bug_reports forwards the status filter", async () => {
    const h = harness({ "ai_bug_reports.list": () => ({ reports: [], total: 0 }) });
    await run(listBugReportsTool, { status: "new" }, h.toolCtx);
    // The op counts every match, so the page is asked for exactly.
    expect(h.calls[0]?.input).toEqual({ status: "new", offset: 0, limit: 50 });
    expect((await run(listBugReportsTool, { status: "open" }, h.toolCtx)).ok).toBe(false);
  });

  // Regression (Codex on #907): the op returns forwardingState but the tool's
  // columns dropped it, so the AI could not tell a local-only report from one
  // the Caelo team received.
  it("list_bug_reports shows where each report went", async () => {
    const report = (id: string, forwardingState: string) => ({
      id,
      createdAt: "2026-10-20 10:00:00+00",
      chatSessionId: null,
      title: `report ${id}`,
      whatHappened: "x",
      expected: "y",
      suspectedTool: "update_modules_many",
      evidence: null,
      severity: "degraded",
      blockedTask: false,
      status: "new",
      source: "ai",
      forwardingState,
    });
    const h = harness({
      "ai_bug_reports.list": () => ({
        reports: [report("a", "local_only"), report("b", "sent")],
        total: 2,
      }),
    });
    const r = await run(listBugReportsTool, {}, h.toolCtx);
    expect(r.content).toContain("forwarding");
    expect(r.content).toContain("local_only");
    expect(r.content).toContain("sent");
  });

  it("list_bug_reports filters by kind and shows each report's kind (#1192)", async () => {
    const row = {
      id: "s",
      createdAt: "2026-10-28 10:00:00+00",
      chatSessionId: null,
      kind: "suggestion",
      title: "add_tracking_tag has no page/locale filter",
      whatHappened: "x",
      expected: "y",
      suspectedTool: "add_tracking_tag",
      evidence: null,
      severity: null,
      blockedTask: false,
      status: "new",
      source: "ai",
      forwardingState: "queued",
    };
    const h = harness({ "ai_bug_reports.list": () => ({ reports: [row], total: 1 }) });
    const r = await run(listBugReportsTool, { kind: "suggestion" }, h.toolCtx);
    expect(h.calls[0]?.input).toEqual({ kind: "suggestion", offset: 0, limit: 50 });
    expect(r.content).toContain("# rows 1-1 of 1.");
    expect(r.content).toContain("kind");
    expect(r.content).toContain("suggestion");
    expect(r.content).not.toContain("null");
    expect((await run(listBugReportsTool, { kind: "feature" }, h.toolCtx)).ok).toBe(false);
  });

  it("get_media_settings renders the CDN toggle", async () => {
    const h = harness({
      "media.get_settings": () => ({ cdnCopyEnabled: true, cdnUsageThreshold: 5 }),
    });
    expect((await run(getMediaSettingsTool, {}, h.toolCtx)).content).toContain("enabled");
  });
});

describe("history tools", () => {
  it("list_snapshots forwards filters, not list params", async () => {
    const h = harness({ "snapshots.list": () => ({ snapshots: [] }) });
    await run(listSnapshotsTool, { forPageId: U1, limit: 10 }, h.toolCtx);
    expect(h.calls[0]?.input).toEqual({
      forPageId: U1,
      includeArchived: false,
      offset: 0,
      limit: 11,
    });
    expect((await run(listSnapshotsTool, { forChatBranchId: U1 }, h.toolCtx)).ok).toBe(false);
  });

  it("get_snapshot labels entities, truncates state and omits the raw value", async () => {
    const big = "x".repeat(1000);
    const h = harness({
      "snapshots.get_with_entities": () => ({
        snapshot: {
          id: U1,
          actorId: U2,
          description: "edit hero",
          chatTaskId: null,
          revertOf: null,
          createdAt: "t",
        },
        modules: [{ entityId: U2, state: { slug: "hero", html: big } }],
        templates: [],
        pages: [],
        pageLayouts: [],
      }),
    });
    const r = await run(getSnapshotTool, { snapshotId: U1 }, h.toolCtx);
    expect(r.content).toContain(`module ${U2} (hero)`);
    expect(r.content.length).toBeLessThan(600);
    expect(r.value).toBeUndefined();
  });

  it("get_module_impact renders severity + placements", async () => {
    const h = harness({
      "snapshots.module_impact": () => ({
        moduleId: U1,
        affectedPages: [
          { pageId: U2, pageSlug: "home", templateId: U1, templateSlug: "t", blockName: "hero" },
        ],
        affectedPagesCapped: true,
        layouts: ["site-default"],
        nestedIn: ["pricing-grid"],
        severity: "high",
        reasons: ["header"],
      }),
    });
    const r = await run(getModuleImpactTool, { moduleId: U1 }, h.toolCtx);
    expect(r.content).toContain("severity high");
    expect(r.content).toContain("1+ page placement(s)");
    expect(r.content).toContain("home (template t, block hero)");
    expect(r.content).toContain("site chrome of layout(s): site-default");
    expect(r.content).toContain("nested in module(s): pricing-grid");
  });

  it("list_unpublished_changes uses the session from the tool context", async () => {
    const empty = { pages: [], globals: [], lists: [] };
    const h = harness(
      {
        "chat.list_pending_changes": () => ({
          pending: { ...empty, pages: [{ kind: "page", entityId: U2, label: "Home" }] },
          staged: empty,
        }),
      },
      { chatSessionId: U1 },
    );
    const r = await run(listUnpublishedChangesTool, {}, h.toolCtx);
    expect(h.calls[0]?.input).toEqual({ chatSessionId: U1 });
    expect(r.content).toContain("pending page page Home");
    const noSession = harness({ "chat.list_pending_changes": () => ({}) });
    const r2 = await run(listUnpublishedChangesTool, {}, noSession.toolCtx);
    expect(r2.ok).toBe(false);
    expect(r2.content).toContain("caelo_open_session");
    expect(noSession.calls).toHaveLength(0);
  });
});

/** #1752 — a resolved head as `pages_seo.get_many` returns it. */
function resolvedHead(title: string, description: string, origin: string) {
  return {
    title: { value: `${title} | Acme`, origin: "page_type", template: "{page_title} | Acme" },
    metaDescription: description ? { value: description, origin } : { value: "", origin: "unset" },
    ogTitle: { value: title, origin: "inherited", inheritsFrom: "pageTitle" },
    ogDescription: description
      ? { value: description, origin: "inherited", inheritsFrom: "metaDescription" }
      : { value: "", origin: "unset", inheritsFrom: null },
    ogType: { value: "article", origin: "page_type" },
    robots: "max-image-preview:large",
    pageType: "news",
    unsetVariables: [],
  };
}

describe("content maintenance tools", () => {
  it("list_media_usages and get_page_seo validate ids at the boundary", async () => {
    const h = harness({
      "media.list_usages": () => ({ modules: [{ id: U1, slug: "hero", displayName: "Hero" }] }),
      "pages_seo.get_many": (input: { pageIds: string[] }) => ({
        pages: input.pageIds.map((pageId) => ({
          pageId,
          title: "Home",
          path: "/",
          seo: null,
          resolved: resolvedHead("Home", "", "unset"),
          shareImage: { source: "none", assetId: null, url: null },
          contentText: "Welcome",
          contentTextTruncated: false,
          contentTextLength: 7,
        })),
        shareImageWarnings: [],
      }),
    });
    expect((await run(listMediaUsagesTool, { assetId: "x" }, h.toolCtx)).ok).toBe(false);
    expect((await run(listMediaUsagesTool, { assetId: U1 }, h.toolCtx)).content).toContain(
      "hero (Hero)",
    );
    expect((await run(getPageSeoTool, { pageId: U1 }, h.toolCtx)).content).toContain(
      "autofill_page_seo_many",
    );
  });

  it("get_page_seo reads one page or many in ONE op call, with each page's core text", async () => {
    const h = harness({
      "pages_seo.get_many": (input: { pageIds: string[] }) => ({
        pages: input.pageIds.map((pageId, i) => ({
          pageId,
          title: `Page ${i}`,
          path: `/p${i}`,
          seo:
            i === 0
              ? {
                  pageId,
                  seoTitle: "",
                  metaDescription: "Stored text.",
                  ogTitle: "",
                  ogDescription: "",
                  ogImageAssetId: null,
                  canonicalUrl: null,
                  noindex: false,
                  nofollow: false,
                  noarchive: false,
                  nosnippet: false,
                  noimageindex: false,
                  maxSnippet: null,
                  maxImagePreview: "large",
                  maxVideoPreview: null,
                  nosnippetPlacements: [{ blockName: "content", position: 1 }],
                  origins: { metaDescription: "ai" },
                  changefreq: "weekly",
                  priority: 0.5,
                  autofilledAt: "2026-10-01T00:00:00.000Z",
                  optimizedAt: null,
                  updatedAt: "2026-10-01T00:00:00.000Z",
                  pendingFields: ["metaDescription"],
                }
              : null,
          resolved: resolvedHead(`Page ${i}`, i === 0 ? "Stored text." : "", "ai"),
          shareImage: { source: "none", assetId: null, url: null },
          contentText: i === 0 ? "Fast setup\nLive in minutes" : "Long text…",
          contentTextTruncated: i === 1,
          contentTextLength: i === 0 ? 26 : 4000,
        })),
        shareImageWarnings: [],
      }),
    });
    const one = await run(getPageSeoTool, { pageId: U1 }, h.toolCtx);
    expect(h.calls[0]?.input).toEqual({ pageIds: [U1] });
    expect(one.content).toContain('metaDescription: "Stored text." — AI-written, not reviewed');
    // #1752 — every head value with its origin, so the AI fills only real gaps.
    expect(one.content).toContain(
      'title: "Page 0 | Acme" — from template of page type news: `{page_title} | Acme`',
    );
    expect(one.content).toContain('og:title: "Page 0" — inherited from the page title');
    expect(one.content).toContain("og:type: article — page type news");
    expect(one.content).toContain("robots: max-image-preview:large");
    expect(one.content).toContain("nosnippetPlacements: content#1");
    expect(one.content).toContain("Fast setup\nLive in minutes");
    // A change the chat has not staged yet is named.
    expect(one.content).toContain("pending (not staged): metaDescription");

    const many = await run(getPageSeoTool, { pageIds: [U1, U2] }, h.toolCtx);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]?.input).toEqual({ pageIds: [U1, U2] });
    expect(many.content).toContain(`pageId=${U2}`);
    // A cut text says so, with the full length.
    expect(many.content).toContain("the first 10 of 4000 characters");

    // Exactly one of pageId / pageIds; ids are validated at the boundary.
    expect((await run(getPageSeoTool, {}, h.toolCtx)).ok).toBe(false);
    expect((await run(getPageSeoTool, { pageId: U1, pageIds: [U2] }, h.toolCtx)).ok).toBe(false);
    expect((await run(getPageSeoTool, { pageIds: ["x"] }, h.toolCtx)).ok).toBe(false);
    expect(h.calls).toHaveLength(2);
  });

  it("list_stale_seo_pages flags empty descriptions", async () => {
    const h = harness({
      "pages_seo.list_stale": () => ({
        pages: [
          {
            pageId: U1,
            slug: "about",
            title: "About",
            autofilledAt: null,
            optimizedAt: null,
            metaDescription: "",
          },
        ],
      }),
    });
    const r = await run(listStaleSeoPagesTool, {}, h.toolCtx);
    expect(h.calls[0]?.input).toEqual({ offset: 0, limit: 51 });
    expect(r.content).toContain("about,About,EMPTY");
  });

  it("refresh_page_path reports a move and an unchanged path", async () => {
    const moved = harness({
      "pages.refresh_current_path": () => ({
        path: "/de/about",
        moved: true,
        awaitingUrlMigration: false,
      }),
    });
    const r = await run(refreshPagePathTool, { pageId: U1 }, moved.toolCtx);
    expect(moved.calls[0]?.input).toEqual({ pageId: U1 });
    expect(r.content).toContain("/de/about (the old URL 301s to it)");
    const same = harness({
      "pages.refresh_current_path": () => ({
        path: "/about",
        moved: false,
        awaitingUrlMigration: false,
      }),
    });
    expect((await run(refreshPagePathTool, { pageId: U1 }, same.toolCtx)).content).toContain(
      "unchanged",
    );
    // #586 — a move held back for the pending URL migration names the
    // gated next step instead of inviting per-page refreshes.
    const held = harness({
      "pages.refresh_current_path": () => ({
        path: "/about",
        moved: false,
        awaitingUrlMigration: true,
      }),
    });
    expect((await run(refreshPagePathTool, { pageId: U1 }, held.toolCtx)).content).toContain(
      "propose_url_migration",
    );
  });

  it("list_import_runs forwards the status; log_import_events validates every event", async () => {
    const h = harness({
      "imports.list": () => ({ runs: [] }),
      "imports.log_events": (input: { events: unknown[] }) => ({ inserted: input.events.length }),
    });
    await run(listImportRunsTool, { status: "failed" }, h.toolCtx);
    expect(h.calls[0]?.input).toEqual({ status: "failed", offset: 0, limit: 51 });
    const bad = await run(
      logImportEventsTool,
      { events: [{ runId: U1, severity: "fatal", message: "x" }] },
      h.toolCtx,
    );
    expect(bad.ok).toBe(false);
    const good = await run(
      logImportEventsTool,
      {
        events: [
          { runId: U1, severity: "warning", phase: "media", message: "skipped", detail: { u: 1 } },
          { runId: U2, severity: "info", message: "ok" },
        ],
      },
      h.toolCtx,
    );
    expect(good.content).toContain("Logged 2 event(s)");
  });

  it("list_import_runs pages server-side, so offset reaches runs past one page", async () => {
    const run_ = (i: number) => ({
      id: `run-${i}`,
      createdAt: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
      status: "completed",
      sourceUrl: `https://old.example/${i}`,
      pagesExtracted: 1,
      pagesSeen: 1,
      errorMessage: null,
    });
    // The op honours offset/limit like imports.list does.
    const all = Array.from({ length: 30 }, (_, i) => run_(i));
    const h = harness({
      "imports.list": (input: { offset: number; limit: number }) => ({
        runs: all.slice(input.offset, input.offset + input.limit),
      }),
    });
    const first = await run(listImportRunsTool, { limit: 10 }, h.toolCtx);
    expect(h.calls[0]?.input).toEqual({ offset: 0, limit: 11 });
    expect(first.content).toContain("import_runs[10]");
    expect(first.content).toContain("# rows 1-10 — more exist; next: offset=10.");
    const later = await run(listImportRunsTool, { limit: 10, offset: 25 }, h.toolCtx);
    expect(h.calls[1]?.input).toEqual({ offset: 25, limit: 11 });
    expect(later.content).toContain("import_runs[5]");
    expect(later.content).toContain("run-29");
    expect(later.content).toContain("# rows 26-30.");
    expect(later.content).not.toContain("more exist");
  });

  it("set_skill_pin_defaults resolves slugs to active skill ids and refuses unknown ones", async () => {
    const h = harness({
      "skills.list": () => ({
        skills: [
          { id: U1, slug: "scoped-edit" },
          { id: U2, slug: "seo-optimize" },
        ],
      }),
      "skills.set_pin_defaults": () => ({}),
      "skills.list_pin_defaults": () => ({
        pinDefaults: [{ skillId: U1, slug: "scoped-edit", displayName: "Scoped edit" }],
      }),
    });
    const unknown = await run(setSkillPinDefaultsTool, { slugs: ["nope"] }, h.toolCtx);
    expect(unknown.ok).toBe(false);
    expect(unknown.content).toContain("scoped-edit, seo-optimize");
    expect(h.calls.some((c) => c.op === "skills.set_pin_defaults")).toBe(false);
    const ok = await run(
      setSkillPinDefaultsTool,
      { slugs: ["scoped-edit", "scoped-edit"] },
      h.toolCtx,
    );
    expect(ok.ok).toBe(true);
    expect(h.calls.find((c) => c.op === "skills.set_pin_defaults")?.input).toEqual({
      skillIds: [U1],
    });
    expect((await run(listSkillPinDefaultsTool, {}, h.toolCtx)).content).toContain("scoped-edit");
  });
});
