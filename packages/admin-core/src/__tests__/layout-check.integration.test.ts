// SPDX-License-Identifier: MPL-2.0

/**
 * The core `layout` check end to end, against a real Postgres, a real staged
 * build (written by the static generator, served to the audit on a loopback
 * port, provider "aws") and a real Chromium: the homepage the real-AI suite
 * built on 2026-12-02, with its Feature Grid and Feature Card modules as the
 * AI wrote them (fixtures/clipped-homepage.ts). Lighthouse's scores are
 * faked clean; its browser's layout measurement is real
 * (layout-measure.ts on the staged page's URL).
 *
 *   - the clipped command pills are a `layout/clipped-text` error on the
 *     homepage, naming the module, the selector and the pixels per width,
 *     and Publish live is blocked;
 *   - a following Stage that changes only text still runs Lighthouse on
 *     the page (the open layout problem counts like a Lighthouse problem),
 *     so the finding cannot vanish unfixed;
 *   - the wrapping fix clears it;
 *   - `screenshot_page` through the capture job names the clipped element
 *     with the module's name.
 *
 * Without Chromium the suite skips loudly locally and FAILS under CI.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { createPlaywrightScreenshotter, launchBundledChromium } from "@caelo-cms/site-importer";
import { SQL } from "bun";
import { setExternalScreenshotterForTests } from "../ai/tools/_external-screenshotter.js";
import { resetPreviewScreenshotBudgetForTests } from "../ai/tools/_preview-screenshot-budget.js";
import { screenshotPageTool } from "../ai/tools/screenshot-page.js";
import { setCaptureBackendForTests } from "../capture/capture-backend.js";
import { type CaptureLauncher, createCaptureClient } from "../capture/capture-client.js";
import type { CaptureStore } from "../capture/capture-store.js";
import { runOrder } from "../capture/capture-task.js";
import { setDeployBridge } from "../ops/deploy.js";
import { CARD_CSS, WRAPPED_CODE_CSS } from "../quality/__tests__/fixtures/clipped-homepage.js";
import { sampleMetrics } from "../quality/__tests__/fixtures/sample-metrics.js";
import type { AuditJob } from "../quality/lighthouse-protocol.js";
import type { AuditJobResult } from "../quality/lighthouse-runner.js";
import { measurePageInBrowser, type PageBrowserHost } from "../quality/page-browser.js";
import { localBuildSource } from "../quality/staged-origin.js";
import { registerAdminOps } from "../register.js";
import { coreChecksOverOps } from "./fixtures/core-checks-over-ops.js";
import { drainAuditQueue } from "./fixtures/drain-audits.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ID = "00000000-0000-0000-0000-00000000ffff";
const OWNER_ID = crypto.randomUUID();
const SYS: ExecutionContext = { actorId: SYSTEM_ID, actorKind: "system", requestId: "layout-chk" };
const HUMAN: ExecutionContext = { actorId: OWNER_ID, actorKind: "human", requestId: "layout-chk" };
const AI: ExecutionContext = { actorId: SYSTEM_ID, actorKind: "ai", requestId: "layout-chk" };
const PFX = "lyt-";
/** Marks this suite's modules (their description) for the wipe. */
const MARK = `[${PFX}fixture]`;

/**
 * The theme tokens the AI set, re-declared on the grid's root so the
 * modules' CSS stays exactly as written while the test leaves the shared
 * test database's theme alone.
 */
const TOKENS =
  ".feature-grid { --color-card:#ffffff; --color-border:#d9e1f4; --color-primary:#2347d9; --color-ink-deep:#0a1230; --color-surface-alt:#f1f5fd; --color-foreground:#0b1530; --color-muted-foreground:#4a5678; --radius-lg:0.75rem; --radius-md:0.5rem; --shadow-md:0 4px 6px -1px rgba(0,0,0,0.1); --shadow-xl:0 24px 48px -12px rgba(10,18,48,0.22); --spacing-lg:1.5rem; --spacing-md:1rem; --spacing-sm:0.5rem; --spacing-xl:2rem; --spacing-2xl:3rem; --spacing-section:4rem; --spacing-section-lg:5.5rem; --gradient-subtle:linear-gradient(180deg,#f1f5fd 0%,#fff 100%); --leading-body:1.6; --font-mono:JetBrains Mono, ui-monospace, Menlo, Consolas, monospace; --text-mono:0.875rem; --font-heading:Space Grotesk, Inter, system-ui, sans-serif; }";

