// SPDX-License-Identifier: MPL-2.0

/**
 * P6 deploy round-trip: seed a published page → deploy.trigger → verify
 * dist/<env>/<slug>/index.html exists with the composed body, plus
 * robots.txt and routing-manifest.json.
 *
 * Also pins:
 *   - staging robots.txt blocks crawlers (`Disallow: /`).
 *   - AI actor can call deploy.trigger for non-production targets
 *     (trigger-only AI surface); a production target is refused.
 *   - deploy_runs row records succeeded + counts.
 *   - #724: links to draft pages cross the generator boundary into
 *     deploy.trigger's `unpublishedLinkTargets` (the Stage warning).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { createDefaultToolRegistry } from "../ai/tools/index.js";
import { setDeployBridge } from "../ops/deploy.js";
import { registerAdminOps } from "../register.js";
import { openQualityGate } from "./fixtures/quality-gate.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot: string;
let restoreSiteBaseUrl: (() => Promise<void>) | null = null;
let restoreSiteLanguage: (() => Promise<void>) | null = null;

const HUMAN: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "human",
  requestId: "p6-deploy-test",
};
const SYSTEM: ExecutionContext = { ...HUMAN, actorKind: "system" };
const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000000a1a",
  actorKind: "ai",
  requestId: "p6-deploy-test-ai",
};

const TPL_SLUG = "p6-deploy-tpl";
const MOD_SLUG = "p6-deploy-mod";
const PAGE_SLUG = "p6-about";
// issue #302 — staging/production builds fail loudly unless a published
// page maps to index.html, so the fixture ships a root page alongside
// the slug the assertions inspect.
const HOME_SLUG = "home";
// #724 — a published page linking to a draft one.
const LINKER_SLUG = "p6-linker";
const DRAFT_SLUG = "p6-draft-target";

async function wipe(): Promise<void> {
  const sql = new SQL(ADMIN_URL!);
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`DELETE FROM deploy_runs`;
      await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug IN (${PAGE_SLUG}, ${HOME_SLUG}, ${LINKER_SLUG}, ${DRAFT_SLUG}))`;
      await tx`DELETE FROM pages WHERE slug IN (${PAGE_SLUG}, ${HOME_SLUG}, ${LINKER_SLUG}, ${DRAFT_SLUG})`;
      await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE display_name LIKE 'p6-link %')`;
      await tx`DELETE FROM modules WHERE display_name LIKE 'p6-link %'`;
      await tx`DELETE FROM modules WHERE slug = ${MOD_SLUG}`;
      await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug = ${TPL_SLUG})`;
      await tx`DELETE FROM templates WHERE slug = ${TPL_SLUG}`;
    });
  } finally {
    await sql.end();
  }
}

beforeAll(async () => {
  await wipe();
  // #551 — canonicals need a configured base URL (no localhost default).
  restoreSiteBaseUrl = await pinSiteBaseUrl(ADMIN_URL!, "https://example.com");
  restoreSiteLanguage = await pinSiteLanguage(ADMIN_URL!, "en");
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  // P6.2 — the trigger op spawns the static-generator CLI as a
  // subprocess and writes progress rows back via the bridge. Tests
  // configure it the same way the route layer does at startup.
  setDeployBridge({ registry, adapter });
  testRoot = await mkdtemp(join(tmpdir(), "caelo-p6-"));
});

afterAll(async () => {
  await wipe();
  await restoreSiteBaseUrl?.();
  await restoreSiteLanguage?.();
  await rm(testRoot, { recursive: true, force: true });
  await adapter.close();
});

async function seedPage(): Promise<string> {
  const t = await execute(registry, adapter, HUMAN, "templates.create", {
    pageType: "home",
    slug: TPL_SLUG,
    displayName: "T",
    html: `<html><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
    css: "body{margin:0}",
  });
  if (!t.ok) throw new Error("template seed");
  const templateId = (t.value as { templateId: string }).templateId;

  const m = await execute(registry, adapter, HUMAN, "modules.create", {
    slug: MOD_SLUG,
    displayName: "M",
    html: "<p>hello world</p>",
    css: "p{color:red}",
    js: "",
    // v0.12.2 — opt out of extractor so the deployed HTML carries the
    // literal "hello world" the test asserts on.
    fields: [{ name: "body", kind: "text", label: "Body" } as never],
  });
  if (!m.ok) throw new Error("module seed");
  const moduleId = (m.value as { moduleId: string }).moduleId;

  const blocks = await execute(registry, adapter, HUMAN, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  if (!blocks.ok) throw new Error("blocks seed");

  const p = await execute(registry, adapter, HUMAN, "pages.create", {
    slug: PAGE_SLUG,
    title: "About",
    templateId,
  });
  if (!p.ok) throw new Error("page seed");
  const pageId = (p.value as { pageId: string }).pageId;

  const sm = await execute(registry, adapter, HUMAN, "pages.set_modules", {
    pageId,
    blocks: [{ blockName: "content", moduleIds: [moduleId] }],
  });
  if (!sm.ok) throw new Error("set_modules seed");

  const upd = await execute(registry, adapter, HUMAN, "pages.update", {
    pageId,
    status: "published",
  });
  if (!upd.ok) throw new Error("publish seed");

  // issue #302 — a published root page ('home' → index.html) so full
  // staging/production builds pass the missing-root-page guard.
  const hp = await execute(registry, adapter, HUMAN, "pages.create", {
    slug: HOME_SLUG,
    title: "Home",
    templateId,
  });
  if (!hp.ok) throw new Error("home page seed");
  const homePageId = (hp.value as { pageId: string }).pageId;
  const hm = await execute(registry, adapter, HUMAN, "pages.set_modules", {
    pageId: homePageId,
    blocks: [{ blockName: "content", moduleIds: [moduleId] }],
  });
  if (!hm.ok) throw new Error("home set_modules seed");
  const hupd = await execute(registry, adapter, HUMAN, "pages.update", {
    pageId: homePageId,
    status: "published",
  });
  if (!hupd.ok) throw new Error("home publish seed");
  // Builds refuse published pages without a meta description.
  const seo = await execute(registry, adapter, HUMAN, "pages_seo.autofill_many", {
    items: [
      { pageId, metaDescription: "About the deploy suite." },
      { pageId: homePageId, metaDescription: "Home of the deploy suite." },
    ],
  });
  if (!seo.ok) throw new Error("seo seed");
  return pageId;
}

describe("P6 deploy.trigger", () => {
  it("emits one HTML file per published page plus robots + manifest", async () => {
    await seedPage();
    await openQualityGate(adapter);
    const result = await execute(registry, adapter, HUMAN, "deploy.trigger", {
      targetName: "production",
      repoRoot: testRoot,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = result.value as {
      pageCount: number;
      fileCount: number;
      runId: string;
      buildId: string;
      phases: { phase: string; ms: number }[];
    };
    // #1003 — self-hosted serves `current/`, so the build is mirrored into it.
    expect(out.phases.map((p) => p.phase)).toContain("generator.sync-current");
    // P6.7.4 — the dev-owner seed now creates a `home` page, and other
    // tests / manual sessions can leave their own published pages
    // around. Assert that at least the test's page was emitted, not an
    // exact total. fileCount is 2 per published page (HTML + manifest)
    // plus the global robots, so we only sanity-check it grows with
    // pageCount.
    expect(out.pageCount).toBeGreaterThanOrEqual(1);
    expect(out.fileCount).toBeGreaterThanOrEqual(3);

    // P6.2 — files live under builds/<runId>; current symlink points there.
    const distDir = join(testRoot, "output", "production", "current");
    expect(existsSync(join(distDir, `${PAGE_SLUG}/index.html`))).toBe(true);
    const html = await readFile(join(distDir, `${PAGE_SLUG}/index.html`), "utf8");
    // P6.7 tagged outermost element with data-caelo-module-id; assert
    // by content + attribute presence rather than the literal opening tag.
    expect(html).toContain(">hello world</p>");
    expect(html).toContain("data-caelo-module-id=");
    expect(html).toContain("color:red");
    // Every deployed page carries the stored site language as
    // `<html lang>` (Lighthouse html-has-lang; migration 0230), pinned
    // to `en` for this file (migration 0232 removed the default).
    expect(html).toContain(`<html lang="en"`);
    // P6.7 — the live-edit overlay's injected runtime (`caelo:ready` /
    // `caelo:element-clicked` / `caelo:reload`) must NEVER ship in the
    // deployed build. It only lives in the admin's preview endpoint at
    // /edit/preview/[pageId]. A regression here would expose every
    // visitor's site to a postMessage protocol for an internal tool.
    expect(html).not.toContain("caelo:ready");
    expect(html).not.toContain("caelo:element-clicked");
    expect(html).not.toContain("__caeloInjected");

    const robots = await readFile(join(distDir, "robots.txt"), "utf8");
    expect(robots).toContain("Allow: /");

    const manifestRaw = await readFile(join(distDir, "routing-manifest.json"), "utf8");
    const manifest = JSON.parse(manifestRaw);
    expect(manifest.target).toBe("production");
    expect(manifest.pageCount).toBeGreaterThanOrEqual(1);
    expect(manifest).not.toHaveProperty("variants");
    expect(manifest.runId).toBe(out.buildId);
  });

  it("staging deploy succeeds only when the serve layer serves THIS build (run #9 R10)", async () => {
    // Migration run #9 R10 (issue #262): deploy.trigger reported success
    // while the staging vhost served a months-old build (the generator
    // wrote outside the mounted directory). The op now round-trips
    // <CAELO_STAGING_BASE_URL>/routing-manifest.json and requires the
    // served runId to be the run just built. Serve the real output dir
    // here so the test exercises the check instead of skipping it.
    const stagingCurrent = join(testRoot, "output", "staging", "current");
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const file = Bun.file(join(stagingCurrent, path));
        if (await file.exists()) return new Response(file);
        return new Response("not found", { status: 404 });
      },
    });
    process.env.CAELO_STAGING_BASE_URL = server.url.origin;
    try {
      const result = await execute(registry, adapter, HUMAN, "deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const out = result.value as { runId: string; buildId: string; pageCount: number };

      // deploy_runs success implies the build's manifest write: the
      // served manifest must carry this run's id and a pageCount that
      // reflects the published pages that were built.
      const manifestRaw = await readFile(join(stagingCurrent, "routing-manifest.json"), "utf8");
      const manifest = JSON.parse(manifestRaw) as { runId: string; pageCount: number };
      expect(manifest.runId).toBe(out.buildId);
      expect(manifest.pageCount).toBe(out.pageCount);
      expect(manifest.pageCount).toBeGreaterThanOrEqual(1);

      const robots = await readFile(join(stagingCurrent, "robots.txt"), "utf8");
      expect(robots).toContain("Disallow: /");
    } finally {
      delete process.env.CAELO_STAGING_BASE_URL;
      server.stop(true);
    }
  });

  it("AI actor can trigger a deploy (trigger-only surface)", async () => {
    const result = await execute(registry, adapter, AI, "deploy.trigger", {
      targetName: "dev",
      repoRoot: testRoot,
    });
    expect(result.ok).toBe(true);
  });

  it("AI actor cannot trigger a production deploy — production ships via propose_deploy_promote", async () => {
    const result = await execute(registry, adapter, AI, "deploy.trigger", {
      targetName: "production",
      repoRoot: testRoot,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const message = (result.error as { message?: string }).message ?? "";
    expect(message).toContain("propose_deploy_promote");
  });

  it("#1154: a background (system) caller can neither build nor publish production", async () => {
    const countRuns = async (): Promise<number> => {
      const sql = new SQL(ADMIN_URL as string);
      try {
        const rows = await sql.begin(async (tx) => {
          await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
          return (await tx`SELECT count(*)::int AS n FROM deploy_runs r
            JOIN deploy_targets t ON t.id = r.target_id WHERE t.env = 'production'`) as {
            n: number;
          }[];
        });
        return rows[0]?.n ?? 0;
      } finally {
        await sql.end();
      }
    };
    const before = await countRuns();
    const built = await execute(registry, adapter, SYSTEM, "deploy.trigger", {
      targetName: "production",
      repoRoot: testRoot,
    });
    const promoted = await execute(registry, adapter, SYSTEM, "deploy.promote", {
      fromTarget: "staging",
      toTarget: "production",
      repoRoot: testRoot,
    });
    for (const r of [built, promoted]) {
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect((r.error as { message?: string }).message ?? "").toContain(
        "only by a human Publish live",
      );
    }
    // Refused before anything ran: not even a failed run is recorded.
    expect(await countRuns()).toBe(before);
    // Staging stays the system's to build (the Stage flow runs it).
    const staged = await execute(registry, adapter, SYSTEM, "deploy.trigger", {
      targetName: "dev",
      repoRoot: testRoot,
    });
    expect(staged.ok).toBe(true);
  });

  it("deploy_staging tool: the AI rebuilds staging (and only staging) through the real op", async () => {
    const tools = createDefaultToolRegistry();
    process.env.CAELO_OUTPUT_ROOT = testRoot;
    process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
    try {
      const built = await tools.dispatch("deploy_staging", {}, AI, { adapter, registry });
      expect(built.ok).toBe(true);
      expect(built.content).toContain('Staging "staging" rebuilt');
      const out = built.value as { runId: string; pageCount: number };
      expect(out.pageCount).toBeGreaterThanOrEqual(1);
      expect(existsSync(join(testRoot, "output", "staging", "builds", out.runId))).toBe(true);
      // #1550 — a Stage pushes no redirects anywhere: the staging gateway
      // serves the staging view (live rules + Staged changes) itself, from
      // cms_public_staging, and only a release pushes the live table.
      const resynced = await asSystemQuery(
        (tx) =>
          tx`SELECT r.status FROM redirect_syncs r JOIN deploy_targets t ON t.id = r.target_id
             WHERE t.name = 'staging' AND r.served_run_id = ${out.runId}::uuid` as unknown as Promise<
            { status: string }[]
          >,
      );
      expect(resynced).toEqual([]);

      const prod = await tools.dispatch("deploy_staging", { targetName: "production" }, AI, {
        adapter,
        registry,
      });
      expect(prod.ok).toBe(false);
      expect(prod.content).toContain("propose_deploy_promote");
    } finally {
      delete process.env.CAELO_OUTPUT_ROOT;
      delete process.env.CAELO_SKIP_STAGING_SERVE_CHECK;
    }
  });

  it("incremental deploy with changedPageIds re-bakes only those pages", async () => {
    // v0.2.80 regression — pre-fix this query failed inside a tx
    // with `Failed query: ... ANY(($1)::uuid[])` because drizzle's
    // bound-array interpolation through bun-sql doesn't translate
    // a JS array to PG's array_in cleanly. The cascade-driven Stage
    // (v0.2.79) was the first caller to actually exercise this code
    // path with a non-empty changedPageIds, so the regression was
    // invisible until then.
    //
    // Use the existing seeded page (the suite's previous tests
    // already ran seedPage). Look up its id via pages.list_by_status.
    const list = await execute(registry, adapter, HUMAN, "pages.list", {});
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const pages = (list.value as { pages: { id: string; slug: string }[] }).pages;
    const seeded = pages.find((p) => p.slug === PAGE_SLUG);
    expect(seeded).toBeDefined();
    if (!seeded) return;

    await openQualityGate(adapter);
    const result = await execute(registry, adapter, HUMAN, "deploy.trigger", {
      targetName: "production",
      repoRoot: testRoot,
      changedPageIds: [seeded.id],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = result.value as { pageCount: number };
    // Only the one whitelisted page should have been baked.
    expect(out.pageCount).toBe(1);
  });

  it("records a deploy_runs row with status=succeeded and counts", async () => {
    const runs = await execute(registry, adapter, HUMAN, "deploy.list_runs", { limit: 10 });
    expect(runs.ok).toBe(true);
    if (!runs.ok) return;
    const list = (
      runs.value as {
        runs: { status: string; pageCount: number | null; fileCount: number | null }[];
      }
    ).runs;
    expect(list.length).toBeGreaterThan(0);
    expect(list[0]?.status).toBe("succeeded");
    // See note above — other published pages may exist in the dev DB.
    expect(list[0]?.pageCount ?? 0).toBeGreaterThanOrEqual(1);
  });

  it("staging deploy FAILS loudly when the serve layer serves a different build (run #9 R10)", async () => {
    // The regression itself: a serving layer stuck on a stale build.
    // Serve a manifest with a foreign runId; the op must mark the run
    // failed and return an error the Stage dialog can render — never a
    // success over a build the operator cannot see.
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/routing-manifest.json") {
          return new Response(
            JSON.stringify({ runId: "65d4201b-1dbf-43d7-90e8-18889c176127", pageCount: 1 }),
            { headers: { "content-type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    process.env.CAELO_STAGING_BASE_URL = server.url.origin;
    try {
      const result = await execute(registry, adapter, HUMAN, "deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.kind).toBe("HandlerError");
      const message = "message" in result.error ? String(result.error.message) : "";
      expect(message).toContain("staging build verification failed");
      expect(message).toContain("CAELO_OUTPUT_ROOT");

      // The deploy_runs row must record the failure too — the Ops
      // dashboard is the audit surface for "why is staging stale?".
      const runs = await execute(registry, adapter, HUMAN, "deploy.list_runs", { limit: 1 });
      expect(runs.ok).toBe(true);
      if (!runs.ok) return;
      const latest = (runs.value as { runs: { status: string; errorMessage: string | null }[] })
        .runs[0];
      expect(latest?.status).toBe("failed");
      expect(latest?.errorMessage ?? "").toContain("staging build verification failed");
      // #1003 — the failure comes after the build and the publish: their
      // timings are what explains the run, so they are kept.
      const timed = await latestRunTimings();
      expect(timed.phases).toEqual(
        expect.arrayContaining(["prepare", "generator", "publish", "verify-served"]),
      );
      expect(timed.spanCoversSteps).toBe(true);
    } finally {
      delete process.env.CAELO_STAGING_BASE_URL;
      server.stop(true);
    }
  });

  it("#1003 a run whose generator cannot start still records its timings", async () => {
    process.env.CAELO_GENERATOR_CLI = join(testRoot, "no-such-generator-cli.ts");
    try {
      const result = await execute(registry, adapter, HUMAN, "deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect("message" in result.error ? String(result.error.message) : "").toContain(
        "generator failed",
      );
      const timed = await latestRunTimings();
      expect(timed.status).toBe("failed");
      // #1873 — the checks before the build come first (`start`); #1330 — a
      // Stage then takes the staging publish slot before anything else.
      expect(timed.phases).toEqual(["start", "lock-wait", "prepare", "generator"]);
      expect(timed.spanCoversSteps).toBe(true);
    } finally {
      delete process.env.CAELO_GENERATOR_CLI;
    }
  });

  it("staging deploy FAILS loudly when no published page serves the site root (issue #302)", async () => {
    // The guard itself: unpublish the fixture's root page so only
    // non-root pages ('p6-about') remain published. A full staging
    // build must fail in the generator — BEFORE any serve-layer
    // verification — with the actionable rename-to-'home' message.
    const list = await execute(registry, adapter, HUMAN, "pages.list", {});
    if (!list.ok) throw new Error("pages.list");
    const pages = (list.value as { pages: { id: string; slug: string }[] }).pages;
    const home = pages.find((p) => p.slug === HOME_SLUG);
    expect(home).toBeDefined();
    if (!home) return;
    const unpub = await execute(registry, adapter, HUMAN, "pages.update", {
      pageId: home.id,
      status: "draft",
    });
    if (!unpub.ok) throw new Error("unpublish home");
    try {
      const result = await execute(registry, adapter, HUMAN, "deploy.trigger", {
        targetName: "staging",
        repoRoot: testRoot,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.kind).toBe("HandlerError");
      const message = "message" in result.error ? String(result.error.message) : "";
      expect(message).toContain("no page serves the site root");
      // #1484 — the real generator reports this content gate as a refusal.
      expect((result.error as { refusal?: true }).refusal).toBe(true);
      // The next step designates the homepage; a slug rename would move
      // another page's URL to the root.
      expect(message).toContain("set_home_page");
      expect(message).not.toContain("update_pages_many");
    } finally {
      // Leave the fixture consistent for any test added after this one.
      await execute(registry, adapter, HUMAN, "pages.update", {
        pageId: home.id,
        status: "published",
      });
    }
  });

  it("reports links to draft pages in unpublishedLinkTargets (#724 Stage warning)", async () => {
    const tpl = await asSystemQuery(
      (tx) => tx`SELECT id::text AS id FROM templates WHERE slug = ${TPL_SLUG}`,
    );
    const templateId = (tpl[0] as { id: string }).id;
    const build = async (
      slug: string,
      status: "draft" | "published",
      html: string,
      values: Record<string, unknown>,
      fields: unknown[],
    ) => {
      const r = await execute(registry, adapter, HUMAN, "pages.build_page", {
        page: { slug, title: slug, templateId, status },
        modules: [
          {
            blockName: "content",
            displayName: `p6-link ${slug}`,
            description: "Page body.",
            kind: "content",
            html,
            fields,
            content: { source: "inline", values },
          },
        ],
      });
      if (!r.ok) throw new Error(`build_page ${slug}: ${JSON.stringify(r.error)}`);
      return (r.value as { pageId: string }).pageId;
    };
    const draft = await build(DRAFT_SLUG, "draft", "<p>{{body}}</p>", { body: "Soon" }, [
      { name: "body", kind: "text", label: "Body" },
    ]);
    const linker = await build(
      LINKER_SLUG,
      "published",
      '<a href="{{target}}">Soon</a>',
      { target: `caelo:page/${draft}` },
      [{ name: "target", kind: "url", label: "Target" }],
    );
    const seo = await execute(registry, adapter, HUMAN, "pages_seo.autofill_many", {
      items: [{ pageId: linker, metaDescription: "Links to a draft page." }],
    });
    if (!seo.ok) throw new Error("seo seed");

    await openQualityGate(adapter);
    const result = await execute(registry, adapter, HUMAN, "deploy.trigger", {
      targetName: "production",
      repoRoot: testRoot,
      changedPageIds: [linker],
    });
    if (!result.ok) throw new Error(`deploy.trigger: ${JSON.stringify(result.error)}`);
    expect((result.value as { unpublishedLinkTargets: unknown[] }).unpublishedLinkTargets).toEqual([
      {
        pageSlug: LINKER_SLUG,
        pagePath: `/${LINKER_SLUG}`,
        targetPageId: draft,
        targetUrl: `/${DRAFT_SLUG}/`,
      },
    ]);
  });
});

/**
 * The newest deploy run's status, top-level step names, and whether its
 * stored span (`finished_at - started_at`) covers the sum of those steps.
 */
async function latestRunTimings(): Promise<{
  status: string;
  phases: string[];
  spanCoversSteps: boolean;
}> {
  const [run] = await asSystemQuery(
    (tx) => tx`SELECT status, phase_timings,
                      (EXTRACT(EPOCH FROM finished_at - started_at) * 1000) AS took_ms
               FROM deploy_runs ORDER BY started_at DESC LIMIT 1`,
  );
  if (!run) throw new Error("no deploy run recorded");
  const steps = ((run.phase_timings ?? []) as { phase: string; ms: number }[]).filter(
    (p) => !p.phase.includes("."),
  );
  const stepsMs = steps.reduce((n, p) => n + p.ms, 0);
  return {
    status: String(run.status),
    phases: steps.map((p) => p.phase),
    // Steps are rounded to whole ms each; allow that rounding.
    spanCoversSteps: Number(run.took_ms) >= stepsMs - steps.length,
  };
}

async function asSystemQuery<T>(query: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL!);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return query(tx);
    });
  } finally {
    await sql.end();
  }
}
