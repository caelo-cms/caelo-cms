// SPDX-License-Identifier: MPL-2.0

/**
 * #1819 — a language version's own fields, end to end (real Postgres, the
 * real plugin host, international-site active, a scripted AI).
 *
 * Seen on searchVIU (v0.12.19): the `ratgeber` page type has a richtext
 * property `grafik_svg` with an inline SVG per article. On the English
 * hub, whose cards list the articles with a page query, every card was
 * refused (`plugin-value-refused:international-site.list-resolve.page/…
 * /props/grafik_svg:element-svg`) and Publish live refused the build: the
 * plugin kept the English property in its own storage and laid it over the
 * page as an overlay, a plugin value held to the prose rule.
 *
 * Maintainer decision (2026-11-29): "translation in the page is right —
 * but fix it correctly: an LLM normally doesn't need to translate SVGs;
 * fix this optimally in the core." So:
 *   - a language version's properties are its own core fields, written by
 *     translate_variant with the page; they render as core values on the
 *     page and in every listing;
 *   - markup never goes through the translator: a rich text is offered by
 *     its readable texts (core's segment helper) and rebuilt on the
 *     source's markup;
 *   - a value someone sets on a language page on purpose (an own SVG) is
 *     never overwritten, shows as `own` in intl_status, and
 *     `resumeAutomatic` hands it back;
 *   - list overlays stay plugin values: one with the core source's markup
 *     passes, any other markup is still refused, at write and at render;
 *   - the translations stored the old way move into the pages once.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrap,
  drainChangeConsumers,
  resetPluginHost,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import intlPlugin from "@caelo-cms/plugin-international-site";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { ToolRegistry } from "../ai/tools/dispatch.js";
import { inspectPageRenderTool } from "../ai/tools/inspect-page-render.js";
import { setDeployBridge } from "../ops/deploy.js";
import { registerAdminOps } from "../register.js";
import { stageChatSessions } from "../stage/stage-chats.js";
import { pinSiteBaseUrl } from "./fixtures/site-base-url.js";
import { pinSiteLanguage } from "./fixtures/site-language.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1819" };
const AI: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-000000000a1a",
  actorKind: "ai",
  requestId: "t1819-ai",
};
const OWNER_ID = crypto.randomUUID();
const OWNER: ExecutionContext = { actorId: OWNER_ID, actorKind: "human", requestId: "t1819-owner" };
const PFX = "t1819";
const TYPE = `${PFX}-ratgeber`;
const ICONS = `${PFX}-icons`;
const ICON_ITEM = "00000000-0000-4000-9000-000000181901";

/** An article's inline graphic: its label is the only text, the geometry is markup. */
const svg = (label: string, shape = '<circle cx="5" cy="5" r="4"></circle>') =>
  `<svg role="img" aria-label="${label}" viewBox="0 0 10 10">${shape}</svg>`;
const OWN_SHAPE = '<rect width="8" height="8"></rect>';

/** The scripted translator: "Grafik" → "Chart", anything else gets an "EN " prefix. */
const translate = (text: string) =>
  text.includes("Grafik") ? text.replaceAll("Grafik", "Chart") : `EN ${text}`;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The fenced `path:` texts of a prompt part. */
function pairsOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/([^\n]+):\n```\n([\s\S]*?)\n```/g)) {
    if (m[1] && m[2] !== undefined) out.set(m[1], m[2]);
  }
  return out;
}

/** Each `### <marker> <id> …` section's texts, cut at the page properties. */
function sectionsOf(text: string, marker: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const section of text.split(marker).slice(1)) {
    const id = section.slice(0, section.indexOf(" "));
    const body = section.split(/\n#{2,3} Page properties/)[0] ?? "";
    out.set(id, pairsOf(body.slice(body.indexOf("\n"))));
  }
  return out;
}

type Schema = {
  required: string[];
  properties: Record<string, { anyOf?: unknown[] } & Record<string, unknown>>;
};

/** Every prompt the translator got (system + user). */
const prompts: string[] = [];
/** #1821 review — runs once while the model "thinks" (a write meanwhile). */
let duringCall: (() => Promise<void>) | null = null;

