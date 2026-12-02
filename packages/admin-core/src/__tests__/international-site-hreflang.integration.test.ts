// SPDX-License-Identifier: MPL-2.0

/**
 * #398 — hreflang + sitemap contributions and the language selector.
 *
 * The plugin contributes through the #391 points (collectContributions
 * is the SINGLE code path the generator's seo-pass AND the preview
 * composer consume — parity between them is structural, the
 * #391 parity suite proves the shared path renders byte-identically).
 * Here we assert the plugin's side of the contract: published-only
 * variants, x-default on the default locale, absolute URLs (host swap
 * for host-strategy locales), silence for sub-threshold groups, and
 * the staticRender selector markup.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  collectContributions,
  MAIN_RENDER,
  resetPluginHost,
  resolveListSources,
  runPluginOperation,
  runPluginStaticRender,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import {
  createListRenderContext,
  type ExecutionContext,
  pluginValueOf,
  renderTemplate,
  type SiteDefaultsSetSeoInput,
  siteDefaultsSetSeoInputSchema,
} from "@caelo-cms/shared";
import { SQL } from "bun";
import { registerAdminOps } from "../register.js";
import { adoptTemplateIntoHomePageType } from "./_template-page-type.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS_CTX: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "t398",
};
const BASE = "https://example.com";

let adapter: DatabaseAdapter;
let registry: OperationRegistry;

/**
 * The base URL is ambient config: `collectContributions` is TOLD the
 * base (it takes `siteBaseUrl`), but `staticRender` READS it from
 * `site_defaults.get_seo`. Asserting the selector's absolute hrefs
 * against a hardcoded BASE therefore only holds if the site happens to
 * be configured that way — a fresh database has it unset (#551), a dev
 * box holds whatever the operator set. Pin it for the duration of the file
 * so both halves of the contract are measured against one base, and
 * put it back afterwards so the file leaves no config drift behind.
 */
let seoBeforeFile: SiteDefaultsSetSeoInput | null = null;
let seoBaseUnset = false;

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
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_international_site" CASCADE');
    await tx.unsafe(
      "DELETE FROM redirects WHERE from_path LIKE '/t398-%' OR from_path LIKE '/de/t398-%' OR from_path LIKE '/fr/t398-%'",
    );
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'international-site'");
    await tx.unsafe("DELETE FROM pages WHERE slug LIKE 't398-%'");
    await tx.unsafe("DELETE FROM templates WHERE slug LIKE 't398-%'");
    await tx.unsafe("DELETE FROM layouts WHERE slug LIKE 't398-%'");
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanup();
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  // Parse rather than cast: an ambient config that no longer satisfies
  // the write schema should fail here, loudly, not silently reshape.
  // #551 — an unset base URL (NULL) is a valid ambient state; it has no
  // set_seo form, so it is restored by clearing the column afterwards.
  const before = (await sysOp("site_defaults.get_seo", {})) as {
    siteBaseUrl: string | null;
    sitemapEnabled: boolean;
    feedEnabled: boolean;
    indexNowEnabled: boolean;
    organizationJson: Record<string, unknown>;
  };
  seoBaseUnset = before.siteBaseUrl === null;
  // get_seo also reports the IndexNow key and the latest notifications,
  // which the write schema does not take: pick what set_seo writes.
  seoBeforeFile = siteDefaultsSetSeoInputSchema.parse({
    siteBaseUrl: before.siteBaseUrl ?? BASE,
    sitemapEnabled: before.sitemapEnabled,
    feedEnabled: before.feedEnabled,
    indexNowEnabled: before.indexNowEnabled,
    organizationJson: before.organizationJson,
  });
  await sysOp("site_defaults.set_seo", { ...seoBeforeFile, siteBaseUrl: BASE });
});

afterAll(async () => {
  if (seoBeforeFile) await sysOp("site_defaults.set_seo", seoBeforeFile);
  if (seoBaseUnset) {
    await sqlSystem((tx) => tx`UPDATE site_defaults SET site_base_url = NULL WHERE id = 1`);
  }
  await cleanup();
  await adapter.close();
});

