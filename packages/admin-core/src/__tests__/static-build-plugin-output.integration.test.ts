// SPDX-License-Identifier: MPL-2.0

/**
 * #605 — plugin output reaches the PUBLISHED site.
 *
 * Runs the real deploy path: `deploy.trigger` spawns the static generator
 * subprocess (apps/static-generator/src/cli.ts). The plugin host lives in
 * this process (the admin's role); the subprocess asks it for every
 * plugin answer over its stdio. Before #605 the subprocess consulted its
 * own empty plugin registries, so published pages had no hreflang, no
 * language switcher, raw `{{#consent_categories}}` markers, no consent
 * runtime and un-withheld embeds — while the editor preview (in-process)
 * showed all of it.
 *
 * With international-site and consent-manager active, the production
 * build must carry: hreflang + x-default and the per-language document
 * language (head contributions), the language switcher (data list AND
 * staticRender), the consent categories (data list), the consent runtime
 * (client assets) and the withheld YouTube embed (module deferral). And a
 * build that would still ship a raw plugin data-list marker fails loudly.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import commentsPlugin from "@caelo-cms/plugin-comments";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import {
  bootstrap,
  deregisterPlugin,
  drainChangeConsumers,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setDeployBridge } from "../ops/deploy.js";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { openQualityGate } from "./fixtures/quality-gate.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";
import { wholeSitemap } from "./fixtures/sitemap.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t605" };
const OWNER_ID = crypto.randomUUID();
const OWNER: ExecutionContext = { actorId: OWNER_ID, actorKind: "human", requestId: "t605" };
const BASE = "https://example.com";
const PFX = "t605-";

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot = "";
let restoreBase: (() => Promise<void>) | null = null;
let restoreLanguage: (() => Promise<void>) | null = null;
let prevEnv: Record<string, string | undefined> = {};
let homeId = "";
let aboutId = "";
let homeDeId = "";
let aboutDeId = "";
let styleBefore: string | null = null;
let homeBefore: string | null = null;

async function sqlSystem<T>(
  fn: (tx: Bun.SQL) => Promise<T>,
  url = ADMIN_URL as string,
): Promise<T> {
  const sql = new SQL(url);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  const pluginActors = (slug: string) =>
    `SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${slug}')`;
  const ourModules = `SELECT id FROM modules WHERE slug LIKE '${PFX}%' OR slug = 'consent-placeholder'`;
  await sqlSystem(async (tx) => {
    // Site data first: plugin actors wrote some of it (variants, redirects).
    await tx.unsafe(
      `DELETE FROM comment_archive WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE '${PFX}%')`,
    );
    await tx.unsafe("DELETE FROM quality_audit_runs");
    await tx.unsafe("DELETE FROM deploy_runs");
    await tx.unsafe(
      `DELETE FROM page_modules WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE '${PFX}%')`,
    );
    await tx.unsafe(`DELETE FROM pages WHERE slug LIKE '${PFX}%'`);
    await tx.unsafe(`DELETE FROM content_instance_snapshots WHERE content_instance_id IN (
      SELECT id FROM content_instances WHERE module_id IN (${ourModules}))`);
    await tx.unsafe(`DELETE FROM content_instances WHERE module_id IN (${ourModules})`);
    await tx.unsafe(`DELETE FROM module_snapshots WHERE module_id IN (${ourModules})`);
    await tx.unsafe(`DELETE FROM modules WHERE id IN (${ourModules})`);
    await tx.unsafe(
      `DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}%')`,
    );
    await tx.unsafe(`DELETE FROM templates WHERE slug LIKE '${PFX}%'`);
    for (const slug of ["international-site", "consent-manager", "comments"]) {
      await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${slug.replace("-", "_")}" CASCADE`);
      await tx.unsafe(
        `DELETE FROM static_bakes WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${slug}')`,
      );
      await tx.unsafe(`DELETE FROM pending_redirects WHERE actor_id IN (${pluginActors(slug)})`);
      await tx.unsafe(`DELETE FROM redirects WHERE created_by IN (${pluginActors(slug)})`);
      await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${pluginActors(slug)})`);
      await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${pluginActors(slug)})`);
      await tx.unsafe(`DELETE FROM actors WHERE id IN (${pluginActors(slug)})`);
      await tx.unsafe(`DELETE FROM plugins WHERE slug = '${slug}'`);
    }
    await tx.unsafe(`DELETE FROM user_roles WHERE user_id = '${OWNER_ID}'::uuid`);
    await tx.unsafe(`DELETE FROM users WHERE id = '${OWNER_ID}'::uuid`);
  });
  for (const url of [PUBLIC_URL, STAGING_URL] as string[]) {
    await sqlSystem(async (tx) => {
      for (const slug of ["international_site", "consent_manager", "comments"]) {
        await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${slug}" CASCADE`);
      }
    }, url);
  }
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function pluginOp<T>(pluginSlug: string, operationName: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug,
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.kind}: ${r.error.message}`);
  return r.value as T;
}

async function module(slug: string, html: string, fields: unknown[] = []): Promise<string> {
  return (
    await op<{ moduleId: string }>(SYS, "modules.create", {
      slug,
      displayName: slug,
      html,
      css: "",
      js: "",
      fields,
    })
  ).moduleId;
}

/** The language-switcher placeholder staticRender fills, one per page. */
const switcherPlaceholder = (pageId: string) =>
  `<div data-caelo-plugin="international-site" data-page-id="${pageId}"><!-- loads here --></div>`;