const scriptedProvider = {
  resolve: async () => ({ provider: "anthropic", model: "scripted-model" }),
  complete: async () => {
    throw new Error("translations use generateObject");
  },
  generateObject: async (opts: {
    system: string;
    messages: ReadonlyArray<{ content: string }>;
    jsonSchema: Record<string, unknown>;
  }) => {
    const user = opts.messages[0]?.content ?? "";
    prompts.push(`${opts.system}\n${user}`);
    if (duringCall) {
      const run = duringCall;
      duringCall = null;
      await run();
    }
    const schema = opts.jsonSchema as Schema;
    if (schema.properties.targets) {
      const sections = sectionsOf(user, "### Target ");
      const variants = (
        schema.properties.targets as unknown as {
          items: {
            anyOf: {
              properties: { target: { enum: string[] }; strings: { required: string[] } };
            }[];
          };
        }
      ).items.anyOf;
      const targets = variants.map((v) => {
        const id = v.properties.target.enum[0] ?? "";
        return {
          target: id,
          strings: Object.fromEntries(
            v.properties.strings.required.map((p) => [
              p,
              translate(sections.get(id)?.get(p) ?? ""),
            ]),
          ),
        };
      });
      return { object: { targets }, inputTokens: 1, outputTokens: 1 };
    }
    const source = user.split("## Existing translation")[0] ?? user;
    const slots = [...sectionsOf(source, "### Slot ")].map(([slot, fields]) => ({
      slot,
      values: [...fields].map(([field, text]) => ({ field, value: translate(text) })),
    }));
    const propsPart = source.split(/\n#{2,3} Page properties[^\n]*\n/)[1] ?? "";
    const object: Record<string, unknown> = { slots };
    for (const key of schema.required) {
      if (key === "slots") continue;
      if (key === "properties") {
        object.properties = [...pairsOf(propsPart)].map(([field, text]) => ({
          field,
          value: translate(text),
        }));
      } else if (key === "title" || key === "shortTitle") {
        object[key] = `EN ${key}`;
      } else {
        object[key] = schema.properties[key]?.anyOf ? null : `EN ${key}`;
      }
    }
    return { object, inputTokens: 1, outputTokens: 1 };
  },
};

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
let testRoot: string;
let restoreBase: (() => Promise<void>) | null = null;
let restoreLanguage: (() => Promise<void>) | null = null;
const ids = {
  deArticle: "",
  enArticle: "",
  deSecond: "",
  enSecond: "",
  deHub: "",
  enHub: "",
  icons: "",
};

async function sqlSystem<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(ADMIN_URL as string);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

/** A statement inside the plugin's private schema (FORCE RLS scoped to the plugin). */
async function sqlPlugin<T>(fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  return sqlSystem(async (tx) => {
    await tx`SELECT set_config('caelo.plugin_id', (SELECT id::text FROM plugins WHERE slug = 'international-site'), true)`;
    return fn(tx);
  });
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  await sqlSystem(async (tx) => {
    await tx.unsafe('DROP SCHEMA IF EXISTS "plugin_international_site" CASCADE');
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'international-site'");
    await tx.unsafe("DELETE FROM quality_audit_runs");
    await tx.unsafe("DELETE FROM deploy_runs");
    await tx.unsafe(`DELETE FROM pages_seo WHERE page_id IN (SELECT id FROM pages)`);
    await tx.unsafe(`DELETE FROM page_modules`);
    await tx.unsafe(`DELETE FROM pages`);
    await tx.unsafe(`DELETE FROM content_instances`);
    await tx.unsafe(`DELETE FROM modules WHERE slug LIKE '%${PFX}%'`);
    await tx.unsafe(`DELETE FROM page_types WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM list_snapshots WHERE list_id IN (SELECT id FROM lists WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM lists WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM list_type_snapshots WHERE list_type_id IN (SELECT id FROM list_types WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM list_types WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM templates WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(`DELETE FROM layouts WHERE slug LIKE '${PFX}-%'`);
  });
}

async function sysOp<T>(name: string, args: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, name, args);
  if (!r.ok) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function intl<T>(operationName: string, args: unknown = {}): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.kind}: ${r.error.message}`);
  return r.value as T;
}

/**
 * The plugin's derived state judged again over every page: the draft
 * feed's full pass (#1843), asked for and run to its end.
 */
async function fullPass(): Promise<void> {
  await sqlSystem(
    (tx) => tx`
      UPDATE plugin_draft_feed_states SET pass_requested_at = now()
       WHERE plugin_id = (SELECT id FROM plugins WHERE slug = 'international-site')`,
  );
  for (let round = 0; round < 40; round++) {
    const reports = await drainChangeConsumers({ adapter, registry });
    for (const r of reports) if (r.error) throw new Error(`${r.slug}: ${r.error}`);
    if (reports.every((r) => !r.more && !r.rebuilding)) return;
  }
  throw new Error("the draft feed did not settle in 40 drains");
}

async function intlError(operationName: string, args: unknown): Promise<string> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "international-site",
    operationName,
    args,
  });
  if (r.ok) throw new Error(`${operationName} unexpectedly succeeded`);
  return r.error.message;
}

async function stage(title: string) {
  const chat = await execute(registry, adapter, OWNER, "chat.create_session", { title });
  if (!chat.ok) throw new Error(JSON.stringify(chat.error));
  const staged = await stageChatSessions({ registry, adapter }, OWNER, [
    (chat.value as { chatSessionId: string }).chatSessionId,
  ]);
  if (!staged.ok) throw new Error(staged.error.message);
  return staged.value;
}

