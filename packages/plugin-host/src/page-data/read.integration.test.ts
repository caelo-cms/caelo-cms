// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — the page data reader against real Postgres: each key
 * kind (page, group, site, configuration), the row rules (live rows of a
 * table with an environment, the main line of a draft table, soft-deleted
 * rows never), the per-page cap, page links to pages the render does not
 * ship, and one data statement per source whatever the number of pages.
 *
 * The loader provisions the plugin's tables (with the indexes its sources
 * read by), as on a real install.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  declaredListSource,
  definePlugin,
  type PluginContextTier1,
  type PluginDeclaredSource,
  type PluginTables,
  pluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry, type TransactionRunner } from "@caelo-cms/query-api";
import { type ExecutionContext, type PluginSourceEntry, pluginValueOf } from "@caelo-cms/shared";
import { SQL } from "bun";
import { bootstrap, loadedPlugins, resetPluginHost } from "../index.js";
import { setUnseenColumnsOffForTest } from "../render-read-changes.js";
import { declaredSourceBindings, declaredSourceUse } from "./declarations.js";
import { type PageDataView, readDeclaredSources } from "./read.js";
import {
  type DeclaredSourceChange,
  declaredSourceChangeKeys,
  pageDataReadKeys,
} from "./stage-keys.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL)
  throw new Error("ADMIN_DATABASE_URL and PUBLIC_ADMIN_DATABASE_URL required");

const SYSTEM: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "page-data-read-test",
};
const SLUG = "t1893-pagedata";
const SCHEMA = "plugin_t1893_pagedata";

const TABLES = pluginTables.parse({
  comments: {
    description: "Visitor comments.",
    columns: {
      page_id: "uuid",
      author: "string",
      body: "text",
      status: "enum:new,approved",
    },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["page_id", "author", "body"] },
    retention: { live: "365d" },
    dailyCap: 1000,
  },
  ratings: {
    description: "Average rating per page.",
    columns: { page_id: "uuid", average: "int", votes: "int" },
    direction: { adminOnly: { draft: false } },
  },
  variants: {
    description: "Language versions.",
    // `status`: no source reads it (a translation's state, #1880).
    columns: { group_id: "uuid", page_id: "uuid", label: "string", status: "string" },
    direction: { adminOnly: { draft: true } },
  },
  popular: {
    description: "Popular searches.",
    columns: { query: "string", hits: "int", target: "uuid" },
    direction: { adminOnly: { draft: false } },
  },
}) as PluginTables;

const SOURCES = [
  {
    name: "t1893_comments",
    label: "Approved comments",
    description: "The approved comments of this page, newest first.",
    from: {
      table: "comments",
      key: { page: "page_id" },
      where: { status: "approved" },
      order: [{ column: "created_at", dir: "desc" }],
      max: 2,
    },
    fields: {
      author: { column: "author", type: "text", label: "Author" },
      body: { column: "body", type: "text", label: "Comment" },
      date: { column: "created_at", type: "date", label: "Date" },
    },
  },
  {
    name: "t1893_rating",
    label: "Rating",
    description: "This page's rating.",
    from: {
      table: "ratings",
      key: { page: "page_id" },
      order: [{ column: "votes", dir: "desc" }],
      max: 1,
    },
    fields: {
      average: { column: "average", type: "number", label: "Average" },
      votes: { column: "votes", type: "number", label: "Votes" },
    },
  },
  {
    name: "t1893_languages",
    label: "Language versions",
    description: "Every language version of this page.",
    from: {
      table: "variants",
      key: { group: "group_id", page: "page_id" },
      order: [{ column: "label", dir: "asc" }],
      max: 10,
    },
    fields: {
      label: { column: "label", type: "text", label: "Language" },
      link: { pageLink: "page_id", label: "Link" },
      current: { isCurrentPage: "page_id", label: "This page" },
    },
  },
  {
    name: "t1893_popular",
    label: "Popular searches",
    description: "The most searched terms.",
    from: { table: "popular", key: "site", order: [{ column: "hits", dir: "desc" }], max: 2 },
    fields: {
      query: { column: "query", type: "text", label: "Query" },
      target: { pageLink: "target", label: "Result" },
    },
  },
  {
    name: "t1893_switch",
    label: "Feedback switch",
    description: "Whether feedback is on.",
    from: { config: { on: "feedback.enabled" } },
    fields: { on: { column: "on", type: "boolean", label: "On" } },
  },
].map((s) => declaredListSource.parse(s)) as PluginDeclaredSource[];

