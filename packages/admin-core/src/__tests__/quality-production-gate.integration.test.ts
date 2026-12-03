// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #553 PR 3 — production builds that bypass deploy.promote obey the
 * quality gate (and, since #1154, run only for a human), and the
 * Owner's quality view operations (baselines, revoke) and the seeded
 * fix-quality-findings skill. Real Postgres + real self-hosted builds;
 * Lighthouse faked (see quality-gate.integration.test.ts).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { createDefaultToolRegistry } from "../ai/tools/index.js";
import { setDeployBridge } from "../ops/deploy.js";
import { sampleMetrics } from "../quality/__tests__/fixtures/sample-metrics.js";
import { CheckRegistry } from "../quality/checks/registry.js";
import type { AuditJob } from "../quality/lighthouse-protocol.js";
import type { AuditJobResult } from "../quality/lighthouse-runner.js";
import type { FailingAudit } from "../quality/ratchet.js";
import { localBuildSource } from "../quality/staged-origin.js";
import { registerAdminOps } from "../register.js";
import { drainAuditQueue } from "./fixtures/drain-audits.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ID = "00000000-0000-0000-0000-00000000ffff";
const OWNER_ID = crypto.randomUUID();
const EDITOR_ID = crypto.randomUUID();
const SYS: ExecutionContext = { actorId: SYSTEM_ID, actorKind: "system", requestId: "qp-553" };
const OWNER: ExecutionContext = { actorId: OWNER_ID, actorKind: "human", requestId: "qp-553" };
const EDITOR: ExecutionContext = { actorId: EDITOR_ID, actorKind: "human", requestId: "qp-553" };
const PFX = "qp553-";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot: string;
let prev: Record<string, string | undefined> = {};
let restoreBase: (() => Promise<void>) | null = null;
let restoreLang: (() => Promise<void>) | null = null;
let homeId: string;
let draftPageId: string;
let cardModuleId: string;
let mainTemplateId: string;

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

async function wipe(): Promise<void> {
  await withSql(async (tx) => {
    await tx`DELETE FROM quality_pending_actions`;
    await tx`DELETE FROM quality_acceptances`;
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE ${`${PFX}%`} OR slug = 'home')`;
    await tx`DELETE FROM pages WHERE slug LIKE ${`${PFX}%`} OR slug = 'home'`;
    await tx`DELETE FROM modules WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM templates WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM user_roles WHERE user_id IN (${OWNER_ID}::uuid, ${EDITOR_ID}::uuid)`;
    await tx`DELETE FROM users WHERE id IN (${OWNER_ID}::uuid, ${EDITOR_ID}::uuid)`;
  });
}

async function seedUser(id: string, role: "owner" | "editor"): Promise<void> {
  await withSql(async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${id}::uuid, 'human', ${`qp ${role}`})
             ON CONFLICT (id) DO NOTHING`;
    await tx`INSERT INTO users (id, email, password_hash) VALUES (${id}::uuid, ${`${id}@example.test`}, 'test-only')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${id}::uuid, id FROM roles WHERE name = ${role}`;
  });
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function opErr(ctx: ExecutionContext, name: string, input: unknown): Promise<string> {
  const r = await execute(registry, adapter, ctx, name, input);
  if (r.ok) throw new Error(`${name} unexpectedly succeeded`);
  return JSON.stringify(r.error);
}

const imageAlt: FailingAudit = {
  id: "image-alt",
  title: "Image elements do not have [alt] attributes",
  score: 0,
  categories: ["accessibility"],
};

function fakeLighthouse(failing: FailingAudit[], accessibility = 100) {
  return async (job: AuditJob): Promise<AuditJobResult> => ({
    ok: true,
    pages: job.pages.map((p) => ({
      pageId: p.pageId,
      url: p.url,
      measurement: {
        scores: { performance: 100, accessibility, "best-practices": 100, seo: 100 },
        failingAudits: failing,
        metrics: sampleMetrics(),
      },
      performanceRuns: [100, 100, 100],
      renderedText: { ok: true as const, differences: [] },
    })),
    pageErrors: [],
  });
}

const failingLighthouse = async (): Promise<AuditJobResult> => ({
  ok: false,
  failure: { code: "timeout", message: "Lighthouse audit exceeded 210 s and was stopped" },
});

/** These tests are about Lighthouse's gate; the page checks (#727) have
 *  their own suite (quality-checks.integration.test.ts). */
const LIGHTHOUSE_ONLY = new CheckRegistry();
LIGHTHOUSE_ONLY.registerLighthouse(async () => {
  throw new Error("the test's runJob replaces the Lighthouse runner");
});

async function audit(runJob: (job: AuditJob) => Promise<AuditJobResult>): Promise<void> {
  await drainAuditQueue({
    adapter,
    registry,
    checks: LIGHTHOUSE_ONLY,
    runJob,
    env: {
      provider: "aws",
      loopbackSource: (run) =>
        localBuildSource(join(testRoot, "output", "staging", "builds", run.deployRunId)),
    },
  });
}

/** Stage outside a chat (as Ops does); the build queues its check (#1319). */
async function stage(): Promise<string> {
  const built = await op<{ runId: string }>(SYS, "deploy.trigger", {
    targetName: "staging",
    repoRoot: testRoot,
  });
  return built.runId;
}

async function buildProduction(
  ctx: ExecutionContext,
  publishAnyway?: { reason: string },
): Promise<{ ok: boolean; message: string }> {
  const r = await execute(registry, adapter, ctx, "deploy.trigger", {
    targetName: "production",
    repoRoot: testRoot,
    ...(publishAnyway ? { publishAnyway } : {}),
  });
  return { ok: r.ok, message: r.ok ? "" : JSON.stringify(r.error) };
}

async function lastProductionRun(): Promise<{
  status: string;
  error_message: string | null;
  /** #1003 — finished_at is never before started_at (one clock for both). */
  span_ok: boolean;
}> {
  return withSql(async (tx) => {
    const rows = (await tx`
      SELECT r.status, r.error_message, r.finished_at >= r.started_at AS span_ok
      FROM deploy_runs r JOIN deploy_targets t ON t.id = r.target_id
      WHERE t.name = 'production' ORDER BY r.started_at DESC LIMIT 1`) as unknown as {
      status: string;
      error_message: string | null;
      span_ok: boolean;
    }[];
    const row = rows[0];
    if (!row) throw new Error("no production run");
    return row;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  await wipe();
  await seedUser(OWNER_ID, "owner");
  await seedUser(EDITOR_ID, "editor");
  restoreBase = await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com");
  restoreLang = await pinSiteLanguage(ADMIN_URL as string, "en");
  testRoot = await mkdtemp(join(tmpdir(), "caelo-quality-prod-"));
  prev = {
    CAELO_SKIP_STAGING_SERVE_CHECK: process.env.CAELO_SKIP_STAGING_SERVE_CHECK,
    CAELO_OUTPUT_ROOT: process.env.CAELO_OUTPUT_ROOT,
  };
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  process.env.CAELO_OUTPUT_ROOT = testRoot;

  const { templateId } = await op<{ templateId: string }>(SYS, "templates.create", {
    pageType: "home",
    slug: `${PFX}tpl`,
    displayName: "T",
    html: `<!doctype html><html lang="en"><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
    css: "",
  });
  await op(SYS, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const { moduleId } = await op<{ moduleId: string }>(SYS, "modules.create", {
    slug: `${PFX}card`,
    displayName: "Card",
    html: "<p>v0</p>",
  });
  cardModuleId = moduleId;
  mainTemplateId = templateId;
  homeId = (
    await op<{ pageId: string }>(SYS, "pages.create", {
      slug: "home",
      title: "Home",
      templateId,
      status: "published",
    })
  ).pageId;
  await op(SYS, "pages.set_modules", {
    pageId: homeId,
    blocks: [{ blockName: "content", moduleIds: [moduleId] }],
  });
  // A draft that exists before any Stage; publishing it later is a new
  // page going live although it arrives through pages.update.
  draftPageId = (
    await op<{ pageId: string }>(SYS, "pages.create", {
      slug: `${PFX}draft`,
      title: "Draft",
      templateId,
      status: "draft",
    })
  ).pageId;
  // Builds refuse published pages without a meta description.
  await op(SYS, "pages_seo.autofill_many", {
    items: [
      { pageId: homeId, metaDescription: "Home of the production gate suite." },
      { pageId: draftPageId, metaDescription: "A draft that goes live later." },
    ],
  });
});

afterAll(async () => {
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await wipe();
  await restoreBase?.();
  await restoreLang?.();
  await rm(testRoot, { recursive: true, force: true });
  await adapter.close();
});

describe("direct production builds obey the quality gate", () => {
  it("nothing staged yet: refused with the next step, recorded as a failed run", async () => {
    const r = await buildProduction(OWNER);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("Stage first");
    const run = await lastProductionRun();
    expect(run.status).toBe("failed");
    expect(run.span_ok).toBe(true);
    expect(run.error_message).toContain("Blocked by the quality gate");
  });

  it("a check still running or with problems: refused, publish anyway does not apply", async () => {
    await stage();
    expect((await buildProduction(OWNER)).message).toContain(
      "quality check of the staged build finishes",
    );
    await audit(fakeLighthouse([imageAlt]));
    const r = await buildProduction(OWNER, { reason: "ship it" });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("image-alt");
  });

  it("a FAILED check: only a human with deploy.trigger may build, with a recorded reason", async () => {
    await stage();
    await audit(failingLighthouse);
    expect((await buildProduction(OWNER)).message).toContain("publish anyway");
    // The built-in editor role cannot deploy.
    expect((await buildProduction(EDITOR, { reason: "please" })).message).toContain(
      "deploy.trigger",
    );
    // #1154 — no background job builds production, override or not.
    expect((await buildProduction(SYS, { reason: "worker" })).message).toContain(
      "only by a human Publish live",
    );

    // A build that fails after the override was allowed records nothing:
    // the gate stays closed for the next attempt.
    const broken = await execute(registry, adapter, OWNER, "deploy.trigger", {
      targetName: "production",
      repoRoot: "/dev/null/caelo-cannot-write-here",
      publishAnyway: { reason: "first try" },
    });
    expect(broken.ok).toBe(false);
    expect(
      (await op<{ gate: { state: string } }>(SYS, "quality_audits.gate_status", {})).gate.state,
    ).toBe("errored");

    const ok = await buildProduction(OWNER, { reason: "checker down, launch today" });
    expect(ok).toEqual({ ok: true, message: "" });
    expect(existsSync(join(testRoot, "output", "production", "current", "index.html"))).toBe(true);
    const gate = await op<{ gate: { state: string; auditRunId: string } }>(
      SYS,
      "quality_audits.gate_status",
      {},
    );
    expect(gate.gate.state).toBe("overridden");
    const overrides = await op<{ runs: { publishOverride: { by: string; reason: string } }[] }>(
      SYS,
      "quality_audits.list",
      { publishOverrideOnly: true },
    );
    expect(overrides.runs[0]?.publishOverride).toMatchObject({
      by: OWNER_ID,
      reason: "checker down, launch today",
    });
  });

  it("an open gate builds production as before", async () => {
    await stage();
    await audit(fakeLighthouse([]));
    expect(await buildProduction(OWNER)).toEqual({ ok: true, message: "" });
  });

  it("rendering changed on main since the checked Stage: refused until it is staged again", async () => {
    await op(SYS, "modules.update", { moduleId: cardModuleId, html: "<p>v1</p>" });
    const r = await buildProduction(OWNER);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("module code: Card");
    expect(r.message).toContain("Stage again");
    await stage();
    await audit(fakeLighthouse([]));
    expect(await buildProduction(OWNER)).toEqual({ ok: true, message: "" });
  });
});

describe("an Owner's direct production build ships only checked rendering", () => {
  it("content-only changes since the checked Stage build production directly", async () => {
    await op(SYS, "pages.update", { pageId: homeId, title: "Home, renamed" });
    expect(await buildProduction(OWNER)).toEqual({ ok: true, message: "" });
  });

  it("a draft published through pages.update is a new page going live", async () => {
    await op(SYS, "pages.update", { pageId: draftPageId, status: "published" });
    const r = await buildProduction(OWNER);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("new page:");
    await op(SYS, "pages.update", { pageId: draftPageId, status: "draft" });
  });

  it("a live page moved to another template is audited", async () => {
    const { templateId } = await op<{ templateId: string }>(SYS, "templates.create", {
      pageType: "home",
      slug: `${PFX}tpl2`,
      displayName: "T2",
      html: `<!doctype html><html lang="en"><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
      css: "",
    });
    await op(SYS, "pages.update", { pageId: homeId, templateId });
    const r = await buildProduction(OWNER);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("template:");
    await op(SYS, "pages.update", { pageId: homeId, templateId: mainTemplateId });
    await stage();
    await audit(fakeLighthouse([]));
  });
});