/** What a page shows: its article head, its cards and its icons (module ids stripped). */
async function shown(pageId: string): Promise<{ html: string; missing: string[] }> {
  const r = await sysOp<{ html: string; missingSlots: string[] }>("pages.render_preview", {
    pageId,
  });
  const parts = r.html.match(
    /<figure[\s\S]*?<\/figure>|<div class="hero"[\s\S]*?<\/div>|<ul class="(?:cards|icons)"[\s\S]*?<\/ul>/g,
  );
  return {
    html: (parts ?? []).join("\n").replace(/ data-caelo-module-id="[^"]*"/g, ""),
    missing: r.missingSlots,
  };
}

/** The language page's stored properties (the AI's page read). */
async function properties(pageId: string): Promise<Record<string, unknown>> {
  const r = await sysOp<{ page: { properties: Record<string, unknown> } }>("pages.get", {
    pageId,
  });
  return r.page.properties;
}

type FieldState = { ref: string; state: string; sourceChanged: boolean };

/** intl_status's field states of one language page. */
async function fieldStates(pageId: string): Promise<Map<string, FieldState>> {
  const r = await intl<{ pageFields: { pageId: string; fields: FieldState[] }[] }>("intl_status", {
    pageId,
  });
  return new Map((r.pageFields[0]?.fields ?? []).map((f) => [f.ref, f]));
}