const GRID_CSS = `${TOKENS}
.feature-grid { background: var(--gradient-subtle); background-color: var(--color-surface-alt); padding: var(--spacing-section) var(--spacing-lg); scroll-margin-top: 4rem; }
.feature-grid .feature-grid__inner { max-width: 72rem; margin: 0 auto; }
.feature-grid .feature-grid__head { max-width: 40rem; margin: 0 0 var(--spacing-2xl); }
.feature-grid .feature-grid__cards { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--spacing-lg); }
@media (min-width: 48rem) { .feature-grid .feature-grid__cards { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (min-width: 60rem) { .feature-grid { padding: var(--spacing-section-lg) var(--spacing-lg); } }`;

const CARD_HTML = `<article class="feature-card" id="{{anchor_id}}">
  <p class="feature-card__label">{{feature_label}}</p>
  <h3 class="feature-card__title">{{feature_title}}</h3>
  <p class="feature-card__text">{{feature_description}}</p>
  <p class="feature-card__code"><code>{{code_sample}}</code></p>
</article>`;

const CARD_FIELDS = [
  "anchor_id",
  "feature_label",
  "feature_title",
  "feature_description",
  "code_sample",
].map((name) => ({ kind: "text", name, label: name }));

const card = (ref: string, anchor: string, code: string) => ({
  ref,
  content: {
    source: "inline",
    values: {
      anchor_id: anchor,
      feature_label: anchor,
      feature_title: "A guardrail",
      feature_description:
        "Let AI and your team rewrite pages in isolation, then merge what you trust.",
      code_sample: code,
    },
  },
});

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot: string;
let prev: Record<string, string | undefined> = {};
let restoreBase: (() => Promise<void>) | null = null;
let restoreLang: (() => Promise<void>) | null = null;
let homeId = "";
let cardModuleId = "";
// biome-ignore lint/suspicious/noExplicitAny: opaque Playwright Browser handle (launchBundledChromium)
let browser: any = null;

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
    await tx`DELETE FROM quality_baselines`;
    await tx`DELETE FROM quality_audit_runs`;
    await tx`DELETE FROM deploy_runs`;
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug = 'home')`;
    await tx`DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug = 'home')`;
    await tx`DELETE FROM pages WHERE slug = 'home'`;
    await tx`DELETE FROM content_instances WHERE module_id IN (SELECT id FROM modules WHERE description LIKE ${`%${MARK}%`})`;
    await tx`DELETE FROM modules WHERE description LIKE ${`%${MARK}%`}`;
    await tx`DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE ${`${PFX}%`})`;
    await tx`DELETE FROM templates WHERE slug LIKE ${`${PFX}%`}`;
    await tx`DELETE FROM user_roles WHERE user_id = ${OWNER_ID}::uuid`;
    await tx`DELETE FROM users WHERE id = ${OWNER_ID}::uuid`;
  });
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** Lighthouse's scores faked clean; its browser's pass over each page real. */
async function measuringLighthouse(job: AuditJob): Promise<AuditJobResult> {
  return {
    ok: true,
    pages: await Promise.all(
      job.pages.map(async (p) => ({
        pageId: p.pageId,
        url: p.url,
        measurement: {
          scores: { performance: 100, accessibility: 100, "best-practices": 100, seo: 100 },
          failingAudits: [],
          metrics: sampleMetrics(),
        },
        performanceRuns: [100, 100, 100],
        // The browser's one pass: the layout and the rendered text.
        ...(await measurePageInBrowser(browser as PageBrowserHost, p.url)),
      })),
    ),
    pageErrors: [],
  };
}

/** Build staging and queue its audit: Lighthouse when `moduleCode`, else a text-only Stage. */
async function stage(title: string, moduleCode: boolean): Promise<string> {
  const chatSessionId = (
    await op<{ chatSessionId: string }>(HUMAN, "chat.create_session", {
      isolation: "experiment",
      title: `${PFX}${title}`,
    })
  ).chatSessionId;
  const built = await op<{ runId: string }>(SYS, "deploy.trigger", {
    targetName: "staging",
    repoRoot: testRoot,
    qualityAudit: {
      chatSessionId,
      branch: {
        classification: moduleCode
          ? {
              auditNeeded: true,
              reasons: [{ rule: "module_code", entityId: cardModuleId, label: "Feature Card" }],
              skipped: [],
            }
          : { auditNeeded: false, reasons: [], skipped: ["field values: code_sample"] },
        touchedPageIds: moduleCode ? [homeId] : [],
      },
    },
  });
  await drainAuditQueue({
    adapter,
    registry,
    runJob: measuringLighthouse,
    checks: coreChecksOverOps({ registry, adapter }, SYS, measuringLighthouse),
    env: {
      provider: "aws",
      loopbackSource: (run) =>
        localBuildSource(join(testRoot, "output", "staging", "builds", run.deployRunId)),
    },
  });
  return built.runId;
}

interface AuditRead {
  run: {
    status: string;
    errorMessage: string | null;
    pageCount: number;
    classification: { reasons: { rule: string }[] };
  };
  pages: {
    pageId: string;
    checkFindings: { ruleId: string; severity: string; message: string; fix?: { tool: string } }[];
  }[];
  checks: { ran: { id: string; scope: string; pageIds?: string[] }[] } | null;
}

const layoutFindings = (got: AuditRead) =>
  got.pages.flatMap((p) => p.checkFindings.filter((f) => f.ruleId.startsWith("layout/")));

beforeAll(async () => {
  const launched = await launchBundledChromium();
  if (launched.ok) browser = launched.browser;
  else if (process.env.CI) {
    throw new Error(
      `[layout-check] Chromium unavailable in CI (${launched.message}) — the CI test job must install it.`,
    );
  } else {
    console.warn(
      "[layout-check] Chromium unavailable — SKIPPING the layout check integration tests.",
    );
  }
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  await wipe();
  await withSql(async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${OWNER_ID}::uuid, 'human', 'layout owner')
             ON CONFLICT (id) DO NOTHING`;
    await tx`INSERT INTO users (id, email, password_hash) VALUES (${OWNER_ID}::uuid, ${`${OWNER_ID}@example.test`}, 'test-only')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${OWNER_ID}::uuid, id FROM roles WHERE name = 'owner'`;
  });
  restoreBase = await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com");
  restoreLang = await pinSiteLanguage(ADMIN_URL as string, "en");
  testRoot = await mkdtemp(join(tmpdir(), "caelo-layout-check-"));
  prev = {
    CAELO_SKIP_STAGING_SERVE_CHECK: process.env.CAELO_SKIP_STAGING_SERVE_CHECK,
    CAELO_OUTPUT_ROOT: process.env.CAELO_OUTPUT_ROOT,
  };
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  process.env.CAELO_OUTPUT_ROOT = testRoot;

  const templateId = (
    await op<{ templateId: string }>(HUMAN, "templates.create", {
      pageType: "home",
      slug: `${PFX}tpl`,
      displayName: "Home",
      html: `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>x</title></head><body style="margin:0"><caelo-slot name="content">_</caelo-slot></body></html>`,
      css: "",
    })
  ).templateId;
  await op(HUMAN, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  // The AI's build_page call (chat f9fadadc), with the CSS as it staged it.
  const built = await op<{ pageId: string; placements: { moduleId: string }[] }>(
    HUMAN,
    "pages.build_page",
    {
      page: {
        slug: "home",
        title: "Caelo — The AI-first CMS for developers",
        templateId,
        metaDescription: "Caelo is the AI-first CMS built for developers.",
      },
      modules: [
        {
          ...card("card_branch", "branched-edits", "$ caelo branch create pricing-refresh"),
          displayName: "Feature Card",
          description: `One feature card with a short monospace code sample. ${MARK}`,
          kind: "content",
          html: CARD_HTML,
          css: CARD_CSS,
          fields: CARD_FIELDS,
        },
        {
          ...card("card_sandbox", "plugin-sandbox", "$ caelo plugin install seo --sandbox"),
          moduleId: { $ref: "card_branch" },
        },
        {
          ...card("card_snapshot", "snapshot-revert", "$ caelo snapshot revert 4f2a9c1"),
          moduleId: { $ref: "card_branch" },
        },
        {
          blockName: "content",
          displayName: "Feature Grid",
          description: `Section with a responsive 3-column grid of feature cards. ${MARK}`,
          kind: "content",
          html: `<section class="feature-grid" id="features"><div class="feature-grid__inner"><header class="feature-grid__head"><h2>Built so AI edits are safe to ship</h2></header><div class="feature-grid__cards">{{#features}}{{/features}}</div></div></section>`,
          css: GRID_CSS,
          fields: [{ kind: "module-list", name: "features", label: "Feature cards" }],
          content: {
            source: "inline",
            values: {
              features: [
                { $ref: "card_branch" },
                { $ref: "card_sandbox" },
                { $ref: "card_snapshot" },
              ],
            },
          },
        },
      ],
    },
  );
  homeId = built.pageId;
  await op(HUMAN, "pages.update", { pageId: homeId, status: "published" });
  await op(HUMAN, "pages_seo.set", { pageId: homeId, metaDescription: "Caelo, the AI-first CMS." });
  const modules = await op<{ modules: { id: string; displayName: string }[] }>(
    HUMAN,
    "modules.list",
    {},
  );
  cardModuleId = modules.modules.find((m) => m.displayName === "Feature Card")?.id ?? "";
  if (!cardModuleId) throw new Error("the Feature Card module was not created");
});