const PLUGIN = definePlugin<PluginContextTier1>({
  slug: SLUG,
  tier: 1,
  version: "1.0.0",
  manifestFormat: 2,
  requestedCapabilities: ["list_sources"],
  tables: TABLES,
  listSources: SOURCES,
  config: {
    feedback: {
      type: "group",
      label: "Feedback",
      description: "Visitor feedback.",
      fields: {
        enabled: {
          type: "bool",
          label: "On",
          description: "Whether feedback is on.",
          effect: "pages",
          default: true,
        },
      },
    },
  },
  operations: {},
});

const P = Array.from({ length: 6 }, (_, i) => `18930b00-0000-4000-8000-0000000001${i}0`);
const GROUP = "18930b00-0000-4000-8000-000000000a01";
/** A data import no Stage carried yet (docs/data-imports.md). */
const IMPORT = "18930b00-0000-4000-8000-000000000c01";
const BRANCH = "18930b00-0000-4000-8000-000000000b01";

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let pluginId = "";

async function asPlugin<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx.unsafe(`SET LOCAL caelo.plugin_id = '${pluginId}'`);
      return fn(tx as unknown as SQL);
    });
  } finally {
    await db.end();
  }
}

async function dropSchema(): Promise<void> {
  for (const url of [ADMIN_URL, PUBLIC_URL, process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL]) {
    const db = new SQL(url as string);
    try {
      await db.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
        if (url === ADMIN_URL)
          await tx.unsafe(`DELETE FROM plugin_schema_provisions WHERE schema_name = '${SCHEMA}'`);
      });
    } finally {
      await db.end();
    }
  }
}

const uses = (config: Record<string, unknown> = { feedback: { enabled: true } }) =>
  declaredSourceBindings({
    pluginId,
    slug: SLUG,
    listSources: SOURCES,
    tables: TABLES,
  }).map((b) => declaredSourceUse(b, config));

/** Every page is shipped at `/p<n>/`, except P[5]. */
const pageUrls = async (ids: readonly string[]) =>
  new Map(
    ids.flatMap((id) => (P.indexOf(id) >= 0 && id !== P[5] ? [[id, `/p${P.indexOf(id)}/`]] : [])),
  );