function published(rel: string): string {
  const file = join(testRoot, "output", "production", "current", rel);
  if (!existsSync(file)) throw new Error(`not published: ${rel}`);
  return readFileSync(file, "utf8");
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  await cleanup();
  testRoot = await mkdtemp(join(tmpdir(), "caelo-t605-"));
  prevEnv = {
    CAELO_OUTPUT_ROOT: process.env.CAELO_OUTPUT_ROOT,
    CAELO_SKIP_STAGING_SERVE_CHECK: process.env.CAELO_SKIP_STAGING_SERVE_CHECK,
  };
  process.env.CAELO_OUTPUT_ROOT = testRoot;
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  restoreBase = await pinSiteBaseUrl(ADMIN_URL as string, BASE);
  restoreLanguage = await pinSiteLanguage(ADMIN_URL as string, "en");
  await sqlSystem(async (tx) => {
    const rows =
      (await tx`SELECT page_url_style FROM deploy_targets WHERE name = 'production'`) as {
        page_url_style: string;
      }[];
    styleBefore = rows[0]?.page_url_style ?? null;
    await tx`UPDATE deploy_targets SET page_url_style = 'directory' WHERE name IN ('production', 'staging')`;
    const home = (await tx`SELECT home_page_id::text AS id FROM site_defaults WHERE id = 1`) as {
      id: string | null;
    }[];
    homeBefore = home[0]?.id ?? null;
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${OWNER_ID}::uuid, 'human', 't605 owner')
             ON CONFLICT (id) DO NOTHING`;
    await tx`INSERT INTO users (id, email, password_hash) VALUES (${OWNER_ID}::uuid, ${`${OWNER_ID}@example.test`}, 'x')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${OWNER_ID}::uuid, id FROM roles WHERE name = 'owner'`;
  });

  const report = await bootstrap({
    // A Stage clears the plugins' staging inbox, so the host needs the
    // staging database like the admin's (#1329).
    infra: { adapter, registry, stagingAdapter, lockPluginRow },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [
      { definition: intlPlugin },
      { definition: consentPlugin },
      { definition: commentsPlugin },
    ],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));

  const { templateId } = await op<{ templateId: string }>(SYS, "templates.create", {
    pageType: "home",
    slug: `${PFX}tpl`,
    displayName: "T605",
    html: `<!doctype html><html lang="en"><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
  });
  await op(SYS, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });

  // The placeholder consent-manager renders a withheld module with.
  await module(
    "consent-placeholder",
    '<div class="cp"><p>{{notice}}</p><button data-consent-open>Choose</button></div>',
    [
      {
        name: "notice",
        kind: "text",
        label: "Notice",
        default: "This content needs your consent.",
      },
    ],
  );
  const switcherList = await module(
    `${PFX}langs`,
    '<ul class="t605-langs">{{#language_links}}<li><a href="{{href}}" hreflang="{{locale}}">{{label}}</a></li>{{/language_links}}</ul>',
  );
  const banner = await module(
    `${PFX}banner`,
    '<div data-consent-banner>{{#consent_categories}}<label><input type="checkbox" data-consent-category="{{key}}"> {{label}}</label>{{/consent_categories}}<button data-consent-accept-all>Accept</button><button data-consent-reject-all>Reject</button></div>',
  );
  const video = await module(
    `${PFX}video`,
    '<iframe src="https://www.youtube.com/embed/abc"></iframe>',
  );

  homeId = (
    await op<{ pageId: string }>(SYS, "pages.create", {
      slug: `${PFX}home`,
      title: "Home",
      templateId,
    })
  ).pageId;
  await op(SYS, "pages.set_home_page", { pageId: homeId });
  aboutId = (
    await op<{ pageId: string }>(SYS, "pages.create", {
      slug: `${PFX}about`,
      title: "About",
      templateId,
    })
  ).pageId;
  // #1511 — ONE comments module for every page: `{{page.id}}` names the
  // rendering page, so each page (and each language version copied from it)
  // bakes its own thread.
  const comments = await module(
    `${PFX}comments`,
    '<section data-comments><div data-caelo-plugin="comments" data-page-id="{{page.id}}"></div></section>',
  );
  for (const pageId of [homeId, aboutId]) {
    const placeholder = await module(
      `${PFX}switch-${pageId.slice(0, 8)}`,
      switcherPlaceholder(pageId),
    );
    await op(SYS, "pages.set_modules", {
      pageId,
      blocks: [
        { blockName: "content", moduleIds: [switcherList, placeholder, banner, video, comments] },
      ],
    });
  }
  // #1169 — a thread longer than the bake on one page, a short one on the other.
  await sqlSystem(async (tx) => {
    await tx`
      INSERT INTO comment_archive (public_row_id, page_id, author_name, content, status, submitted_at)
      SELECT gen_random_uuid(), ${aboutId}::uuid, 'Reader ' || n, 'Thread', 'approved', now()
      FROM generate_series(1, 60) n`;
  });

  await pluginOp("international-site", "set_locales", {
    locales: [
      { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
      { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
    ],
  });
  homeDeId = (
    await pluginOp<{ pageId: string }>("international-site", "create_variant", {
      sourcePageId: homeId,
      localeCode: "de",
    })
  ).pageId;
  aboutDeId = (
    await pluginOp<{ pageId: string }>("international-site", "create_variant", {
      sourcePageId: aboutId,
      localeCode: "de",
      slug: `${PFX}ueber-uns`,
    })
  ).pageId;
  for (const pageId of [homeId, aboutId, homeDeId, aboutDeId]) {
    await op(SYS, "pages.set_status", { pageId, status: "published" });
  }
  // #1511 — the German version's own thread, dated in German.
  await sqlSystem(async (tx) => {
    await tx`
      INSERT INTO comment_archive (public_row_id, page_id, author_name, content, status, submitted_at)
      VALUES (gen_random_uuid(), ${aboutDeId}::uuid, 'Leserin', 'Danke', 'approved', '2026-03-05T10:00:00Z')`;
  });
  // Builds refuse published pages without a meta description.
  await op(SYS, "pages_seo.autofill_many", {
    items: [homeId, aboutId, homeDeId, aboutDeId].map((pageId) => ({
      pageId,
      metaDescription: "A page of the plugin output suite.",
    })),
  });
  // consent-manager judges embeds at render time; the content feed's draft
  // feed records them (its full pass, then the batches, #1843).
  for (const r of await drainChangeConsumers({ adapter, registry }))
    if (r.error) throw new Error(`${r.slug}: ${r.error}`);

  // The real deploy path: a staged build, its (fixture) quality check,
  // then a production build — both through the generator subprocess.
  await op(OWNER, "deploy.trigger", { targetName: "staging", repoRoot: testRoot });
  await openQualityGate(adapter);
  await op(OWNER, "deploy.trigger", { targetName: "production", repoRoot: testRoot });
}, 300_000);

