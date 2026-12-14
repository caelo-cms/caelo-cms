// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1267 — the scale-gate fixture: a site shaped like the 50,000-page
 * target with a long history, seeded into a THROWAWAY database.
 *
 * Structure goes through the real Query API operations (users' logins, MCP
 * tokens, templates, modules, page types, lists, chats, EVERY shipped
 * plugin — #1390 — and the international-site locales), so what the gate
 * measures is reached the way the product reaches it. Volume (pages, placements,
 * terms, SEO rows, variant groups, snapshot history) is bulk SQL with
 * `generate_series`, like the scale integration tests do: creating 50,000
 * pages through `pages.create` would measure `pages.create`.
 *
 *   CAELO_SCALE_GATE_THROWAWAY_DB=1 SCALE_GATE_PAGES=50000 \
 *     bun scripts/scale-gate/fixture.ts --out scale-gate-fixture.json
 *
 * Shape for N pages (docs/dev/scale-gate.md): 0.7·N English pages, 0.3·N
 * German variants of the first ones (so agents still have pages left to
 * translate), every page one article placement with its own content
 * instance, every 50th page an overview with a page-query list, one
 * category term per page, an SEO row per page; ≈4·N staged snapshots of
 * history and ≈0.4·N pending ones spread over 20 open chats on the shared
 * draft; an owner and five editors with sessions; twenty Power-MCP tokens.
 *
 * #1390 — every shipped plugin is active (`--plugins` picks fewer, #1872), with the site data its
 * background work and render hooks need: a video module embedding a
 * third-party player on every 20th page (the consent-manager's scans and
 * change consumer judge it), the placeholders of every plugin component
 * (auth, comments, forms, newsletter, ratings) on pages the editors open,
 * one form, ratings on a tenth of the English pages (the ratings worker
 * aggregates them) and a mail transport (newsletter cannot be activated
 * without one, #1332).
 */

import { hashPassword } from "@caelo-cms/admin-core";
import { bootstrap, runPluginOperation } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import {
  addNestedContent,
  seedHistoryShape,
} from "../../packages/admin-core/src/__tests__/rows-read/history-shape.ts";
import { registerAdminOps } from "../../packages/admin-core/src/register.ts";
import { articleBodySql, moduleCss } from "./page-weight.ts";
import { COMPONENT_PLUGIN_SLUGS, draftPluginTables, selectPlugins } from "./plugins.ts";
import { HEADER_MENU_LIST } from "./stage-client.ts";

/** What the runner needs to drive the seeded site. */
export interface ScaleGateFixture {
  readonly pages: number;
  readonly draftBranchId: string;
  /** Session cookies (`caelo_session` values) of the five editors. */
  readonly editors: ReadonlyArray<{
    readonly email: string;
    readonly sessionToken: string;
    readonly chatSessionId: string;
  }>;
  /** Power-MCP bearer tokens (scope `power`), one per agent. */
  readonly mcpTokens: readonly string[];
  /** English pages without a German variant yet: the agents' work queue. */
  readonly untranslated: ReadonlyArray<{ readonly id: string; readonly path: string }>;
  /** Published pages editors open and preview. */
  readonly editorPages: ReadonlyArray<{ readonly id: string; readonly path: string }>;
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = {
  actorId: SYSTEM_ACTOR_ID,
  actorKind: "system",
  requestId: "scale-gate-fixture",
};
const SITE_BASE_URL = "https://scale-gate.example";
const PASSWORD = "scale gate password";
const AGENTS = 20;
const EDITORS = 5;
const OPEN_CHATS = 20;
const CATEGORIES = 10;
/** About one page in this many embeds the third-party video player. */
const VIDEO_EVERY = 20;
/** Pages (of the ones editors open) that carry each plugin component. */
const COMPONENT_PAGES_PER_PLUGIN = 20;
/** The snapshot tables the searchVIU shape bulk-loads (journal trigger off while it does). */
const SHAPE_HISTORY_TABLES = [
  "site_snapshots",
  "page_snapshots",
  "content_instance_snapshots",
  "page_layout_snapshots",
  "module_snapshots",
  "list_snapshots",
  "plugin_row_snapshots",
] as const;

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required (point it at the throwaway database)`);
  return v;
}

function argValue(flag: string, fallback: string): string {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? (process.argv[i + 1] as string) : fallback;
}

/** Runs one Query API operation; throws with its error. */
type RunOp = <T>(ctx: ExecutionContext, name: string, input: unknown) => Promise<T>;

const HEADER_MENU_ENTRIES = 8;
/** Second-level entries under each header menu entry (searchVIU's header is a mega menu). */
const HEADER_MENU_CHILDREN = 7;
const FOOTER_LINKS = 24;

/**
 * `--header-menu`: the chrome of searchVIU's pages on the site-default
 * layout every template of the fixture binds. Header: a module showing the
 * shared menu (a mega menu, entries with children), then
 * international-site's language switcher with its German label (as
 * `translate_chrome` writes it). Footer: a module showing a shared list of
 * links. Each with its own stylesheet. Through the real operations, like
 * the rest of the structure. Without international-site, no switcher.
 */
async function seedChrome(
  op: RunOp,
  ownerCtx: ExecutionContext,
  pages: ReadonlyArray<{ readonly id: string }>,
  languageSwitcher: boolean,
): Promise<void> {
  const linkTo = (i: number) => {
    const page = pages[i];
    if (!page) throw new Error(`--header-menu needs at least ${i + 1} pages to link`);
    return { href: `caelo:page/${page.id}` };
  };
  const children = HEADER_MENU_ENTRIES * HEADER_MENU_CHILDREN;
  const { lists } = await op<{ lists: { id: string; slug: string }[] }>(SYS, "lists.upsert_many", {
    lists: [
      {
        slug: HEADER_MENU_LIST,
        name: "Main menu",
        purpose: "Main navigation in the site header",
        type: "menu",
        items: Array.from({ length: HEADER_MENU_ENTRIES }, (_, i) => ({
          node: "entry",
          values: { label: `Topic ${i + 1}`, link: linkTo(10 + i) },
          children: Array.from({ length: HEADER_MENU_CHILDREN }, (_, j) => ({
            node: "entry",
            values: {
              label: `Topic ${i + 1}, subject ${j + 1}`,
              link: linkTo(10 + HEADER_MENU_ENTRIES + i * HEADER_MENU_CHILDREN + j),
            },
          })),
        })),
      },
      {
        slug: "sg-footer-links",
        name: "Footer links",
        purpose: "Links in the site footer",
        type: "links",
        items: Array.from({ length: FOOTER_LINKS }, (_, i) => ({
          node: "link",
          values: { label: `Link ${i + 1}`, link: linkTo(10 + HEADER_MENU_ENTRIES + children + i) },
        })),
      },
    ],
  });
  const listRef = (slug: string) => {
    const id = lists.find((l) => l.slug === slug)?.id;
    if (!id) throw new Error(`lists.upsert_many did not return ${slug}`);
    return `caelo:list/${id}`;
  };
  const nav = await op<{ moduleId: string }>(SYS, "modules.create", {
    slug: "sg-main-nav",
    displayName: "Main navigation",
    description: "The site header's navigation: the main menu.",
    kind: "chrome",
    html:
      '<nav class="main-menu"><a class="main-menu-logo" href="/">Scale gate</a><ul>{{#menu}}<li class="main-menu-entry"><a href="{{link}}">{{label}}</a>' +
      '<ul class="main-menu-panel">{{#children}}<li><a href="{{link}}">{{label}}</a></li>{{/children}}</ul></li>{{/menu}}</ul>' +
      '<a class="main-menu-cta" href="/news-1/">Book a demo</a></nav>',
    css: moduleCss("main-menu", 12),
    fields: [
      {
        name: "menu",
        kind: "list",
        label: "Menu",
        listType: "menu",
        bind: "shared",
        list: listRef(HEADER_MENU_LIST),
      },
    ],
  });
  const footer = await op<{ moduleId: string }>(SYS, "modules.create", {
    slug: "sg-footer",
    displayName: "Footer",
    description: "The site footer: links and the copyright line.",
    kind: "chrome",
    html: '<nav class="footer-links">{{#links}}<a href="{{link}}">{{label}}</a>{{/links}}</nav><p>All rights reserved</p>',
    css: moduleCss("footer-links", 4),
    fields: [
      {
        name: "links",
        kind: "list",
        label: "Links",
        listType: "links",
        bind: "shared",
        list: listRef("sg-footer-links"),
      },
    ],
  });
  const { defaults } = await op<{ defaults: { defaultLayoutId: string } | null }>(
    SYS,
    "site_defaults.get",
    {},
  );
  if (!defaults) throw new Error("site_defaults has no row: migrate the database first");
  const layoutId = defaults.defaultLayoutId;
  await op(SYS, "layout_modules.set", { layoutId, blockName: "header", moduleIds: [nav.moduleId] });
  await op(SYS, "layout_modules.set", {
    layoutId,
    blockName: "footer",
    moduleIds: [footer.moduleId],
  });
  if (!languageSwitcher) return;
  await op(ownerCtx, "modules.insert_from_plugin_template", {
    plugin: "international-site",
    template: "language-switcher",
    displayName: "Language switcher",
    place: { target: { kind: "layout", layoutId }, blockName: "header", position: "bottom" },
  });
  const variants = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "international-site",
    operationName: "set_chrome_variants",
    args: {
      variants: [
        {
          targetKey: `layout:${layoutId}:header:1`,
          localeCode: "de",
          values: { nav_label: "Sprache" },
        },
      ],
    },
  });
  if (!variants.ok) throw new Error(`set_chrome_variants: ${variants.error.message}`);
}

async function main(): Promise<void> {
  if (process.env.CAELO_SCALE_GATE_THROWAWAY_DB !== "1") {
    throw new Error(
      "scripts/scale-gate/fixture.ts seeds tens of thousands of rows and rewrites site settings. Point ADMIN_DATABASE_URL at a throwaway database and set CAELO_SCALE_GATE_THROWAWAY_DB=1.",
    );
  }
  const adminUrl = requireEnv("ADMIN_DATABASE_URL");
  const publicUrl = requireEnv("PUBLIC_ADMIN_DATABASE_URL");
  const n = Number.parseInt(process.env.SCALE_GATE_PAGES ?? "50000", 10);
  if (!Number.isInteger(n) || n < 100)
    throw new Error("SCALE_GATE_PAGES must be an integer >= 100");
  const out = argValue("--out", "scale-gate-fixture.json");
  // The history's shape: the gate's own (page edits on the draft), or a
  // real install's (rows-read/history-shape.ts), at `--history-factor` times its
  // history per page.
  const historyShape = argValue("--history", "pages");
  if (historyShape !== "pages" && historyShape !== "searchviu")
    throw new Error("--history must be pages or searchviu");
  // With the searchVIU shape: scale what is pending by this page count
  // instead of the site's. The per-flow budget compares two site sizes
  // that hold the same open work.
  const pendingPagesArg = argValue("--pending-pages", "");
  const pendingPages = pendingPagesArg === "" ? undefined : Number.parseInt(pendingPagesArg, 10);
  if (pendingPages !== undefined && (!Number.isInteger(pendingPages) || pendingPages < 1)) {
    throw new Error("--pending-pages must be a positive integer");
  }
  const historyFactor = Number.parseFloat(argValue("--history-factor", "1"));
  if (!Number.isFinite(historyFactor) || historyFactor <= 0)
    throw new Error("--history-factor must be a positive number");
  const headerMenu = process.argv.includes("--header-menu");
  // Epic #1872 — the plugins the site runs with: all (the gate's shape),
  // none (the core alone) or a comma list. What a plugin's site data needs
  // (locales, language versions, placeholders, template copies, ratings,
  // draft plugin rows) is seeded only for an active plugin.
  const plugins = selectPlugins(argValue("--plugins", "all"));
  const active = new Set(plugins.map((p) => p.slug));
  // Epic #1872 — the article's text per page, in KB (default: 0.6 KB of
  // lorem ipsum, what the flow budget's sites are recorded with).
  const articleKbArg = argValue("--article-kb", "");
  const articleKb = articleKbArg === "" ? null : Number.parseFloat(articleKbArg);
  if (articleKb !== null && (!Number.isFinite(articleKb) || articleKb <= 0 || articleKb > 200)) {
    throw new Error("--article-kb must be a number of KB between 0 and 200");
  }
  const sources = Math.round(n * 0.7);
  const variants = n - sources;
  const started = Date.now();
  const step = (label: string) =>
    console.log(`[scale-gate fixture] ${((Date.now() - started) / 1000).toFixed(1)}s ${label}`);

  const adapter = new DatabaseAdapter({ adminDatabaseUrl: adminUrl, publicDatabaseUrl: publicUrl });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  const raw = new SQL(adminUrl, { max: 2 });
  const rawPublic = new SQL(publicUrl, { max: 1 });

  /** One transaction as `system`, for the bulk part. */
  const asSystem = <T>(fn: (tx: SQL) => Promise<T>): Promise<T> =>
    raw.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx.unsafe("SET LOCAL statement_timeout = 0");
      return fn(tx as unknown as SQL);
    }) as Promise<T>;

  const op = async <T>(ctx: ExecutionContext, name: string, input: unknown): Promise<T> => {
    const r = await execute(registry, adapter, ctx, name, input);
    if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error).slice(0, 800)}`);
    return r.value as T;
  };

  try {
    const existing = (await asSystem(
      (tx) => tx`SELECT count(*)::int AS n FROM pages`,
    )) as unknown as { n: number }[];
    if ((existing[0]?.n ?? 0) > 0) {
      throw new Error(
        "the database already holds pages — the fixture seeds a fresh install only (drop and re-migrate it)",
      );
    }

    // --- People: owner + editors (users are seed data, logins are real).
    const passwordHash = await hashPassword(PASSWORD);
    const people = await asSystem(async (tx) => {
      const made: { email: string; id: string }[] = [];
      for (let i = 0; i <= EDITORS; i += 1) {
        const email = i === 0 ? "owner@scale-gate.example" : `editor${i}@scale-gate.example`;
        const actor = (await tx`
          INSERT INTO actors (kind, display_name) VALUES ('human', ${email}) RETURNING id::text AS id
        `) as unknown as { id: string }[];
        const id = actor[0]?.id ?? "";
        await tx`INSERT INTO users (id, email, password_hash, is_first_owner, onboarded_at)
                 VALUES (${id}::uuid, ${email}, ${passwordHash}, ${i === 0}, now())`;
        await tx`INSERT INTO user_roles (user_id, role_id)
                 SELECT ${id}::uuid, r.id FROM roles r WHERE r.name = ${i === 0 ? "owner" : "editor"}`;
        made.push({ email, id });
      }
      await tx`UPDATE site_defaults SET site_base_url = ${SITE_BASE_URL} WHERE id = 1`;
      return made;
    });
    const owner = people[0];
    if (!owner) throw new Error("owner seed failed");
    const ownerCtx: ExecutionContext = {
      actorId: owner.id,
      actorKind: "human",
      requestId: "scale-gate",
    };
    // Live Mode refuses to open without an AI provider (/welcome/ai). The
    // load never calls the model: agents use Power-MCP tools directly.
    await op(SYS, "ai_providers.set", {
      name: "anthropic",
      displayName: "Scale gate (never called)",
      isActive: true,
      apiKey: "sk-ant-scale-gate-not-a-real-key",
    });
    step("people + AI provider");

    // --- The chosen plugins, active (every shipped one by default, #1390).
    // Newsletter sends mail, so its activation needs a configured transport
    // first (#1332). Nothing listens on the port: the load subscribes
    // nobody, so nothing is sent.
    if (active.has("newsletter")) {
      await op(SYS, "email_config.set", {
        transport: "smtp",
        fromAddress: "news@scale-gate.example",
        config: { host: "127.0.0.1", port: 2525, secure: false },
      });
    }
    const report = await bootstrap({
      infra: { adapter, registry },
      pluginsRoot: "/dev/null/unused",
      systemActorId: SYSTEM_ACTOR_ID,
      testPlugins: plugins.map((definition) => ({ definition })),
    });
    if (report.failed.length > 0 || report.loaded.length !== plugins.length)
      throw new Error(`plugin bootstrap: ${JSON.stringify(report)}`);
    if (active.has("international-site")) {
      const locales = await runPluginOperation({
        invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
        pluginSlug: "international-site",
        operationName: "set_locales",
        args: {
          locales: [
            { code: "en", displayName: "English", urlStrategy: "none", isDefault: true },
            { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: false },
          ],
        },
      });
      if (!locales.ok) throw new Error(`set_locales: ${locales.error.message}`);
    }
    // #1829 — a form is a module; save_forms registers the fields it sends.
    const formModule = await op<{ moduleId: string }>(SYS, "modules.create", {
      slug: "sg-contact-form",
      displayName: "Contact form",
      html:
        '<form data-caelo-form="sg-contact" data-page-id="{{page.id}}" hidden>' +
        '<input type="email" name="email" required><textarea name="message" required></textarea>' +
        '<button type="submit"></button><p data-form-status><span data-form-sent hidden></span>' +
        "<span data-form-error hidden></span></p></form>",
    });
    if (active.has("forms")) {
      const form = await runPluginOperation({
        invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
        pluginSlug: "forms",
        operationName: "save_forms",
        args: { moduleIds: [formModule.moduleId] },
      });
      if (!form.ok) throw new Error(`save_forms: ${form.error.message}`);
    }
    step(`plugins (${report.loaded.map((p) => p.slug).join(", ") || "none"}) + locales + form`);

    // --- Structure: categories, a news page type, modules, a mega menu.
    const vocab = await op<{ lists: { id: string }[] }>(SYS, "lists.upsert_many", {
      lists: [
        {
          slug: "sg-categories",
          name: "News categories",
          purpose: "Sections the news are filed under",
          type: "categories",
          items: Array.from({ length: CATEGORIES }, (_, i) => ({
            node: "category",
            values: { name: `Category ${i + 1}`, slug: `category-${i + 1}` },
          })),
        },
      ],
    });
    const vocabId = vocab.lists[0]?.id ?? "";
    const catItems = (
      await op<{ list: { items: { id: string }[] } }>(SYS, "lists.get", { slug: "sg-categories" })
    ).list.items.map((it) => it.id);
    // #1276 — a template serves a chosen page type; the News type is
    // created with it, the template as its default.
    const { templateId } = await op<{ templateId: string }>(SYS, "templates.create", {
      slug: "sg-news",
      displayName: "News article",
      html: '<main><caelo-slot name="content"></caelo-slot></main>',
      newPageType: {
        slug: "news",
        name: "News",
        purpose: "Dated news articles",
        collection: true,
        properties: [],
        vocabularies: [{ list: vocabId, cardinality: "many" }],
      },
    });
    const article = await op<{ moduleId: string }>(SYS, "modules.create", {
      slug: "sg-article",
      displayName: "Article",
      description: "The body of a news article: heading and text.",
      html: '<article><h1>{{heading}}</h1><div class="body">{{body}}</div></article>',
      ...(headerMenu ? { css: moduleCss("article", 10) } : {}),
      fields: [
        { name: "heading", kind: "text", label: "Heading", default: "Heading" },
        { name: "body", kind: "richtext", label: "Body", default: "<p>Body</p>" },
      ],
    });
    const feed = await op<{ moduleId: string }>(SYS, "modules.create", {
      slug: "sg-news-feed",
      displayName: "Latest news",
      description: "The newest news articles, as a page query.",
      html: '<ul class="feed">{{#latest}}<li><a href="{{link}}">{{title}}</a></li>{{/latest}}</ul>',
      fields: [
        {
          name: "latest",
          kind: "list",
          label: "Latest news",
          listType: "links",
          bind: "source",
          source: {
            kind: "query",
            editable: ["limit"],
            defaults: { page_type: "news", order: "published_desc", limit: 5 },
          },
        },
      ],
    });
    // A third-party player: the consent-manager finds the vendor host in
    // the module and in its placements' values (#1390).
    const video = await op<{ moduleId: string }>(SYS, "modules.create", {
      slug: "sg-video",
      displayName: "Video",
      description: "An embedded video player with a caption.",
      html: '<figure class="video"><iframe src="https://www.youtube-nocookie.com/embed/{{video_id}}" title="{{caption}}" loading="lazy" allowfullscreen></iframe><figcaption>{{caption}}</figcaption></figure>',
      fields: [
        { name: "video_id", kind: "text", label: "Video id", default: "M7lc1UVf-VE" },
        { name: "caption", kind: "text", label: "Caption", default: "Video" },
      ],
    });
    await op(SYS, "list_types.upsert_many", {
      listTypes: [
        {
          slug: "sg-mega",
          name: "Mega menu",
          purpose: "Header navigation with columns and the latest news",
          role: "navigation",
          root: { allow: ["column"] },
          nodes: {
            column: {
              label: "Column",
              fields: [{ name: "heading", type: "text", label: "Heading", required: true }],
              children: { name: "links", allow: ["news"] },
            },
            news: {
              label: "Latest news",
              fields: [],
              source: {
                kind: "query",
                editable: ["limit"],
                defaults: { page_type: "news", order: "published_desc", limit: 3 },
              },
            },
          },
        },
      ],
    });
    await op(SYS, "lists.upsert_many", {
      lists: [
        {
          slug: "sg-header",
          name: "Header",
          purpose: "Main navigation",
          type: "sg-mega",
          items: [
            {
              node: "column",
              values: { heading: "News" },
              children: [{ node: "news", values: {}, query: { limit: 3 } }],
            },
          ],
        },
      ],
    });
    step("structure");

    // --- Volume: pages, placements, terms, SEO, variant groups.
    const pageTypeRows = (await asSystem(
      (tx) => tx`SELECT id::text AS id FROM page_types WHERE slug = 'news' AND deleted_at IS NULL`,
    )) as unknown as { id: string }[];
    const pageTypeId = pageTypeRows[0]?.id ?? "";
    const pluginRows = (await asSystem(
      (tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = 'international-site'`,
    )) as unknown as { id: string }[];
    const pluginId = pluginRows[0]?.id ?? "";
    if (!pageTypeId) throw new Error("page type missing");
    if (active.has("international-site") && !pluginId)
      throw new Error("international-site row missing");

    await asSystem(async (tx) => {
      await tx.unsafe(`
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed, current_path, status,
                           first_published_at, created_at, updated_at)
        SELECT 'news-' || i, 'News article ' || i, 'News ' || i, '${templateId}', '${pageTypeId}', true,
               '/news-' || i, 'published',
               now() - (i || ' minutes')::interval, now() - (i || ' minutes')::interval, now()
        FROM generate_series(1, ${sources}) i`);
      await tx.unsafe(`
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed, current_path, status,
                           first_published_at, created_at, updated_at)
        SELECT 'nachricht-' || i, 'Nachricht ' || i, 'Nachricht ' || i, '${templateId}', '${pageTypeId}', true,
               '/de/nachricht-' || i, 'published',
               now() - (i || ' minutes')::interval, now() - (i || ' minutes')::interval, now()
        FROM generate_series(1, ${variants}) i`);
      // The pages the articles link (`--article-kb`), read once: a lookup
      // per paragraph and page would read the pages table 2.9 million
      // times at 50,000 pages.
      const linked = (
        (await tx.unsafe(`SELECT id::text AS id FROM pages
                  WHERE slug IN (${Array.from({ length: 50 }, (_, i) => `'news-${i + 1}'`).join(", ")})
                  ORDER BY substring(slug from 6)::int`)) as unknown as { id: string }[]
      ).map((r) => r.id);
      // One article placement per page, each with its own content instance.
      await tx.unsafe(`
        WITH p AS MATERIALIZED (
               SELECT id, title, gen_random_uuid() AS ci_id FROM pages WHERE deleted_at IS NULL),
             ci AS (
               INSERT INTO content_instances (id, module_id, "values")
               SELECT p.ci_id, '${article.moduleId}',
                      jsonb_build_object('heading', p.title,
                                         'body', ${articleBodySql(articleKb, linked)})
               FROM p RETURNING id)
        INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
        SELECT p.id, 'content', 0, '${article.moduleId}', p.ci_id, 'unsynced'
        FROM p WHERE EXISTS (SELECT 1 FROM ci WHERE ci.id = p.ci_id)`);
      // Every 50th English page is an overview with the page-query feed.
      await tx.unsafe(`
        WITH ci AS (
          INSERT INTO content_instances (module_id, "values", slug, display_name, purpose)
          VALUES ('${feed.moduleId}', '{}'::jsonb, 'sg-latest-news', 'Latest news', 'Shared feed of the newest articles')
          RETURNING id)
        INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
        SELECT p.id, 'content', 1, '${feed.moduleId}', ci.id, 'synced'
        FROM pages p, ci WHERE p.slug ~ '^news-[0-9]+$' AND (substring(p.slug from 6)::int % 50) = 0`);
      // About every 20th page embeds the video, with its own content
      // instance. Which pages, and each page's category below, follow the
      // slug, not the random id: every run of a size seeds the same site,
      // so a flow that previews a page measures the same modules each time
      // (the flow budget, #1853).
      await tx.unsafe(`
        WITH p AS MATERIALIZED (
               SELECT id, title, gen_random_uuid() AS ci_id FROM pages
               WHERE deleted_at IS NULL AND (abs(hashtext(slug)) % ${VIDEO_EVERY}) = 0),
             ci AS (
               INSERT INTO content_instances (id, module_id, "values")
               SELECT p.ci_id, '${video.moduleId}',
                      jsonb_build_object('video_id', 'M7lc1UVf-VE', 'caption', 'Video about ' || p.title)
               FROM p RETURNING id)
        INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
        SELECT p.id, 'content', 2, '${video.moduleId}', p.ci_id, 'unsynced'
        FROM p WHERE EXISTS (SELECT 1 FROM ci WHERE ci.id = p.ci_id)`);
      await tx.unsafe(`
        INSERT INTO page_terms (page_id, list_id, item_id)
        SELECT p.id, '${vocabId}', (ARRAY['${catItems.join("','")}']::uuid[])[1 + (abs(hashtext(p.slug)) % ${catItems.length})]
        FROM pages p`);
      await tx.unsafe(`
        INSERT INTO pages_seo (page_id, meta_description)
        SELECT id, 'About ' || title FROM pages
        ON CONFLICT (page_id) DO UPDATE SET meta_description = EXCLUDED.meta_description`);
      // The language versions are international-site's: without it the
      // German pages are pages of their own.
      if (!active.has("international-site")) return;
      await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${pluginId}', true)`);
      await tx.unsafe(`
        WITH pairs AS (
          SELECT en.id AS en, de.id AS de, gen_random_uuid() AS g
          FROM generate_series(1, ${variants}) i
          JOIN pages en ON en.slug = 'news-' || i
          JOIN pages de ON de.slug = 'nachricht-' || i)
        INSERT INTO plugin_international_site.page_variants
          (group_id, page_id, locale_code, translation_status, label, created_at)
        SELECT g, en, 'en', 'source', 'English', now() - interval '1 second' FROM pairs
        UNION ALL
        SELECT g, de, 'de', 'up_to_date', 'Deutsch', now() FROM pairs`);
    });
    step(`pages: ${sources} en + ${variants} de`);

    // --- Plugin components on pages the editors open (#1390): one
    // placeholder module per page and plugin (the placeholder names its
    // page), the placements in bulk.
    const editorPages = (await asSystem(
      (tx) => tx`SELECT id::text AS id, current_path AS path FROM pages
                 WHERE slug ~ '^news-[0-9]+$' ORDER BY substring(slug from 6)::int LIMIT 500`,
    )) as unknown as { id: string; path: string }[];
    const placeholders: { pageId: string; moduleId: string }[] = [];
    for (const [k, slug] of COMPONENT_PLUGIN_SLUGS.entries()) {
      // A placeholder of an inactive plugin would name a component nothing serves.
      if (!active.has(slug)) continue;
      for (let j = 0; j < COMPONENT_PAGES_PER_PLUGIN; j += 1) {
        // Editors walk the pages in steps of 7 (run.ts): these come early.
        const page = editorPages[((k * COMPONENT_PAGES_PER_PLUGIN + j) * 7) % editorPages.length];
        if (!page) throw new Error("no editor pages to place plugin components on");
        const m = await op<{ moduleId: string }>(SYS, "modules.create", {
          slug: `plugin-${slug}-${j}`,
          displayName: `${slug} (placeholder)`,
          html: `<div data-caelo-plugin="${slug}" data-page-id="${page.id}"><!-- ${slug} loads here --></div>`,
          css: "",
          js: "",
        });
        placeholders.push({ pageId: page.id, moduleId: m.moduleId });
      }
    }
    await asSystem(async (tx) => {
      if (placeholders.length === 0) return;
      await tx.unsafe(`
        WITH p AS MATERIALIZED (
               SELECT x."pageId" AS page_id, x."moduleId" AS module_id, gen_random_uuid() AS ci_id
               FROM jsonb_to_recordset('${JSON.stringify(placeholders)}'::jsonb)
                    AS x("pageId" uuid, "moduleId" uuid)),
             ci AS (
               INSERT INTO content_instances (id, module_id, "values")
               SELECT p.ci_id, p.module_id, '{}'::jsonb FROM p RETURNING id)
        INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
        SELECT p.page_id, 'content', 3, p.module_id, p.ci_id, 'unsynced'
        FROM p WHERE EXISTS (SELECT 1 FROM ci WHERE ci.id = p.ci_id)`);
    });
    // Epic #1893 — comments and ratings show their page data through a
    // module copied from the plugin's template (no component placeholder):
    // one copy each, placed in one call on pages the editors open.
    const templateCopies: ReadonlyArray<readonly [string, string]> = [
      ["comments", "comment-section"],
      ["ratings", "page-rating"],
    ];
    for (const [k, [plugin, template]] of templateCopies.entries()) {
      if (!active.has(plugin)) continue;
      const pageIds = [
        ...new Set(
          Array.from({ length: COMPONENT_PAGES_PER_PLUGIN }, (_, j) => {
            const slot = (COMPONENT_PLUGIN_SLUGS.length + k) * COMPONENT_PAGES_PER_PLUGIN + j;
            return editorPages[(slot * 7) % editorPages.length]?.id;
          }).filter((id): id is string => id !== undefined),
        ),
      ];
      await op(SYS, "modules.insert_from_plugin_template", {
        plugin,
        template,
        displayName: `${plugin} section`,
        place: { target: { kind: "pages", pageIds }, blockName: "content", position: "bottom" },
      });
    }
    // Ratings on a tenth of the English pages, three each: the ratings
    // worker's recount has visitor rows to collect (the outside twin).
    const ratingsRows = (await asSystem(
      (tx) => tx`SELECT id::text AS id FROM plugins WHERE slug = 'ratings'`,
    )) as unknown as { id: string }[];
    const ratingsId = ratingsRows[0]?.id ?? "";
    if (active.has("ratings") && !ratingsId) throw new Error("ratings plugin row missing");
    const rated = active.has("ratings")
      ? ((await asSystem(
          (tx) => tx`SELECT id::text AS id, slug FROM pages
                     WHERE slug ~ '^news-[0-9]+$' AND substring(slug from 6)::int % 10 = 3`,
        )) as unknown as { id: string; slug: string }[])
      : [];
    if (rated.length > 0)
      await rawPublic.begin(async (tx) => {
        await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${ratingsId}', true)`);
        await tx.unsafe(`
        INSERT INTO plugin_ratings.ratings (page_id, visitor_id, score, created_at)
        SELECT p.id::uuid, 'sg-visitor-' || v, 1 + (abs(hashtext(p.slug || v::text)) % 5), now()
        FROM unnest(ARRAY['${rated.map((p) => p.id).join("','")}']::text[],
                    ARRAY['${rated.map((p) => p.slug).join("','")}']::text[]) AS p(id, slug),
             generate_series(1, 3) v`);
      });
    step(
      `plugin data: ${placeholders.length} component placements, ${templateCopies.filter(([p]) => active.has(p)).length} template copies, ${rated.length * 3} ratings`,
    );

    // --- Chats: twenty open chats on the shared draft, one per editor.
    const chats: string[] = [];
    for (let i = 0; i < OPEN_CHATS; i += 1) {
      const c = await op<{ chatSessionId: string }>(ownerCtx, "chat.create_session", {
        title: `Open chat ${i + 1}`,
      });
      chats.push(c.chatSessionId);
    }
    const editors: { email: string; sessionToken: string; chatSessionId: string }[] = [];
    for (const person of people.slice(1)) {
      const login = await op<{ token: string }>(SYS, "auth.login", {
        email: person.email,
        password: PASSWORD,
      });
      const c = await op<{ chatSessionId: string }>(
        { actorId: person.id, actorKind: "human", requestId: "scale-gate" },
        "chat.create_session",
        { title: `Editor ${person.email}` },
      );
      editors.push({
        email: person.email,
        sessionToken: login.token,
        chatSessionId: c.chatSessionId,
      });
    }
    const draft = (await asSystem(
      (tx) => tx`SELECT branch_id::text AS id FROM site_draft WHERE id = 1`,
    )) as unknown as { id: string }[];
    const draftBranchId = draft[0]?.id ?? "";
    if (!draftBranchId) throw new Error("site_draft row missing");
    step("chats");

    /** The page the site's root serves (the searchVIU shape only), left out of the lists below. */
    let homePageId: string | null = null;
    if (historyShape === "searchviu") {
      // This shape is staged (profile-flows.ts): a staging build refuses a
      // site without a language and one whose root serves no page.
      const home = editorPages[1];
      if (!home) throw new Error("no page to make the home page");
      await asSystem((tx) => tx`UPDATE site_defaults SET site_language = 'en' WHERE id = 1`);
      await op(SYS, "pages.set_home_page", { pageId: home.id });
      homePageId = home.id;
      // --- A real install's content shape and history (rows-read/history-shape.ts).
      const section = await op<{ moduleId: string }>(SYS, "modules.create", {
        slug: "sg-section",
        displayName: "Section",
        description: "A titled section listing cards.",
        html: '<section><h2>{{section_title}}</h2><div class="cards">{{#cards}}{{>.}}{{/cards}}</div></section>',
        fields: [
          { name: "section_title", kind: "text", label: "Title", default: "Section" },
          { name: "cards", kind: "module-list", label: "Cards" },
        ],
      });
      const card = await op<{ moduleId: string }>(SYS, "modules.create", {
        slug: "sg-card",
        displayName: "Card",
        description: "One card of a section: a title and a short text.",
        html: '<article class="card"><h3>{{card_title}}</h3><p>{{card_text}}</p></article>',
        fields: [
          { name: "card_title", kind: "text", label: "Title", default: "Card" },
          { name: "card_text", kind: "text", label: "Text", default: "Text" },
        ],
      });
      const isolated = await op<{ chatBranchId: string }>(ownerCtx, "chat.create_session", {
        title: "Experiment with pending plugin rows",
        isolation: "experiment",
      });
      const pluginIds = (await asSystem(
        (tx) => tx`SELECT slug, id::text AS id FROM plugins
                   WHERE slug IN ('consent-manager', 'international-site')`,
      )) as unknown as { slug: string; id: string }[];
      const pluginIdOf = (slug: string): string => {
        const id = pluginIds.find((p) => p.slug === slug)?.id;
        if (!id) throw new Error(`searchVIU shape: plugin ${slug} is not active`);
        return id;
      };
      const seeded = await asSystem(async (tx) => {
        // Loaded without change-journal rows, like the history below.
        await tx.unsafe("SET CONSTRAINTS ALL IMMEDIATE");
        for (const t of SHAPE_HISTORY_TABLES) {
          await tx.unsafe(`ALTER TABLE ${t} DISABLE TRIGGER caelo_journal_insert`);
        }
        await addNestedContent(tx, {
          sectionModuleId: section.moduleId,
          cardModuleId: card.moduleId,
        });
        const report = await seedHistoryShape({
          tx,
          pages: n,
          factor: historyFactor,
          ...(pendingPages === undefined ? {} : { pendingPages }),
          generation: "sg",
          pending: true,
          actorId: owner.id,
          chats,
          draftBranchId,
          isolatedBranchId: isolated.chatBranchId,
          // searchVIU's mix of draft plugin rows: consent-manager's hosts per
          // instance and international-site's translations, in the ratio
          // they had there (23 : 12). Site-search's module report, two
          // thirds of it then, has no draft since manifest format 2 (epic
          // #1893): a Stage rewrites it without row snapshots.
          // With only some plugins active (#1872's per-plugin deltas), the
          // active ones keep their ratio; with neither, there are none.
          pluginTables: draftPluginTables(
            [
              {
                slug: "consent-manager",
                schema: "plugin_consent_manager",
                table: "value_hosts",
                rows: Math.max(50, Math.round(13.9 * n)),
                share: 66,
              },
              {
                slug: "international-site",
                schema: "plugin_international_site",
                table: "page_prop_translations",
                rows: Math.max(20, Math.round(1.3 * n)),
                share: 34,
              },
            ].filter((t) => active.has(t.slug)),
            pluginIdOf,
          ),
        });
        for (const t of SHAPE_HISTORY_TABLES) {
          await tx.unsafe(`ALTER TABLE ${t} ENABLE TRIGGER caelo_journal_insert`);
        }
        return report;
      });
      step(
        `searchVIU shape x${historyFactor}: ${seeded.headers} headers, ` +
          `${seeded.instanceSnapshots} instance states, ${seeded.pluginRowSnapshots} plugin row states`,
      );
    } else {
      // --- History: ≈4·N staged snapshots, ≈0.4·N pending on the draft.
      const staged = 4 * n;
      const pending = Math.round(0.4 * n);
      await asSystem(async (tx) => {
        // #1267 — the history is loaded without change-journal rows, inside
        // this transaction only: in production snapshots this old are past
        // the journal's retention, so their rows would be gone already.
        // The previous release's site-view trigger (0394) is a DEFERRED
        // constraint trigger, kept until 0442: its events would be pending
        // at the ALTER TABLE below ("pending trigger events"). Firing it per
        // statement in this transaction keeps it running, just not deferred.
        await tx.unsafe("SET CONSTRAINTS ALL IMMEDIATE");
        for (const t of ["site_snapshots", "page_snapshots"]) {
          await tx.unsafe(`ALTER TABLE ${t} DISABLE TRIGGER caelo_journal_insert`);
        }
        const pageState = (title: string) => `jsonb_build_object(
            'schemaVersion', 1, 'slug', p.slug, 'title', ${title}, 'shortTitle', p.short_title,
            'templateId', p.template_id, 'status', p.status, 'version', p.version, 'deletedAt', null,
            'parentPageId', p.parent_page_id, 'pageTypeId', p.page_type_id, 'pageTypeConfirmed', p.page_type_confirmed, 'properties', p.properties,
            'terms', '[]'::jsonb)`;
        await tx.unsafe(`
          WITH pg AS (SELECT id, row_number() OVER (ORDER BY slug, id) AS rn FROM pages),
               cnt AS (SELECT count(*) AS c FROM pg),
               h AS (
                 INSERT INTO site_snapshots (actor_id, op_kind, description, chat_task_id, chat_branch_id,
                                             created_at, staged_at)
                 SELECT '${owner.id}', 'pages.update', 'history ' || i,
                        (ARRAY['${chats.join("','")}']::uuid[])[1 + i % ${chats.length}],
                        '${draftBranchId}', now() - ((${staged} - i) || ' seconds')::interval - interval '2 days',
                        now() - ((${staged} - i) || ' seconds')::interval - interval '1 day'
                 FROM generate_series(1, ${staged}) i
                 RETURNING id, (substring(description from 9))::int AS i)
          INSERT INTO page_snapshots (site_snapshot_id, page_id, state)
          SELECT h.id, p.id, ${pageState("p.title")}
          FROM h CROSS JOIN cnt
          JOIN pg ON pg.rn = 1 + (h.i % cnt.c)
          JOIN pages p ON p.id = pg.id`);
        await tx.unsafe(`
          WITH pg AS (SELECT id, row_number() OVER (ORDER BY slug, id) AS rn FROM pages),
               h AS (
                 INSERT INTO site_snapshots (actor_id, op_kind, description, chat_task_id, chat_branch_id, created_at)
                 SELECT '${owner.id}', 'pages.update', 'pending ' || i,
                        (ARRAY['${chats.join("','")}']::uuid[])[1 + i % ${chats.length}],
                        '${draftBranchId}', now() - ((${pending} - i) || ' seconds')::interval
                 FROM generate_series(1, ${pending}) i
                 RETURNING id, (substring(description from 9))::int AS i)
          INSERT INTO page_snapshots (site_snapshot_id, page_id, state)
          SELECT h.id, p.id, ${pageState("p.title || ' (edited)'")}
          FROM h JOIN pg ON pg.rn = h.i JOIN pages p ON p.id = pg.id`);
        for (const t of ["site_snapshots", "page_snapshots"]) {
          await tx.unsafe(`ALTER TABLE ${t} ENABLE TRIGGER caelo_journal_insert`);
        }
      });
      step(`history: ${staged} staged + ${pending} pending snapshots`);
    }

    if (headerMenu) {
      // Epic #1872 — searchVIU's chrome on every page: the site-default
      // layout's header shows a shared menu and the language switcher, its
      // footer a shared list of links. Each list entry links a page, so
      // every page marks its own entry and every page's header differs. A
      // changed menu entry then reaches every page (stage-time.ts
      // `--scenarios`). Off by default: the flow budget's sites have no
      // chrome, and their recorded numbers stay comparable.
      await seedChrome(op, ownerCtx, editorPages, active.has("international-site"));
      step("header menu, language switcher, footer links");
    }

    // --- MCP tokens for the agents (scope `power`: Power-MCP tool calls).
    const mcpTokens: string[] = [];
    for (let i = 0; i < AGENTS; i += 1) {
      const t = await op<{ plaintextToken: string }>(ownerCtx, "mcp_tokens.create", {
        displayName: `scale-gate agent ${i + 1}`,
        scope: "power",
      });
      mcpTokens.push(t.plaintextToken);
    }
    step("mcp tokens");

    const untranslated = (await asSystem(
      (tx) => tx`SELECT id::text AS id, current_path AS path FROM pages
                 WHERE slug ~ '^news-[0-9]+$' AND substring(slug from 6)::int > ${variants}
                 ORDER BY substring(slug from 6)::int`,
    )) as unknown as { id: string; path: string }[];
    await asSystem((tx) => tx`ANALYZE`);
    await rawPublic`ANALYZE`;

    const fixture: ScaleGateFixture = {
      pages: n,
      draftBranchId,
      editors,
      mcpTokens,
      // The home page's path changed when it became the home page.
      untranslated: untranslated.filter((p) => p.id !== homePageId),
      editorPages: editorPages.filter((p) => p.id !== homePageId),
    };
    await Bun.write(out, JSON.stringify(fixture, null, 2));
    step(`wrote ${out}`);
  } finally {
    await raw.end();
    await rawPublic.end();
    await adapter.close();
  }
}

await main();
process.exit(0);
