// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4c) — a draft item comes again when what it carries changes,
 * on real Postgres with a subscriber that records its calls:
 *
 * - a page with `content` when a content instance it shows changes
 *   (`reason: "shows"`), with the other pages of its group in the same call
 *   (`group`);
 * - an instance with `module` when its module's fields change, not when
 *   only its markup does (`module`);
 * - an instance with `shownOn` when a page it is on changes its placements
 *   or the plugin's own rows keyed to that page (`placed`);
 * - the site-level run inputs (layout chrome, offered texts, the last
 *   production build), and a table read for one feed only;
 * - a full pass asked for by a list type change and by a batch's answer,
 *   never by a pass's own answer;
 * - own rows named in `needs` by several calls of one batch, read together.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  drainChangeConsumers,
  resetPluginHost,
  resetPluginHostSync,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import {
  type ContentFeedDraftArgs,
  definePlugin,
  type PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { lockPluginRow } from "../locks.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t43f" };
const SLUG = "t1843f-fanout";
const PFX = "t1843f-";
const TS = Date.now().toString(36);

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
const calls: ContentFeedDraftArgs[] = [];
/** What the next batch's answers say, per call; reset by each test. */
let answer: (args: ContentFeedDraftArgs) => unknown = () => ({});

const subscriber = definePlugin<PluginContextTier1>({
  slug: SLUG,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    page_rows: {
      description: "page rows.",
      columns: { page_id: "uuid", family: "text", label: "text" },
      direction: { adminOnly: { draft: true } },
      indexes: [["page_id"], ["family"]],
    },
    marks: {
      description: "marks.",
      columns: { label: "text" },
      direction: { adminOnly: { draft: true } },
      indexes: [["label"]],
    },
  },
  requestedCapabilities: ["page_output", "change_journal", "cms_admin"],
  contentFeed: {
    operation: "feed",
    subscriptions: [
      {
        name: "pages",
        feed: "draft",
        items: "pages",
        lines: "main",
        details: ["content"],
        ownRows: [{ table: "page_rows", key: "page_id", group: "family", keepWhenGone: true }],
      },
      {
        name: "instances",
        feed: "draft",
        items: "sharedContent",
        lines: "main",
        details: ["shownOn", "module"],
      },
      { name: "modules", feed: "draft", items: "modules", lines: "main" },
    ],
    runInputs: {
      listTypes: "draft",
      layoutPlacements: "draft",
      pluginTexts: "draft",
      liveBuild: "draft",
      // A table for the stage feed's calls only: no input of a draft call.
      ownTables: [{ table: "marks", feed: "stage" }],
    },
  },
  operations: {
    write: async (ctx, args) => {
      const a = args as { table: string; rows: Record<string, unknown>[] };
      return ctx.adminQuery?.insertMany(a.table, a.rows);
    },
    feed: async (_ctx, args) => {
      calls.push(args as ContentFeedDraftArgs);
      return answer(args as ContentFeedDraftArgs);
    },
  },
});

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

