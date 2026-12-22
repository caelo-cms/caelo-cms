// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a page that lost a plugin's output in the update to
 * manifest format 2 never goes live unnoticed.
 *
 * Before format 2, comments filled `<div data-caelo-plugin="comments">`
 * at build time. Nothing fills it now, so an upgraded site's pages show no
 * comments, silently. Here, through the real Stage and the audit's own
 * report handlers, with the shipped comments plugin: its whole-site audit
 * call (run as a render on main, through the call ledger, exactly as
 * production runs it) reads the modules and where they show, through the
 * two core reads its manifest names and nothing else, and files the placed
 * module as `plugin.comments/comment-section-outdated`, an error. The
 * Publish-live gate then refuses and Publish live itself is refused. A copy
 * of the `comment-section` template in its place, the old module removed,
 * and the next Stage's audit is clean and the gate open.
 *
 * The test page is the site root (slug `home`): the build refuses a site
 * without one.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import commentsPlugin from "@caelo-cms/plugin-comments";
import {
  bootstrap,
  feedAuditContributors,
  loadedPlugins,
  resetPluginHost,
  resetPluginHostSync,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { pageOutputPath } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { setDeployBridge } from "../ops/deploy.js";
import { releaseProjectionForTests, stagingPublicAdapter } from "../public-projection.js";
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
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

setDefaultTimeout(180_000);

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_ADMIN_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_ADMIN_URL || !STAGING_ADMIN_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const HUMAN: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "human",
  requestId: "t1893-outdated",
};
const SCHEMA = "plugin_comments";
const PFX = "t1893o";
const TPL_SLUG = `${PFX}-tpl`;
const OLD_SLUG = `${PFX}-old-comments`;
// The build refuses a site without a page at the root.
const PAGE_SLUG = "home";
const RULE = "plugin.comments/comment-section-outdated";

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot = "";
let pageId = "";
let oldModuleId = "";
const restore: (() => Promise<void>)[] = [];
const envBefore: Record<string, string | undefined> = {};

async function system<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(url);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}
const admin = <T>(fn: (tx: SQL) => Promise<T>) => system(ADMIN_URL as string, fn);