afterAll(async () => {
  await browser?.close();
  setCaptureBackendForTests(null);
  setExternalScreenshotterForTests(null);
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // A beforeAll that threw before setting up (no Chromium in CI) leaves
  // nothing to undo, and its own error is the one to read.
  if (!adapter) return;
  await wipe();
  await restoreBase?.();
  await restoreLang?.();
  if (testRoot) await rm(testRoot, { recursive: true, force: true });
  await adapter.close();
});

describe("the core layout check on a staged homepage", () => {
  it("files the clipped command pills as an error that blocks Publish live", async () => {
    if (!browser) return;
    const runId = await stage("clipped", true);
    const got = await op<AuditRead>(AI, "quality_audits.get", { deployRunId: runId });
    expect(got.run.errorMessage).toBeNull();
    expect(got.run.status).toBe("problems");
    // Stored in the shape the previous release reads (no `pageIds`), and
    // read back as a rendered check.
    expect(got.checks?.ran.find((c) => c.id === "layout")).toEqual({
      id: "layout",
      title: "Layout",
      scope: "rendered",
      source: { kind: "core" },
    });
    const found = layoutFindings(got);
    expect(found.map((f) => [f.ruleId, f.severity, f.fix?.tool])).toEqual([
      ["layout/clipped-text", "error", "edit_content"],
    ]);
    const message = found[0]?.message ?? "";
    expect(message).toStartWith(
      `Clipped text: \`.feature-card__code code\` in module "Feature Card" (${cardModuleId}) cuts <site-data>"$ caelo branch create pricing-refresh"</site-data> by `,
    );
    // Only "pricing-refresh" runs past the padding edge; "--sandbox" runs
    // into the pill's right padding, where it still shows.
    expect(message).toMatch(/by \d+px at 1280px and \d+px at 412px \(overflow-x: auto\)\./);
    const gate = await op<{ gate: { open: boolean; state: string } }>(
      HUMAN,
      "quality_audits.gate_status",
      {},
    );
    expect(gate.gate).toMatchObject({ open: false, state: "problems" });
  }, 60_000);

  it("measures again on a text-only Stage, so the open problem cannot vanish unfixed", async () => {
    if (!browser) return;
    const runId = await stage("text-only", false);
    const got = await op<AuditRead>(AI, "quality_audits.get", { deployRunId: runId });
    expect(got.run.classification.reasons.map((r) => r.rule)).toContain("previous_not_clean");
    expect(got.run.pageCount).toBe(1);
    expect(layoutFindings(got).map((f) => f.ruleId)).toEqual(["layout/clipped-text"]);
  }, 60_000);

  it("screenshot_page names the clipped element with its module, through the capture job", async () => {
    if (!browser) return;
    const shots = await createPlaywrightScreenshotter({ allowedHosts: [] });
    if (!shots) throw new Error("Chromium launched above but the screenshotter did not start");
    const objects = new Map<string, string>();
    const store: CaptureStore = {
      async writeInput(key, text) {
        objects.set(key, text);
      },
      signInput: async (key) => `https://storage.googleapis.com/capture/${key}?X-Goog-Signature=s`,
      signMedia: async (key) => `https://storage.googleapis.com/media/${key}?X-Goog-Signature=s`,
      readResult: async (key) => objects.get(key) ?? null,
      async remove(key) {
        objects.delete(key);
      },
    };
    // The "job" runs the capture task's real order handling in a real
    // browser; only Cloud Run and the bucket are faked.
    const launcher: CaptureLauncher = {
      label: "test capture job",
      async start(order) {
        const result = await runOrder(order, {
          open: async () => ({ ...shots, dispose: async () => undefined }),
          fetchFn: (async (u: string) => {
            const key = new URL(u).pathname.replace(/^\/capture\//, "");
            return new Response(objects.get(key) ?? "", { status: objects.has(key) ? 200 : 404 });
          }) as unknown as typeof fetch,
        });
        objects.set(order.resultKey, JSON.stringify(result));
        return "test-execution";
      },
      status: async () => ({ finished: true, failed: false }),
    };
    setExternalScreenshotterForTests(async () => {
      throw new Error("the admin must not start a browser when a capture job exists");
    });
    setCaptureBackendForTests({
      kind: "job",
      client: createCaptureClient({ launcher, store, sleep: async () => {} }),
    });
    resetPreviewScreenshotBudgetForTests();
    try {
      const r = await screenshotPageTool.handler(
        SYS,
        { pageId: homeId, selector: "#features" },
        { adapter, registry },
      );
      expect(r.ok).toBe(true);
      expect(r.content).toContain("Cut off at 1280px");
      expect(r.content).toMatch(
        new RegExp(
          `- clipped text: \`\\.feature-card__code code\` in module "Feature Card" \\(${cardModuleId}\\), \\d+px at 1280: <site-data>"\\$ caelo branch create pricing-refresh"</site-data>`,
        ),
      );
    } finally {
      await shots.dispose();
      setCaptureBackendForTests(null);
      setExternalScreenshotterForTests(null);
    }
  }, 60_000);

  it("clears once the pills wrap", async () => {
    if (!browser) return;
    await op(HUMAN, "modules.update", {
      moduleId: cardModuleId,
      css: `${CARD_CSS}\n${WRAPPED_CODE_CSS}`,
    });
    const runId = await stage("wrapped", true);
    const got = await op<AuditRead>(AI, "quality_audits.get", { deployRunId: runId });
    expect(got.run.errorMessage).toBeNull();
    expect(layoutFindings(got)).toEqual([]);
    expect(got.checks?.ran.find((c) => c.id === "layout")?.scope).toBe("rendered");
  }, 60_000);
});