/** A runner that counts the statements that read a plugin table. */
function counting(tx: TransactionRunner): { tx: TransactionRunner; reads: () => number } {
  let reads = 0;
  const wrapped = new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop === "execute") {
        return (q: Parameters<TransactionRunner["execute"]>[0]) => {
          const text = JSON.stringify(q);
          if (text.includes(SCHEMA)) reads += 1;
          return target.execute(q);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { tx: wrapped, reads: () => reads };
}

function plain(entries: readonly PluginSourceEntry[] | undefined): Record<string, unknown>[] {
  return (entries ?? []).map((e) =>
    Object.fromEntries(
      Object.entries(e.values).map(([k, v]) => {
        const owned = pluginValueOf(v);
        return [k, owned ? owned.value : v];
      }),
    ),
  );
}

async function read(
  pageIds: readonly string[],
  view: PageDataView,
  config?: Record<string, unknown>,
) {
  return adapter.withAdminTransaction(SYSTEM, async (tx) => {
    const c = counting(tx);
    const r = await readDeclaredSources(c.tx, { pageIds, uses: uses(config), view, pageUrls });
    return { ...r, reads: c.reads() };
  });
}

beforeAll(async () => {
  resetPluginHost();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  stagingAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string,
    publicDatabase: "cms_public_staging",
    expectedRoles: { admin: null, public: ["admin_role"] },
  });
  await dropSchema();
  const report = await bootstrap({
    infra: { adapter, stagingAdapter, registry: new OperationRegistry() },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM.actorId,
    testPlugins: [{ definition: PLUGIN }],
  });
  expect(report.failed).toEqual([]);
  pluginId = loadedPlugins.bySlug(SLUG)?.pluginId ?? "";
  expect(pluginId).not.toBe("");
  await asPlugin(async (tx) => {
    const c = `"${SCHEMA}"."comments"`;
    // P0: three approved live comments (cap 2), one new, one staging, one deleted.
    await tx.unsafe(`
      INSERT INTO ${c} (page_id, author, body, status, environment, created_at) VALUES
        ('${P[0]}', 'Ann', 'First', 'approved', 'live', '2026-01-01T10:00:00Z'),
        ('${P[0]}', 'Ben', 'Second', 'approved', 'live', '2026-01-02T10:00:00Z'),
        ('${P[0]}', 'Cy', 'Third', 'approved', 'live', '2026-01-03T10:00:00Z'),
        ('${P[0]}', 'Dee', 'Pending', 'new', 'live', '2026-01-04T10:00:00Z'),
        ('${P[0]}', 'Eve', 'Staging', 'approved', 'staging', '2026-01-05T10:00:00Z'),
        ('${P[1]}', 'Fay', 'Only', 'approved', 'live', '2026-01-01T10:00:00Z')`);
    await tx.unsafe(`
      INSERT INTO ${c} (page_id, author, body, status, environment, caelo_deleted_at) VALUES
        ('${P[1]}', 'Gus', 'Deleted', 'approved', 'live', now())`);
    await tx.unsafe(`
      INSERT INTO "${SCHEMA}"."ratings" (page_id, average, votes) VALUES ('${P[0]}', 4, 12)`);
    // A group of three language versions (P2, P3, P5); P5 is not shipped.
    await tx.unsafe(`
      INSERT INTO "${SCHEMA}"."variants" (group_id, page_id, label) VALUES
        ('${GROUP}', '${P[2]}', 'English'),
        ('${GROUP}', '${P[3]}', 'Deutsch'),
        ('${GROUP}', '${P[5]}', 'Francais')`);
    // A branch's own insert: invisible to the main line.
    await tx.unsafe(`
      INSERT INTO "${SCHEMA}"."variants" (group_id, page_id, label, caelo_chat_branch_id) VALUES
        ('${GROUP}', '${P[4]}', 'Italiano', '${BRANCH}')`);
    // An imported comment on P4, its import not released by any run.
    await tx.unsafe(`
      INSERT INTO data_imports (id, owner, kind, release, source_label, created_by)
      VALUES ('${IMPORT}', '${SLUG}', 'comments', 'stage', 'WordPress example.com', '${SYSTEM.actorId}')`);
    await tx.unsafe(`
      INSERT INTO ${c} (page_id, author, body, status, environment, caelo_import_id) VALUES
        ('${P[4]}', 'Imported', 'From the old site', 'approved', 'live', '${IMPORT}')`);
    await tx.unsafe(`
      INSERT INTO "${SCHEMA}"."popular" (query, hits, target) VALUES
        ('pricing', 50, '${P[1]}'), ('docs', 40, NULL), ('blog', 10, '${P[0]}')`);
  });
});

afterAll(async () => {
  resetPluginHost();
  await dropSchema();
  await asPlugin((tx) => tx.unsafe(`DELETE FROM data_imports WHERE id = '${IMPORT}'`));
  await adapter.close();
  await stagingAdapter.close();
});

