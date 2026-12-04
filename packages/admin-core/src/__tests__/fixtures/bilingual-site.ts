// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4) — a site in two languages at a chosen size, built the way
 * the international-site plugin meets it in production: a layout with a
 * header (a shared menu list, a language switch from `language_links`, a
 * tagline) and a footer (a local link list and one hardcoded language
 * link), language groups of an English source and a German version each
 * with their own content, a shared call to action per language on every
 * fifth group, pages in one language only, a glossary, neutral terms and
 * the German chrome and list translations.
 *
 * Structure goes through the Query API operations; the volume (pages,
 * placements, content instances, SEO rows, variant rows) is bulk SQL, as
 * the scale tests do it. Some German pages are left untranslated on
 * purpose (every tenth group), so the language checks have something to
 * find; the footer's hardcoded link is a finding on every page.
 *
 * Used by the cost measurement, the audit parity test and the render
 * comparison. Everything it creates carries `prefix`.
 */

import { runPluginOperation } from "@caelo-cms/plugin-host";
import { type DatabaseAdapter, execute, type OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";

/** One language group: an English source page and its German version. */
export interface BilingualPair {
  readonly en: string;
  readonly de: string;
  readonly enPath: string;
  readonly dePath: string;
  /** The content instance of each page's body copy. */
  readonly enBody: string;
  readonly deBody: string;
}

/** What {@link seedBilingualSite} built. */
export interface BilingualSite {
  readonly prefix: string;
  readonly pairs: readonly BilingualPair[];
  /** English pages in no language group. */
  readonly loners: readonly { readonly id: string; readonly path: string }[];
  readonly layoutId: string;
  readonly templateId: string;
  readonly menuListId: string;
  readonly modules: {
    readonly header: string;
    readonly footer: string;
    readonly hero: string;
    readonly body: string;
    readonly features: string;
    readonly cta: string;
  };
  /** The shared call to action of each language. */
  readonly cta: { readonly en: string; readonly de: string };
  /** Every page id, groups first. */
  readonly pageIds: readonly string[];
}

/** Scripted translator: "DE:<source>" for every offered text. */
type Schema = {
  properties: {
    targets: {
      items: {
        anyOf: Array<{
          properties: { target: { enum: string[] }; strings: { required: string[] } };
        }>;
      };
    };
  };
};
export const scriptedTranslator = {
  // #1653 — the host reserves the call on this model before it runs.
  resolve: async () => ({ provider: "anthropic", model: "scripted-model" }),
  complete: async () => {
    throw new Error("translations use generateObject");
  },
  generateObject: async (opts: {
    messages: ReadonlyArray<{ content: string }>;
    jsonSchema: Record<string, unknown>;
  }) => {
    const user = opts.messages[0]?.content ?? "";
    const source = new Map<string, string>();
    for (const section of user.split("### Target ").slice(1)) {
      const id = section.slice(0, section.indexOf(" "));
      for (const m of section.matchAll(/([^\n]+):\n```\n([\s\S]*?)\n```/g)) {
        if (m[1] && m[2] !== undefined) source.set(`${id}|${m[1]}`, m[2]);
      }
    }
    const targets = (opts.jsonSchema as Schema).properties.targets.items.anyOf.map((v) => {
      const id = v.properties.target.enum[0] ?? "";
      const strings: Record<string, string> = {};
      for (const path of v.properties.strings.required) {
        strings[path] = `DE:${source.get(`${id}|${path}`) ?? ""}`;
      }
      return { target: id, strings };
    });
    return { object: { targets }, inputTokens: 1, outputTokens: 1 };
  },
};

interface Deps {
  readonly adminUrl: string;
  readonly adapter: DatabaseAdapter;
  readonly registry: OperationRegistry;
}

async function sqlSystem<T>(url: string, fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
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

/** Removes everything a site with `prefix` created, and the plugin's data. */
export async function wipeBilingualSite(adminUrl: string, prefix: string): Promise<void> {
  await sqlSystem(adminUrl, async (tx) => {
    await tx.unsafe("DELETE FROM quality_audit_runs");
    await tx.unsafe("DELETE FROM reporting_jobs");
    await tx.unsafe("DELETE FROM deploy_runs");
    await tx.unsafe(
      "UPDATE site_defaults SET home_page_id = NULL, pending_home_page_id = NULL WHERE id = 1",
    );
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_international_site" CASCADE');
    const plugin = "SELECT id FROM plugins WHERE slug = 'international-site'";
    await tx.unsafe(`DELETE FROM change_consumers WHERE plugin_id IN (${plugin})`);
    for (const table of [
      "plugin_feed_states",
      "plugin_feed_deliveries",
      "plugin_feed_findings",
      "plugin_draft_feed_states",
    ]) {
      const [exists] = (await tx.unsafe(`SELECT to_regclass('${table}') IS NOT NULL AS ok`)) as {
        ok: boolean;
      }[];
      if (exists?.ok) await tx.unsafe(`DELETE FROM ${table} WHERE plugin_id IN (${plugin})`);
    }
    const actors = `SELECT id FROM actors WHERE plugin_id IN (${plugin})`;
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${actors})`);
    await tx.unsafe(`DELETE FROM actors WHERE plugin_id IN (${plugin})`);
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'international-site'");
    const pages = `SELECT id FROM pages WHERE slug LIKE '${prefix}-%'`;
    await tx.unsafe(`DELETE FROM redirects WHERE from_path LIKE '%${prefix}-%'`);
    await tx.unsafe(`DELETE FROM pages_seo WHERE page_id IN (${pages})`);
    await tx.unsafe(`DELETE FROM page_modules WHERE page_id IN (${pages})`);
    await tx.unsafe(`DELETE FROM pages WHERE id IN (${pages})`);
    const modules = `SELECT id FROM modules WHERE slug LIKE '${prefix}-%'`;
    await tx.unsafe(`DELETE FROM layout_modules WHERE module_id IN (${modules})`);
    await tx.unsafe(`DELETE FROM content_instances WHERE module_id IN (${modules})`);
    await tx.unsafe(`DELETE FROM modules WHERE id IN (${modules})`);
    await tx.unsafe(
      `DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${prefix}-%')`,
    );
    await tx.unsafe(`DELETE FROM templates WHERE slug LIKE '${prefix}-%'`);
    await tx.unsafe(
      `DELETE FROM layout_blocks WHERE layout_id IN (SELECT id FROM layouts WHERE slug LIKE '${prefix}-%')`,
    );
    await tx.unsafe(`DELETE FROM layouts WHERE slug LIKE '${prefix}-%'`);
    await tx.unsafe(
      `DELETE FROM list_snapshots WHERE list_id IN (SELECT id FROM lists WHERE slug LIKE '${prefix}-%')`,
    );
    await tx.unsafe(`DELETE FROM lists WHERE slug LIKE '${prefix}-%'`);
    await tx.unsafe(
      `DELETE FROM list_type_snapshots WHERE list_type_id IN (SELECT id FROM list_types WHERE slug LIKE '${prefix}-%')`,
    );
    await tx.unsafe(`DELETE FROM list_types WHERE slug LIKE '${prefix}-%'`);
  });
}

