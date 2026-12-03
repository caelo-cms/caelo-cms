// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1839 — a plugin call of a Stage audit runs at most once at a time,
 * and its answer serves the audit's later reports.
 *
 * searchVIU, 2026-12-01: on a db-f1-micro a full audit's plugin call ran
 * past the job's 60 s budget. The job went on to Lighthouse, waited for the
 * late answer, threw it away and gave the attempt back; the next attempt
 * asked for every plugin call again while the admin still ran the first
 * copy, three attempts in a row, and the next Stage's build waited minutes
 * for every read.
 *
 * Against the real database and a real plugin, through the admin's handler
 * of the audit's reports:
 * - two reports of one call while it runs: the plugin runs once, both get
 *   its answer; a later report gets the recorded answer;
 * - another admin instance's claim makes the report busy (429), a claim
 *   that ran out is taken over, a failed call leaves nothing behind;
 * - the audit's end deletes its calls, and a call after it stops the job;
 * - through the job itself: an attempt whose plugin call ran past its
 *   budget names the call, skips Lighthouse and gives the attempt back,
 *   and the next attempt gets the answer without running the plugin again,
 *   also when the database answers its question for it slowly;
 * - the job of an audit a newer Stage superseded stops at its next plugin
 *   call instead of running the rest of the audit.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { auditFindingsRelease, bootstrap, resetPluginHost } from "@caelo-cms/plugin-host";
import { definePlugin } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { sql as drizzleSql } from "drizzle-orm";
import { inProcessBudget } from "../job-capacity/budget.js";
import { buildReferenceGate } from "../ops/content/link-integrity.js";
import { sampleMetrics } from "../quality/__tests__/fixtures/sample-metrics.js";
import { reportedPluginAudit, runQualityAuditJob } from "../quality/audit-job.js";
import { qualityAuditJobKind } from "../quality/audit-job-kind.js";
import { auditPluginCallSchema, pluginCallDigest } from "../quality/audit-job-wire.js";
import { testCheckRegistry } from "../quality/checks/__tests__/fixtures/test-checks.js";
import {
  PLUGIN_AUDIT_CALL_TIMEOUT_MS,
  withPluginAuditChecks,
} from "../quality/checks/plugin-findings.js";
import type { AuditJob } from "../quality/lighthouse-protocol.js";
import type { AuditJobResult } from "../quality/lighthouse-runner.js";
import {
  pluginCallKey,
  pluginCallOnce,
  runningPluginCalls,
} from "../quality/plugin-call-ledger.js";
import { registerAdminOps } from "../register.js";
import { runReportingJobBackstop } from "../reporting-jobs/backstop.js";
import { runInProcessAttempt } from "../reporting-jobs/in-process.js";
import { ActionRefusal, ActionStop } from "../reporting-jobs/kind.js";
import { startReportingJob } from "../reporting-jobs/launcher.js";
import type { JobOrder } from "../reporting-jobs/protocol.js";
import { jsonbParam } from "../sql-helpers.js";
import { startRunningAudit } from "./fixtures/running-audit.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: SYSTEM_ID, actorKind: "system", requestId: "t1839" };
const PFX = "t1839-";
const SLUG = "t1839-slow";

/** What the test plugin's audit operation did, and how the next call behaves. */
const plugin = {
  ran: 0,
  active: 0,
  maxActive: 0,
  delayMs: 0,
  failNext: false,
  /** Ask for the facts of these pages in one batch (the first call only). */
  factBatch: null as string[] | null,
  /** Run by the first call while it runs (a newer Stage lands meanwhile). */
  during: null as (() => Promise<void>) | null,
};