afterAll(async () => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await sqlSystem(async (tx) => {
    if (styleBefore) {
      await tx`UPDATE deploy_targets SET page_url_style = ${styleBefore} WHERE name IN ('production', 'staging')`;
    }
    await tx`UPDATE site_defaults SET home_page_id = ${homeBefore} WHERE id = 1`;
  });
  await cleanup();
  await restoreBase?.();
  await restoreLanguage?.();
  await rm(testRoot, { recursive: true, force: true });
  await adapter.close();
  await stagingAdapter.close();
});

describe("a comment thread on the published page (#1169)", () => {
  it("bakes the window with its count and links the client before the consent runtime", () => {
    const html = published("t605-about/index.html");
    expect([...html.matchAll(/<article /g)]).toHaveLength(50);
    expect(html).toMatch(/<div data-comment-thread data-cursor="[^"]+" data-total="60">/);
    // #1511 — dates in the page's language (the site language here), as text crawlers read.
    expect(html).toMatch(/<time datetime="[^"]+">[A-Z][a-z]+ \d{1,2}, \d{4}<\/time>/);
    expect(html).toMatch(/data-caelo-plugin="comments"[^>]*data-baked-at="/);

    // Both deferred, comments first: why its client waits for DOMContentLoaded.
    const scripts = [...html.matchAll(/<script defer src="([^"]+)" data-caelo-plugin="([^"]+)"/g)];
    const slugs = scripts.map((m) => m[2]);
    expect(slugs.indexOf("comments")).toBeGreaterThanOrEqual(0);
    expect(slugs.indexOf("comments")).toBeLessThan(slugs.indexOf("consent-manager"));
  });

  it("publishes the client it links, and it asks the visitor feed", () => {
    const html = published("t605-about/index.html");
    const src = /<script defer src="\/([^"]+)" data-caelo-plugin="comments"/.exec(html)?.[1];
    if (!src) throw new Error("no comments script linked");
    const client = published(src);
    expect(client).toContain('"/api/plugin/comments/"');
    expect(client).toContain('"list_approved"');
  });

  it("one shared module bakes each page's own thread, dated in that page's language (#1511)", () => {
    const de = published(`de/${PFX}ueber-uns/index.html`);
    expect(de).toMatch(/<html[^>]* lang="de"/);
    expect(de).toContain(`data-caelo-plugin="comments" data-page-id="${aboutDeId}"`);
    expect(de).toContain('<span class="comment-author">Leserin</span>');
    expect(de).toContain('<time datetime="2026-03-05T10:00:00.000Z">5. März 2026</time>');
    // The English page's comments stay on the English page.
    expect(de).not.toContain("Reader 1<");
    expect(published("t605-about/index.html")).not.toContain("Leserin");
    // No placeholder is left unbaked, and no template text reaches visitors.
    expect(de).not.toContain("{{page.id}}");
  });

  it("links the client on a page without comments too, where it stops at once", () => {
    const home = published("index.html");
    expect(home).toContain('data-caelo-plugin="comments"');
  });
});

