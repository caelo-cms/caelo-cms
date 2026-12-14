// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 (review of #1843) — a translation that keeps another plugin's text
 * as it is, through the real Stage and the real audit path.
 *
 * A consent category called "Marketing" reads the same in German and
 * English: its English translation is "Marketing". The untranslated-text
 * rule must leave it alone on the English page, which needs to know which
 * plugin texts a translation keeps as they are. In the first version of
 * the feed, international-site's whole-site audit call derived those texts
 * and stored them for its feed handler. Core runs that call as a render,
 * which writes nothing: the store was refused, the plugin's check failed on
 * every attempt, and Publish live stayed refused on every bilingual site
 * with consent-manager. The store never happened, so the feed handler never
 * saw the kept texts either.
 *
 * Now the feed handler judges the kept texts on each of its calls (from the
 * run input `pluginTexts` and its own translation rows) and the whole-site
 * call stays read-only. Here: a Stage, the feed's pass, then the plugin's
 * check through the audit's own report handlers (the whole-site call
 * through the call ledger, as a render, exactly as production calls it),
 * the result recorded as the audit's job records it, and the Publish-live
 * gate asked.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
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
import { adoptTemplateIntoHomePageType } from "./_template-page-type.js";
import { scriptedTranslator } from "./fixtures/bilingual-site.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

/** #1998 — an ordinary drain round runs one chunk of a pass; here a drain runs a whole pass, as the tick would. */
const WHOLE_PASS = { passSliceMs: 60_000 } as const;

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "human", requestId: "tkt" };
const PFX = "tkt";
const BASE = "https://example.com";
const label = (key: string) => `source/consent_categories/item/${key}/label`;
const text = (key: string) => `source/consent_categories/item/${key}/description`;

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let root = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};
const ids = { de: "", en: "" };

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

/** The test's own rows and the two plugins (templates outlive the per-file reset). */
async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    await tx.unsafe("DELETE FROM quality_audit_runs");
    await tx.unsafe("DELETE FROM deploy_runs");
    await tx.unsafe(
      "UPDATE site_defaults SET home_page_id = NULL, pending_home_page_id = NULL WHERE id = 1",
    );
    const pages = `SELECT id FROM pages WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}-%')`;
    await tx.unsafe(`DELETE FROM redirects WHERE from_path LIKE '%${PFX}-%'`);
    await tx.unsafe(`DELETE FROM pages_seo WHERE page_id IN (${pages})`);
    await tx.unsafe(`DELETE FROM page_modules WHERE page_id IN (${pages})`);
    await tx.unsafe(`DELETE FROM pages WHERE id IN (${pages})`);
    const modules = `SELECT id FROM modules WHERE slug LIKE '${PFX}-%'`;
    await tx.unsafe(`DELETE FROM content_instances WHERE module_id IN (${modules})`);
    for (const slug of ["international-site", "consent-manager"]) {
      await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${slug.replace("-", "_")}" CASCADE`);
      const plugin = `SELECT id FROM plugins WHERE slug = '${slug}'`;
      const actors = `SELECT id FROM actors WHERE plugin_id IN (${plugin})`;
      await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`);
      await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${actors})`);
      await tx.unsafe(`DELETE FROM pending_redirects WHERE actor_id IN (${actors})`);
      await tx.unsafe(`DELETE FROM redirects WHERE created_by IN (${actors})`);
      await tx.unsafe(`DELETE FROM actors WHERE plugin_id IN (${plugin})`);
      await tx.unsafe(`DELETE FROM plugins WHERE slug = '${slug}'`);
    }
    await tx.unsafe(`DELETE FROM modules WHERE id IN (${modules})`);
    await tx.unsafe(
      `DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM templates WHERE slug LIKE '${PFX}-%'`);
  });
  const pub = new SQL(PUBLIC_URL as string);
  try {
    await pub.unsafe('DROP SCHEMA IF EXISTS "plugin_consent_manager" CASCADE');
    await pub.unsafe('DROP SCHEMA IF EXISTS "plugin_international_site" CASCADE');
  } finally {
    await pub.end();
  }
}

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function plugin<T>(slug: string, operationName: string, args: unknown = {}): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: slug,
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.kind}: ${r.error.message}`);
  return r.value as T;
}

async function drain(): Promise<void> {
  const reports = await drainChangeConsumers({ adapter, registry }, undefined, WHOLE_PASS);
  for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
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

/**
 * international-site's check of `runId`'s build through the audit's own
 * report handlers (the stored feed findings, and the whole-site call
 * through the call ledger, which runs it as a render on main), its result
 * recorded as the audit's job records it.
 */
async function audit(
  runId: string,
): Promise<{ findings: Finding[]; errors: unknown[]; html: Map<string, string> }> {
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
  // journaled before the audit was queued (#1845 review, X4): so does this.
  await drain();
  const [target] = await sqlSystem(
    async (tx) =>
      (await tx`SELECT out_dir FROM deploy_targets WHERE name = 'staging'`) as {
        out_dir: string;
      }[],
  );
  const dir = join(root, target?.out_dir ?? "", "builds", runId);
  const pages: StagedPage[] = [];
  for (const [pageId, path] of await pagePaths())
    pages.push({
      pageId,
      path,
      url: `http://s.test${path}`,
      html: await readFile(join(dir, pageOutputPath(path)), "utf8"),
    });
  const send = async <T>(
    action: "plugin-findings" | "feed-findings" | "result",
    input: unknown,
  ): Promise<T> => {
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
  const entries = checks.findingChecks();
  const out = await runFindingChecks(entries, pages, {
    baseUrl: "http://s.test",
    probe: async () => ({ found: true, status: 200 }),
    text: async () => null,
  });
  // Shaped as the job shapes it (checks/run-staged.ts).
  const outcome = {
    ran: entries.map((c) => ({ id: c.id, title: c.title, scope: c.scope, source: c.source })),
    pages: pages.map((p) => ({ pageId: p.pageId, url: p.url })),
    findings: out.findings,
    errors: out.errors.map((e) => ({
      checkId: e.checkId,
      ...(e.pageId ? { pageId: e.pageId } : {}),
      code: "check-failed",
      message: e.message,
    })),
  };
  await send("result", {
    baseUrl: "http://s.test",
    outcome: { kind: "completed", pages: [], pageErrors: [], checks: outcome },
  });
  return {
    findings: out.findings,
    errors: out.errors,
    html: new Map(pages.map((p) => [p.pageId, p.html])),
  };
}