/** The test plugin at `version`. */
const slowPluginAt = (version: string) =>
  definePlugin({
    slug: SLUG,
    version,
    tier: 1,
    schema: {},
    auditFindingsOperation: "audit_findings",
    operations: {
      audit_findings: async (_ctx: unknown, args: unknown) => {
        plugin.ran += 1;
        plugin.active += 1;
        plugin.maxActive = Math.max(plugin.maxActive, plugin.active);
        try {
          const during = plugin.during;
          plugin.during = null;
          if (during) await during();
          await new Promise((r) => setTimeout(r, plugin.delayMs));
          if (plugin.failNext) {
            plugin.failNext = false;
            throw new Error("the plugin's read failed");
          }
          const a = args as { facts?: unknown[]; pages: unknown[] };
          if (!a.facts && plugin.factBatch) {
            return { findings: [], factBatches: [plugin.factBatch], batchPages: "own" };
          }
          return { findings: [] };
        } finally {
          plugin.active -= 1;
        }
      },
    },
  });

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let templateId: string;
const pageIds: string[] = [];
const ADMIN = () => ({ adapter, registry });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The admin's handles with some ops slowed and every op's start and end recorded. */
function observed(slow: Readonly<Record<string, number>>) {
  const ran: { name: string; start: number; end: number }[] = [];
  const proxied = new Proxy(adapter, {
    get(target, prop) {
      if (prop === "runOperation") {
        return async (...a: Parameters<DatabaseAdapter["runOperation"]>) => {
          const entry = { name: a[0].name, start: Date.now(), end: 0 };
          ran.push(entry);
          await sleep(slow[entry.name] ?? 0);
          try {
            return await target.runOperation(...a);
          } finally {
            entry.end = Date.now();
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { deps: { adapter: proxied, registry }, ran };
}

async function withSql<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    let out: T | undefined;
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      out = await fn(tx as unknown as SQL);
    });
    return out as T;
  } finally {
    await sql.end();
  }
}

async function op<T>(name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** The calls the ledger holds for `auditRunId`. */
async function storedCalls(
  auditRunId: string,
): Promise<{ call_key: string; state: string; runner: string }[]> {
  return withSql(
    async (tx) =>
      (await tx`
        SELECT call_key, state, runner FROM quality_audit_plugin_calls
        WHERE audit_run_id = ${auditRunId}::uuid ORDER BY call_key
      `) as unknown as { call_key: string; state: string; runner: string }[],
  );
}

/** A staging deploy run `minutes` into the test day, with its link check (#1594). */
async function deployRun(minutes: number): Promise<string> {
  return adapter.withAdminTransaction(SYS, async (tx) => {
    const rows = (await tx.execute(drizzleSql`
      INSERT INTO deploy_runs (target_id, actor_id, status, started_at, finished_at)
      SELECT id, ${SYSTEM_ID}::uuid, 'succeeded',
             now() - interval '1 day' + make_interval(mins => ${minutes}), now()
      FROM deploy_targets WHERE name = 'staging'
      RETURNING id::text AS id
    `)) as unknown as { id: string }[];
    const id = rows[0]?.id;
    if (!id) throw new Error("deploy run seed");
    const links = await buildReferenceGate(tx, "staging");
    if (!links.ok || links.audit === null) throw new Error("deploy run seed: link check");
    await tx.execute(drizzleSql`
      UPDATE deploy_runs SET reference_check = ${jsonbParam(links.audit)} WHERE id = ${id}::uuid
    `);
    return id;
  });
}

/** A queued audit of the test's pages, its Stage `minutes` into the test day. */
async function queuedAudit(minutes: number): Promise<{ deployRunId: string; auditRunId: string }> {
  const deployRunId = await deployRun(minutes);
  const queued = await op<{ auditRunId: string }>("quality_audits.enqueue", {
    deployRunId,
    chatSessionId: null,
    branch: null,
    pageIds,
  });
  return { deployRunId, auditRunId: queued.auditRunId };
}

/** A staged origin serving the routing manifest of `runId` and a plain page elsewhere. */
function stagedServer(runId: string) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/routing-manifest.json") return Response.json({ runId });
      if (pathname.startsWith("/_")) return new Response("not found", { status: 404 });
      return new Response(
        '<!doctype html><html lang="en"><head><meta name="description" content="A page."></head><body><p>Text.</p></body></html>',
        { headers: { "content-type": "text/html" } },
      );
    },
  });
}

