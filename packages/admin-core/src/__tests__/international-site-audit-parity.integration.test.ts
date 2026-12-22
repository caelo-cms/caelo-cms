// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4) — international-site's Stage-audit findings are the same
 * on the content feed as they were before it.
 *
 * Before, core called the plugin once with every staged page and once per
 * batch of a hundred pages with their facts (`auditFindingsOperation`).
 * Now its page checks are content-feed findings, stored per page while the
 * pages are delivered, and one whole-site call per audit answers the rest.
 * The audit's report must not change by that: an Owner's acceptance of a
 * finding is keyed by its rule, page and message.
 *
 * The site (fixtures/bilingual-site.ts, with a few pages bent on purpose:
 * a noindex version, a canonical into another language, a version whose
 * source is a draft, a fixed language link in copy, a stale translation)
 * is staged once, and the plugin's check runs over that build as the
 * audit's job runs it. Its findings are compared with
 * `international-site-audit-parity.golden.json`: the findings of the check
 * as it was before the feed, taken on this same site with ids replaced by
 * names. It was written by this test at commit 74295f25c, where the plugin
 * still carried the older `audit_findings` operation and the test ran the
 * check through it (one call per fact batch, removed in wave 5); the feed
 * path gave the same list there, finding for finding.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  drainChangeConsumers,
  resetCollectionStores,
  resetPluginHost,
  resetPluginHostSync,
  runContentFeedPasses,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import type { ContentFeedArgs } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { pageOutputPath } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setDeployBridge } from "../ops/deploy.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { qualityAuditJobKind } from "../quality/audit-job-kind.js";
import type { Finding, StagedPage } from "../quality/checks/check.js";
import {
  type FeedFindingsAnswer,
  type PluginAuditAnswer,
  withPluginAuditChecks,
} from "../quality/checks/plugin-findings.js";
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

/** #1998 — an ordinary drain round runs one chunk of a pass; here a drain runs a whole pass, as the tick would. */
const WHOLE_PASS = { passSliceMs: 60_000 } as const;

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "human", requestId: "tip" };
const PFX = "tip";
const BASE = "https://example.com";
const GOLDEN = join(import.meta.dir, "international-site-audit-parity.golden.json");

/** The pages each content-feed call gave the plugin. */
const given: string[][] = [];
/** international-site with the pages of its feed calls kept. */
const watched = {
  ...intlPlugin,
  operations: {
    ...intlPlugin.operations,
    content_feed: async (ctx: unknown, args: unknown) => {
      const pages = (args as ContentFeedArgs).pages.map((p) => p.pageId);
      if (pages.length > 0) given.push(pages);
      return (intlPlugin.operations.content_feed as (c: unknown, a: unknown) => unknown)(ctx, args);
    },
  },
} as typeof intlPlugin;

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let site: BilingualSite;
let root = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};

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

async function drain(): Promise<void> {
  const reports = await drainChangeConsumers({ adapter, registry }, undefined, WHOLE_PASS);
  for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
}

async function start(): Promise<void> {
  const r = await bootstrap({
    infra: { adapter, registry, stagingAdapter, lockPluginRow, aiProvider: scriptedTranslator },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: watched }],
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

/** The plugin's check of `runId`'s build, through the admin's handlers of the audit's reports. */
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
  // The audit's hold waits until the draft feed took in every change
  // journaled before the audit was queued (#1843 review, X4): so does this.
  await drain();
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
  const send = async <T>(action: "plugin-findings" | "feed-findings", input: unknown) => {
    const handler = qualityAuditJobKind.actions[action];
    if (!handler) throw new Error(`the audit's kind answers no ${action} report`);
    const answer = await handler.handle(
      { adapter, registry },
      auditRunId,
      JSON.parse(JSON.stringify(input)),
      { helperId: null, attempt: 1 },
    );
    return answer.value as T;
  };
  const checks = withPluginAuditChecks(new CheckRegistry(), {
    contributors: [{ slug: "international-site", feed: true, siteAudit: true }],
    storedFindings: (slug) => send<FeedFindingsAnswer>("feed-findings", { slug }),
    call: (slug) => (args, label) =>
      send<PluginAuditAnswer>("plugin-findings", { slug, label, args }),
    pageUrlStyle: "directory",
  });
  const out = await runFindingChecks(checks.findingChecks(), pages, {
    baseUrl: "http://s.test",
    probe: async () => ({ found: true, status: 200 }),
    text: async (path: string) =>
      path === "/sitemap.xml"
        ? await readFile(join(dir, "sitemap.xml"), "utf8").catch(() => null)
        : null,
  });
  expect(out.errors).toEqual([]);
  await sqlSystem(
    (tx) => tx`UPDATE quality_audit_runs SET status = 'passed', finished_at = now()
               WHERE id = ${auditRunId}::uuid`,
  );
  return out.findings;
}

