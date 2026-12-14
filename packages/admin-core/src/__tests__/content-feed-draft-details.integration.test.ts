// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 4c) — what a draft subscription can ask for beyond an item's
 * own row, on real Postgres with a subscriber that records its calls:
 *
 * - `lines`: a subscription to main gets a chat's change when its Stage
 *   lands it and not before; a subscription to the branches gets it on the
 *   chat's branch and nothing of main, a full pass included;
 * - `details`: a page with its placements' content, nested content and SEO
 *   texts as stored; shared content with the pages it shows on; a module
 *   with its layout placements — each read once for the batch;
 * - a group's rows with a draft item, and rows that outlive their item
 *   (`keepWhenGone`) through the end of a full pass;
 * - the plugin's own written rows as items, on the line they were written;
 * - list types and page types as run inputs.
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

/** #1998 — an ordinary drain round runs one chunk of a pass; here a drain runs a whole pass, as the tick would. */
const WHOLE_PASS = { passSliceMs: 60_000 } as const;

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SYS: ExecutionContext = { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t43e" };
const SLUG = "t1843e-details";
const PFX = "t1843e-";
const TS = Date.now().toString(36);

let adapter: DatabaseAdapter;
let registry: OperationRegistry;
const calls: ContentFeedDraftArgs[] = [];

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
        details: ["shownOn"],
      },
      {
        name: "modules",
        feed: "draft",
        items: "modules",
        lines: "branches",
        details: ["layoutPlacements"],
      },
      { name: "own", feed: "draft", items: "ownRows", lines: "main", tables: ["marks"] },
    ],
    runInputs: { listTypes: true, pageTypes: true },
  },
  operations: {
    write: async (ctx, args) => {
      const a = args as { table: string; rows: Record<string, unknown>[] };
      return ctx.adminQuery?.insertMany(a.table, a.rows);
    },
    rows: async (ctx, args) => ctx.adminQuery?.readAll((args as { table: string }).table),
    feed: async (_ctx, args) => {
      calls.push(args as ContentFeedDraftArgs);
      return {};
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

async function plugin<T>(operationName: string, args: unknown, branch?: string): Promise<T> {
  const r = await runPluginOperation({
    invocation: branch
      ? { origin: "chat", actorId: SYSTEM_ACTOR_ID, chatBranchId: branch }
      : { origin: "system", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: SLUG,
    operationName,
    args,
  });
  if (!r.ok) throw new Error(`${operationName}: ${r.error.message}`);
  return r.value as T;
}

/** Counts the operations run while `fn` runs, by name. */
async function counting<T>(fn: () => Promise<T>): Promise<{ value: T; ops: Map<string, number> }> {
  const ops = new Map<string, number>();
  const lookup = registry.lookup.bind(registry);
  registry.lookup = ((name: string) => {
    ops.set(name, (ops.get(name) ?? 0) + 1);
    return lookup(name);
  }) as typeof registry.lookup;
  try {
    return { value: await fn(), ops };
  } finally {
    registry.lookup = lookup;
  }
}

async function drain() {
  const reports = await drainChangeConsumers({ adapter, registry }, undefined, WHOLE_PASS);
  const mine = reports.find((r) => r.slug === SLUG);
  if (mine?.error) throw new Error(mine.error);
  return mine;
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

let templateId = "";
let layoutId = "";
let cardId = "";
let holderId = "";
let chromeId = "";
const pages: string[] = [];
let sharedId = "";

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  const layout = await ok<{ layoutId: string }>("layouts.create", {
    slug: `${PFX}layout-${TS}`,
    displayName: "Details layout",
    html: '<body><caelo-slot name="header"></caelo-slot><caelo-slot name="content"></caelo-slot></body>',
    css: "",
    blocks: [
      { name: "header", displayName: "Header", position: 0 },
      { name: "content", displayName: "Content", position: 1 },
    ],
  });
  layoutId = layout.layoutId;
  templateId = (
    await ok<{ templateId: string }>("templates.create", {
      pageType: "home",
      slug: `${PFX}tpl-${TS}`,
      displayName: "Details tpl",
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
  holderId = await module("holder", "<section>{{#cards}}{{>.}}{{/cards}}</section>", [
    { name: "cards", kind: "module-list", label: "Cards" },
  ]);
  chromeId = await module("chrome", "<header>{{tagline}}</header>", [
    { name: "tagline", kind: "text", label: "Tagline", default: "Hello" },
  ]);
  await ok("layout_modules.set", { layoutId, blockName: "header", moduleIds: [chromeId] });
  const shared = await ok<{ contentInstanceId: string }>("content_instances.create", {
    moduleId: cardId,
    slug: `${PFX}shared-${TS}`,
    displayName: "Shared card",
    purpose: "A card two pages show.",
    values: { title: "Shared" },
  });
  sharedId = shared.contentInstanceId;
  const nested = await ok<{ contentInstanceId: string }>("content_instances.create", {
    moduleId: cardId,
    displayName: "Nested card",
    purpose: "test",
    values: { title: "Nested" },
  });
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
        contentValues: {
          cards: [{ moduleId: cardId, contentInstanceId: nested.contentInstanceId }],
        },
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
  await ok("pages_seo.set_many", {
    items: [{ pageId: pages[0], metaDescription: "About page one.", seoTitle: "One" }],
  });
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
});

afterAll(async () => {
  await wipe();
  // The rest (pages, modules, the layout) goes with the per-file reset.
  await sqlSystem(async (tx) => {
    await tx`DELETE FROM chat_sessions WHERE title LIKE ${`${PFX}%`}`;
  });
  await adapter.close();
});

describe("what a draft subscription asks for (#1843 wave 4c)", () => {
  it("the full pass walks main's pages and shared content with their details, and no module: that subscription follows the branches", async () => {
    const { value: report, ops } = await counting(() => drain());
    expect(report).toMatchObject({ rebuilt: true });
    const pass = calls.filter((c) => c.pass !== null);
    expect(pass.flatMap((c) => c.modules)).toEqual([]);
    const got = new Map(pass.flatMap((c) => c.pages).map((p) => [p.id, p]));
    for (const id of pages) expect(got.has(id)).toBe(true);

    // A page's placements as stored, with nested content and SEO texts.
    const one = got.get(pages[0] as string);
    expect(one?.content?.placements?.map((p) => [p.blockName, p.position, p.values])).toEqual([
      ["content", 0, { title: "Own 1" }],
      ["content", 1, { title: "Shared" }],
    ]);
    expect(one?.content?.placements?.[1]?.contentInstanceId).toBe(sharedId);
    expect(one?.content?.seo).toEqual({
      metaDescription: "About page one.",
      seoTitle: "One",
      ogTitle: "",
      ogDescription: "",
    });
    const three = got.get(pages[2] as string);
    expect(three?.content?.placements?.[0]?.nested.map((n) => n.values)).toEqual([
      { title: "Nested" },
    ]);
    // A group's rows come with the item (its group's pages are in this chunk too).
    expect(one?.ownRows.page_rows?.map((r) => r.label).sort()).toEqual(["one", "two"]);
    expect(three?.ownRows.page_rows?.map((r) => r.label)).toEqual(["three"]);

    // Shared content with the pages it shows on.
    const shared = pass.flatMap((c) => c.sharedContent).find((i) => i.id === sharedId);
    expect([...(shared?.content?.shownOn ?? [])].sort()).toEqual(
      [pages[0], pages[1]].sort() as string[],
    );

    // Run inputs: the site's list types and page types.
    expect(Array.isArray(pass[0]?.run.listTypes)).toBe(true);
    expect(Array.isArray(pass[0]?.run.pageTypes)).toBe(true);
    // One read per chunk, its details inside it, whatever the number of
    // items (#1998: the shared content's chunk, then the pages').
    expect(ops.get("content_feed.draft_contents")).toBe(2);
    expect(ops.get("page_module_content.list_for_pages")).toBeUndefined();
    expect(ops.get("content_instances.rendered_on_many")).toBeUndefined();
    expect(ops.get("content_feed.draft_layout_placements")).toBeUndefined();
  });

  it("main's subscriptions get a chat's change when its merge lands it; the branches' subscription gets it on the branch, with the module's layout placements", async () => {
    const chat = await ok<{ chatSessionId: string; chatBranchId: string }>("chat.create_session", {
      isolation: "experiment",
      title: `${PFX}chat`,
    });
    const inChat = { ...SYS, chatBranchId: chat.chatBranchId, chatTaskId: chat.chatSessionId };
    calls.length = 0;
    await ok(
      "page_module_content.set",
      {
        pageId: pages[0],
        blockName: "content",
        position: 0,
        contentValues: { title: "Own 1, in a chat" },
      },
      inChat,
    );
    await ok(
      "modules.update",
      { moduleId: chromeId, html: "<header><b>{{tagline}}</b></header>" },
      inChat,
    );
    await drain();
    // The page's subscription follows main: nothing of the chat's page edit.
    expect(calls.flatMap((c) => c.pages)).toEqual([]);
    expect(calls.flatMap((c) => c.sharedContent)).toEqual([]);
    // The module's follows the branches: the change, on the chat's branch.
    const onBranch = calls.filter((c) => c.branchId === chat.chatBranchId);
    expect(onBranch.flatMap((c) => c.modules.map((m) => m.id))).toEqual([chromeId]);
    expect(onBranch[0]?.modules[0]?.content?.layoutPlacements).toEqual([
      { layoutId, layoutSlug: `${PFX}layout-${TS}`, blockName: "header", index: 0 },
    ]);
    expect(calls.every((c) => c.branchId !== null)).toBe(true);

    // The same edits on main. A page's own copy is a content instance: it
    // arrives as one, with the page it shows on; the module does not come.
    calls.length = 0;
    await ok("page_module_content.set", {
      pageId: pages[0],
      blockName: "content",
      position: 0,
      contentValues: { title: "Own 1, live" },
    });
    await ok("modules.update", { moduleId: chromeId, html: "<header><i>{{tagline}}</i></header>" });
    await drain();
    expect(calls.every((c) => c.branchId === null)).toBe(true);
    expect(calls.flatMap((c) => c.modules)).toEqual([]);
    const edited = calls.flatMap((c) => c.sharedContent);
    expect(edited.map((i) => [i.content?.values, i.content?.shownOn])).toEqual([
      [{ title: "Own 1, live" }, [pages[0]]],
    ]);
    // A change of the page itself brings the page, with its content.
    calls.length = 0;
    await ok("pages.update", { pageId: pages[0], title: "Page 1, renamed" });
    await drain();
    const page = calls.flatMap((c) => c.pages).find((p) => p.id === pages[0]);
    expect(page?.content?.title).toBe("Page 1, renamed");
    expect(page?.content?.placements?.[0]?.values).toEqual({ title: "Own 1, live" });
  });

  it("the plugin's own written rows arrive as items on the line they were written", async () => {
    const chat = await ok<{ chatSessionId: string; chatBranchId: string }>("chat.create_session", {
      isolation: "experiment",
      title: `${PFX}own`,
    });
    calls.length = 0;
    // On a chat's branch: the subscription follows main, so nothing yet.
    await plugin("write", { table: "marks", rows: [{ label: "in a chat" }] }, chat.chatBranchId);
    await drain();
    expect(calls.flatMap((c) => c.ownRowChanges)).toEqual([]);
    // On main: the row, as stored. A table it did not name brings nothing.
    await plugin("write", { table: "marks", rows: [{ label: "live" }] });
    await plugin("write", {
      table: "page_rows",
      rows: [{ page_id: pages[2], family: "f3", label: "three again" }],
    });
    await drain();
    const changes = calls.flatMap((c) => c.ownRowChanges);
    expect(changes.map((c) => [c.table, c.row?.label])).toEqual([["marks", "live"]]);
    expect(calls.every((c) => c.branchId === null)).toBe(true);
  });

  it("rows that outlive their item stay through the end of a full pass", async () => {
    await ok("pages.delete_many", { deletions: [{ pageId: pages[1] }] });
    await drain();
    // A new pass, as after a new version: asked by the plugin's state.
    await sqlSystem(
      (tx) => tx`
        UPDATE plugin_draft_feed_states SET pass_requested_at = now()
         WHERE plugin_id = (SELECT id FROM plugins WHERE slug = ${SLUG})`,
    );
    calls.length = 0;
    const report = await drain();
    expect(report).toMatchObject({ rebuilt: true });
    expect(calls.at(-1)?.final).toBe(true);
    const rows = await plugin<{ page_id: string; label: string }[]>("rows", {
      table: "page_rows",
    });
    // The deleted page's row is the plugin's to remove.
    expect(rows.map((r) => r.label).sort()).toEqual(["one", "three", "three again", "two"]);
  });
});