/** Lighthouse that measures every page at 100, counting its runs. */
const lighthouse = { runs: 0 };
const allGood = async (job: AuditJob): Promise<AuditJobResult> => {
  lighthouse.runs += 1;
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

/** How one attempt of {@link liveLauncher} runs. */
interface AttemptSetup {
  /** The budget of each of its plugin calls. */
  readonly callTimeoutMs: number;
  /** The admin it reports to; the plain handles when absent. */
  readonly admin?: ReturnType<typeof ADMIN>;
}

/** A launcher whose attempts run the audit's job here, against `server`. */
function liveLauncher(
  server: { port: number | undefined },
  setup: (attempt: number) => AttemptSetup,
) {
  const outcomes: string[] = [];
  const orders: JobOrder[] = [];
  return {
    outcomes,
    orders,
    launcher: {
      label: "the test",
      capacity: async () => inProcessBudget(),
      launch: async (order: JobOrder) => {
        orders.push(order);
        const { callTimeoutMs, admin = ADMIN() } = setup(order.attempt);
        outcomes.push(
          await runInProcessAttempt(admin, order, (reporter) =>
            runQualityAuditJob(reporter, {
              checks: (_reporter, lane) =>
                withPluginAuditChecks(
                  testCheckRegistry(allGood),
                  reportedPluginAudit(lane, [SLUG], async () => [], { callTimeoutMs }),
                ),
              env: { provider: "", stagingBaseUrl: `http://127.0.0.1:${server.port}` },
              runJob: allGood,
            }),
          ),
        );
        return `test-execution-${order.attempt}`;
      },
    },
  };
}

async function jobRow(auditRunId: string) {
  return withSql(
    async (tx) =>
      (
        (await tx`
          SELECT state, attempt, last_error FROM reporting_jobs
          WHERE kind = 'quality_audit' AND subject_id = ${auditRunId}::uuid
        `) as unknown as { state: string; attempt: number; last_error: string | null }[]
      )[0],
  );
}

async function auditStatus(auditRunId: string): Promise<string | undefined> {
  return (await op<{ run: { status: string } | null }>("quality_audits.get", { auditRunId })).run
    ?.status;
}

async function cleanupPlugins(): Promise<void> {
  resetPluginHost();
  await withSql(async (tx) => {
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug LIKE '${PFX}%')
    )`);
    await tx.unsafe(
      `DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug LIKE '${PFX}%')`,
    );
    await tx.unsafe(`DELETE FROM plugins WHERE slug LIKE '${PFX}%'`);
  });
}

/** The test's own rows (templates outlive the per-file reset). */
async function wipe(): Promise<void> {
  await withSql(async (tx) => {
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM templates WHERE slug LIKE ${`${PFX}%`}`;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanupPlugins();
  await wipe();
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ID,
    testPlugins: [{ definition: slowPluginAt("0.1.0") }],
  });
  expect(report.failed).toEqual([]);
  templateId = (
    await op<{ templateId: string }>("templates.create", {
      pageType: "home",
      slug: `${PFX}tpl`,
      displayName: "Template",
      html: `<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
      css: "",
    })
  ).templateId;
  await op("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  for (const slug of ["a", "b"]) {
    const created = await op<{ pageId: string }>("pages.create", {
      slug: `${PFX}${slug}`,
      title: slug,
      templateId,
      status: "published",
    });
    pageIds.push(created.pageId);
  }
});

beforeEach(() => {
  Object.assign(plugin, {
    ran: 0,
    active: 0,
    maxActive: 0,
    delayMs: 0,
    failNext: false,
    factBatch: null,
    during: null,
  });
  lighthouse.runs = 0;
});

afterAll(async () => {
  await cleanupPlugins();
  await wipe();
  await adapter.close();
});

describe("the admin's ledger of an audit's plugin calls (#1839)", () => {
  const handler = qualityAuditJobKind.actions["plugin-findings"];
  if (!handler) throw new Error("the quality audit answers no plugin-findings report");
  const ARGS = { pages: [{ pageId: "00000000-0000-4000-8000-0000000c1839", path: "/c" }] };
  const report = (auditRunId: string, label: string) => {
    const input = auditPluginCallSchema.parse({ slug: SLUG, label, args: ARGS });
    return handler.handle(ADMIN(), auditRunId, input, { helperId: null, attempt: 1 });
  };

  it("two reports of a running call run the plugin once; a later report gets the recorded answer", async () => {
    const run = await startRunningAudit(ADMIN_URL as string, ADMIN(), `${PFX}join`);
    try {
      plugin.delayMs = 200;
      const [a, b] = await Promise.all([
        report(run.auditRunId, "pages"),
        report(run.auditRunId, "pages"),
      ]);
      expect(plugin.ran).toBe(1);
      expect(a.value).toEqual(b.value);
      expect(runningPluginCalls()).toBe(0);
      expect((await storedCalls(run.auditRunId)).map((c) => c.state)).toEqual(["answered"]);
      const again = await report(run.auditRunId, "pages");
      expect(again.value).toEqual(a.value);
      expect(plugin.ran).toBe(1);
      expect(plugin.maxActive).toBe(1);
      // A later attempt asks for it by its digest, without the arguments.
      const recorded = qualityAuditJobKind.actions["plugin-findings-recorded"];
      if (!recorded)
        throw new Error("the quality audit answers no plugin-findings-recorded report");
      const ask = (label: string) =>
        recorded.handle(
          ADMIN(),
          run.auditRunId,
          { slug: SLUG, label, digest: pluginCallDigest(ARGS) },
          { helperId: null, attempt: 2 },
        );
      expect((await ask("pages")).value).toEqual({ state: "answered", answer: a.value });
      expect((await ask("facts batch 1")).value).toEqual({ state: "unknown" });
      expect(plugin.ran).toBe(1);
    } finally {
      await run.remove();
    }
  });

  it("another instance's running call is answered as such, without its arguments again; a claim that ran out is taken over; a failed call leaves nothing", async () => {
    const run = await startRunningAudit(ADMIN_URL as string, ADMIN(), `${PFX}claims`);
    try {
      const callKey = pluginCallKey("facts batch 1", auditFindingsRelease(SLUG), ARGS);
      const claimed = await op<{ state: string }>("quality_audits.claim_plugin_call", {
        auditRunId: run.auditRunId,
        pluginSlug: SLUG,
        callKey,
        runner: "another-admin-instance",
        leaseSeconds: 120,
      });
      expect(claimed.state).toBe("claimed");
      // F3: an answer that says where it runs (the job then waits on the
      // record), not a 429 its reporter would re-send with the arguments.
      const elsewhere = (await report(run.auditRunId, "facts batch 1")).value as {
        runningElsewhere: { retryAfterSeconds: number };
      };
      expect(elsewhere.runningElsewhere.retryAfterSeconds).toBeGreaterThan(0);
      expect(elsewhere.runningElsewhere.retryAfterSeconds).toBeLessThanOrEqual(30);
      const recorded = qualityAuditJobKind.actions["plugin-findings-recorded"];
      if (!recorded)
        throw new Error("the quality audit answers no plugin-findings-recorded report");
      const probe = await recorded.handle(
        ADMIN(),
        run.auditRunId,
        { slug: SLUG, label: "facts batch 1", digest: pluginCallDigest(ARGS) },
        { helperId: null, attempt: 2 },
      );
      expect(probe.value).toMatchObject({ state: "running" });
      expect(plugin.ran).toBe(0);
      // Its process died: the lease runs out, and the next report runs it.
      await withSql(async (tx) => {
        await tx`UPDATE quality_audit_plugin_calls SET lease_until = now() - interval '1 second'
                 WHERE audit_run_id = ${run.auditRunId}::uuid`;
      });
      await report(run.auditRunId, "facts batch 1");
      expect(plugin.ran).toBe(1);
      expect((await storedCalls(run.auditRunId))[0]).toMatchObject({ state: "answered" });
      // A call that fails is not recorded: asked again, it runs again.
      plugin.failNext = true;
      await expect(report(run.auditRunId, "facts batch 2")).rejects.toBeInstanceOf(ActionRefusal);
      expect((await storedCalls(run.auditRunId)).map((c) => c.call_key.split("@")[0])).toEqual([
        "facts batch 1",
      ]);
      await report(run.auditRunId, "facts batch 2");
      expect(plugin.ran).toBe(3);
    } finally {
      await run.remove();
    }
  });

  it("the audit's end deletes its calls; a call after it stops the job", async () => {
    const run = await startRunningAudit(ADMIN_URL as string, ADMIN(), `${PFX}end`);
    try {
      await report(run.auditRunId, "pages");
      expect(await storedCalls(run.auditRunId)).toHaveLength(1);
      await op("quality_audits.record_result", {
        auditRunId: run.auditRunId,
        baseUrl: null,
        outcome: { kind: "failed", code: "test", message: "ended by the test" },
      });
      expect(await storedCalls(run.auditRunId)).toEqual([]);
      await expect(report(run.auditRunId, "pages")).rejects.toBeInstanceOf(ActionStop);
      expect(plugin.ran).toBe(1);
    } finally {
      await run.remove();
    }
  });
});

describe("the audit's job and a plugin call past its budget (#1839)", () => {
  it("names the call, skips Lighthouse, and the next attempt reuses the answer instead of running the plugin again", async () => {
    const { deployRunId, auditRunId } = await queuedAudit(100);
    const server = stagedServer(deployRunId);
    try {
      // The first call runs far past its 50 ms budget, as on the busy database.
      // The next attempt has the real budget: its question for the recorded
      // answer is two database round trips, which a busy CI runner held past
      // 50 ms (main, 2026-12-02 and 2026-12-03), and the reuse must not
      // depend on that. The question is held up past 50 ms here on purpose.
      plugin.delayMs = 600;
      const slowProbe = observed({ "quality_audits.recorded_plugin_call": 60 });
      const live = liveLauncher(server, (attempt) =>
        attempt === 1
          ? { callTimeoutMs: 50 }
          : { callTimeoutMs: PLUGIN_AUDIT_CALL_TIMEOUT_MS, admin: slowProbe.deps },
      );
      expect((await startReportingJob(ADMIN(), "quality_audit", auditRunId, live)).outcome).toBe(
        "started",
      );
      expect(live.outcomes).toEqual(["deferred"]);
      // The attempt was spoiled: it measured nothing it would throw away.
      expect(lighthouse.runs).toBe(0);
      const deferred = await jobRow(auditRunId);
      expect(deferred?.last_error).toContain(
        `a check stopped waiting for the admin's answer to plugin-findings (${SLUG}: pages)`,
      );
      // The admin kept the late answer for the audit.
      expect((await storedCalls(auditRunId)).map((c) => c.state)).toEqual(["answered"]);
      // The next tick starts attempt 2: the plugin does not run again.
      await runReportingJobBackstop(ADMIN(), live);
      expect(live.outcomes).toEqual(["deferred", "completed"]);
      // It asked for the recorded answer, and the plugin did not run again.
      expect(slowProbe.ran.map((r) => r.name)).toContain("quality_audits.recorded_plugin_call");
      expect(plugin.ran).toBe(1);
      expect(plugin.maxActive).toBe(1);
      expect(lighthouse.runs).toBe(1);
      expect(await auditStatus(auditRunId)).toBe("passed");
      // Recorded: the audit's plugin calls are gone with it.
      expect(await storedCalls(auditRunId)).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  it("the job of an audit a newer Stage superseded stops at its next plugin call", async () => {
    const { deployRunId, auditRunId } = await queuedAudit(200);
    const server = stagedServer(deployRunId);
    try {
      plugin.factBatch = [pageIds[0] as string];
      // While the first call runs, a newer Stage succeeds and the tick's
      // sweep supersedes this audit.
      plugin.during = async () => {
        await deployRun(210);
        await op("quality_audits.sweep_unstarted", { limit: 5 });
      };
      const live = liveLauncher(server, () => ({ callTimeoutMs: 5_000 }));
      await startReportingJob(ADMIN(), "quality_audit", auditRunId, live);
      expect(await auditStatus(auditRunId)).toBe("superseded");
      expect(live.outcomes).toEqual(["stopped"]);
      // The batch call was refused before the plugin ran, and no Lighthouse ran.
      expect(plugin.ran).toBe(1);
      expect(lighthouse.runs).toBe(0);
      expect((await jobRow(auditRunId))?.state).toBe("done");
      expect(await storedCalls(auditRunId)).toEqual([]);
    } finally {
      server.stop(true);
    }
  });
});

