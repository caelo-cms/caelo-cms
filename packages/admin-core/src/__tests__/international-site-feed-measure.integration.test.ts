// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4) — what the international-site plugin makes Caelo run at
 * searchVIU's shape: 175 language groups in English and German plus 12
 * pages in one language (362 pages, 350 variant rows), a layout with a
 * translated menu, a language switch and a footer, shared content per
 * language, a glossary and neutral terms (fixtures/bilingual-site.ts).
 *
 * It counts every Query API operation run by the plugin or for it, by
 * operation name and by the plugin operation that asked, in six phases:
 * activation and catch-up, the first Stage with the feed's catch-up, one
 * change batch, one editor preview, one Stage, and one Stage audit's
 * plugin check. `CAELO_INTL_MEASURE_GROUPS` sets another size (875 is five
 * times the pages): the acceptance bar of #1843 is that no phase's reads
 * per chunk depend on the number of pages, and nothing site-wide runs per
 * page or per chunk. The same file ran on main before the move; the
 * numbers of both runs are in PR #1845.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pluginHost from "@caelo-cms/plugin-host";
import {
  bootstrap,
  drainChangeConsumers,
  resetCollectionStores,
  resetPluginHost,
  resetPluginHostSync,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { pageOutputPath } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setDeployBridge } from "../ops/deploy.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { qualityAuditJobKind } from "../quality/audit-job-kind.js";
import type { Finding, StagedPage } from "../quality/checks/check.js";
import * as pluginChecks from "../quality/checks/plugin-findings.js";
import { CheckRegistry } from "../quality/checks/registry.js";
import { runFindingChecks } from "../quality/checks/runner.js";
import { registerAdminOps } from "../register.js";
import {
  type BilingualSite,
  scriptedTranslator,
  seedBilingualSite,
  wipeBilingualSite,
} from "./fixtures/bilingual-site.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "human", requestId: "tim" };
const PFX = "tim";
const GROUPS = Number(process.env.CAELO_INTL_MEASURE_GROUPS ?? 175);
const LONERS = Math.max(2, Math.round((GROUPS * 12) / 175));
const BASE = "https://example.com";

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let site: BilingualSite;
let root = "";
let pluginId = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};

/** The international-site operation a Query API operation runs under. */
const pluginOp = new AsyncLocalStorage<string>();

/** What one phase ran: operations by name, and by the plugin operation that asked. */
interface Cost {
  readonly byOp: Record<string, number>;
  readonly byAsker: Record<string, Record<string, number>>;
}
let current: Cost | null = null;

/** international-site with every operation marked, so its calls are told apart. */
const countedPlugin = {
  ...intlPlugin,
  operations: Object.fromEntries(
    Object.entries(intlPlugin.operations).map(([name, run]) => [
      name,
      (ctx: unknown, args: unknown) =>
        pluginOp.run(name, () => (run as (c: unknown, a: unknown) => unknown)(ctx, args)),
    ]),
  ),
} as typeof intlPlugin;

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

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function measure(fn: () => Promise<unknown>): Promise<Cost> {
  const cost: Cost = { byOp: {}, byAsker: {} };
  current = cost;
  try {
    await fn();
  } finally {
    current = null;
  }
  return cost;
}

const total = (c: Cost, match: (op: string) => boolean = () => true) =>
  Object.entries(c.byOp)
    .filter(([k]) => match(k))
    .reduce((n, [, v]) => n + v, 0);
const isStorage = (op: string) => op.startsWith("plugin_storage.");

function report(phase: string, c: Cost): void {
  const sorted = (o: Record<string, number>) =>
    Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]));
  console.log(
    `[intl measurement] ${site.pageIds.length} pages | ${phase} | operations ${total(c)} | storage ${total(c, isStorage)} | core ${total(c, (o) => !isStorage(o))} | ${JSON.stringify(sorted(c.byOp))}`,
  );
  for (const [asker, ops] of Object.entries(c.byAsker).sort())
    console.log(`[intl measurement]   ${phase} | ${asker} | ${JSON.stringify(sorted(ops))}`);
}