/**
 * Findings with every id replaced by a name (a page by its slug, a module
 * by its slug, a language group by its source page), sorted: equal across
 * runs of this fixture, whatever ids a run minted.
 */
async function named(findings: readonly Finding[]): Promise<string[]> {
  const names = new Map<string, string>();
  await sqlSystem(async (tx) => {
    for (const r of (await tx.unsafe(
      `SELECT id::text AS id, slug FROM pages WHERE slug LIKE '${PFX}-%'
       UNION ALL SELECT id::text, slug FROM modules WHERE slug LIKE '${PFX}-%'`,
    )) as { id: string; slug: string }[])
      names.set(r.id, `<${r.slug}>`);
    const [plugin] = (await tx`SELECT id::text AS id FROM plugins
                               WHERE slug = 'international-site'`) as { id: string }[];
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${plugin?.id}', true)`);
    for (const r of (await tx.unsafe(
      `SELECT v.group_id::text AS id, p.slug FROM plugin_international_site.page_variants v
       JOIN pages p ON p.id = v.page_id WHERE v.translation_status = 'source'`,
    )) as { id: string; slug: string }[])
      names.set(r.id, `<group of ${r.slug}>`);
  });
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  const rename = (text: string) =>
    text.replace(uuid, (id) => {
      const name = names.get(id);
      if (!name) throw new Error(`a finding names ${id}, which the fixture cannot name: ${text}`);
      return name;
    });
  return findings
    .map((f) =>
      rename(
        JSON.stringify({
          ruleId: f.ruleId,
          severity: f.severity,
          pageId: f.pageId ?? null,
          message: f.message,
          fix: f.fix ?? null,
        }),
      ),
    )
    .sort();
}

/** Bends a few pages, so more rules than a clean site's have something to find. */
async function bend(): Promise<void> {
  const pair = (n: number) => site.pairs[n] as (typeof site.pairs)[number];
  // A German version kept out of the index: it takes no part in hreflang.
  await ok("pages_seo.set", { pageId: pair(3).de, noindex: true });
  // A German version whose canonical names its English source.
  await ok("pages_seo.set", { pageId: pair(4).de, canonicalUrl: `${BASE}${pair(4).enPath}` });
  // A German version whose source is a draft: it stands alone.
  await ok("pages.set_status", { pageId: pair(7).en, status: "draft" });
  // An English page whose German version is a draft.
  await ok("pages.set_status", { pageId: pair(8).de, status: "draft" });
  await sqlSystem(async (tx) => {
    // Fixed links in copy, written past the write check (as imported
    // content carries them): to the German page whose source is a draft,
    // once as a plain link and once named like a language switch.
    await tx.unsafe(
      `UPDATE content_instances SET "values" = jsonb_set("values", '{body}',
         to_jsonb(("values"->>'body') || '<p><a href="${pair(7).dePath}">More on this</a> and <a href="${pair(7).dePath}">Deutsch</a></p>'))
       WHERE id = '${pair(5).enBody}'`,
    );
  });
  // A source page changed after its translation: the German version is stale.
  await ok("content_instances.set_values", {
    id: pair(9).enBody,
    values: { body: "<p>Paragraph one, rewritten after the translation was made.</p>" },
  });
  await drain();
}