beforeAll(async () => {
  await cleanup();
  restoreBase = await pinSiteBaseUrl(ADMIN_URL, "https://example.com");
  restoreLanguage = await pinSiteLanguage(ADMIN_URL, "de");
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  setDeployBridge({ registry, adapter });
  testRoot = await mkdtemp(join(tmpdir(), "caelo-t1819-"));
  process.env.CAELO_SKIP_STAGING_SERVE_CHECK = "1";
  process.env.CAELO_OUTPUT_ROOT = testRoot;
  await sqlSystem(async (tx) => {
    await tx`INSERT INTO actors (id, kind, display_name) VALUES (${OWNER_ID}::uuid, 'human', 't1819 owner')`;
    await tx`INSERT INTO users (id, email, password_hash) VALUES (${OWNER_ID}::uuid, ${`${OWNER_ID}@example.test`}, 'test-only')`;
    await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${OWNER_ID}::uuid, id FROM roles WHERE name = 'owner'`;
  });
  const report = await bootstrap({
    infra: { adapter, registry, aiProvider: scriptedProvider },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: intlPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));

  const { layoutId } = await sysOp<{ layoutId: string }>("layouts.create", {
    slug: `${PFX}-layout`,
    displayName: "T1819 layout",
    html: '<body><caelo-slot name="content"></caelo-slot></body>',
    css: "",
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const { templateId } = await sysOp<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: "T1819",
    html: '<!doctype html><html><head><title>T</title></head><body><caelo-slot name="content">_</caelo-slot></body></html>',
    css: "",
    layoutId,
  });
  await sysOp("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  await sysOp("page_types.upsert_many", {
    pageTypes: [
      {
        slug: TYPE,
        name: "Ratgeber",
        purpose: "Guide articles, each with its own inline graphic.",
        collection: true,
        templates: [templateId],
        defaultTemplate: templateId,
        properties: [{ name: "grafik_svg", label: "Grafik", type: "richtext" }],
        vocabularies: [],
      },
    ],
  });
  await sysOp("list_types.upsert_many", {
    listTypes: [
      {
        slug: ICONS,
        name: "Icons",
        purpose: "Feature icons shown on the guide hub.",
        role: "content",
        root: { allow: ["icon"] },
        nodes: {
          icon: {
            label: "Icon",
            fields: [{ name: "svg", label: "Graphic", type: "richtext", required: true }],
          },
        },
      },
    ],
  });
  const lists = await sysOp<{ lists: { id: string; slug: string }[] }>("lists.upsert_many", {
    lists: [
      {
        slug: `${PFX}-icons`,
        name: "Hub icons",
        purpose: "The icons the guide hub shows.",
        type: ICONS,
        items: [{ id: ICON_ITEM, node: "icon", values: { svg: svg("Grafik schnell") } }],
      },
    ],
  });
  ids.icons = lists.lists[0]?.id ?? "";
  await intl("set_locales", {
    locales: [
      { code: "de", displayName: "Deutsch", urlStrategy: "subdirectory", isDefault: true },
      { code: "en", displayName: "English", urlStrategy: "subdirectory", isDefault: false },
    ],
  });
  const article = async (slug: string, title: string, label: string, moduleId?: string) =>
    (
      await sysOp<{ pageId: string }>("pages.build_page", {
        page: {
          slug,
          title,
          templateId,
          status: "draft",
          pageType: TYPE,
          properties: { grafik_svg: svg(label) },
        },
        modules: [
          moduleId
            ? {
                blockName: "content",
                moduleId,
                content: { source: "inline", values: { hero_svg: svg(`Grafik ${title} Kopf`) } },
              }
            : {
                blockName: "content",
                displayName: `${PFX} Artikel-Kopf`,
                description: "The head of a guide article with its graphics.",
                kind: "hero",
                html: '<figure class="art">{{page.props.grafik_svg}}</figure><div class="hero">{{hero_svg}}</div>',
                fields: [{ name: "hero_svg", kind: "richtext", label: "Hero graphic" }],
                content: { source: "inline", values: { hero_svg: svg(`Grafik ${title} Kopf`) } },
              },
        ],
      })
    ).pageId;
  ids.deArticle = await article("domain-portfolio", "Domain-Portfolio", "Grafik Domain-Portfolio");
  const placed = await sqlSystem(
    async (tx) =>
      (await tx`SELECT module_id::text AS id FROM page_modules WHERE page_id = ${ids.deArticle}::uuid`) as {
        id: string;
      }[],
  );
  ids.deSecond = await article("dns", "DNS", "Grafik DNS", placed[0]?.id);
  ids.deHub = (
    await sysOp<{ pageId: string }>("pages.build_page", {
      page: { slug: "ratgeber", title: "Ratgeber", templateId, status: "draft", pageType: "home" },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} Kartengruppe`,
          description: "Every guide article as a card with its graphic.",
          kind: "content",
          html: '<ul class="cards">{{#cards}}<li class="card">{{props.grafik_svg}}</li>{{/cards}}</ul><ul class="icons">{{#icons}}<li>{{svg}}</li>{{/icons}}</ul>',
          fields: [
            {
              name: "cards",
              kind: "list",
              label: "Cards",
              listType: "links",
              bind: "source",
              source: {
                kind: "query",
                editable: [],
                defaults: { page_type: TYPE, order: "title_asc", limit: 10 },
              },
            },
            {
              name: "icons",
              kind: "list",
              label: "Icons",
              listType: ICONS,
              bind: "shared",
              list: `caelo:list/${ids.icons}`,
            },
          ],
          content: { source: "inline", values: {} },
        },
      ],
    })
  ).pageId;
  const home = (
    await sysOp<{ pageId: string }>("pages.build_page", {
      page: { slug: "home", title: "Start", templateId, status: "draft", pageType: "home" },
      modules: [
        {
          blockName: "content",
          displayName: `${PFX} Start`,
          description: "The home page's greeting.",
          kind: "hero",
          html: "<p>Start</p>",
          fields: [],
          content: { source: "inline", values: {} },
        },
      ],
    })
  ).pageId;
  for (const id of [ids.deArticle, ids.deSecond, ids.deHub, home]) {
    await sysOp("pages.set_status", { pageId: id, status: "published" });
    await sysOp("pages_seo.autofill", { pageId: id, metaDescription: "A test page." });
  }
  const variant = async (sourcePageId: string, slug: string) =>
    (await intl<{ pageId: string }>("create_variant", { sourcePageId, localeCode: "en", slug }))
      .pageId;
  ids.enArticle = await variant(ids.deArticle, "domain-portfolio");
  ids.enSecond = await variant(ids.deSecond, "dns");
  ids.enHub = await variant(ids.deHub, "guides");
  for (const id of [ids.enArticle, ids.enSecond, ids.enHub]) {
    await sysOp("pages.set_status", { pageId: id, status: "published" });
    await sysOp("pages_seo.autofill", { pageId: id, metaDescription: "A test page." });
  }
}, 120_000);

afterAll(async () => {
  delete process.env.CAELO_SKIP_STAGING_SERVE_CHECK;
  delete process.env.CAELO_OUTPUT_ROOT;
  await cleanup();
  await restoreBase?.();
  await restoreLanguage?.();
  await rm(testRoot, { recursive: true, force: true });
  await adapter.close();
});