async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const reports = await drainChangeConsumers({ adapter, registry });
    for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
    // A draft feed's full pass resumes over several drains (#1843 wave 4c).
    if (
      reports.every(
        (r) =>
          (r as { more?: boolean }).more !== true &&
          (r as { rebuilding?: boolean }).rebuilding !== true,
      )
    )
      break;
  }
}

/** The stage feed's full passes to their end (a tree without the feed has none). */
async function feedPasses(): Promise<void> {
  const run = (pluginHost as unknown as Record<string, unknown>).runContentFeedPasses as
    | ((o: { deadline: number }) => Promise<{ failed: Record<string, string> }>)
    | undefined;
  if (!run) return;
  const slice = await run({ deadline: Date.now() + 600_000 });
  const failed = Object.entries(slice.failed);
  if (failed.length > 0) throw new Error(`a full pass failed: ${JSON.stringify(failed)}`);
}

async function start(): Promise<void> {
  const r = await bootstrap({
    infra: { adapter, registry, stagingAdapter, lockPluginRow, aiProvider: scriptedTranslator },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: countedPlugin }],
  } as Parameters<typeof bootstrap>[0]);
  expect(r.failed).toEqual([]);
}

async function stage(): Promise<string> {
  const r = await ok<{ runId: string }>("deploy.trigger", {
    targetName: "staging",
    repoRoot: root,
  });
  const [run] = await sqlSystem(
    async (tx) =>
      (await tx`SELECT status, error_message FROM deploy_runs WHERE id = ${r.runId}::uuid`) as {
        status: string;
        error_message: string | null;
      }[],
  );
  if (run?.status !== "succeeded")
    throw new Error(`the Stage ${run?.status}: ${run?.error_message}`);
  return r.runId;
}

/** The staged pages of `runId`, read from its build as the audit reads them. */
async function stagedPages(runId: string): Promise<{ pages: StagedPage[]; dir: string }> {
  const [target] = await sqlSystem(
    async (tx) =>
      (await tx`SELECT out_dir FROM deploy_targets WHERE name = 'staging'`) as {
        out_dir: string;
      }[],
  );
  const dir = join(root, target?.out_dir ?? "", "builds", runId);
  const rows = await sqlSystem(
    async (tx) =>
      (await tx.unsafe(
        `SELECT id::text AS id, current_path AS path FROM pages
         WHERE slug LIKE '${PFX}-%' AND status = 'published' AND deleted_at IS NULL`,
      )) as { id: string; path: string }[],
  );
  const pages: StagedPage[] = [];
  for (const p of rows)
    pages.push({
      pageId: p.id,
      path: p.path,
      url: `http://s.test${p.path}`,
      html: await readFile(join(dir, pageOutputPath(p.path)), "utf8"),
    });
  return { pages, dir };
}

/**
 * The Stage audit's check of the plugin over `runId`'s build, its reports
 * answered by the admin's own handlers: the older page calls on a tree
 * where the plugin declares `auditFindingsOperation`, its stored findings
 * and its whole-site call where it is on the content feed.
 */