/**
 * Builds the site. The international-site plugin must be running (the
 * caller bootstraps it, with {@link scriptedTranslator} as its AI).
 *
 * @param groups language groups (two pages each); the first is the site home.
 * @param loners English pages in no group.
 */
export async function seedBilingualSite(
  deps: Deps,
  prefix: string,
  groups: number,
  loners: number,
): Promise<BilingualSite> {
  const SYS: ExecutionContext = {
    actorId: SYSTEM_ACTOR_ID,
    actorKind: "system",
    requestId: `${prefix}-seed`,
  };
  const sysOp = async <T>(name: string, args: unknown): Promise<T> => {
    const r = await execute(deps.registry, deps.adapter, SYS, name, args);
    if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
    return r.value as T;
  };
  const op = async <T>(operationName: string, args: unknown = {}): Promise<T> => {
    const r = await runPluginOperation({
      invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
      pluginSlug: "international-site",
      operationName,
      args,
    });
    if (!r.ok) throw new Error(`${operationName}: ${r.error.kind}: ${r.error.message}`);
    return r.value as T;
  };
  const sql = <T>(fn: (tx: Bun.SQL) => Promise<T>) => sqlSystem(deps.adminUrl, fn);

  await op("set_locales", {
    locales: [
      { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: true },
      { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
    ],
  });
  await sysOp("list_types.upsert_many", {
    listTypes: [
      {
        slug: `${prefix}-nav`,
        name: "Nav",
        purpose: "Test navigation",
        role: "navigation",
        root: { allow: ["entry"] },
        nodes: {
          entry: {
            label: "Entry",
            fields: [
              { name: "label", label: "Label", type: "text", required: true },
              { name: "link", label: "Link", type: "link" },
            ],
          },
        },
      },
      {
        slug: `${prefix}-feat`,
        name: "Features",
        purpose: "Test feature bullets",
        role: "content",
        root: { allow: ["feature"] },
        nodes: {
          feature: {
            label: "Feature",
            fields: [{ name: "title", label: "Title", type: "text", required: true }],
          },
        },
      },
    ],
  });
  const { layoutId } = await sysOp<{ layoutId: string }>("layouts.create", {
    slug: `${prefix}-layout`,
    displayName: "Bilingual layout",
    html: '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot><caelo-slot name="footer"></caelo-slot></body>',
    css: "",
    blocks: [
      { name: "header", displayName: "Header", position: 0 },
      { name: "content", displayName: "Content", position: 1 },
      { name: "footer", displayName: "Footer", position: 2 },
    ],
  });
  const { templateId } = await sysOp<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${prefix}-tpl`,
    displayName: "Bilingual template",
    html: '<!doctype html><html><head><title>T</title></head><body><main><caelo-slot name="content">_</caelo-slot></main></body></html>',
    css: "",
    layoutId,
  });
  await sysOp("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const module = async (slug: string, kind: string, html: string, fields: unknown[]) =>
    (
      await sysOp<{ moduleId: string }>("modules.create", {
        slug: `${prefix}-${slug}`,
        displayName: slug,
        kind,
        html,
        css: "",
        js: "",
        fields,
      })
    ).moduleId;
  const hero = await module("hero", "hero", "<section><h1>{{title}}</h1></section>", [
    { name: "title", kind: "text", label: "Title" },
  ]);
  const body = await module("body", "content", "<section>{{{body}}}</section>", [
    { name: "body", kind: "richtext", label: "Body" },
  ]);
  const features = await module(
    "features",
    "content",
    "<section><p>{{intro}}</p><ul>{{#items}}<li>{{title}}</li>{{/items}}</ul></section>",
    [
      { name: "intro", kind: "text", label: "Intro" },
      { name: "items", kind: "list", listType: `${prefix}-feat`, label: "Features" },
    ],
  );
  const cta = await module("cta", "cta", '<aside><p class="cta">{{title}}</p></aside>', [
    { name: "title", kind: "text", label: "Title" },
  ]);

  // The pages, their content, SEO rows and language groups, in bulk.
  const pageType = (
    await sql(
      async (tx) =>
        (await tx.unsafe(
          "SELECT id::text AS id FROM page_types WHERE slug = 'home' AND chat_branch_id IS NULL AND deleted_at IS NULL",
        )) as { id: string }[],
    )
  )[0]?.id as string;
  const ctaIds = await sql(async (tx) => {
    const rows = (await tx.unsafe(
      `INSERT INTO content_instances (module_id, slug, "values")
       VALUES ('${cta}', '${prefix}-cta-en', '{"title":"Talk to our team today"}'::jsonb),
              ('${cta}', '${prefix}-cta-de', '{"title":"Sprechen Sie heute mit unserem Team"}'::jsonb)
       RETURNING id::text AS id`,
    )) as { id: string }[];
    return { en: rows[0]?.id as string, de: rows[1]?.id as string };
  });
  const pairs: BilingualPair[] = [];
  const lonerPages: { id: string; path: string }[] = [];
  await sql(async (tx) => {
    const rows = (await tx.unsafe(
      `WITH n AS (SELECT generate_series(1, ${groups}) AS i),
            en AS (
              INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed, status, current_path, first_published_at)
              SELECT '${prefix}-p-' || i, 'Product page ' || i, 'Page ' || i, '${templateId}', '${pageType}', true, 'published',
                     '/${prefix}-p-' || i, now() FROM n
              RETURNING id::text AS id, slug, current_path),
            de AS (
              INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed, status, current_path, first_published_at)
              SELECT '${prefix}-p-' || i || '-de', 'Produktseite ' || i, 'Seite ' || i, '${templateId}', '${pageType}', true, 'published',
                     '/de/${prefix}-p-' || i || '-de', now() FROM n
              RETURNING id::text AS id, slug, current_path)
       SELECT en.id AS en, de.id AS de, en.current_path AS en_path, de.current_path AS de_path,
              substring(en.slug from '[0-9]+$')::int AS i
       FROM en JOIN de ON de.slug = en.slug || '-de' ORDER BY 5`,
    )) as { en: string; de: string; en_path: string; de_path: string; i: number }[];
    const alone = (await tx.unsafe(
      `INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed, status, current_path, first_published_at)
       SELECT '${prefix}-solo-' || i, 'Notes ' || i, 'Notes ' || i, '${templateId}', '${pageType}', true, 'published',
              '/${prefix}-solo-' || i, now() FROM generate_series(1, ${loners}) i
       RETURNING id::text AS id, current_path AS path`,
    )) as { id: string; path: string }[];
    lonerPages.push(...alone);
    // Hero, body copy and a feature list per page, each its own instance.
    // Every tenth German page still shows the English copy.
    await tx.unsafe(
      `WITH pg AS (
              SELECT p.id, p.slug,
                     (p.slug LIKE '%-de') AS is_de,
                     substring(p.slug from '([0-9]+)(-de)?$')::int AS i
              FROM pages p WHERE p.slug LIKE '${prefix}-%'),
            mods(m, pos) AS (VALUES ('${hero}'::uuid, 0), ('${body}'::uuid, 1), ('${features}'::uuid, 2)),
            slots AS MATERIALIZED (
              SELECT pg.id AS page_id, pg.is_de AND pg.i % 10 <> 0 AS german, pg.i, mods.m, mods.pos,
                     gen_random_uuid() AS ci FROM pg, mods),
            ins AS (
              INSERT INTO content_instances (id, module_id, "values")
              SELECT s.ci, s.m,
                CASE s.pos
                  WHEN 0 THEN jsonb_build_object('title',
                    CASE WHEN s.german THEN 'Willkommen auf Seite ' || s.i ELSE 'Welcome to page ' || s.i END)
                  WHEN 1 THEN jsonb_build_object('body',
                    CASE WHEN s.german
                      THEN '<p>Absatz eins der Seite ' || s.i || ': unsere Plattform hilft Teams, schneller und mit weniger Fehlern zu liefern.</p><p>Absatz zwei der Seite ' || s.i || ': der Preis betraegt 1.234,56 Euro im Jahr, ohne versteckte Kosten.</p><p>Lesen Sie mehr auf <a href="caelo:page/' || s.page_id || '">dieser Seite</a>.</p>'
                      ELSE '<p>Paragraph one of page ' || s.i || ': our platform helps teams ship faster with fewer mistakes.</p><p>Paragraph two of page ' || s.i || ': the price is 1,234.56 euros a year, with no hidden costs.</p><p>Read more on <a href="caelo:page/' || s.page_id || '">this page</a>.</p>' END)
                  ELSE jsonb_build_object('intro',
                    CASE WHEN s.german THEN 'Was Sie bekommen' ELSE 'What you get' END,
                    'items', jsonb_build_array(
                      jsonb_build_object('id', gen_random_uuid(), 'node', 'feature', 'values',
                        jsonb_build_object('title', CASE WHEN s.german THEN 'Schnelle Einrichtung' ELSE 'Fast setup' END)),
                      jsonb_build_object('id', gen_random_uuid(), 'node', 'feature', 'values',
                        jsonb_build_object('title', CASE WHEN s.german THEN 'Keine Bindung' ELSE 'No lock-in' END))))
                END
              FROM slots s RETURNING id)
       INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
       SELECT s.page_id, 'content', s.pos, s.m, s.ci, 'unsynced' FROM slots s
       WHERE EXISTS (SELECT 1 FROM ins WHERE ins.id = s.ci)`,
    );
    // The shared call to action of the page's language, on every fifth group.
    await tx.unsafe(
      `INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
       SELECT p.id, 'content', 3, '${cta}',
              CASE WHEN p.slug LIKE '%-de' THEN '${ctaIds.de}'::uuid ELSE '${ctaIds.en}'::uuid END, 'synced'
       FROM pages p
       WHERE p.slug LIKE '${prefix}-p-%' AND substring(p.slug from '([0-9]+)(-de)?$')::int % 5 = 0`,
    );
    await tx.unsafe(
      `INSERT INTO pages_seo (page_id, meta_description)
       SELECT id, CASE WHEN slug LIKE '%-de' AND substring(slug from '([0-9]+)(-de)?$')::int % 10 <> 0
                       THEN 'Alles ueber ' || title || ' auf einen Blick.'
                       ELSE 'Everything about ' || title || ' at a glance.' END
       FROM pages WHERE slug LIKE '${prefix}-%'
       ON CONFLICT (page_id) DO UPDATE SET meta_description = EXCLUDED.meta_description`,
    );
    const bodies = (await tx.unsafe(
      `SELECT pm.page_id::text AS page, pm.content_instance_id::text AS ci
       FROM page_modules pm JOIN pages p ON p.id = pm.page_id
       WHERE p.slug LIKE '${prefix}-p-%' AND pm.module_id = '${body}'`,
    )) as { page: string; ci: string }[];
    const bodyOf = new Map(bodies.map((b) => [b.page, b.ci]));
    for (const r of rows) {
      pairs.push({
        en: r.en,
        de: r.de,
        enPath: r.en_path,
        dePath: r.de_path,
        enBody: bodyOf.get(r.en) as string,
        deBody: bodyOf.get(r.de) as string,
      });
    }
  });
  // The first group is the site home: every language's home is in it.
  const home = pairs[0] as BilingualPair;
  await sysOp("pages.set_home_page", { pageId: home.en });
  // Each German page joins its source's group through the plugin, so its
  // variant row carries the source's fingerprint as a translation's does.
  for (const p of pairs) {
    await op("link_page_variants", { groupPageId: p.en, pageId: p.de, localeCode: "de" });
  }
  const homeEn = await sysOp<{ path: string }>("pages.refresh_current_path", {
    pageId: home.en,
    redirectFromOld: "skip",
  });
  const homeDe = await sysOp<{ path: string }>("pages.refresh_current_path", {
    pageId: home.de,
    redirectFromOld: "skip",
  });
  pairs[0] = { ...home, enPath: homeEn.path, dePath: homeDe.path };

  const E = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
  const lists = await sysOp<{ lists: { id: string; slug: string }[] }>("lists.upsert_many", {
    lists: [
      {
        slug: `${prefix}-menu`,
        name: "Main menu",
        purpose: "Test menu",
        type: `${prefix}-nav`,
        items: pairs.slice(1, 9).map((p, i) => ({
          id: E(i + 1),
          node: "entry",
          values: { label: `Product ${i + 1}`, link: { href: `caelo:page/${p.en}` } },
        })),
      },
    ],
  });
  const menuListId = lists.lists.find((l) => l.slug === `${prefix}-menu`)?.id as string;
  const header = await module(
    "header",
    "chrome",
    '<header><p class="tagline">{{tagline}}</p><nav class="menu">{{#menu}}<a href="{{link}}">{{label}}</a>{{/menu}}</nav>' +
      '<nav class="languages">{{#language_links}}<a href="{{href}}" hreflang="{{locale}}">{{label}}</a>{{/language_links}}</nav></header>',
    [
      { name: "tagline", kind: "text", label: "Tagline", default: "Answers for every team" },
      {
        name: "menu",
        kind: "list",
        listType: `${prefix}-nav`,
        bind: "shared",
        list: `caelo:list/${menuListId}`,
        label: "Menu",
      },
    ],
  );
  const footer = await module(
    "footer",
    "chrome",
    '<footer><p class="rights">{{rights}}</p>{{#nav}}<a href="{{link}}">{{label}}</a>{{/nav}}</footer>',
    [
      { name: "rights", kind: "text", label: "Rights", default: "All rights reserved" },
      {
        name: "nav",
        kind: "list",
        listType: "links",
        label: "Footer menu",
        default: [
          {
            id: E(101),
            node: "link",
            values: { label: "Imprint", link: { href: `caelo:page/${pairs[1]?.en}` } },
          },
        ],
      },
    ],
  );
  // A language link with a fixed address, as sites built before the
  // language_links source carry it: written past the write check, which
  // turns a path it knows into a page reference.
  await sql(
    (tx) => tx`UPDATE modules SET html = replace(html, '</footer>', '<a class="fixed" href="/de">Deutsch</a></footer>')
               WHERE id = ${footer}::uuid`,
  );
  await sysOp("layout_modules.set", { layoutId, blockName: "header", moduleIds: [header] });
  await sysOp("layout_modules.set", { layoutId, blockName: "footer", moduleIds: [footer] });

  // One term the German chrome breaks on every page, one no page uses: a
  // message naming two terms would name them in the order of their ids.
  await op("set_glossary_term", { term: "checkout", localeCode: "de", translation: "Kasse" });
  await op("set_glossary_term", { term: "team", localeCode: "de", translation: "Mannschaft" });
  await op("set_neutral_terms", { add: ["Caelo", "Webhook"] });
  await op("translate_chrome", { localeCode: "de" });

  return {
    prefix,
    pairs,
    loners: lonerPages,
    layoutId,
    templateId,
    menuListId,
    modules: { header, footer, hero, body, features, cta },
    cta: ctaIds,
    pageIds: [...pairs.flatMap((p) => [p.en, p.de]), ...lonerPages.map((p) => p.id)],
  };
}