async function ok<T>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, HUMAN, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  for (const url of [PUBLIC_ADMIN_URL, STAGING_ADMIN_URL] as string[]) {
    await system(url, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
  }
  await admin(async (tx) => {
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM deploy_runs`;
    const pages = tx`SELECT id FROM pages WHERE slug = ${PAGE_SLUG}`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (${pages})`;
    await tx`DELETE FROM page_modules WHERE page_id IN (${pages})`;
    await tx`DELETE FROM pages WHERE slug = ${PAGE_SLUG}`;
    const modules = tx`SELECT id FROM modules WHERE slug = ${OLD_SLUG} OR slug LIKE 'comments-comment-section%'`;
    await tx`DELETE FROM content_instances WHERE module_id IN (${modules})`;
    await tx`DELETE FROM modules WHERE slug = ${OLD_SLUG} OR slug LIKE 'comments-comment-section%'`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
    await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
    const plugin = tx`SELECT id FROM plugins WHERE slug = 'comments'`;
    await tx`DELETE FROM plugin_runtime WHERE plugin_slug = 'comments'`;
    await tx`DELETE FROM plugin_errors WHERE plugin_slug = 'comments'`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (${plugin}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (${plugin})`;
    await tx`DELETE FROM plugin_schema_migrations WHERE plugin_id IN (${plugin})`;
    await tx`DELETE FROM plugins WHERE slug = 'comments'`;
  });
}

async function stage(): Promise<string> {
  const r = await ok<{ runId: string }>("deploy.trigger", {
    targetName: "staging",
    repoRoot: testRoot,
  });
  const [run] = await admin(
    (tx) => tx`SELECT status, error_message FROM deploy_runs WHERE id = ${r.runId}::uuid`,
  );
  const { status, error_message } = run as { status: string; error_message: string | null };
  if (status !== "succeeded") throw new Error(`the Stage ${status}: ${error_message}`);
  return r.runId;
}

/**
 * The Stage audit's plugin checks of `runId`'s build, as the audit's job
 * runs them: every plugin core lists as a contributor, its whole-site call
 * through the admin's `plugin-findings` report, the result recorded
 * through the `result` report.
 */
async function audit(runId: string): Promise<{ findings: Finding[]; errors: unknown[] }> {
  const auditRunId = await admin(async (tx) => {
    const [a] = await tx`
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, started_at)
      VALUES (${runId}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'running',
              '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())
      RETURNING id::text AS id`;
    return (a as { id: string }).id;
  });
  const [target] = await admin(
    (tx) => tx`SELECT out_dir FROM deploy_targets WHERE name = 'staging'`,
  );
  const dir = join(testRoot, (target as { out_dir: string }).out_dir, "builds", runId);
  const [page] = await admin(
    (tx) => tx`SELECT current_path AS path FROM pages WHERE id = ${pageId}::uuid`,
  );
  const path = (page as { path: string }).path;
  const pages: StagedPage[] = [
    {
      pageId,
      path,
      url: `http://s.test${path}`,
      html: await readFile(join(dir, pageOutputPath(path)), "utf8"),
    },
  ];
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
    contributors: feedAuditContributors(),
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
  await send("result", {
    baseUrl: "http://s.test",
    outcome: {
      kind: "completed",
      pages: [],
      pageErrors: [],
      checks: {
        ran: entries.map((c) => ({ id: c.id, title: c.title, scope: c.scope, source: c.source })),
        pages: pages.map((p) => ({ pageId: p.pageId, url: p.url })),
        findings: out.findings,
        errors: out.errors.map((e) => ({
          checkId: e.checkId,
          ...(e.pageId ? { pageId: e.pageId } : {}),
          code: "check-failed",
          message: e.message,
        })),
      },
    },
  });
  return { findings: out.findings, errors: out.errors };
}

async function gate(): Promise<{ open: boolean; state: string; message: string }> {
  const r = await ok<{ gate: { open: boolean; state: string; message: string } | null }>(
    "quality_audits.gate_status",
    { fromTarget: "staging" },
  );
  if (!r.gate) throw new Error("nothing staged");
  return r.gate;
}

beforeAll(async () => {
  await wipe();
  restore.push(await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com"));
  restore.push(await pinSiteLanguage(ADMIN_URL as string, "en"));
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL,
    publicDatabaseUrl: PUBLIC_ADMIN_URL,
  });
  staging = stagingPublicAdapter(STAGING_ADMIN_URL as string);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  testRoot = await mkdtemp(join(tmpdir(), "caelo-t1893-outdated-"));
  for (const [k, v] of Object.entries({
    CAELO_SKIP_STAGING_SERVE_CHECK: "1",
    CAELO_OUTPUT_ROOT: testRoot,
  })) {
    envBefore[k] = process.env[k];
    process.env[k] = v;
  }

  const { templateId } = await ok<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: TPL_SLUG,
    displayName: "T",
    html: `<html><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
    css: "",
  });
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  pageId = (
    await ok<{ pageId: string }>("pages.create", { slug: PAGE_SLUG, title: "Post", templateId })
  ).pageId;
  await ok("pages.update", { pageId, status: "published" });
  await ok("pages_seo.autofill", { pageId, metaDescription: "A post with comments." });
  // What a comments 1.x site carries: the section its skill had the AI
  // write, around the placeholder the static render filled.
  oldModuleId = (
    await ok<{ moduleId: string }>("modules.create", {
      slug: OLD_SLUG,
      displayName: "Comments (1.x)",
      html: '<section><h2>Comments</h2><div data-caelo-plugin="comments" data-page-id="{{page.id}}"></div></section>',
      css: "",
      js: "",
    })
  ).moduleId;
  await ok("pages.set_modules", {
    pageId,
    blocks: [{ blockName: "content", moduleIds: [oldModuleId] }],
  });

  const report = await bootstrap({
    infra: { adapter, stagingAdapter: staging, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: commentsPlugin }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
  expect(loadedPlugins.bySlug("comments")).toBeDefined();
  await releaseProjectionForTests(adapter, staging);
});

afterAll(async () => {
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await wipe();
  for (const r of restore) await r();
  await rm(testRoot, { recursive: true, force: true });
  await adapter.close();
  await staging.close();
});

describe("a page that lost its comments in the update (epic #1893)", () => {
  it("is named by comments' own Stage audit, and Publish live refuses", async () => {
    expect(feedAuditContributors()).toContainEqual({
      slug: "comments",
      feed: false,
      siteAudit: true,
    });
    const runId = await stage();
    const { findings, errors } = await audit(runId);
    // The audit call read the modules and their placements as a render,
    // within the two operations its manifest names: no check failed.
    expect(errors).toEqual([]);
    const outdated = findings.filter((f) => f.ruleId === RULE);
    expect(outdated).toHaveLength(1);
    const [f] = outdated;
    expect(f?.severity).toBe("error");
    expect(f?.message).toContain(`module "Comments (1.x)" (${OLD_SLUG}) on 1 page (`);
    expect(f?.message).toContain('<div data-caelo-plugin="comments">');
    expect(f?.fix?.tool).toBe("insert_module_template");
    expect(f?.fix?.hint).toContain('template "comment-section", target "page"');

    const g = await gate();
    expect(g).toMatchObject({ open: false, state: "problems" });
    const promoted = await execute(registry, adapter, HUMAN, "deploy.promote", {
      fromTarget: "staging",
      toTarget: "production",
      repoRoot: testRoot,
    });
    expect(promoted.ok).toBe(false);
  });

  it("clears once a copy of the template replaces the old module", async () => {
    const copy = await ok<{ moduleId: string }>("modules.insert_from_plugin_template", {
      plugin: "comments",
      template: "comment-section",
      displayName: "Comments",
      place: {
        target: { kind: "pages", pageIds: [pageId] },
        blockName: "content",
        position: "bottom",
      },
    });
    await ok("pages.set_modules", {
      pageId,
      blocks: [{ blockName: "content", moduleIds: [copy.moduleId] }],
    });
    const runId = await stage();
    const { findings, errors } = await audit(runId);
    expect(errors).toEqual([]);
    // The old module stays in the library, unplaced: no page misses anything.
    expect(findings.filter((f) => f.ruleId === RULE)).toEqual([]);
    expect(await gate()).toMatchObject({ open: true, state: "clean" });
  });
});