async function auditCheck(runId: string): Promise<Finding[]> {
  const auditRunId = await sqlSystem(async (tx) => {
    await tx`DELETE FROM quality_audit_runs WHERE deploy_run_id = ${runId}::uuid`;
    const [a] =
      (await tx`INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, started_at)
        VALUES (${runId}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'running',
                '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())
        RETURNING id::text AS id`) as { id: string }[];
    return a?.id as string;
  });
  const { pages, dir } = await stagedPages(runId);
  const actions = qualityAuditJobKind.actions as Record<
    string,
    { handle: (...a: unknown[]) => Promise<{ value: unknown }> } | undefined
  >;
  const send = async (action: string, input: unknown) => {
    const handler = actions[action];
    if (!handler) throw new Error(`the audit's kind answers no ${action} report`);
    const answer = await handler.handle(
      { adapter, registry },
      auditRunId,
      JSON.parse(JSON.stringify(input)),
      { helperId: null, attempt: 1 },
    );
    return answer.value;
  };
  const call = (slug: string) => async (args: unknown, label: string) => {
    const r = (await send("plugin-findings", { slug, label, args })) as {
      findings: { rule: string }[];
    };
    if (process.env.CAELO_DEBUG_AUDIT) {
      const by: Record<string, number> = {};
      for (const f of r.findings) by[f.rule] = (by[f.rule] ?? 0) + 1;
      console.log("[debug] plugin-findings", label, r.findings.length, JSON.stringify(by));
    }
    return r;
  };
  const definition = intlPlugin as unknown as Record<string, unknown>;
  const checks = pluginChecks as unknown as Record<string, (...a: unknown[]) => unknown>;
  const onFeed = definition.siteAuditOperation !== undefined;
  const source = {
    contributors: () => (onFeed ? [] : ["international-site"]),
    findings: (slug: string, list: unknown, facts: unknown) =>
      (checks.collectPluginFindings as (...a: unknown[]) => unknown)(
        call(slug),
        slug,
        list,
        facts,
        {
          concurrency: 1,
        },
      ),
    siteUrls: async () => [BASE],
  };
  const feed = onFeed
    ? {
        contributors: [{ slug: "international-site", feed: true, siteAudit: true }],
        storedFindings: async (slug: string) => {
          const r = (await send("feed-findings", { slug })) as {
            total?: number;
            findings?: unknown[];
          };
          if (process.env.CAELO_DEBUG_AUDIT)
            console.log("[debug] feed-findings", r.total, r.findings?.length);
          return r;
        },
        call,
        pageUrlStyle: "directory",
      }
    : null;
  const registryOfChecks = (checks.withPluginAuditChecks as (...a: unknown[]) => CheckRegistry)(
    new CheckRegistry(),
    source,
    feed,
  );
  const out = await runFindingChecks(registryOfChecks.findingChecks(), pages, {
    baseUrl: "http://s.test",
    probe: async () => ({ found: true, status: 200 }),
    text: async (path: string) =>
      path === "/sitemap.xml"
        ? await readFile(join(dir, "sitemap.xml"), "utf8").catch(() => null)
        : null,
  } as Parameters<typeof runFindingChecks>[2]);
  expect(out.errors).toEqual([]);
  await sqlSystem(
    (tx) => tx`UPDATE quality_audit_runs SET status = 'passed', finished_at = now()
               WHERE id = ${auditRunId}::uuid`,
  );
  return out.findings;
}

beforeAll(async () => {
  resetPluginHost();
  resetPluginHostSync();
  await wipeBilingualSite(ADMIN_URL as string, PFX);
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, BASE));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "en"));
  root = await mkdtemp(join(tmpdir(), "caelo-tim-"));
  for (const [k, v] of Object.entries({
    CAELO_SKIP_STAGING_SERVE_CHECK: "1",
    CAELO_OUTPUT_ROOT: root,
    CAELO_COLLECTIONS_STAGING_STORE: `file://${root}/collections-staging`,
    CAELO_COLLECTIONS_LIVE_STORE: `file://${root}/collections-live`,
  })) {
    envBefore[k] = process.env[k];
    process.env[k] = v;
  }
  resetCollectionStores();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  // Counted where an operation runs: by the plugin (inside one of its
  // operations), or for it by the host (as the plugin's actor, or a read
  // of the content feed).
  const runOperation = adapter.runOperation.bind(adapter);
  adapter.runOperation = ((o, ctx, input) => {
    const asker = pluginOp.getStore();
    const c = ctx as ExecutionContext & { pluginId?: string };
    const forPlugin =
      (c.actorKind === "plugin" && c.pluginId === pluginId) ||
      o.name.startsWith("content_feed.") ||
      String(c.requestId ?? "").startsWith("content-feed");
    if (current && (asker !== undefined || forPlugin)) {
      const who = asker ?? "(the host, for the plugin)";
      current.byOp[o.name] = (current.byOp[o.name] ?? 0) + 1;
      const mine = current.byAsker[who] ?? {};
      current.byAsker[who] = mine;
      mine[o.name] = (mine[o.name] ?? 0) + 1;
    }
    return runOperation(o, ctx, input);
  }) as typeof adapter.runOperation;
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  await start();
  pluginId = (
    await sqlSystem(
      async (tx) =>
        (await tx`SELECT id::text AS id FROM plugins WHERE slug = 'international-site'`) as {
          id: string;
        }[],
    )
  )[0]?.id as string;
  site = await seedBilingualSite(
    { adminUrl: ADMIN_URL as string, adapter, registry },
    PFX,
    GROUPS,
    LONERS,
  );
  await syncPluginHost(true);
  await drain();
}, 900_000);