async function pagePaths(): Promise<[string, string][]> {
  const rows = await sqlSystem(
    async (tx) =>
      (await tx.unsafe(
        `SELECT id::text AS id, current_path AS path FROM pages
         WHERE id IN ('${ids.de}', '${ids.en}') AND status = 'published' AND deleted_at IS NULL`,
      )) as { id: string; path: string }[],
  );
  return rows.map((r) => [r.id, r.path]);
}

beforeAll(async () => {
  await wipe();
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, BASE));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "de"));
  root = await mkdtemp(join(tmpdir(), "caelo-tkt-"));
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
  const report = await bootstrap({
    infra: { adapter, registry, stagingAdapter, lockPluginRow, aiProvider: scriptedTranslator },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }, { definition: consentPlugin }],
  } as Parameters<typeof bootstrap>[0]);
  expect(report.failed).toEqual([]);
  await plugin("international-site", "set_locales", {
    locales: [
      { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: true },
      { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: false },
    ],
  });
  await plugin("consent-manager", "describe_categories", {
    categories: [
      { key: "necessary", displayName: "Notwendig", description: "Hält die Seite am Laufen." },
      { key: "marketing", displayName: "Marketing", description: "Zeigt passende Werbung." },
    ],
  });
  await sqlSystem(async (tx) => {
    const tpl = (await tx`
      INSERT INTO templates (slug, display_name, html, layout_id)
      VALUES (${`${PFX}-tpl`}, 'T', '<body><caelo-slot name="content">_</caelo-slot></body>',
              (SELECT id FROM layouts WHERE slug = 'site-default'))
      RETURNING id::text AS id`) as unknown as { id: string }[];
    const templateId = tpl[0]?.id ?? "";
    await adoptTemplateIntoHomePageType(tx, templateId);
    await tx`INSERT INTO template_blocks (template_id, name, display_name, position)
             VALUES (${templateId}::uuid, 'content', 'Content', 0)`;
    const page = (await tx`
      INSERT INTO pages (slug, short_title, title, template_id, status, page_type_confirmed)
      VALUES (${`${PFX}-start`}, 'Start', 'Start', ${templateId}::uuid, 'published', true)
      RETURNING id::text AS id`) as unknown as { id: string }[];
    ids.de = page[0]?.id ?? "";
    const mod = (await tx`
      INSERT INTO modules (slug, display_name, type, html, fields)
      VALUES (${`${PFX}-banner`}, 'Banner', ${`${PFX}-banner`},
              '<div data-consent-banner>{{#consent_categories}}<h3>{{label}}</h3><p>{{description}}</p><input type="checkbox" data-consent-category="{{key}}">{{/consent_categories}}</div>',
              '[]'::jsonb)
      RETURNING id::text AS id`) as unknown as { id: string }[];
    const ci = (await tx`
      INSERT INTO content_instances (module_id, "values") VALUES (${mod[0]?.id}::uuid, '{}'::jsonb)
      RETURNING id::text AS id`) as unknown as { id: string }[];
    await tx`INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
             VALUES (${ids.de}::uuid, 'content', 0, ${mod[0]?.id}::uuid, ${ci[0]?.id}::uuid, 'unsynced')`;
    // A tag of the marketing category is on the site, so the banner offers
    // it (consent-manager shows only real choices). Written past the
    // approval card `add_tracking_tag` asks for: the card is not the test.
    const [consent] = (await tx`SELECT id::text AS id FROM plugins
                                WHERE slug = 'consent-manager'`) as { id: string }[];
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${consent?.id}', true)`);
    await tx.unsafe(
      `INSERT INTO plugin_consent_manager.tags
         (name, vendor, category_key, script_src, position, justification, enabled, config, cookies)
       VALUES ('Ads', 'Example Ads', 'marketing', 'https://ads.example.com/tag.js', 'body_end',
               'Measures the ads.', true, '{}'::jsonb, '[]'::jsonb)`,
    );
  });
  await ok("pages.set_home_page", { pageId: ids.de });
  await ok("pages.refresh_current_path", { pageId: ids.de, redirectFromOld: "skip" });
  const en = await plugin<{ pageId: string }>("international-site", "create_variant", {
    sourcePageId: ids.de,
    localeCode: "en",
  });
  ids.en = en.pageId;
  await ok("pages.set_status", { pageId: ids.en, status: "published" });
  await ok("pages.refresh_current_path", { pageId: ids.en, redirectFromOld: "skip" });
  await ok("pages.update", { pageId: ids.de, title: "Willkommen", shortTitle: "Willkommen" });
  await ok("pages.update", { pageId: ids.en, title: "Welcome", shortTitle: "Welcome" });
  // The translator keeps "Marketing" as it is; everything else is English.
  await plugin("international-site", "apply_translations", {
    items: [
      {
        kind: "addresses",
        localeCode: "en",
        translations: [
          { address: label("necessary"), value: "Necessary" },
          { address: text("necessary"), value: "Keeps the site running." },
          { address: label("marketing"), value: "Marketing" },
          { address: text("marketing"), value: "Shows ads that suit you." },
        ],
      },
    ],
  });
  await ok("pages_seo.set", {
    pageId: ids.de,
    metaDescription:
      "Die Startseite zeigt, welche Cookies die Seite setzt und wofür, und lässt Besucher jede Kategorie einzeln wählen, bevor etwas geladen wird, was sie nicht wollen.",
  });
  await ok("pages_seo.set", {
    pageId: ids.en,
    metaDescription:
      "The start page shows which cookies the site sets and what for, and lets visitors choose each category on its own before anything loads that they did not agree to.",
  });
  await syncPluginHost(true);
  await drain();
}, 600_000);