describe("#1819 — a language page's property is its own core field", () => {
  it("translate_variant writes it into the page: the SVG renders on the article and on the hub's cards, as in German", async () => {
    prompts.length = 0;
    const out = await intl<{ propertiesApplied: number }>("translate_variant", {
      variantPageId: ids.enArticle,
    });
    expect(out.propertiesApplied).toBe(1);
    const translated = svg("Chart Domain-Portfolio");
    // The page holds it: the AI's read returns the whole SVG, markup included.
    expect((await properties(ids.enArticle)).grafik_svg).toBe(translated);
    const article = await shown(ids.enArticle);
    expect(article.missing).toEqual([]);
    expect(article.html).toContain(`<figure class="art">${translated}</figure>`);
    expect(article.html).toContain(svg("Chart Domain-Portfolio Kopf"));
    const hub = await shown(ids.enHub);
    expect(hub.missing).toEqual([]);
    expect(hub.html).toContain(`<li class="card">${translated}</li>`);
    expect((await shown(ids.deHub)).html).toContain(svg("Grafik Domain-Portfolio"));
    // The translator saw the label and where it sits — never the markup.
    expect(prompts.join("\n")).toContain("grafik_svg#t1");
    expect(prompts.join("\n")).toContain("aria-label of svg");
    expect(prompts.join("\n")).not.toContain("<circle");
    expect(prompts.join("\n")).not.toContain("viewBox");
    // inspect_page_render shows it whole as well.
    const tools = new ToolRegistry();
    tools.register(inspectPageRenderTool);
    const inspected = await tools.dispatch(
      "inspect_page_render",
      { pageId: ids.enArticle, search: "Chart Domain-Portfolio" },
      AI,
      { adapter, registry },
    );
    expect(inspected.ok).toBe(true);
    expect(inspected.content).toContain("Chart Domain-Portfolio");
    expect(inspected.content).not.toContain("plugin-value-refused");
  }, 120_000);

  it("the Stage renders every card and records no refusal", async () => {
    await intl("translate_variant", { variantPageId: ids.enSecond });
    await intl("translate_chrome", { localeCode: "en" });
    const staged = await stage("t1819 translated");
    expect(staged.renderReport).toBeNull();
  }, 180_000);
});

describe("#1819 — an own version on a language page is never overwritten", () => {
  const ownProp = svg("Own chart", OWN_SHAPE);
  const ownHero = svg("Own hero", OWN_SHAPE);

  it("an own SVG on the page property and on the module field survives translate_variant and renders", async () => {
    await sysOp("pages.update", { pageId: ids.enArticle, properties: { grafik_svg: ownProp } });
    await sysOp("page_module_content.set", {
      pageId: ids.enArticle,
      blockName: "content",
      position: 0,
      contentValues: { hero_svg: ownHero },
    });
    const states = await fieldStates(ids.enArticle);
    expect(states.get("props.grafik_svg")?.state).toBe("own");
    expect(states.get("content:content|0:hero_svg")?.state).toBe("own");
    prompts.length = 0;
    const out = await intl<{ ownVersionsKept: number }>("translate_variant", {
      variantPageId: ids.enArticle,
      mode: "full",
    });
    expect(out.ownVersionsKept).toBe(2);
    expect(prompts.join("\n")).not.toContain("grafik_svg#t1");
    expect((await properties(ids.enArticle)).grafik_svg).toBe(ownProp);
    const article = await shown(ids.enArticle);
    expect(article.missing).toEqual([]);
    expect(article.html).toContain(`<figure class="art">${ownProp}</figure>`);
    expect(article.html).toContain(ownHero);
    expect((await shown(ids.enHub)).html).toContain(`<li class="card">${ownProp}</li>`);
    // German keeps its own.
    expect((await shown(ids.deArticle)).html).toContain(svg("Grafik Domain-Portfolio Kopf"));
  }, 120_000);

  it("a German source change after an own version shows as stale and does not overwrite it", async () => {
    await sysOp("pages.update", {
      pageId: ids.deArticle,
      properties: { grafik_svg: svg("Grafik Domain-Portfolio neu") },
    });
    const states = await fieldStates(ids.enArticle);
    expect(states.get("props.grafik_svg")).toMatchObject({ state: "own", sourceChanged: true });
    await intl("translate_variant", { variantPageId: ids.enArticle, mode: "update" });
    expect((await properties(ids.enArticle)).grafik_svg).toBe(ownProp);
  }, 120_000);

  it("resumeAutomatic hands the field back to the translator", async () => {
    const wrong = await intlError("translate_variant", {
      variantPageId: ids.enArticle,
      resumeAutomatic: ["props.nope"],
    });
    expect(wrong).toContain("intl_status({ pageId })");
    await intl("translate_variant", {
      variantPageId: ids.enArticle,
      mode: "update",
      resumeAutomatic: ["props.grafik_svg"],
    });
    expect((await properties(ids.enArticle)).grafik_svg).toBe(svg("Chart Domain-Portfolio neu"));
    const states = await fieldStates(ids.enArticle);
    expect(states.get("props.grafik_svg")).toMatchObject({
      state: "automatic",
      sourceChanged: false,
    });
    expect(states.get("content:content|0:hero_svg")?.state).toBe("own");
  }, 120_000);
});