describe("#605 — the published site carries every plugin's output", () => {
  it("hreflang alternates, x-default and the page language (head contributions)", async () => {
    const de = published(`de/${PFX}ueber-uns/index.html`);
    expect(de).toContain(`<link rel="alternate" hreflang="en" href="${BASE}/${PFX}about/"`);
    expect(de).toContain(`<link rel="alternate" hreflang="de" href="${BASE}/de/${PFX}ueber-uns/"`);
    expect(de).toContain(`<link rel="alternate" hreflang="x-default" href="${BASE}/${PFX}about/"`);
    expect(de).toMatch(/<html[^>]* lang="de"/);
    const home = published("index.html");
    expect(home).toContain(`<link rel="alternate" hreflang="de" href="${BASE}/de/"`);
    const sitemap = (await wholeSitemap(join(testRoot, "output", "production", "current"))) ?? "";
    expect(sitemap).toContain(`hreflang="de"`);
  });

  it("the language switcher: the data list and the staticRender placeholder", () => {
    const about = published(`${PFX}about/index.html`);
    expect(about).toContain(`<a href="${BASE}/de/${PFX}ueber-uns/" hreflang="de">Deutsch</a>`);
    expect(about).toContain('<nav class="caelo-language-selector" aria-label="Language">');
    expect(about).toContain(`href="${BASE}/de/${PFX}ueber-uns/" hreflang="de"`);
  });

  it("#1220 — the bake cache is written over the build's own transaction", async () => {
    // The generator's build transaction is on the long-transaction
    // allowlist only: a bake-cache read or write in a transaction of its
    // own would be a nested checkout and fail the builds above.
    const rows = (await sqlSystem(
      (tx) => tx`
        SELECT b.rendered_html FROM static_bakes b JOIN plugins p ON p.id = b.plugin_id
        WHERE p.slug = 'international-site'
      `,
    )) as unknown as { rendered_html: string }[];
    expect(rows.some((r) => r.rendered_html.includes('class="caelo-language-selector"'))).toBe(
      true,
    );
  });

  it("the consent banner's categories, runtime and withheld embed", () => {
    const home = published("index.html");
    expect(home).toContain('data-consent-category="necessary"');
    expect(home).toContain('data-consent-category="marketing"');
    const runtime = /<script[^>]+src="(\/_caelo\/plugin\/consent-manager\/[^"]+\.js)"/.exec(home);
    expect(runtime?.[1]).toBeDefined();
    const runtimeFile = published((runtime?.[1] ?? "").replace(/^\//, ""));
    // #1729 C1 — the runtime is one reviewed file; what it needs of this
    // build (the endpoint, the categories) is the page's build data block.
    expect(runtimeFile).toContain('data-caelo-plugin-data="consent-manager"');
    const data =
      /<script type="application\/json" data-caelo-plugin-data="consent-manager">([^<]*)<\/script>/.exec(
        home,
      );
    expect(data?.[1]).toBeDefined();
    const buildData = JSON.parse(data?.[1] ?? "null") as { recordEndpoint?: string };
    expect(buildData.recordEndpoint).toBe("/api/plugin/consent-manager/record_consent");
    // The runtime's few CSS rules ride inline, so they do not block first
    // paint (#1124).
    expect(home).toContain(
      '<style data-caelo-plugin="consent-manager">\nhtml:not(.caelo-consent-ask):not(.caelo-consent-open) [data-consent-banner]{display:none}',
    );
    expect(home).not.toMatch(/<link[^>]+href="\/_caelo\/plugin\/consent-manager\/[^"]+\.css"/);
    expect(home).toContain('data-caelo-deferred="consent-manager"');
    expect(home.indexOf("youtube.com/embed")).toBeGreaterThan(
      home.indexOf("<template data-caelo-deferred-content>"),
    );
  });

  it("no raw plugin data-list marker survives on any published page", () => {
    for (const rel of [
      "index.html",
      `${PFX}about/index.html`,
      "de/index.html",
      `de/${PFX}ueber-uns/index.html`,
    ]) {
      expect(published(rel)).not.toMatch(/\{\{[#^/]\s*(language_links|consent_categories)/);
    }
  });

  it("an Owner's hot disable: the plugin's list is dormant, the build names it", async () => {
    // The real UI path (/settings/plugins → plugins.disable): the plugin
    // stays loaded until a restart, but nothing may call it any more —
    // the build must not die on "PluginDisabled", it must say which
    // pages still iterate the switched-off plugin's list. #1604 — a Stage
    // goes through and reports them; Publish live refuses that build.
    await op(OWNER, "plugins.disable", { slug: "consent-manager" });
    const r = await execute(registry, adapter, OWNER, "deploy.trigger", {
      targetName: "staging",
      repoRoot: testRoot,
    });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const report = (r.value as { renderReport: { aiText: string } | null }).renderReport;
    // The module iterates the plugin's list source: the report names
    // page, module and the switched-off plugin (epic #1107).
    expect(report?.aiText).toContain(
      "list-source-unavailable:consent_categories plugin=consent-manager",
    );
    expect(report?.aiText).toContain("list_plugins");
    expect(JSON.stringify(r)).not.toContain("PluginDisabled");
  });

  it("after a restart without the plugin: the declared list is dormant too", async () => {
    deregisterPlugin("consent-manager");
    const r = await execute(registry, adapter, OWNER, "deploy.trigger", {
      targetName: "staging",
      repoRoot: testRoot,
    });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    const report = (r.value as { renderReport: { aiText: string } | null }).renderReport;
    expect(report?.aiText).toContain("consent_categories");
  });
});