describe("readDeclaredSources", () => {
  it("page key: live approved rows, newest first, cut at max", async () => {
    const r = await read(P, { kind: "build", runId: "18930b00-0000-4000-8000-00000000f001" });
    expect(plain(r.entries.get(P[0] as string)?.t1893_comments)).toEqual([
      { author: "Cy", body: "Third", date: "2026-01-03T10:00:00.000Z" },
      { author: "Ben", body: "Second", date: "2026-01-02T10:00:00.000Z" },
    ]);
    // The soft-deleted comment never shows.
    expect(plain(r.entries.get(P[1] as string)?.t1893_comments).map((e) => e.author)).toEqual([
      "Fay",
    ]);
    expect(r.cut.filter((c) => c.source === "t1893_comments")).toEqual([
      {
        pageId: P[0] as string,
        pluginSlug: SLUG,
        source: "t1893_comments",
        max: 2,
        siteWide: false,
      },
    ]);
    expect(r.keys.get(P[0] as string)?.t1893_comments).toBe(P[0] as string);
    expect(plain(r.entries.get(P[0] as string)?.t1893_rating)).toEqual([{ average: 4, votes: 12 }]);
    expect(r.entries.get(P[4] as string)?.t1893_rating).toEqual([]);
    // Every value is the plugin's, checked for its field.
    const value = r.entries.get(P[0] as string)?.t1893_comments?.[0]?.values.author;
    expect(pluginValueOf(value)?.origin).toMatchObject({ plugin: SLUG, point: "t1893_comments" });
  });

  it("group key: the page's group in label order, links only to shipped pages", async () => {
    const r = await read([P[2] as string, P[3] as string], { kind: "live" });
    const de = plain(r.entries.get(P[3] as string)?.t1893_languages);
    // Francais links P5, which the render does not ship: dropped.
    expect(de).toEqual([
      { label: "Deutsch", link: { href: "/p3/" }, current: true },
      { label: "English", link: { href: "/p2/" }, current: false },
    ]);
    expect(r.keys.get(P[3] as string)?.t1893_languages).toBe(GROUP);
    // The branch's insert is not on the main line.
    expect(de.some((e) => e.label === "Italiano")).toBe(false);
  });

  it("site key: the same rows on every page, read once", async () => {
    const r = await read([P[0] as string, P[1] as string], { kind: "live" });
    const expected = [
      { query: "pricing", target: { href: "/p1/" } },
      { query: "docs", target: null },
    ];
    expect(plain(r.entries.get(P[0] as string)?.t1893_popular)).toEqual(expected);
    expect(plain(r.entries.get(P[1] as string)?.t1893_popular)).toEqual(expected);
    // A site source cut is one finding for the site, not one per page.
    expect(r.cut.filter((c) => c.source === "t1893_popular")).toEqual([
      {
        pageId: P[0] as string,
        pluginSlug: SLUG,
        source: "t1893_popular",
        max: 2,
        siteWide: true,
      },
    ]);
    expect(r.keys.get(P[0] as string)?.t1893_popular).toBeNull();
  });

  it("an imported row: not in a build before a Stage carried its import, in the preview", async () => {
    const build = await read([P[4] as string], {
      kind: "build",
      runId: "18930b00-0000-4000-8000-00000000f001",
    });
    expect(build.entries.get(P[4] as string)?.t1893_comments).toEqual([]);
    const live = await read([P[4] as string], { kind: "live" });
    expect(live.entries.get(P[4] as string)?.t1893_comments).toEqual([]);
    const preview = await read([P[4] as string], { kind: "preview", branchId: null });
    expect(plain(preview.entries.get(P[4] as string)?.t1893_comments)).toMatchObject([
      { author: "Imported", body: "From the old site" },
    ]);
  });

  it("configuration source: one entry per page; a `when` that is off shows nothing", async () => {
    const on = await read([P[0] as string], { kind: "live" });
    expect(plain(on.entries.get(P[0] as string)?.t1893_switch)).toEqual([{ on: true }]);
    expect(() => uses({})).toThrow(/feedback\.enabled/);
  });

  it("one data statement per source, whatever the number of pages", async () => {
    const one = await read([P[0] as string], { kind: "live" });
    const all = await read(P, { kind: "live" });
    // Four table sources: four reads (plus nothing per page).
    expect(one.reads).toBe(4);
    expect(all.reads).toBe(4);
  });
});

/**
 * #1878 with epic #1893 — how an incremental Stage follows page data: what
 * a page read and what a changed row names are the same keys
 * (stage-keys.ts), so a changed row reaches the pages that show it.
 */
