// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1843 (wave 2) — what a Stage audit costs with the plugins' page
 * checks on the content feed, on the scale-gate fixture
 * (docs/dev/scale-gate.md, "The audit on the content feed").
 *
 * After `fixture.ts` seeded its throwaway database (`SCALE_GATE_PAGES=331`
 * is searchVIU's size, in two languages), this measures three steps, each
 * with its operations, the audit's plugin calls (by plugin and label) and
 * the database's statements and execution time (`pg_stat_statements`,
 * admin_role's):
 *
 * Per step also the core operations each plugin called through the broker.
 *
 * 1. `catch-up` — the first Stage fills the staged page store through the
 *    generator's own collector (the fixture's pages rendered by
 *    ./staged-site.ts), then the subscribers' full passes deliver every
 *    page (what activation costs, once);
 * 2. `stage` — a Stage that changed `--changed` pages: what each later
 *    Stage's delivery costs;
 * 3. `audit` — one full audit through its job: the plugins' stored
 *    findings and whole-site calls, core's checks and a Lighthouse
 *    stand-in.
 *
 *   CAELO_SCALE_GATE_THROWAWAY_DB=1 PG_SUPERUSER_URL=postgres://… \
 *     bun scripts/scale-gate/audit-feed.ts --changed 5 --out audit-feed.json
 *
 * Wave 5: `--db-ms N` (with `--db-slots`, `--budget-ms`) gives the audit a
 * database of fixed capacity, as `audit-attempts.ts` did before #1843:
 * every operation of the audit waits for a slot and holds it N ms, so a
 * plugin call can outlast its budget and the audit takes more attempts;
 * each attempt is reported. `--plugins a,b` activates only those shipped
 * plugins (the cost per chunk with fewer subscribers).
 *
 * Compare step 3 with `audit-attempts.ts` on a tree from before #1843
 * (it was removed with the plugins' page calls).
 */

import { writeFileSync } from "node:fs";
import {
  applyStageRows,
  bootstrap,
  feedAuditContributors,
  localBuildPluginServices,
  runContentFeedPasses,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import {
  PageOutputCollector,
  PUBLISHED_PAGES_FILTER,
} from "../../apps/static-generator/src/page-output.ts";
import { inProcessBudget } from "../../packages/admin-core/src/job-capacity/budget.ts";
import { buildReferenceGate } from "../../packages/admin-core/src/ops/content/link-integrity.ts";
import { commitContentFeedRun } from "../../packages/admin-core/src/ops/content_feed_commit.ts";
import { sampleMetrics } from "../../packages/admin-core/src/quality/__tests__/fixtures/sample-metrics.ts";
import {
  type PluginCallLane,
  reportedCheckSources,
  reportedFeedAudit,
  runQualityAuditJob,
} from "../../packages/admin-core/src/quality/audit-job.ts";
import { qualityAuditJobKind } from "../../packages/admin-core/src/quality/audit-job-kind.ts";
import { withPluginAuditChecks } from "../../packages/admin-core/src/quality/checks/plugin-findings.ts";
import { createCoreCheckRegistry } from "../../packages/admin-core/src/quality/checks/registry.ts";
import type { AuditJob } from "../../packages/admin-core/src/quality/lighthouse-protocol.ts";
import type { AuditJobResult } from "../../packages/admin-core/src/quality/lighthouse-runner.ts";
import { registerAdminOps } from "../../packages/admin-core/src/register.ts";
import { runReportingJobBackstop } from "../../packages/admin-core/src/reporting-jobs/backstop.ts";
import { runInProcessAttempt } from "../../packages/admin-core/src/reporting-jobs/in-process.ts";
import type { JobReporter } from "../../packages/admin-core/src/reporting-jobs/job-reporter.ts";
import { startReportingJob } from "../../packages/admin-core/src/reporting-jobs/launcher.ts";
import type { JobOrder } from "../../packages/admin-core/src/reporting-jobs/protocol.ts";
import {
  pluginRuntimeStats,
  resetPluginRuntimeStats,
} from "../../packages/plugin-host/src/plugin-runtime-stats.ts";
import { SHIPPED_PLUGINS } from "./plugins.ts";
import { readPages, renderSite, SITE } from "./staged-site.ts";

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "audit-feed",
};

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

async function main(): Promise<void> {
  if (process.env.CAELO_SCALE_GATE_THROWAWAY_DB !== "1")
    throw new Error(
      "refusing: set CAELO_SCALE_GATE_THROWAWAY_DB=1 (this writes feed and audit rows)",
    );
  const adminUrl = requireEnv("ADMIN_DATABASE_URL");
  const changed = Number(arg("changed", "5"));
  const dbMs = Number(arg("db-ms", "0"));
  const dbSlots = Number(arg("db-slots", "1"));
  const budgetMs = Number(arg("budget-ms", "60000"));
  const only = arg("plugins", "");
  const plugins =
    only === "" ? SHIPPED_PLUGINS : SHIPPED_PLUGINS.filter((p) => only.split(",").includes(p.slug));
  const out = arg("out", "audit-feed.json");
  const adapter = new DatabaseAdapter({
    adminDatabaseUrl: adminUrl,
    publicDatabaseUrl: requireEnv("PUBLIC_ADMIN_DATABASE_URL"),
  });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  const generatorAdapter = new DatabaseAdapter({
    adminDatabaseUrl: adminUrl,
    publicDatabaseUrl: requireEnv("PUBLIC_ADMIN_DATABASE_URL"),
  });
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: plugins.map((definition) => ({ definition })),
  });
  if (report.failed.length > 0)
    throw new Error(`plugin bootstrap: ${JSON.stringify(report.failed)}`);
  // searchVIU's shape: a page type mapped to a schema type.
  if (plugins.some((p) => p.slug === "seo")) {
    const mapped = await runPluginOperation({
      invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
      pluginSlug: "seo",
      operationName: "set_schema_mappings_many",
      args: { mappings: [{ pageType: "news", schemaType: "NewsArticle", roles: {} }] },
    });
    if (!mapped.ok) throw new Error(`seo mapping: ${JSON.stringify(mapped.error)}`);
  }

  const admin = new SQL(adminUrl);
  const superuser = new SQL(requireEnv("PG_SUPERUSER_URL"));
  await superuser.unsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  const rows = await readPages(admin);
  const html = renderSite(rows);
  const op = async <T>(name: string, input: unknown): Promise<T> => {
    const r = await execute(registry, adapter, SYS, name, input);
    if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error).slice(0, 600)}`);
    return r.value as T;
  };

  // What each step costs: operations, the audit's reports, statements.
  let operations = 0;
  // The audit's database of fixed capacity (`--db-ms`): one slot queue.
  let busy = false;
  let free = dbSlots;
  const waiting: (() => void)[] = [];
  const slot = async () => {
    if (free > 0) free -= 1;
    else await new Promise<void>((r) => waiting.push(r));
    await Bun.sleep(dbMs);
    const next = waiting.shift();
    if (next) next();
    else free += 1;
  };
  const run = adapter.runOperation.bind(adapter);
  adapter.runOperation = (async (...a: Parameters<typeof run>) => {
    operations += 1;
    if (busy && dbMs > 0) await slot();
    return run(...a);
  }) as typeof adapter.runOperation;
  const reports = new Map<string, number>();
  for (const name of ["plugin-findings", "feed-findings"] as const) {
    const action = qualityAuditJobKind.actions[name];
    if (!action) throw new Error(`the audit answers no ${name}`);
    const handle = action.handle.bind(action);
    action.handle = (async (deps, subjectId, input, request) => {
      const i = input as { slug: string; label?: string };
      const key = `${name} ${i.slug}${i.label ? ` (${i.label.replace(/\d+/g, "n")})` : ""}`;
      reports.set(key, (reports.get(key) ?? 0) + 1);
      return handle(deps, subjectId, input, request);
    }) as typeof action.handle;
  }
  const db = async () => {
    const r = (await superuser.unsafe(`
      SELECT COALESCE(sum(s.calls), 0)::bigint AS n, COALESCE(sum(s.total_exec_time), 0)::float8 AS ms
      FROM pg_stat_statements s JOIN pg_roles u ON u.oid = s.userid
      WHERE u.rolname = 'admin_role'`)) as { n: string; ms: number }[];
    return { statements: Number(r[0]?.n ?? 0), execMs: Number(r[0]?.ms ?? 0) };
  };
  const steps: Record<string, unknown>[] = [];
  const measure = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    await superuser.unsafe("SELECT pg_stat_statements_reset()");
    reports.clear();
    resetPluginRuntimeStats();
    const opsBefore = operations;
    const t0 = performance.now();
    const value = await fn();
    const after = await db();
    const step = {
      step: name,
      ms: Math.round(performance.now() - t0),
      operations: operations - opsBefore,
      statements: after.statements,
      execMs: Math.round(after.execMs),
      auditReports: Object.fromEntries([...reports].sort()),
      // The core operations each plugin called through the broker.
      brokerCalls: Object.fromEntries(
        pluginRuntimeStats().map((p) => [
          p.slug,
          Object.values(p.opCost).reduce((n, c) => n + c.calls, 0),
        ]),
      ),
    };
    console.log("[audit-feed]", JSON.stringify(step));
    steps.push(step);
    return value;
  };

  /** One Stage's feed over the fixture's pages: the generator's collector, `edited` pages changed. */
  const stage = async (edited: ReadonlySet<string>): Promise<string> => {
    const runId = crypto.randomUUID();
    await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
               SELECT ${runId}::uuid, id, ${SYSTEM_ACTOR_ID}::uuid, 'running', now()
               FROM deploy_targets WHERE name = 'staging'`;
    });
    // The generator's own connection, as its subprocess has one; the
    // plugin host serves the feed on the admin's (cli.ts, build-services).
    await generatorAdapter
      .withAdminTransaction(SYS, async (tx) => {
        const collector = await PageOutputCollector.open({
          plugins: localBuildPluginServices,
          tx,
          runId,
          siteBaseUrl: SITE,
          siteOrigins: [SITE],
          notFoundPageId: null,
          statusFilter: PUBLISHED_PAGES_FILTER,
          pages: rows.map((r) => ({ pageId: r.id, path: r.path })),
          sitemapAlternates: () => "no-sitemap",
        });
        if (!collector) throw new Error("no plugin subscribes to the staged pages");
        for (let i = 0; i < rows.length; i += 200) {
          await collector.chunk(
            rows.slice(i, i + 200).map((r) => {
              const page = html.get(r.id) as string;
              return {
                pageId: r.id,
                html: edited.has(r.id) ? page.replace("</main>", "<p>Edited.</p></main>") : page,
                path: r.path,
                title: r.path,
                breadcrumbTrail: null,
                composed: [],
                followUp: false,
              };
            }),
          );
        }
        return collector.finish();
      })
      .then((finish) =>
        adapter.withAdminTransaction(SYS, (tx) =>
          commitContentFeedRun(tx, { runId, failed: finish.failed, applyRows: applyStageRows }),
        ),
      );
    return runId;
  };

  await measure("catch-up", async () => {
    await stage(new Set());
    for (let i = 0; i < 20; i++) {
      const slice = await runContentFeedPasses({ deadline: Date.now() + 120_000 });
      if (Object.keys(slice.failed).length > 0) throw new Error(JSON.stringify(slice.failed));
      if (Object.keys(slice.delivered).length === 0 && slice.finished.length === 0) break;
    }
  });
  const deployRunId = await measure("stage", () =>
    stage(new Set(rows.slice(1, 1 + changed).map((r) => r.id))),
  );

  // The audit through its job (no added load).
  const links = await adapter.withAdminTransaction(SYS, (tx) => buildReferenceGate(tx, "staging"));
  if (!links.ok || links.audit === null) throw new Error("the link check of the build");
  await admin.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    await tx.unsafe(
      `UPDATE deploy_runs SET status = 'succeeded', finished_at = now(), reference_check = $2::text::jsonb WHERE id = $1::uuid`,
      [deployRunId, JSON.stringify(links.audit)],
    );
  });
  const { auditRunId } = await op<{ auditRunId: string }>("quality_audits.enqueue", {
    deployRunId,
    chatSessionId: null,
    branch: null,
    pageIds: rows.slice(0, 5).map((r) => r.id),
  });
  const byPath = new Map(rows.map((r) => [r.path, html.get(r.id) as string]));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/routing-manifest.json") return Response.json({ runId: deployRunId });
      const path = pathname.replace(/index\.html$/, "").replace(/(.)\/+$/, "$1");
      const page = byPath.get(path) ?? byPath.get(decodeURIComponent(path));
      return page
        ? new Response(page, { headers: { "content-type": "text/html" } })
        : new Response("not found", { status: 404 });
    },
  });
  const lighthouse = async (job: AuditJob): Promise<AuditJobResult> => ({
    ok: true,
    pages: job.pages.map((p) => ({
      pageId: p.pageId,
      url: p.url,
      measurement: {
        scores: { performance: 100, accessibility: 100, "best-practices": 100, seo: 100 },
        failingAudits: [],
        metrics: sampleMetrics(),
      },
      performanceRuns: [100, 100, 100],
      renderedText: { ok: true as const, differences: [] },
    })),
    pageErrors: [],
  });
  const checks = (reporter: JobReporter, lane: PluginCallLane) => {
    const sources = reportedCheckSources(reporter);
    return withPluginAuditChecks(
      createCoreCheckRegistry({
        lighthouse,
        structure: sources.structure,
        links: sources.links,
        references: sources.references,
        render: { failures: async () => ({ failures: [], total: 0 }) },
      }),
      reportedFeedAudit(reporter, lane, feedAuditContributors(), "directory", {
        callTimeoutMs: budgetMs,
      }),
    );
  };
  // Each attempt of the audit, measured on its own (a later attempt must
  // not repeat the plugins' work: their page findings are read, their
  // whole-site calls answered by the call ledger).
  const attempts: Record<string, unknown>[] = [];
  const launcher = {
    label: "audit-feed",
    capacity: async () => inProcessBudget(),
    launch: async (order: JobOrder) => {
      await superuser.unsafe("SELECT pg_stat_statements_reset()");
      reports.clear();
      resetPluginRuntimeStats();
      const opsBefore = operations;
      const t0 = performance.now();
      const outcome = await runInProcessAttempt({ adapter, registry }, order, (reporter) =>
        runQualityAuditJob(reporter, {
          checks,
          env: { provider: "", stagingBaseUrl: `http://127.0.0.1:${server.port}` },
          runJob: lighthouse,
        }),
      );
      const after = await db();
      const a = {
        attempt: order.attempt,
        outcome,
        ms: Math.round(performance.now() - t0),
        operations: operations - opsBefore,
        statements: after.statements,
        execMs: Math.round(after.execMs),
        auditReports: Object.fromEntries([...reports].sort()),
        brokerCalls: Object.fromEntries(
          pluginRuntimeStats().map((p) => [
            p.slug,
            Object.values(p.opCost).reduce((n, c) => n + c.calls, 0),
          ]),
        ),
      };
      console.log("[audit-feed] attempt", JSON.stringify(a));
      attempts.push(a);
      return `audit-feed-${order.attempt}`;
    },
  };
  busy = true;
  await measure("audit", async () => {
    await startReportingJob({ adapter, registry }, "quality_audit", auditRunId, { launcher });
    for (let tick = 0; tick < 5; tick += 1) {
      const status = await op<{ run: { status: string } | null }>("quality_audits.get", {
        auditRunId,
      });
      if (status.run?.status !== "running" && status.run?.status !== "queued") break;
      await runReportingJobBackstop({ adapter, registry }, { launcher });
    }
  });
  busy = false;
  const final = await op<{
    run: { status: string; errorMessage: string | null; problemCount: number } | null;
  }>("quality_audits.get", { auditRunId });
  const result = {
    pages: rows.length,
    changed,
    feedContributors: feedAuditContributors(),
    dbMs,
    dbSlots,
    budgetMs,
    attempts,
    status: final.run?.status ?? null,
    errorMessage: final.run?.errorMessage ?? null,
    steps,
  };
  console.log("[audit-feed] result", JSON.stringify(result));
  writeFileSync(out, JSON.stringify(result, null, 2));
  server.stop(true);
  await admin.end();
  await superuser.end();
  await adapter.close();
  await generatorAdapter.close();
  process.exit(0);
}

await main();
