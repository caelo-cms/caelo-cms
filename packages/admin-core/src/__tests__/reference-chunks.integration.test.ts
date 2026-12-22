// SPDX-License-Identifier: MPL-2.0

/**
 * #1882 — the main line's reference check in chunks of pages finds exactly
 * what one scan of the whole site finds.
 *
 * The site has a finding of every kind a chunk boundary could change: a
 * link to a deleted page, to a draft page, a literal path and a broken
 * one; in page content, nested content, layout chrome (on every page), a
 * page's properties and a draft page (unshipped). A link to a draft page
 * shows only on published pages, so a place can render on a page of one
 * chunk without a finding there; three instances need the chunks to add
 * up their pages: one placed unsynced on two pages, one placed on a draft
 * page and nested on a published one, one nested on a draft page and
 * placed on a published one. Each is top-level, renders on two pages and
 * is fixed on the instance. Instances also reach pages only through the
 * design, which a chunk must load whatever pages it holds: one embedded by a
 * layout module's list field default, one by a shared list's entry (and
 * one entry embedding a deleted instance). And through a plugin: link
 * locations of its own rows (one site-wide, one a German version of the
 * shared instance), language versions from its link-resolve answers (a
 * German page linking a page without one), and a page's term naming a
 * vocabulary entry that was removed. The whole scan is the reader before
 * #1882 (every row in one model); the chunked one runs with one, two, three
 * and four pages per chunk and with the default.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  hasLinkResolveContributors,
  resetPluginHost,
  resolveLinkVariants,
  runPluginOperation,
} from "@caelo-cms/plugin-host";
import { definePlugin, type PluginAdminQuery } from "@caelo-cms/plugin-sdk";
import {
  DatabaseAdapter,
  execute,
  OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { createSiteLinkIndex, type ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { loadLinkTargetLookup } from "../links/canonicalise.js";
import { scanMainReferences } from "../links/reference-chunks.js";
import {
  findReferenceIssues,
  type ReferenceIssue,
  referenceIssuesUnder,
} from "../links/reference-integrity.js";
import { loadReferenceSources } from "../links/reference-sources.js";
import { loadPageRows } from "../lists/pages-view.js";
import { lockPluginRow } from "../locks.js";
import { loadPublishPageUrlStyle } from "../ops/content/public-urls.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "ref-chunks",
};
const PFX = `t1882-${Date.now().toString(36)}`;

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
/** Instances whose place renders on two pages, one of them in another chunk. */
const acrossChunks: Record<"placedTwice" | "placedOnDraft" | "nestedOnDraft", string> = {
  placedTwice: "",
  placedOnDraft: "",
  nestedOnDraft: "",
};
/** A draft page every page's header links to. */
let draftTarget = "";
/** Rows the design and plugin cases name. */
const fx: Record<string, string> = {};

const PLUGIN_SLUG = "t1882-chunks";
/** page id → its link-resolve answer. */
const variants: Record<string, { variant: string; group: string | null }> = {};

/**
 * A plugin with link-resolve answers (language versions) and link
 * locations: each row of its `links` table is a value checked like core
 * content, site-wide or as a language's own version of a shared instance.
 */
const plugin = definePlugin({
  slug: PLUGIN_SLUG,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    links: {
      description: "Link values, site-wide or a language's own version.",
      columns: { label: "text", data: "jsonb", variant: "text", replaces: "text" },
      direction: { adminOnly: { draft: true } },
    },
  },
  requestedCapabilities: ["link_resolve"],
  linkResolveOperation: "resolve",
  linkResolveReads: { tables: [] },
  linkLocationsOperation: "link_locations",
  operations: {
    resolve: async (_ctx, args) => {
      const { pageIds } = args as { pageIds: string[] };
      return {
        pages: Object.fromEntries(
          pageIds.filter((id) => variants[id]).map((id) => [id, variants[id]]),
        ),
      };
    },
    add: async (ctx, args) => {
      const q = (ctx as { adminQuery?: PluginAdminQuery }).adminQuery;
      if (!q) throw new Error("adminQuery missing");
      return q.insert("links", args as Record<string, unknown>);
    },
    link_locations: async (ctx) => {
      const q = (ctx as { adminQuery?: PluginAdminQuery }).adminQuery;
      if (!q) throw new Error("adminQuery missing");
      const rows = (await q.list("links", {})) as {
        id: string;
        label: string;
        variant: string | null;
        replaces: string | null;
      }[];
      return {
        locations: rows.map((r) => ({
          table: "links",
          rowId: r.id,
          column: "data",
          label: r.label,
          ...(r.variant && r.replaces
            ? {
                variant: r.variant,
                replaces: { contentInstanceId: r.replaces },
                fields: [{ name: "cta", kind: "url" }],
              }
            : {}),
        })),
      };
    },
  },
});