describe("Stage keys of declared sources", () => {
  const source = (name: string) => `pluginSource:${pluginId}/${name}`;
  const key = (name: string, kind: "page" | "group", value: string) =>
    `pluginSourceKey:${pluginId}/${name}/${kind}:${value}`;

  it("names, per page, the sources it shows, the keys their rows were read by, its settings and its links", async () => {
    const r = await read([P[1] as string, P[3] as string], { kind: "live" });
    const byName = new Map(uses().map((u) => [u.source.name, u]));
    expect(
      pageDataReadKeys(P[3] as string, ["t1893_languages", "t1893_switch"], byName, r),
    ).toEqual(
      [
        source("t1893_languages"),
        key("t1893_languages", "page", P[3] as string),
        key("t1893_languages", "group", GROUP),
        source("t1893_switch"),
        `pluginTable:${pluginId}/caelo_config`,
        // The group's pages it links, the one not shipped too.
        `target:${P[2]}`,
        `target:${P[3]}`,
        `target:${P[5]}`,
      ].sort(),
    );
    expect(
      pageDataReadKeys(P[1] as string, ["t1893_comments", "t1893_popular"], byName, r),
    ).toEqual(
      [
        source("t1893_comments"),
        key("t1893_comments", "page", P[1] as string),
        source("t1893_popular"),
        // Of the popular rows shown (max 2), only "pricing" links a page.
        `target:${P[1]}`,
      ].sort(),
    );
  });

  async function changeKeysOf(changes: DeclaredSourceChange[]): Promise<string[]> {
    return adapter.withAdminTransaction(SYSTEM, (tx) => declaredSourceChangeKeys(tx, changes));
  }

  async function rowId(table: string, where: string): Promise<string> {
    const rows = (await asPlugin((tx) =>
      tx.unsafe(`SELECT id::text AS id FROM "${SCHEMA}"."${table}" WHERE ${where} LIMIT 1`),
    )) as { id: string }[];
    return rows[0]?.id as string;
  }

  const t = (table: string) => `${SCHEMA}.${table}`;

  it("a changed row names the keys it holds, so it reaches only the pages that show it", async () => {
    const fay = await rowId("comments", `author = 'Fay'`);
    const deutsch = await rowId("variants", `label = 'Deutsch'`);
    expect(
      await changeKeysOf([
        { table: t("comments"), pluginId, rowId: fay, op: "update", changedColumns: ["status"] },
        { table: t("variants"), pluginId, rowId: deutsch, op: "insert", changedColumns: null },
      ]),
    ).toEqual(
      [
        key("t1893_comments", "page", P[1] as string),
        key("t1893_languages", "page", P[3] as string),
        key("t1893_languages", "group", GROUP),
      ].sort(),
    );
  });

  it("names nothing for an update of columns no source of the table reads (#1880)", async () => {
    const deutsch = await rowId("variants", `label = 'Deutsch'`);
    const status = (changedColumns: string[]) =>
      changeKeysOf([
        { table: t("variants"), pluginId, rowId: deutsch, op: "update", changedColumns },
      ]);
    // A translation's state, and the host's bookkeeping beside it.
    expect(await status(["status", "caelo_version", "caelo_updated_at"])).toEqual([]);
    // What the source reads: its order column, its key, a soft delete.
    for (const read of [["label"], ["group_id"], ["caelo_deleted_at"]])
      expect((await status(read)).length).toBeGreaterThan(0);
    // The oracle's negative control switches the rule off: the row's keys again.
    setUnseenColumnsOffForTest(true);
    try {
      expect(await status(["status"])).toEqual(
        [
          key("t1893_languages", "page", P[3] as string),
          key("t1893_languages", "group", GROUP),
        ].sort(),
      );
    } finally {
      setUnseenColumnsOffForTest(false);
    }
  });

  it("names every reader when the row's earlier key is unknown, or the source is keyed by site", async () => {
    const fay = await rowId("comments", `author = 'Fay'`);
    const pricing = await rowId("popular", `query = 'pricing'`);
    expect(
      await changeKeysOf([
        { table: t("comments"), pluginId, rowId: fay, op: "update", changedColumns: ["page_id"] },
      ]),
    ).toEqual([source("t1893_comments")]);
    expect(
      await changeKeysOf([
        { table: t("comments"), pluginId, rowId: fay, op: "delete", changedColumns: null },
      ]),
    ).toEqual([source("t1893_comments")]);
    // A row deleted for good: no key to read.
    expect(
      await changeKeysOf([
        {
          table: t("comments"),
          pluginId,
          rowId: "18930b00-0000-4000-8000-00000000dead",
          op: "insert",
          changedColumns: null,
        },
      ]),
    ).toEqual([source("t1893_comments")]);
    expect(
      await changeKeysOf([
        { table: t("popular"), pluginId, rowId: pricing, op: "update", changedColumns: ["hits"] },
      ]),
    ).toEqual([source("t1893_popular")]);
  });

  it("names a full build for a plugin this process has not loaded", async () => {
    const keys = await changeKeysOf([
      {
        table: "plugin_gone.rows",
        pluginId: "18930b00-0000-4000-8000-00000000beef",
        rowId: "18930b00-0000-4000-8000-00000000dead",
        op: "insert",
        changedColumns: null,
      },
    ]);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toStartWith("full:");
  });

  it("names nothing for a staging row or a table no source reads", async () => {
    const eve = await rowId("comments", `author = 'Eve'`);
    expect(
      await changeKeysOf([
        { table: t("comments"), pluginId, rowId: eve, op: "insert", changedColumns: null },
        { table: `${SCHEMA}.unrelated`, pluginId, rowId: eve, op: "insert", changedColumns: null },
      ]),
    ).toEqual([]);
  });
});
