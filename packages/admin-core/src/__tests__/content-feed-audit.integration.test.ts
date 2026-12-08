// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 2) — the Stage audit on the content feed, on real Postgres
 * with the plugin host, the `content_feed.*` operations and the audit's
 * admin-side reports:
 *
 * - a plugin's page findings ride its feed answers and are stored per page
 *   (`plugin_feed_findings`): a full pass stores them, a Stage replaces
 *   those of the pages that came again and keeps the others, and a page the
 *   Stage no longer builds loses them with the Stage's commit;
 * - adversarial: a finding for a page the call did not give, more findings
 *   for a page than the cap, or findings on the final call fail the plugin's
 *   part of the chunk and store nothing; the audit then names the pages the
 *   plugin did not check and the error;
 * - the audit's plugin check reads the stored findings without calling the
 *   plugin's feed handler, and its whole-site call runs once however often
 *   the audit asks (the call ledger, #1842);
 * - a plugin re-checking every page holds the audit: it stays queued with
 *   the progress, Publish live refuses with it, and the tick's backstop
 *   starts it once the pass is done.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  applyStageRows,
  bootstrap,
  feedAuditContributors,
  localBuildPluginServices,
  resetPluginHost,
  resetPluginHostSync,
  runContentFeedPasses,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import {
  type ContentFeedArgs,
  definePlugin,
  type PageOutputFacts,
  type PluginAuditFinding,
  type PluginAuditPageFacts,
  type PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import {
  DatabaseAdapter,
  execute,
  OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { commitContentFeedRun } from "../ops/content_feed_commit.js";
import { qualityAuditJobKind } from "../quality/audit-job-kind.js";
import {
  createFeedAuditCheck,
  type FeedFindingsAnswer,
} from "../quality/checks/plugin-findings.js";
import { holdForFeed } from "../quality/feed-hold.js";
import { registerAdminOps } from "../register.js";
import { emptyAuditFacts } from "./fixtures/audit-facts.js";
import { startRunningAudit } from "./fixtures/running-audit.js";
import {
  clearStagedPageStore,
  seedStageRun,
  seedStoredPages,
} from "./fixtures/staged-page-store.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1843-feed-audit",
};
const SLUG = "t1843a-audit";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
const ADMIN = () => ({ adapter, registry });

type Mode = "normal" | "foreign" | "flood" | "final" | "ask-final" | "ask-early";
let mode: Mode = "normal";
const feedCalls: ContentFeedArgs[] = [];
let siteCalls = 0;

/** A plugin whose page check is "a title with `bad` in it", and one whole-site finding. */
const auditPlugin = definePlugin<PluginContextTier1>({
  slug: SLUG,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: {},
  requestedCapabilities: ["page_output"],
  contentFeed: {
    operation: "feed",
    subscriptions: [{ name: "pages", feed: "stage", items: "pages", details: ["output", "audit"] }],
  },
  siteAuditOperation: "site_audit",
  operations: {
    ask: async (ctx) => {
      await ctx.feed?.requestFullPass();
      return true;
    },
    feed: async (_ctx, args) => {
      const a = args as ContentFeedArgs;
      feedCalls.push(a);
      if (mode === "ask-early" && a.pages.length > 0) return { requestFullPass: true };
      if (a.final && mode === "ask-final") return { requestFullPass: true };
      if (a.final)
        return mode === "final"
          ? {
              findings: [
                {
                  pageId: crypto.randomUUID(),
                  rule: "late",
                  severity: "error",
                  message: "Late: on the final call.",
                },
              ],
            }
          : undefined;
      const findings: (PluginAuditFinding & { pageId: string })[] = [];
      for (const p of a.pages) {
        if (mode === "foreign")
          findings.push({
            pageId: crypto.randomUUID(),
            rule: "elsewhere",
            severity: "error",
            message: "Elsewhere: a page this call did not give.",
          });
        if (mode === "flood")
          for (let i = 0; i < 51; i++)
            findings.push({
              pageId: p.pageId,
              rule: "flood",
              severity: "info",
              message: `Flood: ${i}.`,
            });
        if (p.audit?.title?.includes("bad"))
          findings.push({
            pageId: p.pageId,
            rule: "bad-title",
            severity: "error",
            message: `Bad title: "${p.audit.title}".`,
            fix: { tool: "update_pages_many", hint: "Give the page a good title." },
          });
      }
      return findings.length > 0 ? { findings } : undefined;
    },
    site_audit: async () => {
      siteCalls++;
      return {
        findings: [{ rule: "site-wide", severity: "warning", message: "Site: one finding." }],
      };
    },
  },
});

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function op<T>(name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

const hex = (s: string) => createHash("sha256").update(s).digest("hex");

function factsOf(pageId: string, title: string): PageOutputFacts {
  const body = {
    pageId,
    url: `https://example.com/${title}/`,
    path: `/${title}`,
    lang: "en",
    title,
    shortTitle: null,
    metaDescription: null,
    pageType: null,
    properties: {},
    terms: {},
    breadcrumb: [],
    noindex: false,
    notFoundPage: false,
    hasDeferredContent: false,
    truncated: false,
    modules: [],
    texts: [],
    links: [],
  };
  return { ...body, outputHash: hex(JSON.stringify(body)) } as unknown as PageOutputFacts;
}

const auditOf = (pageId: string, title: string): PluginAuditPageFacts =>
  emptyAuditFacts(pageId, `/${title}`, { title });

/** The store's pages, ids sorted, titled `titles`. */
let ids: string[] = [];

async function seedStore(titles: readonly string[]): Promise<void> {
  ids = titles.map(() => crypto.randomUUID()).sort();
  await sqlSystem(async (tx) => {
    await clearStagedPageStore(tx);
    await seedStoredPages(
      tx,
      await seedStageRun(tx, SYSTEM_ACTOR_ID),
      ids.map((id, i) => {
        const f = factsOf(id, titles[i] as string);
        const audit = auditOf(id, titles[i] as string);
        return {
          pageId: id,
          sourceHash: hex(`source ${id}`),
          factsHash: f.outputHash,
          facts: f,
          auditHash: hex(JSON.stringify(audit)),
          audit,
        };
      }),
    );
    await tx`INSERT INTO stage_page_store (id, filled_run_id, parts_filled_run_id, page_count, module_counts) VALUES (true, (SELECT run_id FROM stage_pages ORDER BY page_id LIMIT 1), (SELECT run_id FROM stage_pages ORDER BY page_id LIMIT 1), ${ids.length}, '{}'::jsonb)
             ON CONFLICT (id) DO UPDATE SET page_count = EXCLUDED.page_count, module_counts = EXCLUDED.module_counts`;
  });
}

/** The plugin's stored findings: page id → rules (the table as the audit reads it). */
async function stored(): Promise<Map<string, { rules: string[]; updatedAt: string }>> {
  const rows = (await sqlSystem(
    async (tx) => tx`
      SELECT f.page_id::text AS page_id, f.findings, f.updated_at::text AS updated_at
      FROM plugin_feed_findings f JOIN plugins p ON p.id = f.plugin_id WHERE p.slug = ${SLUG}`,
  )) as { page_id: string; findings: { rule: string }[]; updated_at: string }[];
  return new Map(
    rows.map((r) => [r.page_id, { rules: r.findings.map((f) => f.rule), updatedAt: r.updated_at }]),
  );
}

async function statusOf(): Promise<{ state: string; done: number; total: number }> {
  const [plugin] = await sqlSystem(
    async (tx) =>
      (await tx`SELECT id::text AS "pluginId", slug FROM plugins WHERE slug = ${SLUG}`) as {
        pluginId: string;
        slug: string;
      }[],
  );
  const r = await op<{ plugins: { state: string; done: number; total: number }[] }>(
    "content_feed.status",
    { plugins: [plugin] },
  );
  return r.plugins[0] as { state: string; done: number; total: number };
}

/** One Stage over the store: `changed` pages come again with new titles; `built` defaults to every page. */
async function stage(
  changed: Readonly<Record<string, string>>,
  built: readonly string[] = ids,
  opts: { readonly fails?: boolean } = {},
): Promise<{ runId: string; failed: readonly { pluginId: string; error: string }[] }> {
  const runId = crypto.randomUUID();
  await sqlSystem(async (tx) => {
    await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at)
             SELECT ${runId}::uuid, t.id, ${SYSTEM_ACTOR_ID}::uuid, 'running', now()
             FROM deploy_targets t WHERE t.name = 'staging'`;
  });
  const store = await sqlSystem(
    async (tx) =>
      (await tx`SELECT page_id::text AS id, source_hash FROM stage_pages`) as {
        id: string;
        source_hash: string;
      }[],
  );
  const hashOf = new Map(store.map((p) => [p.id, p.source_hash] as const));
  const offered = built.map((pageId) => ({
    pageId,
    htmlHash: changed[pageId] ? hex(`html ${changed[pageId]}`) : (hashOf.get(pageId) as string),
    modules: [] as [string, number][],
  }));
  const needed = await localBuildPluginServices.feedStageNeeds(runId, offered, offered.length);
  await localBuildPluginServices.feedStageDeliver(
    runId,
    needed.map((pageId) => {
      const title = changed[pageId] as string;
      const audit = auditOf(pageId, title);
      return {
        htmlHash: hex(`html ${title}`),
        facts: factsOf(pageId, title),
        audit,
        auditHash: hex(JSON.stringify(audit)),
        chrome: { before: [], after: [] },
        placements: [],
      };
    }),
    [],
  );
  const finish = await localBuildPluginServices.feedStageFinish(runId, [...built], []);
  // A Stage that fails after its build: nothing of it counts.
  if (opts.fails) await op("content_feed.discard_run", { runId });
  else
    await adapter.withAdminTransaction(SYS, (tx: TransactionRunner) =>
      commitContentFeedRun(tx, { runId, failed: finish.failed, applyRows: applyStageRows }),
    );
  return { runId, failed: finish.failed };
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM plugin_feed_findings`;
    await tx`DELETE FROM plugin_feed_delivery_pending`;
    await tx`DELETE FROM plugin_feed_deliveries`;
    await tx`DELETE FROM plugin_feed_states`;
    await clearStagedPageStore(tx);
    await tx`DELETE FROM stage_page_store`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  const report = await bootstrap({
    infra: ADMIN(),
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: auditPlugin }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
});

afterAll(async () => {
  await wipe();
  await adapter.close();
});

const pass = () => runContentFeedPasses({ deadline: Date.now() + 120_000 });

describe("findings in the content feed (#1843 wave 2)", () => {
  it("a full pass stores each page's findings; a page without one has none", async () => {
    await seedStore(["p0", "p1-bad", "p2", "p3-bad", "p4"]);
    expect((await statusOf()).state).toBe("catching_up");
    const slice = await pass();
    expect(slice.finished).toEqual([SLUG]);
    expect(feedCalls.some((c) => c.pages.some((p) => p.audit?.pageId === p.pageId))).toBe(true);
    const found = await stored();
    expect([...found.keys()].sort()).toEqual([ids[1], ids[3]].sort());
    expect(found.get(ids[1] as string)?.rules).toEqual(["bad-title"]);
  });

  it("a Stage replaces the findings of the pages that came again and keeps the others", async () => {
    const before = await stored();
    feedCalls.length = 0;
    const p0 = ids[0] as string;
    const p1 = ids[1] as string;
    const p3 = ids[3] as string;
    const r = await stage({ [p0]: "p0-bad", [p1]: "p1-fixed" });
    expect(r.failed).toEqual([]);
    // Only the two pages came again.
    expect(feedCalls.flatMap((c) => c.pages.map((p) => p.pageId)).sort()).toEqual([p0, p1].sort());
    const after = await stored();
    expect(after.get(p0)?.rules).toEqual(["bad-title"]);
    expect(after.has(p1)).toBe(false);
    // Unchanged: the very row, not a rewrite of it.
    expect(after.get(p3)).toEqual(before.get(p3));
  });

  it("a page the Stage no longer builds loses its findings with the Stage's commit", async () => {
    const p3 = ids[3] as string;
    const r = await stage(
      {},
      ids.filter((id) => id !== p3),
    );
    expect(r.failed).toEqual([]);
    expect((await stored()).has(p3)).toBe(false);
    ids = ids.filter((id) => id !== p3);
  });

  it("a newer Stage that fails changes nothing an older Stage's audit reads (#1843 wave 3)", async () => {
    const older = await stage({});
    expect(older.failed).toEqual([]);
    const before = await stored();
    const p0 = ids[0] as string;
    const p2 = ids[2] as string;
    // The newer Stage reads p0 again with a bad title, drops p2, and fails.
    const newer = await stage(
      { [p0]: "p0-newer-bad" },
      ids.filter((id) => id !== p2),
      { fails: true },
    );
    expect(newer.failed).toEqual([]);
    // Its findings never counted, and p2 is still in the store.
    expect(await stored()).toEqual(before);
    const report = await feedFindingsReport(older.runId);
    expect(report).toMatchObject({ state: "ready" });
    // The next Stage reads p0 again (the store holds the failed build's
    // facts of it), and everything counts as before.
    expect((await stage({ [p0]: "p0-bad" })).failed).toEqual([]);
    expect((await stored()).get(p0)?.rules).toEqual(before.get(p0)?.rules);
  });

  it("refuses a finding for a page the call did not give, stores nothing, and the audit names it", async () => {
    mode = "foreign";
    const p2 = ids[2] as string;
    const before = await stored();
    try {
      const r = await stage({ [p2]: "p2-bad" });
      expect(r.failed).toHaveLength(1);
      expect(r.failed[0]?.error).toContain("which this call did not give it");
      expect(await stored()).toEqual(before);
      // The audit of that Stage: the page never reached the plugin.
      const answer = await feedFindingsReport(r.runId);
      expect(answer.state).toBe("missing");
      if (answer.state === "missing") {
        expect(answer.message).toContain(`did not check 1 staged page (${p2})`);
        expect(answer.message).toContain("which this call did not give it");
      }
    } finally {
      mode = "normal";
    }
    // The next Stage delivers the page again: the plugin's part of it never counted.
    const again = await stage({ [p2]: "p2-bad" });
    expect(again.failed).toEqual([]);
    expect((await stored()).get(p2)?.rules).toEqual(["bad-title"]);
  });

  it("refuses more findings for a page than the cap, and findings on the final call", async () => {
    const p4 = ids[ids.length - 1] as string;
    mode = "flood";
    try {
      const r = await stage({ [p4]: "p4-again" });
      expect(r.failed[0]?.error).toContain("more than 50 findings for page");
      expect((await stored()).has(p4)).toBe(false);
    } finally {
      mode = "normal";
    }
    mode = "final";
    try {
      const r = await stage({ [p4]: "p4-once-more" });
      expect(r.failed[0]?.error).toContain("answered findings on its final call");
      // Every page came, so none is uncovered: the failure alone must keep
      // the previous findings from reading as this Stage's (Codex, #1845).
      const answer = await feedFindingsReport(r.runId);
      expect(answer.state).toBe("missing");
      if (answer.state === "missing") expect(answer.message).toContain("failed on this Stage");
    } finally {
      mode = "normal";
    }
    expect((await stage({ [p4]: "p4-done" })).failed).toEqual([]);
  });

  it("a Stage's answer may ask for every page again: on a call with pages or on the last one, asked once at its end", async () => {
    const p4 = ids[ids.length - 1] as string;
    // On a call with pages (the plugin saw on a page that what it judges
    // every page by changed): kept, and asked when the Stage ends.
    mode = "ask-early";
    try {
      expect((await stage({ [p4]: "p4-early" })).failed).toEqual([]);
    } finally {
      mode = "normal";
    }
    expect(await statusOf()).toMatchObject({ state: "catching_up", done: 0, total: ids.length });
    expect((await pass()).finished).toEqual([SLUG]);
    expect((await statusOf()).state).toBe("caught_up");
    mode = "ask-final";
    try {
      expect((await stage({ [p4]: "p4-asks" })).failed).toEqual([]);
    } finally {
      mode = "normal";
    }
    expect(await statusOf()).toMatchObject({ state: "catching_up", done: 0, total: ids.length });
    const slice = await pass();
    expect(slice.finished).toEqual([SLUG]);
    expect((await statusOf()).state).toBe("caught_up");
  });
});

/** The admin's answer to the audit's `feed-findings` report of a running audit of `deployRunId`. */
async function feedFindingsReport(deployRunId: string): Promise<FeedFindingsAnswer> {
  const handler = qualityAuditJobKind.actions["feed-findings"];
  if (!handler) throw new Error("the quality audit answers no feed-findings report");
  const auditRunId = await sqlSystem(async (tx) => {
    const [a] = (await tx`
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, started_at)
      VALUES (${deployRunId}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'running',
              '{"auditNeeded":false,"reasons":[],"skipped":[]}'::jsonb, now())
      RETURNING id::text AS id`) as { id: string }[];
    return a?.id as string;
  });
  const r = await handler.handle(
    ADMIN(),
    auditRunId,
    { slug: SLUG },
    { helperId: null, attempt: 1 },
  );
  return r.value as FeedFindingsAnswer;
}

describe("the audit reads the feed's findings (#1843 wave 2)", () => {
  it("files stored findings and the one whole-site call, without calling the feed handler", async () => {
    expect(feedAuditContributors()).toEqual([{ slug: SLUG, feed: true, siteAudit: true }]);
    const run = await startRunningAudit(ADMIN_URL as string, ADMIN(), "t1843a");
    try {
      feedCalls.length = 0;
      siteCalls = 0;
      const handler = qualityAuditJobKind.actions["feed-findings"];
      if (!handler) throw new Error("the quality audit answers no feed-findings report");
      const check = createFeedAuditCheck(
        { slug: SLUG, feed: true, siteAudit: true },
        {
          contributors: [{ slug: SLUG, feed: true, siteAudit: true }],
          storedFindings: async (slug) =>
            (
              await handler.handle(
                ADMIN(),
                run.auditRunId,
                { slug },
                { helperId: null, attempt: 1 },
              )
            ).value as FeedFindingsAnswer,
          call: run.call,
          pageUrlStyle: "directory",
        },
      );
      if (check.scope !== "site") throw new Error("a plugin check is a site check");
      const pages = ids.map((pageId, i) => ({
        pageId,
        path: `/p${i}`,
        url: `https://example.com/p${i}/`,
        html: "",
        isNotFoundPage: false,
      }));
      const ctx = { pages, build: {} } as unknown as Parameters<typeof check.run>[0];
      const first = await check.run(ctx);
      const rules = first.map((f) => f.ruleId).sort();
      expect(rules).toContain(`plugin.${SLUG}/bad-title`);
      expect(rules).toContain(`plugin.${SLUG}/site-wide`);
      expect(first.filter((f) => f.ruleId.endsWith("/bad-title")).every((f) => f.fix)).toBe(true);
      // A second attempt of the same audit: the whole-site call is the ledger's answer.
      await check.run(ctx);
      expect(siteCalls).toBe(1);
      expect(feedCalls).toEqual([]);
      // Exactly one call reached the admin per attempt, labelled `site`, without facts.
      expect(run.reports.map((r) => r.label)).toEqual(["site", "site"]);
      expect(run.reports.every((r) => r.args.facts === undefined)).toBe(true);
    } finally {
      await run.remove();
    }
  });
});

describe("the audit waits for a plugin re-checking every page (#1843 wave 2)", () => {
  it("stays queued with the progress, Publish live says why, and the backstop starts it after the pass", async () => {
    const deployRunId = crypto.randomUUID();
    const auditRunId = await sqlSystem(async (tx) => {
      // The newest built Stage: what Publish live would ship.
      await tx`INSERT INTO deploy_runs (id, target_id, actor_id, status, started_at, finished_at, build_id)
               SELECT ${deployRunId}::uuid, t.id, ${SYSTEM_ACTOR_ID}::uuid, 'succeeded', now(), now(), 't1843a-build'
               FROM deploy_targets t WHERE t.name = 'staging'`;
      const [a] = (await tx`
        INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification)
        VALUES (${deployRunId}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'queued',
                '{"auditNeeded":false,"reasons":[],"skipped":[]}'::jsonb)
        RETURNING id::text AS id`) as { id: string }[];
      return a?.id as string;
    });
    // The plugin asks for every page again (its settings, say).
    const asked = await runPluginOperation({
      pluginSlug: SLUG,
      operationName: "ask",
      args: {},
      invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    });
    expect(asked.ok).toBe(true);
    expect(await statusOf()).toMatchObject({ state: "catching_up", done: 0 });

    const waits = await holdForFeed(ADMIN(), [auditRunId]);
    expect((waits.get(auditRunId) ?? []).map((w) => w.slug)).toEqual([SLUG]);
    const read = await op<{ run: { status: string; feedWait: { slug: string; total: number }[] } }>(
      "quality_audits.get",
      { auditRunId },
    );
    expect(read.run.status).toBe("queued");
    expect(read.run.feedWait).toEqual([
      { pluginId: expect.any(String), slug: SLUG, reason: "request", done: 0, total: ids.length },
    ]);
    const gate = await op<{ gate: { open: boolean; message: string } | null }>(
      "quality_audits.gate_status",
      { fromTarget: "staging" },
    );
    expect(gate.gate?.open).toBe(false);
    expect(gate.gate?.message).toContain(
      `It waits for ${SLUG} is re-checking ${ids.length} pages as it asked, 0 done`,
    );
    // The backstop holds it too, while the pass runs.
    expect(await qualityAuditJobKind.listUnstarted?.(ADMIN(), 10)).toEqual([]);

    const slice = await pass();
    expect(slice.finished).toEqual([SLUG]);
    expect(await qualityAuditJobKind.listUnstarted?.(ADMIN(), 10)).toEqual([auditRunId]);
    const cleared = await op<{ run: { feedWait: unknown } }>("quality_audits.get", { auditRunId });
    expect(cleared.run.feedWait).toBeNull();
  });
});