async function cleanupPlugin(): Promise<void> {
  resetPluginHost();
  await admin(async (tx) => {
    await tx.unsafe(`DELETE FROM plugins WHERE slug = '${PLUGIN_SLUG}'`);
    await tx.unsafe(`DROP SCHEMA IF EXISTS plugin_${PLUGIN_SLUG.replace(/-/g, "_")} CASCADE`);
  });
}

async function admin<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return (await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await db.end();
  }
}

async function run<T = unknown>(op: string, input: unknown): Promise<T> {
  const r = await execute(registry, adapter, SYS, op, input);
  if (!r.ok) throw new Error(`${op} failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

/** The check as it read the site before #1882: every row in one model. */
async function wholeScan(tx: TransactionRunner): Promise<ReferenceIssue[]> {
  const pageUrlStyle = await loadPublishPageUrlStyle(tx);
  if (pageUrlStyle === null) throw new Error("no default deploy target");
  const pageRows = await loadPageRows(tx, null);
  const lookup = await loadLinkTargetLookup(tx, null, [], null, { pageRows });
  const model = await loadReferenceSources(tx, null, { pageRows });
  const pageVariants = hasLinkResolveContributors()
    ? await resolveLinkVariants(
        lookup.targets.pages.map((p) => p.id),
        { chatBranchId: null },
      )
    : undefined;
  const index = createSiteLinkIndex({
    pages: lookup.targets.pages,
    media: lookup.targets.media,
    env: "production",
    pageUrlStyle,
    ...(pageVariants ? { pageVariants } : {}),
  });
  return referenceIssuesUnder(
    findReferenceIssues({ model, lookup, targets: lookup.targets, index }),
    "production",
  );
}

async function chunkedScan(tx: TransactionRunner, chunkPages?: number): Promise<ReferenceIssue[]> {
  const pageUrlStyle = await loadPublishPageUrlStyle(tx);
  if (pageUrlStyle === null) throw new Error("no default deploy target");
  const scan = await scanMainReferences(tx, {
    env: "production",
    pageUrlStyle,
    importTargets: null,
    ...(chunkPages === undefined ? {} : { chunkPages }),
  });
  return referenceIssuesUnder(scan.findings, "production");
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanupPlugin();
  const report = await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYS.actorId,
    testPlugins: [{ definition: plugin }],
  });
  if (report.failed.length > 0) throw new Error(`plugin bootstrap: ${JSON.stringify(report)}`);
  const layoutId = await admin(async (tx) => {
    const rows = (await tx`
      INSERT INTO layouts (slug, display_name, html, css)
      VALUES (${`${PFX}-layout`}, 'Chunk Layout',
              '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot></body>', '')
      RETURNING id::text AS id
    `) as { id: string }[];
    const id = rows[0]?.id as string;
    await tx`INSERT INTO layout_blocks (layout_id, name, display_name, position)
             VALUES (${id}::uuid, 'header', 'Header', 0), (${id}::uuid, 'content', 'Content', 1)`;
    return id;
  });
  const templateId = (
    await run<{ templateId: string }>("templates.create", {
      pageType: "home",
      slug: `${PFX}-tpl`,
      displayName: "Chunk Template",
      layoutId,
      html: `<main><caelo-slot name="content">_</caelo-slot></main>`,
    })
  ).templateId;
  await run("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const promo = (
    await run<{ moduleId: string }>("modules.create", {
      slug: `${PFX}-promo`,
      displayName: "Chunk Promo",
      html: `<section><a href="{{cta}}">go</a></section>`,
      fields: [{ name: "cta", kind: "url", label: "CTA" }],
    })
  ).moduleId;
  const cards = (
    await run<{ moduleId: string }>("modules.create", {
      slug: `${PFX}-cards`,
      displayName: "Chunk Cards",
      html: "<div>{{#cards}}_{{/cards}}</div>",
      fields: [{ name: "cards", kind: "module-list", label: "Cards" }],
    })
  ).moduleId;

  await admin(async (tx) => {
    const pageType = (
      (await tx`SELECT id::text AS id FROM page_types
                WHERE slug = 'home' AND deleted_at IS NULL AND chat_branch_id IS NULL`) as {
        id: string;
      }[]
    )[0]?.id as string;
    /** A page, created one statement after the other: the scan's order. */
    const page = async (name: string, status: "draft" | "published"): Promise<string> => {
      const rows = (await tx`
        INSERT INTO pages (slug, title, short_title, template_id, page_type_id, page_type_confirmed,
                           current_path, status, first_published_at)
        VALUES (${`${PFX}-${name}`}, ${name}, ${name}, ${templateId}::uuid, ${pageType}::uuid, true,
                ${`/${PFX}-${name}`}, ${status}, ${status === "published" ? new Date() : null})
        RETURNING id::text AS id
      `) as { id: string }[];
      return rows[0]?.id as string;
    };
    const instance = async (moduleId: string, values: unknown): Promise<string> => {
      const rows = (await tx`
        INSERT INTO content_instances (module_id, "values")
        VALUES (${moduleId}::uuid, (${JSON.stringify(values)}::text)::jsonb)
        RETURNING id::text AS id
      `) as { id: string }[];
      return rows[0]?.id as string;
    };
    const place = async (
      pageId: string,
      moduleId: string,
      instanceId: string,
      syncMode: "synced" | "unsynced",
    ) => {
      await tx`INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
               VALUES (${pageId}::uuid, 'content', 0, ${moduleId}::uuid, ${instanceId}::uuid, ${syncMode})`;
    };

    const gone = await page("gone", "published");
    fx.gone = gone;
    draftTarget = await page("draft-target", "draft");
    const toGone = { cta: `caelo:page/${gone}` };
    const toDraft = { cta: `caelo:page/${draftTarget}` };

    const nestIn = async (pageId: string, child: string) =>
      place(
        pageId,
        cards,
        await instance(cards, { cards: [{ moduleId: promo, contentInstanceId: child }] }),
        "unsynced",
      );
    // Chunk order: each pair below lies apart, the page without the
    // finding first and after.
    acrossChunks.nestedOnDraft = await instance(promo, toDraft);
    await nestIn(await page("p1", "draft"), acrossChunks.nestedOnDraft);
    acrossChunks.placedOnDraft = await instance(promo, toDraft);
    await place(await page("p1b", "draft"), promo, acrossChunks.placedOnDraft, "unsynced");
    acrossChunks.placedTwice = await instance(promo, toDraft);
    await place(await page("p1c", "published"), promo, acrossChunks.placedTwice, "unsynced");
    const shared = await instance(promo, toDraft);
    fx.shared = shared;
    fx.p2 = await page("p2", "published");
    await place(fx.p2, promo, shared, "synced");
    fx.p3 = await page("p3", "published");
    await place(fx.p3, promo, await instance(promo, toGone), "unsynced");
    const card = await instance(promo, toGone);
    fx.promo = promo;
    fx.p4 = await page("p4", "published");
    await place(
      fx.p4,
      cards,
      await instance(cards, { cards: [{ moduleId: promo, contentInstanceId: card }] }),
      "unsynced",
    );
    const p5 = await page("p5", "published");
    fx.p5 = p5;
    await place(p5, promo, await instance(promo, toDraft), "unsynced");
    await tx`UPDATE pages SET properties = (${JSON.stringify({ related: `caelo:page/${gone}` })}::text)::jsonb
             WHERE id = ${p5}::uuid`;
    await place(await page("p6", "published"), promo, acrossChunks.nestedOnDraft, "unsynced");
    await nestIn(await page("p6b", "published"), acrossChunks.placedOnDraft);
    await place(await page("p6c", "draft"), promo, acrossChunks.placedTwice, "unsynced");
    // Literal paths (the write path canonicalises them; old rows keep them).
    await place(
      await page("p7", "published"),
      promo,
      await instance(promo, { cta: `/${PFX}-p3` }),
      "unsynced",
    );
    fx.p8 = await page("p8", "published");
    await place(fx.p8, promo, shared, "synced");
    // On the German page, a link to a page that has no German version.
    await tx`INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
             VALUES (${fx.p8}::uuid, 'content', 1, ${promo}::uuid,
                     ${await instance(promo, { cta: `caelo:page/${fx.p3}` })}::uuid, 'unsynced')`;
    fx.p9 = await page("p9", "published");
    await place(fx.p9, promo, await instance(promo, { cta: `/${PFX}-nowhere` }), "unsynced");
    await place(await page("unshipped", "draft"), promo, await instance(promo, toGone), "unsynced");
    await tx`UPDATE pages SET deleted_at = now() WHERE id = ${gone}::uuid`;

    // Layout chrome: its default links render on every page.
    await tx`UPDATE layouts SET html = replace(html, '<caelo-slot name="content">',
               ${`<a href="caelo:page/${draftTarget}">d</a><caelo-slot name="content">`})
             WHERE id = ${layoutId}::uuid`;
  });
  const header = await run<{ moduleId: string }>("modules.create", {
    slug: `${PFX}-header`,
    displayName: "Chunk Header",
    html: `<nav>{{#nav_links}}<a href="{{link}}">{{label}}</a>{{/nav_links}}</nav>`,
    fields: [
      {
        name: "nav_links",
        kind: "list",
        listType: "links",
        label: "Nav",
        default: [
          {
            id: "00000000-0000-4000-9000-000000000001",
            node: "link",
            values: { label: "Draft", link: { href: `caelo:page/${draftTarget}` } },
          },
        ],
      },
    ],
  });
  await designAndPluginCases(layoutId, header.moduleId);
}, 120_000);