describe("#1821 review — a value set on the page while the translator runs", () => {
  it("is kept as the page's own, and nothing else on the page reverts", async () => {
    await sysOp("pages.update", {
      pageId: ids.deArticle,
      properties: { grafik_svg: svg("Grafik Domain-Portfolio drei") },
    });
    const OWN = svg("Own while translating", OWN_SHAPE);
    duringCall = async () => {
      await sysOp("pages.update", { pageId: ids.enArticle, properties: { grafik_svg: OWN } });
    };
    const out = await intl<{ changedMeanwhile?: string[] }>("translate_variant", {
      variantPageId: ids.enArticle,
      mode: "update",
    });
    expect(out.changedMeanwhile).toEqual(["props.grafik_svg"]);
    expect((await properties(ids.enArticle)).grafik_svg).toBe(OWN);
    expect((await fieldStates(ids.enArticle)).get("props.grafik_svg")?.state).toBe("own");
    // Back to automatic for the tests after this one.
    await intl("translate_variant", {
      variantPageId: ids.enArticle,
      mode: "update",
      resumeAutomatic: ["props.grafik_svg"],
    });
  }, 180_000);
});

describe("#1819 — list overlays keep the core source's markup", () => {
  const address = () => `list/${ids.icons}/item/${ICON_ITEM}/svg`;

  it("translate_chrome translates a list entry's SVG by its text: the hub shows it as markup", async () => {
    const hub = await shown(ids.enHub);
    expect(hub.missing).toEqual([]);
    expect(hub.html).toMatch(
      new RegExp(`<ul class="icons"><li[^>]*>${escapeRe(svg("Chart schnell"))}</li></ul>`),
    );
  }, 60_000);

  it("other markup never reaches the page: kept to the source's when it fits, refused when it does not", async () => {
    const write = (value: string) =>
      runPluginOperation({
        invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
        pluginSlug: "international-site",
        operationName: "apply_translations",
        args: {
          items: [
            { kind: "addresses", localeCode: "en", translations: [{ address: address(), value }] },
          ],
        },
      });
    // Another number of texts: no place for them in the source's markup.
    const refused = await write(
      svg("Fast", '<text>more</text><circle cx="5" cy="5" r="4"></circle>'),
    );
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.error.message).toContain("markup its source does not have");
    expect(refused.ok ? "" : refused.error.message).toContain("media library");
    // Other markup with the source's texts: stored as it renders, on the source's markup.
    expect((await write(svg("Fast", OWN_SHAPE))).ok).toBe(true);
    const stored = await sqlPlugin(
      (tx) =>
        tx`SELECT value FROM plugin_international_site.list_value_translations
           WHERE address = ${address()} AND locale_code = 'en' AND caelo_deleted_at IS NULL` as Promise<
          { value: string }[]
        >,
    );
    expect(stored.map((r) => r.value)).toEqual([svg("Fast")]);
    // The plugin's own row, as a hostile or broken plugin could leave it:
    // only the source's bytes reach the page.
    const sneaked = svg("Fast", '<circle cx="5" cy="5" r="4" onclick="alert(1)"></circle>');
    await sqlPlugin(
      (tx) =>
        tx`UPDATE plugin_international_site.list_value_translations SET value = ${sneaked}
           WHERE address = ${address()} AND locale_code = 'en'`,
    );
    const hub = await shown(ids.enHub);
    expect(hub.missing).toEqual([]);
    expect(hub.html).not.toContain("onclick");
    expect(hub.html).toContain(svg("Fast"));
    // A row that does not fit the source's texts is refused at render.
    const extra = svg("Fast", '<text>more</text><circle cx="5" cy="5" r="4"></circle>');
    await sqlPlugin(
      (tx) =>
        tx`UPDATE plugin_international_site.list_value_translations SET value = ${extra}
           WHERE address = ${address()} AND locale_code = 'en'`,
    );
    expect((await shown(ids.enHub)).missing).toContain(
      `plugin-value-refused:international-site.list-resolve.${address()}:element-svg`,
    );
    // Back to the translation translate_chrome wrote (its source is unchanged,
    // so it would not offer the entry again).
    await sqlPlugin(
      (tx) =>
        tx`UPDATE plugin_international_site.list_value_translations SET value = ${svg("Chart schnell")}
           WHERE address = ${address()} AND locale_code = 'en'`,
    );
    expect((await shown(ids.enHub)).missing).toEqual([]);
  }, 120_000);
});