afterAll(async () => {
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetCollectionStores();
  await wipe();
  for (const r of restore) await r();
  await rm(root, { recursive: true, force: true });
  await adapter.close();
  await stagingAdapter.close();
});

describe("a plugin text a translation keeps as it is (#1845)", () => {
  it("passes the audit through the real whole-site call, and Publish live is not refused", async () => {
    const runId = await stage();
    const slice = await runContentFeedPasses({ deadline: Date.now() + 300_000 });
    expect(slice.failed).toEqual({});
    const { findings, errors, html } = await audit(runId);
    // The English page shows the category as the translation keeps it,
    // beside the texts it translates.
    expect(html.get(ids.en)).toContain("<h3>Marketing</h3>");
    expect(html.get(ids.en)).toContain("Keeps the site running.");
    expect(html.get(ids.de)).toContain("<h3>Marketing</h3>");
    // The whole-site call ran as a render and wrote nothing: no error.
    expect(errors).toEqual([]);
    // "Marketing" on the English page is kept on purpose, not untranslated.
    expect(findings.filter((f) => f.message.includes("Marketing"))).toEqual([]);
    const gate = await ok<{ gate: { open: boolean; state: string; message: string } | null }>(
      "quality_audits.gate_status",
      { fromTarget: "staging" },
    );
    expect(gate.gate).toMatchObject({ open: true });
  }, 600_000);
});