async function op<T>(operationName: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.kind}: ${r.error.message}`);
  return r.value as T;
}

async function sysOp<T>(name: string, args: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS_CTX, name, args);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function seedPage(slug: string): Promise<string> {
  const templateId = await sqlSystem(async (tx) => {
    const existing = (await tx.unsafe(
      `SELECT id::text AS id FROM templates WHERE slug = 't398-tpl'`,
    )) as { id: string }[];
    if (existing[0]) return existing[0].id;
    const lay = (await tx.unsafe(
      `INSERT INTO layouts (slug, display_name, html, css) VALUES ('t398-lay', 'L', '<html></html>', '') RETURNING id::text AS id`,
    )) as { id: string }[];
    const tpl = (await tx.unsafe(
      `INSERT INTO templates (slug, display_name, html, css, layout_id) VALUES ('t398-tpl', 'T', '<main></main>', '', '${lay[0]?.id}') RETURNING id::text AS id`,
    )) as { id: string }[];
    await adoptTemplateIntoHomePageType(tx, tpl[0]?.id ?? "");
    const id = tpl[0]?.id;
    if (!id) throw new Error("seed failed");
    return id;
  });
  const created = await sysOp<{ pageId: string }>("pages.create", {
    slug,
    title: slug,
    templateId,
  });
  return created.pageId;
}

describe("#398 — hreflang + sitemap contributions, language selector", () => {
  it("publishes-only hreflang with x-default and absolute URLs; silent below two published variants; selector markup", async () => {
    const sourceId = await seedPage("t398-pricing");
    const soloId = await seedPage("t398-solo");
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
        { code: "fr", displayName: "Français", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const de = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t398-preise",
    });
    const fr = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "fr",
      slug: "t398-prix",
    });

    // Only source published → group below threshold → NO contributions.
    await sysOp("pages.set_status", { pageId: sourceId, status: "published" });
    const below = await collectContributions([sourceId, soloId], {
      ...MAIN_RENDER,
      siteBaseUrl: BASE,
      pageUrlStyle: "directory",
    });
    expect(below.head.size).toBe(0);
    expect(below.sitemap.size).toBe(0);
    // The document language does NOT depend on the alternate threshold:
    // every page is announced in its own locale (`<html lang>`), and a
    // page outside any variant group belongs to the default locale.
    expect(below.lang.get(sourceId)).toBe("en");
    expect(below.lang.get(soloId)).toBe("en");

    // Publish de; fr stays draft → en + de + x-default, never fr.
    await sysOp("pages.set_status", { pageId: de.pageId, status: "published" });
    const collected = await collectContributions([sourceId, de.pageId, fr.pageId, soloId], {
      ...MAIN_RENDER,
      siteBaseUrl: BASE,
      pageUrlStyle: "directory",
    });
    const sourceHead = collected.head.get(sourceId);
    expect(sourceHead).toBeDefined();
    const links = (sourceHead ?? []).map((e) =>
      e.kind === "link" ? { hreflang: e.hreflang, href: e.href } : e,
    );
    expect(links).toEqual([
      { hreflang: "en", href: `${BASE}/t398-pricing/` },
      { hreflang: "de", href: `${BASE}/de/t398-preise/` },
      { hreflang: "x-default", href: `${BASE}/t398-pricing/` },
    ]);
    // Both published variants carry the SAME alternate set (self-referential).
    expect(collected.head.get(de.pageId)).toEqual(sourceHead);
    // The draft fr page gets head entries too (harmless — drafts never
    // render publicly) but must never APPEAR as a target.
    for (const entries of collected.head.values()) {
      expect(entries.some((e) => e.kind === "link" && e.hreflang === "fr")).toBe(false);
    }
    expect(collected.head.get(soloId)).toBeUndefined();
    expect(Object.fromEntries(collected.lang)).toEqual({
      [sourceId]: "en",
      [de.pageId]: "de",
      [fr.pageId]: "fr",
      [soloId]: "en",
    });

    const sitemap = collected.sitemap.get(sourceId);
    expect(sitemap?.exclude).toBeUndefined();
    expect(sitemap?.alternates).toEqual([
      { hreflang: "en", href: `${BASE}/t398-pricing/` },
      { hreflang: "de", href: `${BASE}/de/t398-preise/` },
      { hreflang: "x-default", href: `${BASE}/t398-pricing/` },
    ]);

    // Language selector: build-time HTML, links to both published
    // variants, aria-current on self, display names as labels.
    const html = await runPluginStaticRender({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      pageId: de.pageId,
      pageUrlStyle: "directory",
      lang: "de",
    });
    expect(html).toContain('aria-label="Language"');
    expect(html).toContain(`<a href="${BASE}/t398-pricing/" hreflang="en">English</a>`);
    expect(html).toContain(
      `<a href="${BASE}/de/t398-preise/" hreflang="de" aria-current="page">Deutsch</a>`,
    );
    expect(html).not.toContain("fr");
    expect(html).not.toContain("<script");
    // Below-threshold page renders nothing at all.
    const solo = await runPluginStaticRender({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: "international-site",
      pageId: soloId,
      pageUrlStyle: "directory",
      lang: "en",
    });
    expect(solo).toBe("");

    // Host-strategy locale: absolute URL swaps in the locale's host.
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        {
          code: "de",
          displayName: "Deutsch",
          urlStrategy: "subdomain",
          urlHost: "de.example.com",
          isDefault: false,
        },
        { code: "fr", displayName: "Français", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    await op("refresh_locales", {});
    const hostCollected = await collectContributions([sourceId], {
      ...MAIN_RENDER,
      siteBaseUrl: BASE,
      pageUrlStyle: "directory",
    });
    const hostLinks = (hostCollected.head.get(sourceId) ?? []).map((e) =>
      e.kind === "link" ? e.href : "",
    );
    expect(hostLinks.some((h) => h.startsWith("https://de.example.com/"))).toBe(true);
  }, 60_000);

  // Dropping a locale its pages still carry stranded them: every path
  // composition then failed with "references locale … not registered".
  it("set_locales refuses to drop a locale that pages still use", async () => {
    await expect(
      op("set_locales", {
        locales: [
          { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
          { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
        ],
      }),
    ).rejects.toThrow('locale "fr" is still used by');
    const status = await op<{ locales: { code: string }[] }>("intl_status", {});
    expect(status.locales.map((l) => l.code).sort()).toEqual(["de", "en", "fr"]);
  });

  // searchVIU (v0.12.15): site-search requires its results page to be
  // noindex, and /de/suche + /en/search are one language group. hreflang
  // pointing at a noindex page is what search engines discard; the pages
  // stay language versions (switcher, group) without hreflang.
  it("a noindex version takes no part in hreflang or sitemap alternates; the switcher keeps it", async () => {
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
        { code: "fr", displayName: "Français", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const searchEn = await seedPage("t398-search");
    const searchDe = (
      await op<{ pageId: string }>("create_variant", {
        sourcePageId: searchEn,
        localeCode: "de",
        slug: "t398-suche",
      })
    ).pageId;
    const docsEn = await seedPage("t398-docs");
    const docsDe = (
      await op<{ pageId: string }>("create_variant", {
        sourcePageId: docsEn,
        localeCode: "de",
        slug: "t398-doku",
      })
    ).pageId;
    const docsFr = (
      await op<{ pageId: string }>("create_variant", {
        sourcePageId: docsEn,
        localeCode: "fr",
        slug: "t398-doc",
      })
    ).pageId;
    for (const pageId of [searchEn, searchDe, docsEn, docsDe, docsFr]) {
      await sysOp("pages.set_status", { pageId, status: "published" });
    }
    const collect = (ids: string[]) =>
      collectContributions(ids, { ...MAIN_RENDER, siteBaseUrl: BASE, pageUrlStyle: "directory" });
    const hreflangOf = (entries: readonly { kind: string }[] | undefined) =>
      (entries ?? []).map((e) => (e as { hreflang?: string; href?: string }).hreflang);
    const switcher = async (pageId: string) => {
      const lists = await resolveListSources([pageId], MAIN_RENDER, "directory", "skip");
      return (lists.get(pageId)?.language_links ?? []).map((i) => i.id).sort();
    };

    // Before: an all-indexable group alternates fully.
    const before = await collect([searchEn, searchDe]);
    expect(hreflangOf(before.head.get(searchEn))).toEqual(["en", "de", "x-default"]);

    // Both results pages noindex: no hreflang and no sitemap alternates
    // on either, while the language switch still links them.
    for (const pageId of [searchEn, searchDe]) {
      await sysOp("pages_seo.set", { pageId, noindex: true });
    }
    const both = await collect([searchEn, searchDe]);
    expect(both.head.get(searchEn)).toBeUndefined();
    expect(both.head.get(searchDe)).toBeUndefined();
    expect(both.sitemap.get(searchEn)).toBeUndefined();
    expect(both.sitemap.get(searchDe)).toBeUndefined();
    expect(both.lang.get(searchDe)).toBe("de");
    expect(await switcher(searchDe)).toEqual(["de", "en"]);

    // Mixed, two pages: the indexable one has nothing left to point at.
    await sysOp("pages_seo.set", { pageId: searchEn, noindex: false });
    const mixed = await collect([searchEn, searchDe]);
    expect(mixed.head.get(searchEn)).toBeUndefined();
    expect(mixed.head.get(searchDe)).toBeUndefined();

    // Mixed, three languages: de is noindex. en and fr alternate with each
    // other and x-default (en is the default); nothing names de.
    await sysOp("pages_seo.set", { pageId: docsDe, noindex: true });
    const three = await collect([docsEn, docsDe, docsFr]);
    const expected = [
      { hreflang: "en", href: `${BASE}/t398-docs/` },
      { hreflang: "fr", href: `${BASE}/fr/t398-doc/` },
      { hreflang: "x-default", href: `${BASE}/t398-docs/` },
    ];
    const links = (pageId: string) =>
      (three.head.get(pageId) ?? []).map((e) =>
        e.kind === "link" ? { hreflang: e.hreflang, href: e.href } : e,
      );
    expect(links(docsEn)).toEqual(expected);
    expect(links(docsFr)).toEqual(expected);
    expect(three.head.get(docsDe)).toBeUndefined();
    expect(three.sitemap.get(docsEn)?.alternates).toEqual(expected);
    expect(three.sitemap.get(docsFr)?.alternates).toEqual(expected);
    expect(three.sitemap.get(docsDe)).toBeUndefined();
    expect(await switcher(docsDe)).toEqual(["de", "en", "fr"]);

    // The default language's version noindex: de and fr alternate, and
    // there is no x-default (no other language stands in for it).
    await sysOp("pages_seo.set", { pageId: docsDe, noindex: false });
    await sysOp("pages_seo.set", { pageId: docsEn, noindex: true });
    const noDefault = await collect([docsEn, docsDe, docsFr]);
    expect(hreflangOf(noDefault.head.get(docsDe))).toEqual(["de", "fr"]);
    expect(hreflangOf(noDefault.head.get(docsFr))).toEqual(["de", "fr"]);
    expect(noDefault.head.get(docsEn)).toBeUndefined();
    expect(noDefault.sitemap.get(docsDe)?.alternates?.map((a) => a.hreflang)).toEqual(["de", "fr"]);
  }, 60_000);

  it("offers language_links as a data list a module renders with its OWN markup", async () => {
    const sourceId = await seedPage("t398-lang-pricing");
    // The first test's French variant still exists, so "fr" stays
    // registered (set_locales refuses to drop a locale pages still use).
    await op("set_locales", {
      locales: [
        { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
        { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
        { code: "fr", displayName: "Français", urlStrategy: "subdirectory", isDefault: false },
      ],
    });
    const de = await op<{ pageId: string }>("create_variant", {
      sourcePageId: sourceId,
      localeCode: "de",
      slug: "t398-lang-preise",
    });
    await sysOp("pages.set_status", { pageId: sourceId, status: "published" });
    await sysOp("pages.set_status", { pageId: de.pageId, status: "published" });

    const lists = await resolveListSources([sourceId], MAIN_RENDER, "directory", "skip");
    // Checked values stay the plugin's until they land (#1729): read them plain.
    const items = (lists.get(sourceId)?.language_links ?? []).map((i) => ({
      ...i,
      values: Object.fromEntries(
        Object.entries(i.values).map(([k, v]) => [k, pluginValueOf(v)?.value ?? v]),
      ),
    }));
    // Entries are typed by the source's node definition (epic #1107):
    // the locale code is the stable id, href a link, is_current a boolean.
    expect(items.map((i) => i.id).sort()).toEqual(["de", "en"]);
    expect(items.find((i) => i.id === "de")?.values.label).toBe("Deutsch");
    expect(items.find((i) => i.id === "en")?.values.is_current).toBe(true);
    expect(items.find((i) => i.id === "de")?.values.is_current).toBe(false);
    const deHref = items.find((i) => i.id === "de")?.values.href as { href?: unknown } | undefined;
    expect(typeof deHref?.href).toBe("string");

    // The whole point: the MODULE owns the markup. Nothing about this
    // shape comes from the plugin.
    // Plugin lists reach the engine as plugin list sources (epic #1107).
    const listContext = (dormant: Record<string, string> = {}) =>
      createListRenderContext(
        {
          listTypes: new Map(),
          lists: new Map(),
          pageTypes: new Map(),
          pages: new Map(),
          media: new Map(),
          siteLanguage: "en",
        },
        { dormantPluginSources: dormant },
      );
    const rendered = renderTemplate({
      html: '<ul>{{#language_links}}<li class="lang"><a href="{{href}}">{{label}}</a></li>{{/language_links}}</ul>',
      fields: [],
      lists: listContext().forPage(sourceId, {
        pluginSources: lists.get(sourceId) ?? {},
      }),
    });
    expect(rendered.html).toContain('<li class="lang"><a href="');
    expect(rendered.html).toContain(">Deutsch</a>");
    expect(rendered.missingSlots).toEqual([]);

    // Switch the plugin off: the module still says {{#language_links}}.
    // It must stay visible and name the plugin, not silently vanish.
    resetPluginHost();
    const off = renderTemplate({
      html: "<ul>{{#language_links}}<li>{{label}}</li>{{/language_links}}</ul>",
      fields: [],
      lists: listContext({ language_links: "international-site" }).forPage(sourceId),
    });
    expect(off.html).toContain("{{#language_links}}");
    expect(off.missingSlots).toContain(
      "list-source-unavailable:language_links plugin=international-site",
    );
  }, 60_000);
});