describe("#1819 — the stored page property translations move into the pages once", () => {
  /** The plugin's change detector of a source text (list-translation.ts `textHash`). */
  const textHash = (text: string) => {
    let h = 5381;
    for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
    return `djb2:${(h >>> 0).toString(16)}:${text.length}`;
  };
  type Moves = {
    moved: number;
    keptOwn: { pageId: string }[];
    refused: { pageId: string; property: string }[];
    waiting: number;
  };
  /** As the previous release left a page: its copy of the source, its translation in a row. */
  const legacy = async (pageId: string, value: string, sourceHash: string) => {
    await sqlPlugin(async (tx) => {
      await tx`DELETE FROM plugin_international_site.translated_fields
               WHERE field = 'props.grafik_svg' AND page_id = ${pageId}::uuid`;
      await tx`INSERT INTO plugin_international_site.page_prop_translations
                 (locale_code, page_id, field, value, source_hash, status)
               VALUES ('en', ${pageId}::uuid, 'grafik_svg', ${value}, ${sourceHash}, 'translated')`;
    });
  };
  const DNS_SOURCE = svg("Grafik DNS");

  it("moves a translation over the source's copy, keeps a page's own value, and finds nothing the second time", async () => {
    await sysOp("pages.update", { pageId: ids.enSecond, properties: { grafik_svg: DNS_SOURCE } });
    await sysOp("pages.update", {
      pageId: ids.enArticle,
      properties: { grafik_svg: svg("Own chart", OWN_SHAPE) },
    });
    await legacy(ids.enSecond, svg("Chart DNS (stored)"), textHash(DNS_SOURCE));
    await legacy(
      ids.enArticle,
      svg("Chart old (stored)"),
      textHash(svg("Grafik Domain-Portfolio neu")),
    );
    const status = await intl<{ pagePropertyMoves?: { pending: number } }>("intl_status");
    expect(status.pagePropertyMoves?.pending).toBe(2);
    const first = await intl<{ propertyMoves: Moves }>("translate_all_stale");
    expect(first.propertyMoves.moved).toBe(1);
    expect(first.propertyMoves.keptOwn.map((k) => k.pageId)).toEqual([ids.enArticle]);
    expect((await properties(ids.enSecond)).grafik_svg).toBe(svg("Chart DNS (stored)"));
    expect((await properties(ids.enArticle)).grafik_svg).toBe(svg("Own chart", OWN_SHAPE));
    expect((await fieldStates(ids.enSecond)).get("props.grafik_svg")?.state).toBe("automatic");
    expect((await fieldStates(ids.enArticle)).get("props.grafik_svg")?.state).toBe("own");
    const second = await intl<{ propertyMoves?: Moves }>("translate_all_stale");
    expect(second.propertyMoves).toBeUndefined();
    expect((await intl<{ pagePropertyMoves?: unknown }>("intl_status")).pagePropertyMoves).toBe(
      undefined,
    );
  }, 180_000);

  it("#1821 review — a stored translation with markup of its own reaches the page only on the source's markup", async () => {
    await sysOp("pages.update", { pageId: ids.enSecond, properties: { grafik_svg: DNS_SOURCE } });
    const handler = svg("Chart DNS").replace('role="img"', 'role="img" onload="window.__pwned=1"');
    await legacy(ids.enSecond, handler, textHash(DNS_SOURCE));
    const moved = await intl<{ propertyMoves: Moves }>("translate_all_stale");
    expect(moved.propertyMoves.moved).toBe(1);
    expect((await properties(ids.enSecond)).grafik_svg).toBe(svg("Chart DNS"));
    const hub = await shown(ids.enHub);
    expect(hub.missing).toEqual([]);
    expect(hub.html).not.toContain("onload");
  }, 180_000);

  it("#1821 review — one that does not fit is left out and its page translated again", async () => {
    await sysOp("pages.update", { pageId: ids.enSecond, properties: { grafik_svg: DNS_SOURCE } });
    await legacy(
      ids.enSecond,
      svg("Chart DNS", '<text>more</text><circle cx="5" cy="5" r="4"></circle>'),
      textHash(DNS_SOURCE),
    );
    const out = await intl<{ propertyMoves: Moves; translated: number }>("translate_all_stale");
    expect(out.propertyMoves.refused).toMatchObject([
      { pageId: ids.enSecond, property: "grafik_svg" },
    ]);
    // The page was marked out of date and translated in the same call.
    expect((await properties(ids.enSecond)).grafik_svg).toBe(svg("Chart DNS"));
  }, 180_000);

  it("#1821 review — a translation of an older source stays stale: the page is translated again", async () => {
    await sysOp("pages.update", { pageId: ids.enSecond, properties: { grafik_svg: DNS_SOURCE } });
    await legacy(ids.enSecond, svg("Chart DNS OLD"), textHash(svg("Grafik DNS alt")));
    const out = await intl<{ propertyMoves: Moves }>("translate_all_stale");
    expect(out.propertyMoves.moved).toBe(1);
    // Not taken as current: the page was out of date and is translated anew.
    expect((await properties(ids.enSecond)).grafik_svg).toBe(svg("Chart DNS"));
  }, 180_000);

  it("#1821 review — a page in the trash keeps its rows; a page deleted for good drops them; neither counts", async () => {
    const rowsOf = (pageId: string) =>
      sqlPlugin(
        (tx) =>
          tx`SELECT id FROM plugin_international_site.page_prop_translations
             WHERE page_id = ${pageId}::uuid AND caelo_deleted_at IS NULL` as Promise<unknown[]>,
      );
    // Deleted for good: no page, no variant row (it went with the page).
    const gone = crypto.randomUUID();
    await legacy(gone, svg("Chart"), textHash(DNS_SOURCE));
    // In the trash: the page and its variant row are still there.
    await legacy(ids.enSecond, svg("Chart DNS (trash)"), textHash(DNS_SOURCE));
    await sqlSystem(
      (tx) => tx`UPDATE pages SET deleted_at = now() WHERE id = ${ids.enSecond}::uuid`,
    );
    try {
      const status = await intl<{ pagePropertyMoves?: unknown }>("intl_status");
      expect(status.pagePropertyMoves).toBeUndefined();
      const out = await intl<{ propertyMoves: Moves & { dropped: number } }>("translate_all_stale");
      expect(out.propertyMoves.waiting).toBe(1);
      expect(out.propertyMoves.dropped).toBe(1);
      expect(await rowsOf(gone)).toHaveLength(0);
      expect(await rowsOf(ids.enSecond)).toHaveLength(1);
    } finally {
      await sqlSystem(
        (tx) => tx`UPDATE pages SET deleted_at = NULL WHERE id = ${ids.enSecond}::uuid`,
      );
      await sqlPlugin(
        (tx) =>
          tx`DELETE FROM plugin_international_site.page_prop_translations WHERE page_id = ${ids.enSecond}::uuid`,
      );
    }
  }, 180_000);
});

