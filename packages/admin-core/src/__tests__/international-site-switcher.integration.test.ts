// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — international-site's language switcher on the published
 * site, end to end: real loader (the module template passes the checks
 * `modules.create` runs), real generator, real Postgres, Stage and Publish
 * live on the self-hosted publisher.
 *
 *   - the template copy placed on every page shows, per page, the
 *     published versions of its group with the current one marked;
 *   - an unpublished version is not linked (the build drops links to pages
 *     it does not ship);
 *   - `page_variants` has a draft: a renamed language reaches the Stage at
 *     once but the live page only with the next Publish live, and the
 *     plugin-data tick never touches it;
 *   - a row written before the `label` column is filled at the next boot
 *     (onActivate).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  drainChangeConsumers,
  resetPluginHost,
  resolveListSources,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { setDeployBridge } from "../ops/deploy.js";
import { runPluginDataBuildIfDue } from "../plugin-data/worker.js";
import { releaseProjectionForTests, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t1893-switcher",
};
const HUMAN: ExecutionContext = { ...SYS, actorKind: "human" };
const PFX = "t1893s-";
const SCHEMA = "plugin_international_site";

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot = "";
let restoreBase: (() => Promise<void>) | null = null;
let restoreLanguage: (() => Promise<void>) | null = null;
let prevEnv: Record<string, string | undefined> = {};
let styleBefore: string | null = null;
let homeBefore: string | null = null;
const page = { home: "", about: "", homeDe: "", aboutDe: "", aboutFr: "" };

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>, url = ADMIN_URL as string) {
  const sql = new SQL(url);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

/** A statement on the plugin's own tables, under its row policy (`caelo.plugin_id`). */
async function asPlugin<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  return sqlSystem(async (tx) => {
    await tx`SELECT set_config('caelo.plugin_id', (SELECT id::text FROM plugins WHERE slug = 'international-site'), true)`;
    return fn(tx);
  });
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  const pluginActors = `SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'international-site')`;
  const ourModules = `SELECT id FROM modules WHERE slug LIKE 'international-site-language-switcher%'`;
  await sqlSystem(async (tx) => {
    await tx.unsafe("DELETE FROM quality_audit_runs");
    await tx.unsafe("DELETE FROM plugin_data_stale_pages");
    await tx.unsafe("DELETE FROM deploy_runs");
    await tx.unsafe(
      `DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE '${PFX}%')`,
    );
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
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx.unsafe(`DELETE FROM pending_redirects WHERE actor_id IN (${pluginActors})`);
    await tx.unsafe(`DELETE FROM redirects WHERE created_by IN (${pluginActors})`);
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${pluginActors})`);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${pluginActors})`);
    await tx.unsafe(`DELETE FROM actors WHERE id IN (${pluginActors})`);
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'international-site'");
  });
}