/**
 * The cases a chunk sees only through the design or a plugin: instances
 * embedded by a layout module's list field default and by a shared
 * list's entries, a page term naming a removed entry, plugin link
 * locations and language versions.
 */
async function designAndPluginCases(layoutId: string, headerId: string): Promise<void> {
  const typeSlug = `${PFX}-slots`;
  await run("list_types.upsert_many", {
    listTypes: [
      {
        slug: typeSlug,
        name: "Slots",
        purpose: "test",
        role: "content",
        root: { allow: ["slot"] },
        nodes: {
          slot: {
            label: "Slot",
            fields: [
              { name: "label", label: "Label", type: "text" },
              { name: "link", label: "Link", type: "link" },
              { name: "block", label: "Block", type: "module" },
            ],
          },
        },
      },
    ],
  });
  await admin(async (tx) => {
    const one = async (q: Promise<unknown>) => ((await q) as { id: string }[])[0]?.id as string;
    const instance = (moduleId: string, values: unknown) =>
      one(tx`INSERT INTO content_instances (module_id, "values")
             VALUES (${moduleId}::uuid, (${JSON.stringify(values)}::text)::jsonb)
             RETURNING id::text AS id`);
    const toGone = { cta: `caelo:page/${fx.gone}` };
    // Reached only through the design: a layout module's list field default
    // and a shared list's entry embed them on every page that renders those.
    fx.viaDefault = await instance(fx.promo as string, toGone);
    fx.viaList = await instance(fx.promo as string, toGone);
    const deletedInstance = await instance(fx.promo as string, toGone);
    await tx`UPDATE content_instances SET deleted_at = now() WHERE id = ${deletedInstance}::uuid`;
    const nest = await one(tx`
      INSERT INTO modules (slug, display_name, type, html, fields)
      VALUES (${`${PFX}-nest`}, 'Chunk Nest', 'content', '<div>{{#slots}}{{block}}{{/slots}}</div>',
              (${JSON.stringify([
                {
                  name: "slots",
                  kind: "list",
                  label: "Slots",
                  listType: typeSlug,
                  default: [
                    {
                      id: "00000000-0000-4000-9000-0000000000b1",
                      node: "slot",
                      values: { block: { moduleId: fx.promo, contentInstanceId: fx.viaDefault } },
                    },
                  ],
                },
              ])}::text)::jsonb)
      RETURNING id::text AS id`);
    const entryId = "00000000-0000-4000-9000-0000000000a1";
    fx.list = await one(tx`
      INSERT INTO lists (slug, name, purpose, list_type_id, items)
      SELECT ${`${PFX}-menu`}, 'Chunk Menu', 'test', id, (${JSON.stringify([
        {
          id: entryId,
          node: "slot",
          values: { label: "Gone", link: { href: `caelo:page/${fx.gone}` } },
        },
        {
          id: "00000000-0000-4000-9000-0000000000a2",
          node: "slot",
          values: { block: { moduleId: fx.promo, contentInstanceId: fx.viaList } },
        },
        {
          id: "00000000-0000-4000-9000-0000000000a3",
          node: "slot",
          values: { block: { moduleId: fx.promo, contentInstanceId: deletedInstance } },
        },
      ])}::text)::jsonb
        FROM list_types WHERE slug = ${typeSlug} AND deleted_at IS NULL
      RETURNING id::text AS id`);
    // The shared list renders where a module binds it: on p4 and p9.
    const menu = await one(tx`
      INSERT INTO modules (slug, display_name, type, html, fields)
      VALUES (${`${PFX}-menu-module`}, 'Chunk Menu Module', 'content',
              '<nav>{{#menu}}<a href="{{link}}">{{label}}</a>{{block}}{{/menu}}</nav>',
              (${JSON.stringify([
                {
                  name: "menu",
                  kind: "list",
                  label: "Menu",
                  listType: typeSlug,
                  bind: "shared",
                  list: `caelo:list/${fx.list}`,
                },
              ])}::text)::jsonb)
      RETURNING id::text AS id`);
    for (const pageId of [fx.p4, fx.p9]) {
      const ci = await instance(menu, {});
      await tx`INSERT INTO page_modules (page_id, block_name, position, module_id, content_instance_id, sync_mode)
               VALUES (${pageId}::uuid, 'content', 5, ${menu}::uuid, ${ci}::uuid, 'unsynced')`;
    }
    // A vocabulary term of p5 that the list no longer has.
    await tx`INSERT INTO page_terms (page_id, list_id, item_id)
             VALUES (${fx.p5}::uuid, ${fx.list}::uuid, '00000000-0000-4000-9000-0000000000ff')`;
    fx.nest = nest;
  });
  await run("layout_modules.set", {
    layoutId,
    blockName: "header",
    moduleIds: [headerId, fx.nest],
  });
  // Language versions: p2 in English, p8 its German version; p3 English only.
  variants[fx.p2 as string] = { variant: "en", group: `${PFX}-g2` };
  variants[fx.p8 as string] = { variant: "de", group: `${PFX}-g2` };
  variants[fx.p3 as string] = { variant: "en", group: `${PFX}-g3` };
  for (const args of [
    { label: "Site-wide links", data: { links: [{ href: `caelo:page/${fx.gone}` }] } },
    {
      label: "German version of the shared call to action",
      data: { cta: `caelo:page/${fx.gone}` },
      variant: "de",
      replaces: fx.shared,
    },
  ]) {
    const added = await runPluginOperation({
      invocation: { origin: "system", actorId: "00000000-0000-0000-0000-000000000000" },
      pluginSlug: PLUGIN_SLUG,
      operationName: "add",
      args,
    });
    if (!added.ok) throw new Error(added.error.message);
  }
}