describe("a running call's claim and the plugin's release (#1839)", () => {
  const leaseOf = async (auditRunId: string) =>
    withSql(
      async (tx) =>
        (
          (await tx`SELECT lease_until FROM quality_audit_plugin_calls
                    WHERE audit_run_id = ${auditRunId}::uuid`) as unknown as {
            lease_until: Date;
          }[]
        )[0]?.lease_until,
    );

  it("renews the claim until the answer is recorded, and skips a beat while a renewal runs (F1, F2)", async () => {
    const run = await startRunningAudit(ADMIN_URL as string, ADMIN(), `${PFX}renew`);
    try {
      // Renewals take 60 ms, a beat comes every 10 ms; the record takes 150 ms.
      const { deps, ran } = observed({
        "quality_audits.renew_plugin_call": 60,
        "quality_audits.finish_plugin_call": 150,
      });
      let firstLease: Date | undefined;
      let answeredAt = 0;
      const answer = await pluginCallOnce(
        deps,
        {
          auditRunId: run.auditRunId,
          slug: SLUG,
          label: "pages",
          release: "r1",
          args: { pages: [] },
        },
        async () => {
          firstLease = await leaseOf(run.auditRunId);
          await sleep(250);
          answeredAt = Date.now();
          return { findings: [] };
        },
        { renewMs: 10 },
      );
      expect(answer).toEqual({ findings: [] });
      const renewals = ran.filter((r) => r.name === "quality_audits.renew_plugin_call");
      const finish = ran.find((r) => r.name === "quality_audits.finish_plugin_call");
      expect(renewals.length).toBeGreaterThanOrEqual(2);
      // Never two renewals at once (F1).
      for (const r of renewals) {
        const overlapping = renewals.filter((o) => o !== r && o.start < r.end && r.start < o.end);
        expect(overlapping).toEqual([]);
      }
      // Still renewed while the answer was being recorded (F2, the review fix).
      expect(renewals.some((r) => r.start >= answeredAt && finish && r.start < finish.end)).toBe(
        true,
      );
      // And the renewals moved the lease on.
      expect((await storedCalls(run.auditRunId))[0]?.state).toBe("answered");
      expect(firstLease).toBeDefined();
    } finally {
      await run.remove();
    }
  });

  it("a release approved while the audit runs is asked again, not answered by the old release's record (F5)", async () => {
    const run = await startRunningAudit(ADMIN_URL as string, ADMIN(), `${PFX}release`);
    try {
      // The release identity of a shipped plugin carries its version.
      expect(auditFindingsRelease(SLUG)).toStartWith("0.1.0+");
      let ran = 0;
      const ask = (release: string) =>
        pluginCallOnce(
          ADMIN(),
          { auditRunId: run.auditRunId, slug: SLUG, label: "pages", release, args: { pages: [] } },
          async () => {
            ran += 1;
            return { findings: [], factBatches: [[`batch of ${release}`]] };
          },
        );
      expect(await ask("0.1.0+a")).toEqual({ findings: [], factBatches: [["batch of 0.1.0+a"]] });
      await ask("0.1.0+a");
      expect(ran).toBe(1);
      // The next release's first call plans its own batches.
      expect(await ask("0.2.0+b")).toEqual({ findings: [], factBatches: [["batch of 0.2.0+b"]] });
      expect(ran).toBe(2);
      expect(await storedCalls(run.auditRunId)).toHaveLength(2);
    } finally {
      await run.remove();
    }
  });
});