async function op<T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, ctx, name, input);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function intl<T>(operationName: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.kind}: ${r.error.message}`);
  return r.value as T;
}

async function boot(): Promise<void> {
  const report = await bootstrap({
    infra: { adapter, registry, stagingAdapter, lockPluginRow },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
}

/** Stage (with its quality check passed) and, unless told not to, Publish live. */
async function stage(): Promise<string> {
  const staged = await op<{ runId: string }>(HUMAN, "deploy.trigger", {
    targetName: "staging",
    repoRoot: testRoot,
  });
  await sqlSystem(
    (tx) => tx`
      INSERT INTO quality_audit_runs (deploy_run_id, requested_by, status, classification, finished_at)
      VALUES (${staged.runId}::uuid, ${SYSTEM_ACTOR_ID}::uuid, 'passed',
              '{"auditNeeded":true,"reasons":[],"skipped":[]}'::jsonb, now())`,
  );
  return staged.runId;
}

async function publishLive(): Promise<void> {
  await op(HUMAN, "deploy.promote", {
    fromTarget: "staging",
    toTarget: "production",
    repoRoot: testRoot,
  });
}

/** The built HTML of `pageId` in an environment's current output. */
async function built(env: "staging" | "production", pageId: string): Promise<string> {
  const dir = join(testRoot, "output", env, "current");
  const manifest = JSON.parse(await readFile(join(dir, "routing-manifest.json"), "utf8")) as {
    pages: { pageId?: string; outputPath: string }[];
  };
  const entry = manifest.pages.find((p) => p.pageId === pageId);
  if (!entry) throw new Error(`page ${pageId} is not in the ${env} routing manifest`);
  return readFile(join(dir, entry.outputPath), "utf8");
}

/** The switcher's links on a built page: `[hreflang, href, label, current]`. */
function switcherOf(html: string): Array<[string, string, string, boolean]> {
  const nav = /<nav class="language-switcher"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1];
  if (nav === undefined) throw new Error("no language switcher on the page");
  return [
    ...nav.matchAll(/<a href="([^"]*)" hreflang="([^"]*)"( aria-current="page")?>([^<]*)<\/a>/g),
  ].map((m) => [m[2] ?? "", m[1] ?? "", m[4] ?? "", m[3] !== undefined]);
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  await cleanup();
  testRoot = await mkdtemp(join(tmpdir(), "caelo-t1893s-"));
  prevEnv = {
    CAELO_OUTPUT_ROOT: process.env.CAELO_OUTPUT_ROOT,
    CAELO_SKIP_STAGING_SERVE_CHECK: process.env.CAELO_SKIP_STAGING_SERVE_CHECK,
  };
  process.env.CAELO_OUTPUT_ROOT = testRoot;
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  restoreBase = await pinSiteBaseUrl(ADMIN_URL as string, "https://example.com");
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
  });
  // The loader runs the template through the checks modules.create runs.
  await boot();

  const { templateId } = await op<{ templateId: string }>(SYS, "templates.create", {
    pageType: "home",
    slug: `${PFX}tpl`,
    displayName: "T1893s",
    html: `<!doctype html><html lang="en"><head><title>x</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>`,
  });
  await op(SYS, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  for (const [key, slug] of [
    ["home", `${PFX}home`],
    ["about", `${PFX}about`],
  ] as const) {
    page[key] = (
      await op<{ pageId: string }>(SYS, "pages.create", { slug, title: key, templateId })
    ).pageId;
  }
  await op(SYS, "pages.set_home_page", { pageId: page.home });

  await intl("set_locales", {
    locales: [
      { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
      { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
      { code: "fr", displayName: "Français", urlStrategy: "subdirectory", isDefault: false },
    ],
  });
  page.homeDe = (
    await intl<{ pageId: string }>("create_variant", { sourcePageId: page.home, localeCode: "de" })
  ).pageId;
  page.aboutDe = (
    await intl<{ pageId: string }>("create_variant", {
      sourcePageId: page.about,
      localeCode: "de",
      slug: `${PFX}ueber-uns`,
    })
  ).pageId;
  page.aboutFr = (
    await intl<{ pageId: string }>("create_variant", {
      sourcePageId: page.about,
      localeCode: "fr",
      slug: `${PFX}a-propos`,
    })
  ).pageId;

  // The AI's path (skill add-language, step 6): copy the plugin's template
  // and place it; here on every page of the template.
  await op(HUMAN, "modules.insert_from_plugin_template", {
    plugin: "international-site",
    template: "language-switcher",
    displayName: "Language switch",
    place: {
      target: { kind: "pages", pageIds: Object.values(page) },
      blockName: "content",
      position: "bottom",
    },
  });

  // fr stays a draft.
  const live = [page.home, page.about, page.homeDe, page.aboutDe];
  for (const pageId of live) await op(SYS, "pages.set_status", { pageId, status: "published" });
  await op(SYS, "pages_seo.autofill_many", {
    items: live.map((pageId) => ({ pageId, metaDescription: "A page of the switcher suite." })),
  });
  for (const r of await drainChangeConsumers({ adapter, registry }))
    if (r.error) throw new Error(`${r.slug}: ${r.error}`);
  await releaseProjectionForTests(adapter, stagingAdapter);
  await stage();
  await publishLive();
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

describe("epic #1893 — the language switcher through Stage and Publish live", () => {
  it("each live page lists its published versions, the current one marked", async () => {
    const about = switcherOf(await built("production", page.about));
    const sorted = (links: typeof about) => [...links].sort((a, b) => a[0].localeCompare(b[0]));
    expect(sorted(about)).toEqual([
      ["de", `/de/${PFX}ueber-uns/`, "Deutsch", false],
      ["en", `/${PFX}about/`, "English", true],
    ]);
    expect(sorted(switcherOf(await built("production", page.aboutDe)))).toEqual([
      ["de", `/de/${PFX}ueber-uns/`, "Deutsch", true],
      ["en", `/${PFX}about/`, "English", false],
    ]);
    expect(sorted(switcherOf(await built("production", page.homeDe)))).toEqual([
      ["de", "/de/", "Deutsch", true],
      ["en", "/", "English", false],
    ]);
    // No plugin code renders it: no region markers, no bake.
    expect(await built("production", page.about)).not.toContain("data-caelo-plugin=");
  });

  it("an unpublished version is not linked, and is not built", async () => {
    const about = await built("production", page.about);
    expect(about).not.toContain('hreflang="fr"');
    expect(about).not.toContain(`${PFX}a-propos`);
    expect(existsSync(join(testRoot, "output", "production", "current", "fr"))).toBe(false);
  });

  it("a renamed language reaches the Stage at once and the live page only with Publish live", async () => {
    await intl("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "German", urlStrategy: "subdirectory", isDefault: false },
        { code: "fr", displayName: "Français", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    // set_locales relabelled the language's rows with it.
    const labels = (await asPlugin(
      (tx) =>
        tx`SELECT DISTINCT label FROM ${tx(SCHEMA)}.page_variants WHERE locale_code = 'de' AND caelo_chat_branch_id IS NULL`,
    )) as { label: string }[];
    expect(labels.map((r) => r.label)).toEqual(["German"]);

    // Between releases nothing changes the live switcher: no region, so
    // the plugin-data tick has nothing to render again.
    const tick = await runPluginDataBuildIfDue({
      adapter,
      registry,
      minIntervalSeconds: 0,
      repoRoot: testRoot,
    });
    expect(["nothing_pending", "unchanged"]).toContain(tick.outcome);
    expect(await built("production", page.about)).toContain(">Deutsch</a>");

    await stage();
    expect(await built("staging", page.about)).toContain(">German</a>");
    expect(await built("production", page.about)).toContain(">Deutsch</a>");

    await publishLive();
    const live = await built("production", page.about);
    expect(live).toContain(">German</a>");
    expect(live).not.toContain(">Deutsch</a>");
  }, 300_000);

  it("a row written before the label column is filled at the next boot", async () => {
    await asPlugin(
      (tx) =>
        tx`UPDATE ${tx(SCHEMA)}.page_variants SET label = NULL WHERE page_id = ${page.aboutDe}::uuid`,
    );
    resetPluginHost();
    await boot();
    const rows = (await asPlugin(
      (tx) =>
        tx`SELECT label FROM ${tx(SCHEMA)}.page_variants WHERE page_id = ${page.aboutDe}::uuid`,
    )) as { label: string | null }[];
    expect(rows.map((r) => r.label)).toEqual(["German"]);
  }, 120_000);

  it("links a version on another host absolutely: a subdomain and a domain language", async () => {
    await intl("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "German", urlStrategy: "subdirectory", isDefault: false },
        { code: "fr", displayName: "Français", urlStrategy: "subdirectory", isDefault: false },
        {
          code: "it",
          displayName: "Italiano",
          urlStrategy: "subdomain",
          urlHost: "it.example.com",
          isDefault: false,
        },
        {
          code: "es",
          displayName: "Español",
          urlStrategy: "domain",
          urlHost: "example.es",
          isDefault: false,
        },
      ],
    });
    const aboutIt = (
      await intl<{ pageId: string }>("create_variant", {
        sourcePageId: page.about,
        localeCode: "it",
        slug: `${PFX}chi-siamo`,
      })
    ).pageId;
    const aboutEs = (
      await intl<{ pageId: string }>("create_variant", {
        sourcePageId: page.about,
        localeCode: "es",
        slug: `${PFX}sobre-nosotros`,
      })
    ).pageId;
    for (const pageId of [aboutIt, aboutEs])
      await op(SYS, "pages.set_status", { pageId, status: "published" });
    await op(SYS, "pages_seo.autofill_many", {
      items: [aboutIt, aboutEs].map((pageId) => ({
        pageId,
        metaDescription: "A page of the switcher suite.",
      })),
    });
    for (const r of await drainChangeConsumers({ adapter, registry }))
      if (r.error) throw new Error(`${r.slug}: ${r.error}`);
    await stage();
    await publishLive();
    const byLang = (links: ReturnType<typeof switcherOf>) =>
      Object.fromEntries(links.map(([lang, href]) => [lang, href]));

    // On the site's own host: the subdirectory language stays a path, the
    // languages on their own hosts are absolute.
    expect(byLang(switcherOf(await built("production", page.about)))).toEqual({
      en: `/${PFX}about/`,
      de: `/de/${PFX}ueber-uns/`,
      it: `https://it.example.com/${PFX}chi-siamo/`,
      es: `https://example.es/${PFX}sobre-nosotros/`,
    });
    // On the subdomain: its own link stays a path, every other is absolute.
    expect(byLang(switcherOf(await built("production", aboutIt)))).toEqual({
      en: `https://example.com/${PFX}about/`,
      de: `https://example.com/de/${PFX}ueber-uns/`,
      it: `/${PFX}chi-siamo/`,
      es: `https://example.es/${PFX}sobre-nosotros/`,
    });
    // On the domain: the same.
    expect(byLang(switcherOf(await built("production", aboutEs)))).toEqual({
      en: `https://example.com/${PFX}about/`,
      de: `https://example.com/de/${PFX}ueber-uns/`,
      it: `https://it.example.com/${PFX}chi-siamo/`,
      es: `/${PFX}sobre-nosotros/`,
    });
  }, 300_000);

  it("a chat's preview stops linking a version the chat deleted; the main line still links it", async () => {
    const session = await op<{ chatBranchId: string }>(SYS, "chat.create_session", {
      isolation: "experiment",
      title: `${PFX}preview-delete`,
    });
    const chat: ExecutionContext = {
      actorId: "00000000-0000-0000-0000-000000000a1a",
      actorKind: "ai",
      requestId: "t1893s-preview-delete",
      chatBranchId: session.chatBranchId,
    };
    await op(chat, "pages.delete", { pageId: page.aboutDe });
    const langs = async (chatBranchId: string | null) => {
      const sources = await resolveListSources([page.about], { chatBranchId }, "directory", "read");
      const entries = (sources.get(page.about)?.language_links ?? []) as Array<{
        values: Record<string, unknown>;
      }>;
      // Each value is the plugin's (a checked plugin value); its text is the language code.
      return entries
        .map((e) => /"value":"([a-z]+)"/.exec(JSON.stringify(e.values.locale))?.[1] ?? "")
        .sort();
    };
    expect(await langs(null)).toContain("de");
    const inChat = await langs(session.chatBranchId);
    expect(inChat).toContain("en");
    expect(inChat).not.toContain("de");
  }, 120_000);

  it("a chat's preview of a version the chat created lists its language group (review of #1944)", async () => {
    // The new version's membership exists only on the chat's branch: the
    // preview finds its group there, then the group's rows on the main line.
    const session = await op<{ chatBranchId: string; chatSessionId: string }>(
      SYS,
      "chat.create_session",
      { isolation: "experiment", title: `${PFX}preview-create` },
    );
    // The chat acts for an Owner: create_variant needs content.write.
    const owner = crypto.randomUUID();
    await sqlSystem(async (tx) => {
      await tx`INSERT INTO actors (id, kind, display_name) VALUES (${owner}::uuid, 'human', 'Owner')`;
      await tx`INSERT INTO users (id, email, password_hash) VALUES (${owner}::uuid, ${`${owner}@t1944.test`}, 'test-only')`;
      await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${owner}::uuid, id FROM roles WHERE name = 'owner'`;
    });
    const created = await runPluginOperation({
      invocation: {
        origin: "chat",
        actorId: "00000000-0000-0000-0000-000000000a1a",
        operatorActorId: owner,
        chatBranchId: session.chatBranchId,
        chatTaskId: session.chatSessionId,
      },
      pluginSlug: "international-site",
      operationName: "create_variant",
      args: { sourcePageId: page.home, localeCode: "fr" },
    });
    if (!created.ok) throw new Error(`create_variant: ${created.error.message}`);
    const homeFr = (created.value as { pageId: string }).pageId;
    const sources = await resolveListSources(
      [homeFr],
      { chatBranchId: session.chatBranchId },
      "directory",
      "read",
    );
    const entries = (sources.get(homeFr)?.language_links ?? []) as Array<{
      values: Record<string, unknown>;
    }>;
    const langs = entries
      .map((e) => /"value":"([a-z]+)"/.exec(JSON.stringify(e.values.locale))?.[1] ?? "")
      .sort();
    expect(langs).toContain("en");
    expect(langs).toContain("de");
  }, 120_000);

  it("the site's 404 page is no version: nobody links it, and it lists no versions (#1305)", async () => {
    const notFound = (
      await op<{ pageId: string }>(SYS, "pages.create", {
        slug: `${PFX}not-found`,
        title: "Not found",
        templateId: (
          await sqlSystem(
            (tx) => tx`SELECT id::text AS id FROM templates WHERE slug = ${`${PFX}tpl`}`,
          )
        )[0]?.id,
      })
    ).pageId;
    const notFoundDe = (
      await intl<{ pageId: string }>("create_variant", {
        sourcePageId: notFound,
        localeCode: "de",
        slug: `${PFX}nicht-gefunden`,
      })
    ).pageId;
    const notFoundFr = (
      await intl<{ pageId: string }>("create_variant", {
        sourcePageId: notFound,
        localeCode: "fr",
        slug: `${PFX}introuvable`,
      })
    ).pageId;
    const group = [notFound, notFoundDe, notFoundFr];
    await op(HUMAN, "modules.insert_from_plugin_template", {
      plugin: "international-site",
      template: "language-switcher",
      displayName: "Language switch (404)",
      place: {
        target: { kind: "pages", pageIds: group },
        blockName: "content",
        position: "bottom",
      },
    });
    for (const pageId of group) await op(SYS, "pages.set_status", { pageId, status: "published" });
    await op(SYS, "pages_seo.autofill_many", {
      items: group.map((pageId) => ({ pageId, metaDescription: "A page of the switcher suite." })),
    });
    await op(SYS, "pages.set_not_found_page", { pageId: notFound });
    for (const r of await drainChangeConsumers({ adapter, registry }))
      if (r.error) throw new Error(`${r.slug}: ${r.error}`);
    await stage();
    await publishLive();
    try {
      // Its versions link each other, never the 404 page (no address of its own).
      const de = switcherOf(await built("production", notFoundDe));
      expect(de.map(([lang]) => lang).sort()).toEqual(["de", "fr"]);
      // The 404 page itself (shipped as /404.html) lists none.
      const page404 = await readFile(
        join(testRoot, "output", "production", "current", "404.html"),
        "utf8",
      );
      expect(switcherOf(page404)).toEqual([]);
    } finally {
      await sqlSystem((tx) => tx`UPDATE site_defaults SET not_found_page_id = NULL WHERE id = 1`);
    }
  }, 300_000);
});
