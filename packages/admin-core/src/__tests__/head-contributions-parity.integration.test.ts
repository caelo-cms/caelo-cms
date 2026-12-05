// SPDX-License-Identifier: MPL-2.0

/**
 * #391 — the parity guarantee, end to end: the admin preview and the
 * static generator's seo-pass compose plugin head contributions through
 * the SAME code path (collectContributions + composeHeadBlock), so the
 * contributed block in the preview HTML is byte-identical to what the
 * generator injects — and the sitemap carries contributed alternates
 * and honours exclusions. The document language (`<html lang>`) rides
 * the same contributions: a plugin-contributed per-page language wins,
 * every other page carries the stored site language — on both surfaces.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  localBuildPluginServices,
  type ResolvedHeadEntry,
  renderHeadEntries,
  resetPluginHost,
} from "@caelo-cms/plugin-host";
import { definePlugin, type HeadEntry } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { buildRobotsTxtWithSitemap } from "@caelo-cms/static-generator";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";
import { runSeoPass } from "./fixtures/seo-pass.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";
import { wholeSitemap } from "./fixtures/sitemap.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS_CTX: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t391p",
};

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let pageId = "";
let plainPageId = "";
let buildDir = "";
/** Stored site language for the run; deliberately not `en` so a
 *  hard-coded language could not pass the assertions. */
const SITE_LANGUAGE = "fr";
/** What the test plugin contributes for `pageId` only. */
const CONTRIBUTED_LANGUAGE = "de-AT";

/**
 * What the test plugin answers for `pageId` (#1729: alternates name pages
 * by id), and what core renders of it: the URLs it builds.
 */