afterAll(async () => {
  // Templates and layouts survive the per-file reset: remove ours.
  await admin(async (tx) => {
    await tx`UPDATE pages SET deleted_at = now() WHERE slug LIKE ${`${PFX}%`}`;
    await tx`UPDATE templates SET deleted_at = now() WHERE slug LIKE ${`${PFX}%`}`;
    await tx`UPDATE layouts SET deleted_at = now() WHERE slug LIKE ${`${PFX}%`}`;
  });
  await cleanupPlugin();
  await adapter.close();
});

describe("#1882 — the reference check in chunks of pages", () => {
  it("finds exactly what one scan of the whole site finds, however the pages are split", async () => {
    const whole = await adapter.withAdminTransaction(SYS, wholeScan);
    const problems = new Set(whole.map((i) => i.problem));
    for (const p of [
      "missing-target",
      "unpublished-target",
      "literal-link",
      "broken-literal",
      "variant-missing",
      "missing-module",
      "missing-term",
    ]) {
      expect(problems.has(p as ReferenceIssue["problem"])).toBe(true);
    }
    const kinds = new Set(whole.map((i) => i.place.kind));
    for (const k of ["content", "module-default", "layout-html", "page", "list", "plugin"]) {
      expect(kinds.has(k as ReferenceIssue["place"]["kind"])).toBe(true);
    }
    expect(whole.some((i) => !i.shipped)).toBe(true);
    // Top-level, on two pages (the finding on one): fixed on the instance.
    for (const [name, id] of Object.entries(acrossChunks)) {
      const issue = whole.find(
        (i) => i.place.kind === "content" && i.place.contentInstanceId === id,
      );
      expect({ name, place: issue?.place }).toMatchObject({ name, place: { nested: false } });
      expect({ name, pages: issue?.pageIds.length }).toEqual({ name, pages: 1 });
      expect({ name, tool: issue?.fix.tool }).toEqual({
        name,
        tool: "set_content_instance_values_many",
      });
    }

    // Instances only the design reaches render where it renders, nested.
    for (const id of [fx.viaDefault, fx.viaList]) {
      const issue = whole.find(
        (i) => i.place.kind === "content" && i.place.contentInstanceId === id,
      );
      expect({ id, nested: issue?.place }).toMatchObject({ id, nested: { nested: true } });
    }
    // The German version of the shared instance renders on its German page.
    const german = whole.find((i) => i.place.kind === "plugin" && i.pageIds.length > 0);
    expect(german?.pageIds).toEqual([fx.p8]);
    for (const chunkPages of [1, 2, 3, 4, undefined]) {
      const chunked = await adapter.withAdminTransaction(SYS, (tx) => chunkedScan(tx, chunkPages));
      expect({ chunkPages, issues: chunked }).toEqual({ chunkPages, issues: whole });
    }
  });
});