beforeAll(async () => {
  resetPluginHost();
  resetPluginHostSync();
  await wipeBilingualSite(ADMIN_URL as string, PFX);
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, BASE));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "en"));
  root = await mkdtemp(join(tmpdir(), "caelo-tip-"));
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
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  await start();
  site = await seedBilingualSite({ adminUrl: ADMIN_URL as string, adapter, registry }, PFX, 30, 4);
  await syncPluginHost(true);
  await drain();
  await bend();
}, 600_000);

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

describe("international-site's audit findings on the content feed (#1843)", () => {
  it("are the findings of the check before the feed, rule for rule and page for page", async () => {
    const runId = await stage();
    const slice = await runContentFeedPasses({ deadline: Date.now() + 300_000 });
    expect(slice.failed).toEqual({});
    const found = await named(await auditCheck(runId));
    const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as string[];
    expect(found).toEqual(golden);
    // The site is bent so that these rules, of every kind, have a finding.
    const rules = new Set(found.map((f) => (JSON.parse(f) as { ruleId: string }).ruleId));
    for (const rule of [
      "translation-stale",
      "coverage",
      "glossary-violation",
      "content-wrong-language",
      "chrome-untranslated",
      "hardcoded-language-link",
    ])
      expect(rules).toContain(`plugin.international-site/${rule}`);
  }, 600_000);

  it("a linked page changes its language after the linking page was built: the Stage asks for every page again, and the audit names the link", async () => {
    // Three pages in one language: A links B by its address, in copy (a
    // plain link and one named like a language switch).
    const [a, b, c] = site.loners as [
      (typeof site.loners)[number],
      (typeof site.loners)[number],
      (typeof site.loners)[number],
    ];
    await sqlSystem(async (tx) => {
      await tx.unsafe(
        `UPDATE content_instances SET "values" = jsonb_set("values", '{body}',
           to_jsonb(("values"->>'body') || '<p><a href="${b.path}">More notes</a> and <a href="${b.path}">Deutsch</a></p>'))
         WHERE id = (SELECT pm.content_instance_id FROM page_modules pm
                     WHERE pm.page_id = '${a.id}' AND pm.module_id = '${site.modules.body}')`,
      );
    });
    const before = await named(await auditCheck(await stage()));
    // Both links lead to a page of A's own language: nothing about them.
    expect(before.some((f) => f.includes(b.path))).toBe(false);

    // B becomes the German version of C. A published page keeps its
    // address until the Owner approves the move, so A's links still reach
    // it, and A, whose HTML did not change, is not built again.
    const linked = await runPluginOperation({
      invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
      pluginSlug: "international-site",
      operationName: "link_page_variants",
      args: { groupPageId: c.id, pageId: b.id, localeCode: "de" },
    });
    expect(linked.ok && (linked.value as { pathMoved: boolean }).pathMoved).toBe(false);
    await drain();
    given.length = 0;
    const runId = await stage();
    const delivered = new Set(given.flat());
    expect(delivered.has(b.id)).toBe(true);
    expect(delivered.has(a.id)).toBe(false);

    // B came with another language than it was judged in: the Stage asked
    // for every page again, and the audit waits for that pass.
    given.length = 0;
    const slice = await runContentFeedPasses({ deadline: Date.now() + 300_000 });
    expect(slice.finished).toContain("international-site");
    expect(new Set(given.flat()).has(a.id)).toBe(true);
    const after = await named(await auditCheck(runId));
    const aboutA = after.filter((f) => f.includes(b.path) && !before.includes(f));
    expect(aboutA.some((f) => f.includes("cross-locale-content-link"))).toBe(true);
    expect(aboutA.some((f) => f.includes("hardcoded-language-link"))).toBe(true);
  }, 600_000);
});