const entries = (): HeadEntry[] => [
  { kind: "link", rel: "alternate", hreflang: "de", pageId: plainPageId },
  { kind: "link", rel: "alternate", hreflang: "x-default", pageId },
  { kind: "meta", property: "og:locale", content: "de_AT" },
];
const RESOLVED: ResolvedHeadEntry[] = [
  { kind: "link", rel: "alternate", hreflang: "de", href: "https://example.com/t391p-plain/" },
  {
    kind: "link",
    rel: "alternate",
    hreflang: "x-default",
    href: "https://example.com/t391p-page/",
  },
  { kind: "meta", property: "og:locale", content: "de_AT" },
];

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL);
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
  await sqlSystem(async (tx) => {
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug LIKE 't391p-%')
    )`);
    await tx.unsafe(
      "DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug LIKE 't391p-%')",
    );
    await tx.unsafe("DELETE FROM plugins WHERE slug LIKE 't391p-%'");
    await tx.unsafe("DELETE FROM pages WHERE slug LIKE 't391p-%'");
    await tx.unsafe("DELETE FROM templates WHERE slug LIKE 't391p-%'");
    await tx.unsafe("DELETE FROM layouts WHERE slug LIKE 't391p-%'");
  });
}

let restoreSiteBaseUrl: (() => Promise<void>) | null = null;
let restoreSiteLanguage: (() => Promise<void>) | null = null;

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanup();
  buildDir = mkdtempSync(join(tmpdir(), "t391p-build-"));

  // Site base URL + page through the real ops (default layout resolves
  // from the seeded site_defaults).
  restoreSiteBaseUrl = await pinSiteBaseUrl(ADMIN_URL, "https://example.com");
  const tpl = await execute(registry, adapter, SYS_CTX, "templates.create", {
    pageType: "home",
    slug: "t391p-tpl",
    displayName: "T391P",
    html: `<body><caelo-slot name="content">_</caelo-slot></body>`,
  });
  if (!tpl.ok) throw new Error(`template seed failed: ${JSON.stringify(tpl.error)}`);
  const templateId = (tpl.value as { templateId: string }).templateId;
  await execute(registry, adapter, SYS_CTX, "template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const created = await execute(registry, adapter, SYS_CTX, "pages.create", {
    slug: "t391p-page",
    title: "Parity",
    templateId,
  });
  if (!created.ok) throw new Error(`page seed failed: ${JSON.stringify(created.error)}`);
  pageId = (created.value as { pageId: string }).pageId;
  const pub = await execute(registry, adapter, SYS_CTX, "pages.set_status", {
    pageId,
    status: "published",
  });
  if (!pub.ok) throw new Error("publish failed");
  const plain = await execute(registry, adapter, SYS_CTX, "pages.create", {
    slug: "t391p-plain",
    title: "Plain",
    templateId,
  });
  if (!plain.ok) throw new Error(`page seed failed: ${JSON.stringify(plain.error)}`);
  plainPageId = (plain.value as { pageId: string }).pageId;
  const pubPlain = await execute(registry, adapter, SYS_CTX, "pages.set_status", {
    pageId: plainPageId,
    status: "published",
  });
  if (!pubPlain.ok) throw new Error("publish failed");

  restoreSiteLanguage = await pinSiteLanguage(ADMIN_URL, SITE_LANGUAGE);

  const contributorDef = definePlugin({
    slug: "t391p-intl",
    version: "0.1.0",
    tier: 1,
    manifestFormat: 2,
    tables: {},
    requestedCapabilities: ["head_contributions"],
    contributes: ["head", "sitemap"],
    contributionsOperation: "contribute",
    operations: {
      contribute: async (_ctx, args) => {
        const { pageIds } = args as { pageIds: string[] };
        const head: Record<string, HeadEntry[]> = {};
        const sitemap: Record<string, unknown> = {};
        const lang: Record<string, string> = {};
        for (const id of pageIds) {
          if (id !== pageId) continue;
          head[id] = entries();
          lang[id] = CONTRIBUTED_LANGUAGE;
          sitemap[id] = {
            alternates: [
              { hreflang: "de", pageId: plainPageId },
              { hreflang: "x-default", pageId },
            ],
          };
        }
        return { head, sitemap, lang };
      },
    },
  });
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: contributorDef }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
});

afterAll(async () => {
  await cleanup();
  await restoreSiteBaseUrl?.();
  await restoreSiteLanguage?.();
  rmSync(buildDir, { recursive: true, force: true });
  await adapter.close();
});

describe("#391 — generator/preview parity + sitemap contributions", () => {
  it("preview head contains exactly the serialized contributed block", async () => {
    const composed = await execute(registry, adapter, SYS_CTX, "pages.render_preview", {
      pageId,
    });
    if (!composed.ok) throw new Error(JSON.stringify(composed.error));
    const html = (composed.value as { html: string }).html;
    const expectedBlock = renderHeadEntries(RESOLVED);
    expect(html).toContain(expectedBlock);
  });

  it("preview <html lang>: contributed per-page language wins, else the stored site language", async () => {
    const contributed = await execute(registry, adapter, SYS_CTX, "pages.render_preview", {
      pageId,
    });
    if (!contributed.ok) throw new Error(JSON.stringify(contributed.error));
    const contributedHtml = (contributed.value as { html: string }).html;
    expect(contributedHtml).toContain(`<html lang="${CONTRIBUTED_LANGUAGE}"`);
    expect(contributedHtml.match(/<html\b/gi)?.length).toBe(1);

    const plain = await execute(registry, adapter, SYS_CTX, "pages.render_preview", {
      pageId: plainPageId,
    });
    if (!plain.ok) throw new Error(JSON.stringify(plain.error));
    expect((plain.value as { html: string }).html).toContain(`<html lang="${SITE_LANGUAGE}"`);
  });

  it("seo-pass injects the SAME block and the sitemap carries alternates", async () => {
    const page = {
      pageId,
      pageSlug: "t391p-page",
      html: "<html><head><title>x</title></head><body>b</body></html>",
    };
    // A layout-authored lang is replaced by the resolved one.
    const plainPage = {
      pageId: plainPageId,
      pageSlug: "t391p-plain",
      html: '<!doctype html><html lang="xx"><head><title>x</title></head><body>b</body></html>',
    };
    await adapter.withAdminTransaction(SYS_CTX, async (tx) => {
      await runSeoPass({
        tx,
        plugins: localBuildPluginServices,
        buildDir,
        // No og:image in these fixtures, so no media file is read.
        mediaRoot: buildDir,
        pages: [page, plainPage],
        settings: {
          siteBaseUrl: "https://example.com",
          sitemapEnabled: true,
          siteLanguage: SITE_LANGUAGE,
          organization: {},
        },
        pageUrlStyle: "directory",
        notFoundPageId: null,
      });
    });
    const expectedBlock = renderHeadEntries(RESOLVED);
    expect(page.html).toContain(expectedBlock);
    expect(page.html).toStartWith(`<html lang="${CONTRIBUTED_LANGUAGE}">`);
    expect(plainPage.html).toStartWith(`<!doctype html><html lang="${SITE_LANGUAGE}">`);

    const sitemap = (await wholeSitemap(buildDir)) ?? "";
    expect(sitemap).toContain(
      '<xhtml:link rel="alternate" hreflang="de" href="https://example.com/t391p-plain/" />',
    );
    expect(sitemap).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');
  });

  // #567 — the Owner's sitemap toggle was ignored: every build with a
  // base URL wrote sitemap.xml (and with it the robots `Sitemap:` line).
  it("seo-pass writes no sitemap when sitemapEnabled is off", async () => {
    const offDir = mkdtempSync(join(tmpdir(), "t567-"));
    try {
      const page = {
        pageId: plainPageId,
        pageSlug: "t391p-plain",
        html: "<html><head><title>x</title></head><body>b</body></html>",
      };
      const result = await adapter.withAdminTransaction(SYS_CTX, (tx) =>
        runSeoPass({
          tx,
          plugins: localBuildPluginServices,
          buildDir: offDir,
          mediaRoot: offDir,
          pages: [page],
          settings: {
            siteBaseUrl: "https://example.com",
            sitemapEnabled: false,
            siteLanguage: SITE_LANGUAGE,
            organization: {},
          },
          pageUrlStyle: "directory",
          notFoundPageId: null,
        }),
      );
      expect(result.sitemapEmitted).toBe(false);
      expect(existsSync(join(offDir, "sitemap.xml"))).toBe(false);
      expect(
        buildRobotsTxtWithSitemap(
          "index",
          "https://example.com",
          { sitemap: result.sitemapEmitted, feed: false },
          [],
        ),
      ).not.toContain("Sitemap:");
    } finally {
      rmSync(offDir, { recursive: true, force: true });
    }
  });
});