describe("#1497 site settings that render count as rendering", () => {
  async function setSetting(assignment: string): Promise<void> {
    await withSql((tx) => tx.unsafe(`UPDATE site_defaults SET ${assignment} WHERE id = 1`));
  }

  it("a language, JSON-LD, sitemap or CDN change after the Stage refuses the build", async () => {
    const before = await withSql(
      (tx) =>
        tx`SELECT site_language, organization_json::text AS org, sitemap_enabled,
                  seo_title_template, site_name FROM site_defaults WHERE id = 1`,
    );
    type Row = {
      site_language: string;
      org: string;
      sitemap_enabled: boolean;
      seo_title_template: string;
      site_name: string | null;
    };
    const { site_language, org, sitemap_enabled, seo_title_template, site_name } = (
      before as unknown as Row[]
    )[0] as Row;
    const quoted = (v: string | null) => (v === null ? "NULL" : `'${v.replace(/'/g, "''")}'`);
    for (const [change, reason, restore] of [
      // #1752 — the title template and the site name render into every page.
      [
        "seo_title_template = '{page_title} | Elsewhere'",
        "site setting: title template",
        `seo_title_template = ${quoted(seo_title_template)}`,
      ],
      ["site_name = 'Elsewhere'", "site setting: site name", `site_name = ${quoted(site_name)}`],
      ["site_language = 'fr'", "site setting: site language", `site_language = '${site_language}'`],
      [
        `organization_json = '{"name":"Other"}'`,
        "site setting: Organization JSON-LD",
        `organization_json = '${org}'`,
      ],
      [
        `sitemap_enabled = ${!sitemap_enabled}`,
        "site setting: sitemap",
        `sitemap_enabled = ${sitemap_enabled}`,
      ],
      [
        "media_cdn_copy_enabled = true",
        "site setting: media CDN copy",
        "media_cdn_copy_enabled = false",
      ],
    ] as const) {
      await setSetting(change);
      const r = await buildProduction(OWNER);
      expect(r.ok).toBe(false);
      expect(r.message).toContain(reason);
      expect(r.message).toContain("Stage again");
      await setSetting(restore);
    }
    expect(await buildProduction(OWNER)).toEqual({ ok: true, message: "" });
  });

  it("a home or 404 change after the Stage refuses the build", async () => {
    await op(SYS, "pages.set_not_found_page", { pageId: draftPageId });
    const r = await buildProduction(OWNER);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("site setting: 404 page");
    await op(SYS, "pages.set_not_found_page", { pageId: null });
  });

  it("a page type's title template or og:type after the Stage refuses the build (#1752)", async () => {
    await op(SYS, "page_types.set_seo_many", {
      pageTypes: [{ pageType: "home", ogType: "article" }],
    });
    const r = await buildProduction(OWNER);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("SEO of page type home");
    await op(SYS, "page_types.set_seo_many", { pageTypes: [{ pageType: "home", ogType: null }] });
    expect(await buildProduction(OWNER)).toEqual({ ok: true, message: "" });
  });

  it("a setting that renders nothing forces no Stage", async () => {
    await op(SYS, "site_defaults.set_identity", {
      sitePurpose: "A purpose that is never rendered.",
    });
    await setSetting("media_cdn_usage_threshold = media_cdn_usage_threshold + 1");
    expect(await buildProduction(OWNER)).toEqual({ ok: true, message: "" });
    await setSetting("media_cdn_usage_threshold = media_cdn_usage_threshold - 1");
  });

  it("a Stage from before settings were recorded refuses once and says why", async () => {
    await stage();
    await audit(fakeLighthouse([]));
    await withSql(
      (tx) => tx`
        UPDATE deploy_runs
           SET render_fingerprint = (
             SELECT jsonb_object_agg(key, value) FROM jsonb_each(render_fingerprint)
              WHERE key NOT LIKE 'setting:%'
           )
         WHERE id = (SELECT id FROM deploy_runs WHERE render_fingerprint IS NOT NULL
                       AND target_id = (SELECT id FROM deploy_targets WHERE name = 'staging')
                     ORDER BY started_at DESC LIMIT 1)
      `,
    );
    const r = await buildProduction(OWNER);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("before this Caelo version recorded site settings");
    expect(r.message).toContain("Publish live is not affected");
    expect(r.message).not.toContain("site setting:");
    await stage();
    await audit(fakeLighthouse([]));
    expect(await buildProduction(OWNER)).toEqual({ ok: true, message: "" });
  });
});