async function ok<T>(op: string, input: unknown, ctx: ExecutionContext = SYS): Promise<T> {
  const r = await execute(registry, adapter, ctx, op, input);
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function plugin<T>(operationName: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    invocation: { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: SLUG,
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.message}`);
  return r.value as T;
}

async function drain() {
  const reports = await drainChangeConsumers({ adapter, registry });
  const mine = reports.find((r) => r.slug === SLUG);
  if (mine?.error) throw new Error(mine.error);
  return mine;
}

/** Drains until nothing is left; what the plugin was called with meanwhile. */
async function settle(): Promise<ContentFeedDraftArgs[]> {
  calls.length = 0;
  for (let round = 0; round < 10; round++) {
    const r = await drain();
    if (!r?.more && !r?.rebuilding) return [...calls];
  }
  throw new Error("the draft feed did not settle");
}

async function passState(): Promise<{ requested: boolean; passing: boolean }> {
  const [row] = (await sqlSystem(
    (tx) => tx`
      SELECT pass_requested_at IS NOT NULL AS requested, pass_digest IS NOT NULL AS passing
        FROM plugin_draft_feed_states
       WHERE plugin_id = (SELECT id FROM plugins WHERE slug = ${SLUG})`,
  )) as { requested: boolean; passing: boolean }[];
  return row ?? { requested: false, passing: false };
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await sqlSystem(async (tx) => {
    const own = "SELECT id FROM plugins WHERE slug = $1";
    const actors = `SELECT id FROM actors WHERE plugin_id IN (${own})`;
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${actors})`, [SLUG]);
    await tx.unsafe(`DELETE FROM plugin_row_snapshots WHERE plugin_id IN (${own})`, [SLUG]);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${actors})`, [SLUG]);
    await tx.unsafe(`DELETE FROM actors WHERE plugin_id IN (${own})`, [SLUG]);
    await tx.unsafe("DELETE FROM plugins WHERE slug = $1", [SLUG]);
    await tx.unsafe(`DROP SCHEMA IF EXISTS "plugin_${SLUG.replace(/-/g, "_")}" CASCADE`);
  });
}

let layoutId = "";
let cardId = "";
let chromeId = "";
let sharedId = "";
let nestedId = "";
const pages: string[] = [];
const ownCopies: string[] = [];

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  layoutId = (
    await ok<{ layoutId: string }>("layouts.create", {
      slug: `${PFX}layout-${TS}`,
      displayName: "Fan-out layout",
      html: '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot></body>',
      css: "",
      blocks: [
        { name: "header", displayName: "Header", position: 0 },
        { name: "content", displayName: "Content", position: 1 },
      ],
    })
  ).layoutId;
  const templateId = (
    await ok<{ templateId: string }>("templates.create", {
      pageType: "home",
      slug: `${PFX}tpl-${TS}`,
      displayName: "Fan-out tpl",
      layoutId,
      html: '<!doctype html><html><head><title>T</title></head><body><main><caelo-slot name="content">_</caelo-slot></main></body></html>',
      css: "",
    })
  ).templateId;
  await ok("template_blocks.set", {
    templateId,
    blocks: [{ name: "content", displayName: "Content", position: 0 }],
  });
  const module = async (slug: string, html: string, fields: Record<string, unknown>[]) =>
    (
      await ok<{ moduleId: string }>("modules.create", {
        slug: `${PFX}${slug}-${TS}`,
        displayName: slug,
        html,
        fields,
      })
    ).moduleId;
  cardId = await module("card", "<p>{{title}}</p>", [
    { name: "title", kind: "text", label: "Title" },
  ]);
  const holderId = await module("holder", "<section>{{#cards}}{{>.}}{{/cards}}</section>", [
    { name: "cards", kind: "module-list", label: "Cards" },
  ]);
  chromeId = await module("chrome", "<header>{{tagline}}</header>", [
    { name: "tagline", kind: "text", label: "Tagline", default: "Hello" },
  ]);
  await ok("layout_modules.set", { layoutId, blockName: "header", moduleIds: [chromeId] });
  sharedId = (
    await ok<{ contentInstanceId: string }>("content_instances.create", {
      moduleId: cardId,
      slug: `${PFX}shared-${TS}`,
      displayName: "Shared card",
      purpose: "A card two pages show.",
      values: { title: "Shared" },
    })
  ).contentInstanceId;
  nestedId = (
    await ok<{ contentInstanceId: string }>("content_instances.create", {
      moduleId: cardId,
      displayName: "Nested card",
      purpose: "test",
      values: { title: "Nested" },
    })
  ).contentInstanceId;
  for (const n of [1, 2, 3]) {
    const { pageId } = await ok<{ pageId: string }>("pages.create", {
      slug: `${PFX}p${n}-${TS}`,
      shortTitle: `P${n}`,
      title: `Page ${n}`,
      templateId,
    });
    pages.push(pageId);
    await ok("pages.set_modules", {
      pageId,
      blocks: [{ blockName: "content", moduleIds: n === 3 ? [holderId] : [cardId, cardId] }],
    });
    if (n === 3) {
      await ok("page_module_content.set", {
        pageId,
        blockName: "content",
        position: 0,
        contentValues: { cards: [{ moduleId: cardId, contentInstanceId: nestedId }] },
      });
      continue;
    }
    await ok("page_module_content.set", {
      pageId,
      blockName: "content",
      position: 0,
      contentValues: { title: `Own ${n}` },
    });
    await ok("placement.set_content", {
      pageId,
      blockName: "content",
      position: 1,
      contentInstanceId: sharedId,
      syncMode: "synced",
    });
  }
  const own = await ok<{
    pages: { pageId: string; placements: { contentInstanceId: string }[] }[];
  }>("page_module_content.list_for_pages", { pageIds: [pages[0], pages[1]] });
  for (const p of own.pages)
    ownCopies.push(...p.placements.map((pl) => pl.contentInstanceId).filter((i) => i !== sharedId));
  const report = await bootstrap({
    infra: { adapter, registry, lockPluginRow },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: subscriber }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
  // Families: pages one and two belong together, page three is alone.
  await plugin("write", {
    table: "page_rows",
    rows: [
      { page_id: pages[0], family: "f1", label: "one" },
      { page_id: pages[1], family: "f1", label: "two" },
      { page_id: pages[2], family: "f3", label: "three" },
    ],
  });
  await plugin("write", { table: "marks", rows: [{ label: "stage only" }] });
  // The first sight: a full pass of everything.
  await settle();
}, 300_000);

afterAll(async () => {
  await wipe();
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
  });
  await adapter.close();
});

/** The ids and reasons of a kind of item over calls. */
const reasons = (cs: ContentFeedDraftArgs[], kind: "pages" | "sharedContent") =>
  new Map(cs.flatMap((c) => c[kind].map((i) => [i.id, i.reason] as const)));

describe("a draft item comes again when what it carries changes (#1843 wave 4c)", () => {
  it("the pages a changed instance shows on come with their content, each with its group in one call", async () => {
    answer = () => ({});
    await ok("content_instances.set_values", { id: sharedId, values: { title: "Shared, edited" } });
    const got = await settle();
    const p = reasons(got, "pages");
    expect(p.get(pages[0] as string)).toBe("shows");
    expect(p.get(pages[1] as string)).toBe("shows");
    expect(p.has(pages[2] as string)).toBe(false);
    expect(reasons(got, "sharedContent").get(sharedId)).toBe("changed");
    const one = got.flatMap((c) => c.pages).find((x) => x.id === pages[0]);
    expect(one?.content?.placements?.[1]?.values).toEqual({ title: "Shared, edited" });

    // A page's own change: it comes changed, its family's other page with it.
    await ok("pages.update", { pageId: pages[0], title: "Page 1, renamed" });
    const again = await settle();
    const call = again.find((c) => c.pages.some((x) => x.id === pages[0]));
    expect(call?.pages.map((x) => [x.id, x.reason]).sort()).toEqual(
      [
        [pages[0], "changed"],
        [pages[1], "group"],
      ].sort() as [string, string][],
    );
    expect(call?.pages.find((x) => x.id === pages[1])?.content?.placements).toHaveLength(2);
    // A title is no placement: no instance comes.
    expect(again.flatMap((c) => c.sharedContent)).toEqual([]);
  });

  it("instances come with their module when its fields change, not when only its markup does", async () => {
    answer = () => ({});
    await ok("modules.update", { moduleId: cardId, html: "<p><b>{{title}}</b></p>" });
    const markup = await settle();
    expect(markup.flatMap((c) => c.sharedContent)).toEqual([]);
    expect(markup.flatMap((c) => c.modules.map((m) => m.id))).toEqual([cardId]);

    await ok("modules.update", {
      moduleId: cardId,
      fields: [
        { name: "title", kind: "text", label: "Title" },
        { name: "note", kind: "text", label: "Note", default: "-" },
      ],
    });
    const fields = await settle();
    const r = reasons(fields, "sharedContent");
    for (const inst of [sharedId, nestedId, ...ownCopies]) expect(r.get(inst)).toBe("module");
    const shared = fields.flatMap((c) => c.sharedContent).find((i) => i.id === sharedId);
    expect(shared?.content?.module?.fields.map((f) => f.name)).toEqual(["title", "note"]);
    expect([...(shared?.content?.shownOn ?? [])].sort()).toEqual(
      [pages[0], pages[1]].sort() as string[],
    );
  });

  it("instances on a page come when its placements or the plugin's rows keyed to it change", async () => {
    answer = () => ({});
    await ok("pages.set_modules", {
      pageId: pages[2],
      blocks: [{ blockName: "content", moduleIds: [(await holderOf()) as string, cardId] }],
    });
    const placed = await settle();
    expect(reasons(placed, "sharedContent").get(nestedId)).toBe("placed");
    // The plugin's own row keyed to page three (a language, a family).
    await plugin("write", {
      table: "page_rows",
      rows: [{ page_id: pages[2], family: "f3", label: "three again" }],
    });
    const rows = await settle();
    expect(reasons(rows, "sharedContent").get(nestedId)).toBe("placed");
    expect(rows.flatMap((c) => c.pages)).toEqual([]);
  });

  it("carries the site-level run inputs, and a table declared for the stage feed only is no input", async () => {
    answer = () => ({});
    await ok("content_instances.set_values", { id: nestedId, values: { title: "Nested, edited" } });
    const got = await settle();
    const run = got[0]?.run;
    expect(
      run?.layoutPlacements?.map((p) => [p.layoutId, p.blockName, p.index, p.moduleId]),
    ).toEqual([[layoutId, "header", 0, chromeId]]);
    expect(run?.layoutPlacements?.[0]?.values).toEqual({ tagline: "Hello" });
    expect(run?.pluginTexts).toEqual({ sources: [], failed: [] });
    expect(run?.liveBuild).toBeNull();
    expect(Array.isArray(run?.listTypes)).toBe(true);
    expect(run?.ownTables.marks).toBeUndefined();
  });

  it("a list type change and a batch's answer ask for a full pass; a pass's own answer does not", async () => {
    answer = () => ({});
    await ok("list_types.upsert_many", {
      listTypes: [
        {
          slug: `${PFX}type-${TS}`,
          name: "Fan-out type",
          purpose: "test",
          role: "content",
          root: { allow: ["entry"] },
          nodes: {
            entry: { label: "Entry", fields: [{ name: "label", label: "Label", type: "text" }] },
          },
        },
      ],
    });
    await drain();
    expect((await passState()).requested).toBe(true);
    // The pass runs, and asks for another one in every call: ignored.
    answer = () => ({ requestFullPass: true });
    const pass = await settle();
    expect(pass.some((c) => c.pass !== null)).toBe(true);
    expect(await passState()).toEqual({ requested: false, passing: false });
    // A batch's answer asks: the next drain passes.
    await ok("content_instances.set_values", { id: nestedId, values: { title: "Nested, again" } });
    await drain();
    expect((await passState()).requested).toBe(true);
    answer = () => ({});
    const next = await settle();
    expect(next.some((c) => c.pass !== null && c.final)).toBe(true);
  });

  it("own rows named in needs by the calls of one batch are read together", async () => {
    // Two instances whose values fill a call each: one batch, two calls.
    const big = "x".repeat(500 * 1024);
    const a = await ok<{ contentInstanceId: string }>("content_instances.create", {
      moduleId: cardId,
      displayName: "Big A",
      purpose: "test",
      values: { title: big },
    });
    const b = await ok<{ contentInstanceId: string }>("content_instances.create", {
      moduleId: cardId,
      displayName: "Big B",
      purpose: "test",
      values: { title: `${big}b` },
    });
    await plugin("write", {
      table: "page_rows",
      rows: [
        { page_id: a.contentInstanceId, family: "na", label: "for a" },
        { page_id: b.contentInstanceId, family: "nb", label: "for b" },
      ],
    });
    answer = (args) =>
      args.more === null && args.sharedContent.length > 0
        ? {
            needs: {
              ownRows: {
                page_rows: { column: "page_id", values: args.sharedContent.map((i) => i.id) },
              },
            },
          }
        : {};
    const got = await settle();
    const first = got.filter((c) => c.more === null && c.sharedContent.length > 0);
    expect(first.length).toBeGreaterThanOrEqual(2);
    const more = got.find((c) => c.more !== null);
    expect(more?.more?.ownRows.page_rows?.map((r) => r.label).sort()).toEqual(["for a", "for b"]);
  });
});

/** The holder module placed on page three. */
async function holderOf(): Promise<string | undefined> {
  const r = await ok<{ pages: { pageId: string; placements: { moduleSlug: string }[] }[] }>(
    "page_module_content.list_for_pages",
    { pageIds: [pages[2]] },
  );
  const slug = r.pages[0]?.placements[0]?.moduleSlug;
  const m = await ok<{ modules: { id: string; slug: string }[] }>("modules.list", {});
  return m.modules.find((x) => x.slug === slug)?.id;
}