describe("#1819 — a variant translated before properties joined the page's fingerprint", () => {
  /** The stored fingerprint and status of the English variant of `pageId`. */
  const variantRow = async (pageId: string) =>
    (
      await sqlPlugin(
        (tx) =>
          tx`SELECT id::text AS id, source_hash, translation_status
             FROM plugin_international_site.page_variants
             WHERE page_id = ${pageId}::uuid AND caelo_deleted_at IS NULL` as Promise<
            { id: string; source_hash: string; translation_status: string }[]
          >,
      )
    )[0];

  it("stays up to date when its property is translated, and is flagged when it is still the source's copy", async () => {
    // A page type without properties: the translation's fingerprint has none.
    const tpl = await sqlSystem(
      async (tx) =>
        (await tx`SELECT template_id::text AS id FROM pages WHERE id = ${ids.deHub}::uuid`) as {
          id: string;
        }[],
    );
    const templateId = tpl[0]?.id as string;
    const faqType = (properties: unknown[]) => ({
      slug: `${PFX}-faq`,
      name: "FAQ",
      purpose: "Questions and answers.",
      collection: true,
      templates: [templateId],
      defaultTemplate: templateId,
      properties,
      vocabularies: [],
    });
    await sysOp("page_types.upsert_many", { pageTypes: [faqType([])] });
    const deFaq = (
      await sysOp<{ pageId: string }>("pages.build_page", {
        page: { slug: "faq", title: "FAQ", templateId, status: "draft", pageType: `${PFX}-faq` },
        modules: [
          {
            blockName: "content",
            displayName: `${PFX} FAQ`,
            description: "The FAQ's intro.",
            kind: "content",
            html: "<p>{{intro}}</p>",
            fields: [{ name: "intro", kind: "text", label: "Intro" }],
            content: { source: "inline", values: { intro: "Fragen" } },
          },
        ],
      })
    ).pageId;
    const enFaq = (
      await intl<{ pageId: string }>("create_variant", {
        sourcePageId: deFaq,
        localeCode: "en",
        slug: "faq",
      })
    ).pageId;
    await intl("translate_variant", { variantPageId: enFaq });
    const before = await variantRow(enFaq);
    expect(before?.translation_status).toBe("up_to_date");
    // The release adds the property: the source's fingerprint now has it.
    await sysOp("page_types.upsert_many", {
      pageTypes: [faqType([{ name: "note", label: "Note", type: "text" }])],
    });
    await sysOp("pages.update", { pageId: deFaq, properties: { note: "Hinweis" } });
    await sysOp("pages.update", { pageId: enFaq, properties: { note: "Note" } });
    await fullPass();
    const adopted = await variantRow(enFaq);
    expect(adopted?.translation_status).toBe("up_to_date");
    expect(adopted?.source_hash).not.toBe(before?.source_hash);

    // The same, with the English property still the German copy.
    await sysOp("pages.update", { pageId: enFaq, properties: { note: "Hinweis" } });
    await sqlPlugin(
      (tx) =>
        tx`UPDATE plugin_international_site.page_variants SET source_hash = ${before?.source_hash ?? ""}
           WHERE id = ${adopted?.id ?? ""}::uuid`,
    );
    await fullPass();
    expect((await variantRow(enFaq))?.translation_status).toBe("needs_update");
  }, 120_000);
});