describe("the quality view: Owner revoke (#727: no baselines)", () => {
  it("records accepted values and lets only the Owner revoke them — in bulk", async () => {
    // Accept the current problems (an editor's in-chat card).
    const auditRunId = (
      await op<{ gate: { auditRunId: string } }>(SYS, "quality_audits.gate_status", {})
    ).gate.auditRunId;
    await stage();
    await audit(fakeLighthouse([imageAlt], 90));
    const current = (
      await op<{ gate: { auditRunId: string } }>(SYS, "quality_audits.gate_status", {})
    ).gate.auditRunId;
    expect(current).not.toBe(auditRunId);
    const proposal = await op<{ proposalId: string }>(
      { ...SYS, actorKind: "ai" },
      "quality_audits.propose_accept",
      {
        auditRunId: current,
        items: [
          { pagePath: "/", auditId: "image-alt" },
          { pagePath: "/", category: "accessibility" },
        ],
        reason: "decorative hero image",
      },
    );
    await op(EDITOR, "quality_audits.execute_proposal", { proposalId: proposal.proposalId });

    const acceptances = await op<{
      acceptances: { id: string; kind: string; acceptedScore: number | null }[];
    }>(SYS, "quality_acceptances.list", {});
    const score = acceptances.acceptances.find((a) => a.kind === "score");
    if (!score) throw new Error("no score acceptance");
    expect(score.acceptedScore).toBe(90);
    expect(
      await opErr(EDITOR, "quality_acceptances.revoke_many", { acceptanceIds: [score.id] }),
    ).toContain("Owner decision");
    expect(
      await opErr({ ...SYS, actorKind: "ai" }, "quality_acceptances.revoke_many", {
        acceptanceIds: [score.id],
      }),
    ).toContain("ActorScopeRejected");
    expect(
      await op(OWNER, "quality_acceptances.revoke_many", {
        acceptanceIds: [score.id],
        reason: "fix it",
      }),
    ).toEqual({ revoked: 1 });
    // The page is held to 100 again and the score blocks again at once.
    const gate = await op<{ gate: { open: boolean; message: string } }>(
      SYS,
      "quality_audits.gate_status",
      {},
    );
    expect(gate.gate.open).toBe(false);
    expect(gate.gate.message).toContain("accessibility 90 < 100");
    expect(
      await opErr(OWNER, "quality_acceptances.revoke_many", { acceptanceIds: [score.id] }),
    ).toContain("already revoked");
  });
});

