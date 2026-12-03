// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1839 — a whole Stage audit on the scale-gate fixture through its
 * job's attempts, on a database with a fixed capacity: what one full audit
 * costs when a plugin call runs past its budget, as on a db-f1-micro that
 * is busy (docs/dev/scale-gate.md, "A full audit on a busy database").
 *
 * After `fixture.ts` seeded its throwaway database (`SCALE_GATE_PAGES=331`
 * is searchVIU's size), this stages the fixture's published pages on a
 * local origin (rendered by ./staged-site.ts), queues a full audit (with
 * Lighthouse, like every Stage outside a chat) and runs its job's attempts
 * in this process, through the real report handler, until the audit ends
 * or its attempts run out: core's checks, every active plugin's check, and
 * a Lighthouse stand-in that takes `--lighthouse-ms` and reads nothing.
 *
 * The database's capacity: every operation first waits for one shared
 * slot and holds it `--db-ms` (`--db-slots` at once), so concurrent work
 * queues the way it does on a fifth of a CPU, and a plugin call's budget
 * (`--budget-ms`, 60 s in production) can be scaled to the local speed.
 *
 *   CAELO_SCALE_GATE_THROWAWAY_DB=1 PG_SUPERUSER_URL=postgres://… \
 *     bun scripts/scale-gate/audit-attempts.ts --db-ms 25 --budget-ms 1500 --out attempts.json
 *
 * Per attempt it prints how it ended, its time, the operations it ran,
 * the plugins' broker calls and the database's statements and execution
 * time (`pg_stat_statements`, admin_role's). The script runs on a tree from
 * before #1839 too (copy it and ./staged-site.ts there): its checks build
 * the plugin calls for either job.
 */

import { writeFileSync } from "node:fs";
import { auditFindingContributors, bootstrap, runPluginOperation } from "@caelo-cms/plugin-host";
import type { PluginAuditFindingsArgs } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { inProcessBudget } from "../../packages/admin-core/src/job-capacity/budget.ts";
import { buildReferenceGate } from "../../packages/admin-core/src/ops/content/link-integrity.ts";
import { sampleMetrics } from "../../packages/admin-core/src/quality/__tests__/fixtures/sample-metrics.ts";
import {
  reportedCheckSources,
  runQualityAuditJob,
} from "../../packages/admin-core/src/quality/audit-job.ts";
import {
  collectPluginFindings,
  type PluginAuditAnswer,
  withPluginAuditChecks,
} from "../../packages/admin-core/src/quality/checks/plugin-findings.ts";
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
import { readPages, renderSite } from "./staged-site.ts";

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "audit-attempts",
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * `slots` shared database slots, each held `holdMs` per operation: the
 * capacity of a small database. Operations that wait queue first come,
 * first served.
 */
function databaseCapacity(slots: number, holdMs: number) {
  let free = slots;
  const waiting: (() => void)[] = [];
  return async (): Promise<void> => {
    if (holdMs <= 0) return;
    if (free > 0) free -= 1;
    else await new Promise<void>((r) => waiting.push(r));
    try {
      await sleep(holdMs);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}

/** The plugin calls of one check: the lane of #1839 when the job hands one, the reporter before. */
interface LaneLike {
  call(
    slug: string,
    label: string,
    args: PluginAuditFindingsArgs,
    signal: AbortSignal,
  ): Promise<PluginAuditAnswer>;
}

async function main(): Promise<void> {
  if (process.env.CAELO_SCALE_GATE_THROWAWAY_DB !== "1") {
    throw new Error("refusing: set CAELO_SCALE_GATE_THROWAWAY_DB=1 (this writes audit rows)");
  }
  const adminUrl = requireEnv("ADMIN_DATABASE_URL");
  const superUrl = requireEnv("PG_SUPERUSER_URL");
  const dbMs = Number(arg("db-ms", "0"));
  const dbSlots = Number(arg("db-slots", "1"));
  const budgetMs = Number(arg("budget-ms", "60000"));
  const lighthouseMs = Number(arg("lighthouse-ms", "2000"));
  const out = arg("out", "audit-attempts.json");

  const adapter = new DatabaseAdapter({
    adminDatabaseUrl: adminUrl,
    publicDatabaseUrl: requireEnv("PUBLIC_ADMIN_DATABASE_URL"),
  });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: SHIPPED_PLUGINS.map((definition) => ({ definition })),
  });
  if (report.failed.length > 0)
    throw new Error(`plugin bootstrap: ${JSON.stringify(report.failed)}`);
  // searchVIU's shape: a page type mapped to a schema type, so the seo
  // plugin's structured-data rules read every batch's page types.
  const mapped = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "seo",
    operationName: "set_schema_mappings_many",
    args: { mappings: [{ pageType: "news", schemaType: "NewsArticle", roles: {} }] },
  });
  if (!mapped.ok) throw new Error(`seo mapping: ${JSON.stringify(mapped.error)}`);
  const contributors = auditFindingContributors();

  const admin = new SQL(adminUrl);
  const superuser = new SQL(superUrl);
  await superuser.unsafe("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
  const rows = await readPages(admin);
  const html = renderSite(rows);
  const byPath = new Map(rows.map((r) => [r.path, html.get(r.id) as string]));

  // A staging build of its own, its link check recorded (#1594), and its
  // audit queued as a Stage outside a chat queues it: full, with Lighthouse.
  const op = async <T>(name: string, input: unknown): Promise<T> => {
    const r = await execute(registry, adapter, SYS, name, input);
    if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error).slice(0, 600)}`);
    return r.value as T;
  };
  const links = await adapter.withAdminTransaction(SYS, (tx) => buildReferenceGate(tx, "staging"));
  if (!links.ok || links.audit === null) throw new Error("the link check of the build");
  const deployRunId = (await admin.begin(async (tx) => {
    await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
    // `unsafe` with a text parameter: the tagged form would store the
    // JSON as one jsonb string.
    const r = (await tx.unsafe(
      `INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at, reference_check)
       SELECT id, $1::uuid, 'succeeded', now(), now(), $2::text::jsonb
       FROM deploy_targets WHERE name = 'staging'
       RETURNING id::text AS id`,
      [SYSTEM_ACTOR_ID, JSON.stringify(links.audit)],
    )) as { id: string }[];
    return r[0]?.id as string;
  })) as string;
  const { auditRunId } = await op<{ auditRunId: string }>("quality_audits.enqueue", {
    deployRunId,
    chatSessionId: null,
    branch: null,
    pageIds: rows.slice(0, 5).map((r) => r.id),
  });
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

  // The database's capacity, in front of every operation.
  const capacity = databaseCapacity(dbSlots, dbMs);
  let operations = 0;
  const run = adapter.runOperation.bind(adapter);
  adapter.runOperation = (async (...a: Parameters<typeof run>) => {
    operations += 1;
    await capacity();
    return run(...a);
  }) as typeof adapter.runOperation;

  const lighthouse = async (job: AuditJob): Promise<AuditJobResult> => {
    await sleep(lighthouseMs);
    const scores = { performance: 100, accessibility: 100, "best-practices": 100, seo: 100 };
    return {
      ok: true,
      pages: job.pages.map((p) => ({
        pageId: p.pageId,
        url: p.url,
        measurement: { scores, failingAudits: [], metrics: sampleMetrics() },
        performanceRuns: [100, 100, 100],
        renderedText: { ok: true as const, differences: [] },
      })),
      pageErrors: [],
    };
  };

  const checks = (reporter: JobReporter, lane?: LaneLike) => {
    const sources = reportedCheckSources(reporter);
    const core = createCoreCheckRegistry({
      lighthouse,
      structure: sources.structure,
      links: sources.links,
      references: sources.references,
      render: { failures: async () => ({ failures: [], total: 0 }) },
    });
    return withPluginAuditChecks(core, {
      contributors: () => contributors,
      findings: (slug, pages, facts) =>
        collectPluginFindings(
          (args, label, signal?: AbortSignal) =>
            lane
              ? lane.call(slug, label, args, signal ?? new AbortController().signal)
              : reporter.call<PluginAuditAnswer>("plugin-findings", { slug, label, args }),
          slug,
          pages,
          facts,
          { callTimeoutMs: budgetMs },
        ),
      siteUrls: sources.links.siteUrls,
    });
  };

  interface Attempt {
    attempt: number;
    outcome: string;
    ms: number;
    operations: number;
    brokerCalls: Record<string, number>;
    statements: number;
    execMs: number;
    lastError: string | null;
  }
  const attempts: Attempt[] = [];
  const dbSoFar = async () => {
    const r = (await superuser.unsafe(`
      SELECT COALESCE(sum(s.calls), 0)::bigint AS n, COALESCE(sum(s.total_exec_time), 0)::float8 AS ms
      FROM pg_stat_statements s JOIN pg_roles u ON u.oid = s.userid
      WHERE u.rolname = 'admin_role'`)) as { n: string; ms: number }[];
    return { statements: Number(r[0]?.n ?? 0), execMs: Number(r[0]?.ms ?? 0) };
  };
  const lastError = async () =>
    (
      (await admin.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        return tx`SELECT last_error FROM reporting_jobs
                  WHERE kind = 'quality_audit' AND subject_id = ${auditRunId}::uuid`;
      })) as { last_error: string | null }[]
    )[0]?.last_error ?? null;
  const launcher = {
    label: "audit-attempts",
    capacity: async () => inProcessBudget(),
    launch: async (order: JobOrder) => {
      resetPluginRuntimeStats();
      await superuser.unsafe("SELECT pg_stat_statements_reset()");
      const before = await dbSoFar();
      const opsBefore = operations;
      const t0 = performance.now();
      const outcome = await runInProcessAttempt({ adapter, registry }, order, (reporter) =>
        runQualityAuditJob(reporter, {
          checks: checks as never,
          env: { provider: "", stagingBaseUrl: `http://127.0.0.1:${server.port}` },
          runJob: lighthouse,
        }),
      );
      const after = await dbSoFar();
      const brokerCalls = Object.fromEntries(
        pluginRuntimeStats().map((p) => [
          p.slug,
          Object.values(p.opCost).reduce((n, c) => n + c.calls, 0),
        ]),
      );
      const a: Attempt = {
        attempt: order.attempt,
        outcome,
        ms: Math.round(performance.now() - t0),
        operations: operations - opsBefore,
        brokerCalls,
        statements: after.statements - before.statements,
        execMs: Math.round(after.execMs - before.execMs),
        lastError: await lastError(),
      };
      console.log("[audit-attempts]", JSON.stringify(a));
      attempts.push(a);
      return `audit-attempts-${order.attempt}`;
    },
  };

  const t0 = performance.now();
  await startReportingJob({ adapter, registry }, "quality_audit", auditRunId, { launcher });
  for (let tick = 0; tick < 5; tick += 1) {
    const status = await op<{ run: { status: string } | null }>("quality_audits.get", {
      auditRunId,
    });
    if (status.run?.status !== "running" && status.run?.status !== "queued") break;
    await runReportingJobBackstop({ adapter, registry }, { launcher });
  }
  const final = await op<{
    run: { status: string; errorMessage: string | null; problemCount: number } | null;
  }>("quality_audits.get", { auditRunId });
  const result = {
    pages: rows.length,
    dbMs,
    dbSlots,
    budgetMs,
    lighthouseMs,
    status: final.run?.status ?? null,
    errorMessage: final.run?.errorMessage ?? null,
    totalMs: Math.round(performance.now() - t0),
    attempts,
    totals: {
      operations: attempts.reduce((n, a) => n + a.operations, 0),
      brokerCalls: attempts.reduce(
        (n, a) => n + Object.values(a.brokerCalls).reduce((m, c) => m + c, 0),
        0,
      ),
      statements: attempts.reduce((n, a) => n + a.statements, 0),
      execMs: attempts.reduce((n, a) => n + a.execMs, 0),
    },
  };
  console.log("[audit-attempts] result", JSON.stringify(result));
  writeFileSync(out, JSON.stringify(result, null, 2));
  server.stop(true);
  await admin.end();
  await superuser.end();
  await adapter.close();
  process.exit(0);
}

await main();