afterAll(async () => {
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetCollectionStores();
  resetPluginHost();
  resetPluginHostSync();
  await wipeBilingualSite(ADMIN_URL as string, PFX);
  for (const r of restore) await r();
  await rm(root, { recursive: true, force: true });
  await adapter.close();
  await stagingAdapter.close();
});

describe("international-site's operations at searchVIU's shape (#1843)", () => {
  it("measures activation, a change batch, a preview, a Stage and the audit", async () => {
    // Activation on a site that already has its pages: the plugin's
    // consumers start from nothing, as after an update that stopped it.
    resetPluginHost();
    resetPluginHostSync();
    await sqlSystem(async (tx) => {
      await tx`DELETE FROM change_consumers WHERE plugin_id = ${pluginId}::uuid`;
      for (const table of ["plugin_feed_states", "plugin_draft_feed_states"]) {
        const [t] = (await tx.unsafe(`SELECT to_regclass('${table}') IS NOT NULL AS ok`)) as {
          ok: boolean;
        }[];
        if (t?.ok) await tx.unsafe(`DELETE FROM ${table} WHERE plugin_id = '${pluginId}'`);
      }
    });
    const activation = await measure(async () => {
      await start();
      await syncPluginHost(true);
      await drain();
    });
    report("activation and catch-up", activation);

    let runId = "";
    const firstStage = await measure(async () => {
      runId = await stage();
      await feedPasses();
      await drain();
    });
    report("the first Stage and the feed's catch-up", firstStage);

    const pair = site.pairs[20] as (typeof site.pairs)[number];
    const batch = await measure(async () => {
      // A source page's own copy, the shared call to action of a fifth of
      // the English pages, a menu entry and the header's tagline.
      await ok("content_instances.set_values", {
        id: pair.enBody,
        values: { body: "<p>Paragraph one, rewritten: our platform is now faster.</p>" },
      });
      await ok("content_instances.set_values", {
        id: site.cta.en,
        values: { title: "Talk to our team this week" },
      });
      await ok("modules.update", {
        moduleId: site.modules.header,
        fields: [
          { name: "tagline", kind: "text", label: "Tagline", default: "Answers for all teams" },
          {
            name: "menu",
            kind: "list",
            listType: `${PFX}-nav`,
            bind: "shared",
            list: `caelo:list/${site.menuListId}`,
            label: "Menu",
          },
        ],
      });
      await drain();
    });
    report("one change batch", batch);
    // What the batch did to the translations: the page whose copy changed,
    // and every page that shows the shared call to action (#1862).
    const flagged = await sqlSystem(async (tx) => {
      await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${pluginId}', true)`);
      return (await tx.unsafe(
        `SELECT count(*) FILTER (WHERE translation_status = 'needs_update')::int AS stale,
                  count(*) FILTER (WHERE translation_status <> 'source')::int AS versions
           FROM plugin_international_site.page_variants`,
      )) as { stale: number; versions: number }[];
    });
    console.log(
      `[intl measurement]   one change batch | flagged ${flagged[0]?.stale} of ${flagged[0]?.versions} language versions as out of date`,
    );

    const preview = await measure(async () => {
      await ok("pages.render_preview", { pageId: pair.de });
    });
    report("one editor preview", preview);

    const staged = await measure(async () => {
      runId = await stage();
      await feedPasses();
      await drain();
    });
    report("one Stage", staged);

    let findings: Finding[] = [];
    const audit = await measure(async () => {
      findings = await auditCheck(runId);
    });
    report("one Stage audit's plugin check", audit);
    const byRule: Record<string, number> = {};
    for (const f of findings) byRule[f.ruleId] = (byRule[f.ruleId] ?? 0) + 1;
    console.log(`[intl measurement] findings ${findings.length} | ${JSON.stringify(byRule)}`);
    expect(findings.length).toBeGreaterThan(0);
  }, 900_000);
});