describe("the fix-quality-findings skill", () => {
  it("is seeded active and only names tools that exist", async () => {
    const rows = await withSql(
      async (tx) =>
        (await tx`SELECT status, allowlisted_tools, activated_at FROM skills WHERE slug = 'fix-quality-findings'`) as unknown as {
          status: string;
          activated_at: Date | string | null;
          allowlisted_tools: string[] | string;
        }[],
    );
    const skill = rows[0];
    expect(skill?.status).toBe("active");
    // 0213: an active skill records when it became available.
    expect(skill?.activated_at).not.toBeNull();
    const tools =
      typeof skill?.allowlisted_tools === "string"
        ? (JSON.parse(skill.allowlisted_tools) as string[])
        : (skill?.allowlisted_tools ?? []);
    const live = new Set(
      createDefaultToolRegistry()
        .catalogue()
        .map((t) => t.name),
    );
    expect(tools.filter((t) => !live.has(t))).toEqual([]);
    expect(tools).toContain("get_quality_audit");
    expect(tools).toContain("list_bug_reports");
  });

  // #667 (0256) — the skill made the AI propose acceptances for anything it
  // could not fix; it argued "I'd accept all four", two of them Caelo bugs.
  // #727 (0277) — the target is 100 / zero findings; only the truly
  // unfixable goes to the operator, explained, as one decision per group.
  it("holds the AI to the optimum and hands only the unfixable to the operator", async () => {
    const rows = await withSql(
      async (tx) =>
        (await tx`SELECT body FROM skills WHERE slug = 'fix-quality-findings'`) as unknown as {
          body: string;
        }[],
    );
    const body = rows[0]?.body ?? "";
    expect(body).toContain("0. THE TARGET IS THE OPTIMUM: 100 in every Lighthouse category");
    expect(body).toContain("A score like 90 is NOT acceptable on its own");
    expect(body).toContain("until Performance is 100");
    expect(body).toContain("Never run Lighthouse yourself");
    expect(body).toContain("offer the operator ONE decision per group of findings");
    expect(body).toContain("never phrase it as your recommendation");
    expect(body).not.toContain("baseline");
    expect(body).not.toContain("at most TWO automatic fix rounds");
    expect(body).toContain("CAELO PLATFORM");
    expect(body).toContain("`bug_report`");
    expect(body).toContain("`image-delivery-insight`");
    expect(body).not.toContain("propose an acceptance with `accept_quality_findings`");
    // #1370 (0590, after #874's 0302): the metrics are the scoring run's —
    // the best of runs that agree, the median of five when they disagree.
    expect(body).toContain(
      "the run the Performance score comes from: the best of the staged build's runs when they agree, the median of five when they disagree, as the metrics line says,",
    );
    expect(body).not.toContain("the one the Performance score comes from");
  });
});
