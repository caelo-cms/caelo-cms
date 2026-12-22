// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — a render point that declares what it reads (`renderOwnRows`),
 * against the real host and Postgres:
 *
 * - the call receives exactly its declared rows (by page, by the page's
 *   group, by fixed key, whole tables) and reads them through
 *   `renderRowsQuery`; each page records the keys of what it read, and the
 *   plugin is not opaque (nothing noted for it as a whole);
 * - adversarial: a read of an undeclared table, a read of rows the call did
 *   not receive, an undeclared core read and a core read outside its page
 *   relation are refused, and the render point fails loudly;
 * - the Stage's drain names, for a changed row, the keys the pages that
 *   read it recorded: an insert by its key values, an update of a column
 *   no point reads by nothing, a delete by every reader.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { registerAdminOps } from "@caelo-cms/admin-core";
import { definePlugin, RENDER_OWN_ROWS_BYTES, renderRowsQuery } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { PRECISE_RENDER_READS, pluginTableKey, readKey } from "@caelo-cms/shared";
import { SQL } from "bun";
import {
  bootstrap,
  collectContributions,
  type LoadedPlugin,
  loadedPlugins,
  MAIN_RENDER,
  type PluginHostInfra,
  PluginRenderReads,
  renderInvocation,
  renderOwnRowsFor,
  renderReadChangeKeys,
  renderUnseenChanges,
  resetPluginHost,
  setUnseenColumnsOffForTest,
  stampedImportRenderKeys,
} from "./index.js";
import { passRows } from "./render-pass.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1880-probe";
const SCHEMA = "plugin_t1880_probe";
const PFX = "t1880rr";
const GROUP = "00000000-0000-4000-8000-0000000018a0";

let adapter: DatabaseAdapter;
let infra: PluginHostInfra;
/** The fixture's pages: two of one group, one in none. */
const page = { a: "", b: "", c: "" };
/** What the probe's head operation does this time. */
let mode:
  | "good"
  | "undeclared-table"
  | "uncovered-rows"
  | "undeclared-core"
  | "core-outside"
  | "hidden-column"
  | "caught-refusal" = "good";
/** The columns of the `versions` rows the last call was handed. */
let handedColumns: string[] = [];

const probe = definePlugin({
  slug: SLUG,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    versions: {
      description: "Which page is in which group, in which language.",
      columns: { page_id: "uuid", group_id: "uuid", lang: "string", note: "string" },
      direction: { adminOnly: { draft: true } },
      indexes: [["page_id"], ["group_id"]],
    },
    langs: {
      description: "The languages.",
      // `blurb`: what a point that sees only `code` never takes (#1880).
      columns: { code: "string", blurb: "text" },
      direction: { adminOnly: { draft: true } },
    },
    settings: {
      description: "Settings by key.",
      columns: { key: "string", value: "string" },
      direction: { adminOnly: { draft: true } },
      indexes: [["key"]],
    },
    notes: {
      description: "Nothing a page shows.",
      columns: { text: "string" },
      direction: { adminOnly: { draft: true } },
    },
  },
  requestedCapabilities: ["cms_admin", "head_contributions"],
  contributes: ["head"],
  contributionsOperation: "head",
  renderOwnRows: {
    contributions: {
      byItem: [{ table: "versions", key: "page_id", group: "group_id" }],
      byValue: [{ table: "settings", column: "key", equals: ["mode"] }],
      tables: ["langs"],
      columns: { versions: ["page_id", "group_id", "lang"] },
      core: [
        { operation: "pages.list_statuses", pages: "group" },
        { operation: "site_defaults.get" },
      ],
    },
  },
  operations: {
    head: async (ctx, args) => {
      const { pageIds } = args as { pageIds: string[] };
      const q = renderRowsQuery(ctx.adminQuery as never, args);
      const cms = ctx.cms as { call: (op: string, input: unknown) => Promise<unknown> };
      if (mode === "undeclared-table") await q.list("notes", {});
      if (mode === "uncovered-rows")
        await q.list("versions", { anyOf: { page_id: [crypto.randomUUID()] } });
      if (mode === "undeclared-core") await cms.call("modules.list", {});
      if (mode === "core-outside")
        await cms.call("pages.list_statuses", { pageIds: [page.c, page.a] });
      if (mode === "hidden-column")
        await q.list("versions", { anyOf: { page_id: pageIds }, note: "" });
      // A refusal the plugin swallows still fails the call.
      if (mode === "caught-refusal") await cms.call("modules.list", {}).catch(() => null);
      handedColumns = [
        ...new Set(
          (
            (args as { ownRows?: { versions?: Record<string, unknown>[] } }).ownRows?.versions ?? []
          ).flatMap((r) => Object.keys(r)),
        ),
      ].sort();
      const mine = (await q.list("versions", { anyOf: { page_id: pageIds } })) as {
        page_id: string;
        group_id: string;
        lang: string;
      }[];
      const groups = [...new Set(mine.map((r) => r.group_id))];
      const members = (
        groups.length > 0 ? await q.list("versions", { anyOf: { group_id: groups } }) : []
      ) as { page_id: string; group_id: string; lang: string }[];
      if (members.length > 0)
        await cms.call("pages.list_statuses", { pageIds: members.map((m) => m.page_id) });
      await q.list("settings", { key: "mode" });
      await q.list("langs", {});
      const lang: Record<string, string> = {};
      for (const r of mine) lang[r.page_id] = r.lang;
      return { head: {}, sitemap: {}, lang };
    },
  },
});

async function sql<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const db = new SQL(ADMIN_URL as string);
  try {
    return await db.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    });
  } finally {
    await db.end();
  }
}

/** Rows of the probe's tables, written as the plugin (row security). */
async function asPlugin<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const pid = loadedPlugins.bySlug(SLUG)?.pluginId as string;
  return sql(async (tx) => {
    await tx.unsafe(`SELECT set_config('caelo.plugin_id', '${pid}', true)`);
    return fn(tx);
  });
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  await sql(async (tx) => {
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (
      SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${SLUG}'))`);
    await tx.unsafe(
      `DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = '${SLUG}')`,
    );
    await tx.unsafe(`DELETE FROM plugins WHERE slug = '${SLUG}'`);
    await tx.unsafe(`DELETE FROM pages WHERE slug LIKE '${PFX}-%'`);
    await tx.unsafe(
      `DELETE FROM template_blocks WHERE template_id IN (SELECT id FROM templates WHERE slug LIKE '${PFX}-%')`,
    );
    await tx.unsafe(`DELETE FROM templates WHERE slug LIKE '${PFX}-%'`);
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  infra = { adapter, registry };
  await cleanup();
  const report = await bootstrap({
    infra,
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: probe }],
  });
  expect(report.failed).toEqual([]);
  const run = async <T>(op: string, input: unknown): Promise<T> => {
    const r = await execute(
      registry,
      adapter,
      { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1880" },
      op,
      input,
    );
    if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
    return r.value as T;
  };
  const { templateId } = await run<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: "T1880",
    html: '<body><caelo-slot name="content">_</caelo-slot></body>',
  });
  for (const k of Object.keys(page) as (keyof typeof page)[]) {
    page[k] = (
      await run<{ pageId: string }>("pages.create", {
        slug: `${PFX}-${k}`,
        title: k,
        templateId,
        status: "published",
      })
    ).pageId;
  }
  await asPlugin(async (tx) => {
    await tx`INSERT INTO ${tx(SCHEMA)}.versions (page_id, group_id, lang, note)
             VALUES (${page.a}::uuid, ${GROUP}::uuid, 'en', ''), (${page.b}::uuid, ${GROUP}::uuid, 'de', '')`;
    await tx`INSERT INTO ${tx(SCHEMA)}.langs (code) VALUES ('en'), ('de')`;
    await tx`INSERT INTO ${tx(SCHEMA)}.settings (key, value) VALUES ('mode', 'x'), ('other', 'y')`;
  });
}, 120_000);

afterAll(cleanup);

const scope = (reads?: PluginRenderReads) => ({
  ...MAIN_RENDER,
  siteBaseUrl: "https://example.com",
  pageUrlStyle: "directory" as const,
  ...(reads ? { reads } : {}),
});

describe("#1880 — a declared render point", () => {
  it("gets its declared rows, and each page records what it read; the plugin is not opaque", async () => {
    mode = "good";
    const reads = new PluginRenderReads();
    const out = await collectContributions([page.a, page.b, page.c], scope(reads));
    expect(out.lang.get(page.a)).toBe("en");
    expect(out.lang.get(page.b)).toBe("de");
    const pid = loadedPlugins.bySlug(SLUG)?.pluginId as string;
    const taken = reads.takePages([page.a, page.c]);
    const keysOf = (id: string) => (taken[id] ?? []).flatMap((r) => r.keys);
    const shared = [
      readKey.pluginRow(pid, "settings", "key", "mode"),
      readKey.pluginReaders(pid, "settings"),
      pluginTableKey(pid, "langs"),
      pluginTableKey(pid, "caelo_config"),
      "siteDefaults:*",
    ];
    expect(keysOf(page.a)).toEqual(
      expect.arrayContaining([
        ...shared,
        readKey.pluginRow(pid, "versions", "page_id", page.a),
        readKey.pluginRow(pid, "versions", "group_id", GROUP),
        readKey.pluginReaders(pid, "versions"),
        // The group's pages, whose statuses its hreflang shows.
        readKey.entry(page.a),
        readKey.entry(page.b),
      ]),
    );
    // A page in no group reads its own (absent) row, and no group.
    expect(keysOf(page.c)).toEqual(
      expect.arrayContaining([...shared, readKey.pluginRow(pid, "versions", "page_id", page.c)]),
    );
    expect(keysOf(page.c).some((k) => k.includes("group_id="))).toBe(false);
    expect(keysOf(page.c)).not.toContain(readKey.entry(page.b));
    // Nothing noted for the plugin as a whole: it is not opaque.
    expect(reads.toJSON()[pid]).toBeUndefined();
    // The rows came without the column no point reads (`columns`): a change
    // of it reaches no page, and the point cannot have shown it.
    expect(handedColumns).toEqual(["created_at", "group_id", "id", "lang", "page_id"]);
  });

  for (const [bad, message] of [
    ["undeclared-table", '"notes" is not read during the call'],
    ["uncovered-rows", "received only the versions rows its renderOwnRows declaration names"],
    ["undeclared-core", "asks core only what renderOwnRows.contributions.core declares"],
    ["core-outside", "declares it for the call's pages and their groups"],
    ["hidden-column", 'sees no "note" of versions'],
    ["caught-refusal", "RenderReadRefused"],
  ] as const) {
    it(`refuses ${bad} and fails the render point loudly`, async () => {
      mode = bad;
      try {
        await expect(collectContributions([page.a, page.b], scope())).rejects.toThrow(message);
      } finally {
        mode = "good";
      }
    });
  }

  it("reads by key when asked about many items of a much larger table, never the whole table", async () => {
    // 1,001 items (past one read's worth of keys) of a table of 4,100 rows,
    // more than twice that: reading by key costs less, and a table past the
    // bulk read ceiling could not be read whole at all.
    await asPlugin((tx) =>
      tx.unsafe(`INSERT INTO ${SCHEMA}.versions (page_id, group_id, lang, note)
                 SELECT gen_random_uuid(), gen_random_uuid(), 'xx', 'bulk' FROM generate_series(1, 4100)`),
    );
    const ops: string[] = [];
    const run = adapter.runOperation.bind(adapter);
    adapter.runOperation = ((op, ctx, input) => {
      const table = (input as { table?: string } | null)?.table;
      if (table === "versions") ops.push(op.name);
      return run(op, ctx, input);
    }) as typeof adapter.runOperation;
    try {
      const plugin = loadedPlugins.bySlug(SLUG) as LoadedPlugin;
      const items = [page.a, ...Array.from({ length: 1000 }, () => crypto.randomUUID())];
      const call = await renderOwnRowsFor(
        plugin,
        "contributions",
        items,
        renderInvocation(MAIN_RENDER),
      );
      const versions = (call?.args.ownRows.versions ?? []) as { page_id: string }[];
      expect(versions.map((r) => r.page_id)).toEqual(expect.arrayContaining([page.a, page.b]));
      expect(versions.length).toBe(2);
      expect(ops).toContain("plugin_storage.read_by_keys");
      // Review of #1976 — a render pass keeps the rows as the point sees
      // them: no `note` (a column no point reads) in what it read by key.
      const passed = renderInvocation({ ...MAIN_RENDER, renderId: crypto.randomUUID() });
      await renderOwnRowsFor(plugin, "contributions", items, passed);
      const kept = [...(passRows(passed, plugin.pluginId)?.keyed.values() ?? [])].flatMap((m) =>
        [...m.values()].flat(),
      );
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.some((r) => "note" in r)).toBe(false);
    } finally {
      adapter.runOperation = run;
      await asPlugin((tx) => tx.unsafe(`DELETE FROM ${SCHEMA}.versions WHERE note = 'bulk'`));
    }
  });

  it("leaves a sandboxed plugin's item rows too large for one message to its own reads, by the call's keys", async () => {
    // 4,100 items with a row each: about 1 MB of rows, more than a call
    // carries (call-wire-budget.ts).
    const items = Array.from({ length: 4100 }, () => crypto.randomUUID());
    await asPlugin((tx) =>
      tx.unsafe(
        `INSERT INTO ${SCHEMA}.versions (page_id, group_id, lang, note)
         SELECT p, gen_random_uuid(), 'xx', 'bulk' FROM unnest($1::uuid[]) AS p`,
        [items],
      ),
    );
    try {
      const plugin = loadedPlugins.bySlug(SLUG) as LoadedPlugin;
      // In process, the rows travel with the call whatever their size.
      const inProcess = await renderOwnRowsFor(
        plugin,
        "contributions",
        items,
        renderInvocation(MAIN_RENDER),
      );
      expect(inProcess?.args.ownRows.versions).toHaveLength(items.length);
      // Sandboxed, a call is one message: past half of it they stay behind.
      const call = await renderOwnRowsFor(
        { ...plugin, tier: 2 },
        "contributions",
        items,
        renderInvocation(MAIN_RENDER),
      );
      if (!call) throw new Error("the point declares its reads");
      expect(call.args.ownRows.versions).toBeUndefined();
      expect(call.args.ownRows.langs).toBeDefined();
      // A few rows travel with a call of small arguments, and stay behind
      // beside arguments that leave no room for them (a page whose
      // placements carry 980 KB of values: one message holds both).
      const few = items.slice(0, 10);
      const small = await renderOwnRowsFor(
        { ...plugin, tier: 2 },
        "contributions",
        few,
        renderInvocation(MAIN_RENDER),
        { callArgs: { pageIds: few } },
      );
      expect(small?.args.ownRows.versions).toHaveLength(few.length);
      const crowded = await renderOwnRowsFor(
        { ...plugin, tier: 2 },
        "contributions",
        few,
        renderInvocation(MAIN_RENDER),
        { callArgs: { pageIds: few, values: "x".repeat(980 * 1024) } },
      );
      expect(crowded?.args.ownRows.versions).toBeUndefined();
      // Nothing fits beside them: the whole tables and fixed keys stay
      // behind too, and the gate lets the call read them itself.
      expect(crowded?.args.ownRows).toEqual({});
      expect(() =>
        crowded?.gate.storageRead("plugin_storage.list", { table: "langs", filter: {} }),
      ).not.toThrow();
      expect(() =>
        crowded?.gate.storageRead("plugin_storage.list", {
          table: "settings",
          filter: { key: "mode" },
        }),
      ).not.toThrow();
      expect(() =>
        crowded?.gate.storageRead("plugin_storage.list", {
          table: "settings",
          filter: { key: "other" },
        }),
      ).toThrow();
      expect(() =>
        call.gate.storageRead("plugin_storage.read_by_keys", {
          table: "versions",
          column: "page_id",
          values: [items[0]],
        }),
      ).not.toThrow();
      expect(() =>
        call.gate.storageRead("plugin_storage.read_by_keys", {
          table: "versions",
          column: "page_id",
          values: [crypto.randomUUID()],
        }),
      ).toThrow("by the call's keys only");
      // A table the call also reads whole stays, with its whole cover.
      const withWhole = await renderOwnRowsFor(
        {
          ...plugin,
          tier: 2,
          definition: {
            ...plugin.definition,
            renderOwnRows: {
              contributions: {
                byItem: [
                  { table: "versions", key: "page_id", group: "group_id" },
                  { table: "settings", key: "key" },
                ],
                tables: ["langs", "settings"],
              },
            },
          },
        } as LoadedPlugin,
        "contributions",
        items,
        renderInvocation(MAIN_RENDER),
      );
      expect(withWhole?.args.ownRows.versions).toBeUndefined();
      expect(withWhole?.args.ownRows.settings).toBeDefined();
      expect(withWhole?.args.ownRowsCover?.settings).toContainEqual({ all: true });
      // Each item still records its own row and its group's.
      expect(call.keysOf(items[1] as string)).toContain(
        readKey.pluginRow(plugin.pluginId, "versions", "page_id", items[1] as string),
      );
    } finally {
      await asPlugin((tx) => tx.unsafe(`DELETE FROM ${SCHEMA}.versions WHERE note = 'bulk'`));
    }
  });

  it("keeps only a key prefix's rows of a large table, and counts only them", async () => {
    // 400 KB of other settings, past what a call may take whole.
    await asPlugin((tx) =>
      tx.unsafe(`INSERT INTO ${SCHEMA}.settings (key, value)
                 SELECT 'junk-' || g, repeat('x', 1000) FROM generate_series(1, 400) g
                 UNION ALL SELECT 'share:de', 'img'`),
    );
    try {
      const base = loadedPlugins.bySlug(SLUG) as LoadedPlugin;
      const plugin = {
        ...base,
        definition: {
          ...base.definition,
          renderOwnRows: {
            contributions: {
              byValue: [
                { table: "settings", column: "key", prefix: "share:" },
                { table: "settings", column: "key", equals: ["mode"] },
              ],
            },
          },
        },
      } as LoadedPlugin;
      const call = await renderOwnRowsFor(
        plugin,
        "contributions",
        [page.a],
        renderInvocation(MAIN_RENDER),
      );
      const keys = ((call?.args.ownRows.settings ?? []) as { key: string }[]).map((r) => r.key);
      expect(keys.sort()).toEqual(["mode", "share:de"]);
    } finally {
      await asPlugin((tx) =>
        tx.unsafe(`DELETE FROM ${SCHEMA}.settings WHERE key LIKE 'junk-%' OR key = 'share:de'`),
      );
    }
  });

  it("names, for a changed row, the keys of the pages that read it", async () => {
    const pid = loadedPlugins.bySlug(SLUG)?.pluginId as string;
    const table = `${SCHEMA}.versions`;
    const [inserted] = await asPlugin(
      (tx) => tx`INSERT INTO ${tx(SCHEMA)}.versions (page_id, group_id, lang, note)
                 VALUES (${page.c}::uuid, ${GROUP}::uuid, 'fr', '') RETURNING id::text AS id`,
    );
    const keys = (c: Partial<Parameters<typeof renderReadChangeKeys>[1][number]>) =>
      adapter.withAdminTransaction(
        { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1880" },
        (tx) =>
          renderReadChangeKeys(tx, [
            {
              table,
              pluginId: pid,
              rowId: (inserted as { id: string }).id,
              op: "insert",
              changedColumns: null,
              ...c,
            },
          ]),
      );
    // A page joining the group: that page and every page of the group.
    expect(await keys({})).toEqual(
      expect.arrayContaining([
        readKey.pluginRow(pid, "versions", "page_id", page.c),
        readKey.pluginRow(pid, "versions", "group_id", GROUP),
      ]),
    );
    // A column no point reads: nothing.
    expect(await keys({ op: "update", changedColumns: ["note"] })).toEqual([]);
    // created_at, which every point sees though `columns` does not name it: the row's keys.
    expect(await keys({ op: "update", changedColumns: ["created_at"] })).toContain(
      readKey.pluginRow(pid, "versions", "group_id", GROUP),
    );
    // A row whose key is null: the readers of that null (a read noted `=null`).
    const [ungrouped] = await asPlugin(
      (tx) => tx`INSERT INTO ${tx(SCHEMA)}.versions (page_id, group_id, lang, note)
                 VALUES (${page.c}::uuid, NULL, 'it', '') RETURNING id::text AS id`,
    );
    try {
      expect(await keys({ rowId: (ungrouped as { id: string }).id })).toContain(
        readKey.pluginRow(pid, "versions", "group_id", "null"),
      );
    } finally {
      await asPlugin(
        (tx) =>
          tx`DELETE FROM ${tx(SCHEMA)}.versions WHERE id = ${(ungrouped as { id: string }).id}::uuid`,
      );
    }
    // A soft delete (the host's visibility columns alone): the row's keys.
    expect(
      await keys({
        op: "update",
        changedColumns: ["caelo_deleted_at", "caelo_version", "caelo_updated_at"],
      }),
    ).toContain(readKey.pluginRow(pid, "versions", "group_id", GROUP));
    // A read column, keys unchanged: the row's keys as they are.
    expect(await keys({ op: "update", changedColumns: ["lang"] })).toContain(
      readKey.pluginRow(pid, "versions", "group_id", GROUP),
    );
    // A key column changed or the row deleted: every page that read the table by a key.
    expect(await keys({ op: "update", changedColumns: ["group_id"] })).toEqual([
      readKey.pluginReaders(pid, "versions"),
    ]);
    expect(await keys({ op: "delete" })).toEqual([readKey.pluginReaders(pid, "versions")]);
    // A fixed key the point reads, and one it does not.
    const settings = (await asPlugin(
      (tx) => tx`SELECT id::text AS id, key FROM ${tx(SCHEMA)}.settings`,
    )) as { id: string; key: string }[];
    const keyOf = (key: string) => settings.find((s) => s.key === key)?.id as string;
    const settingKeys = (rowId: string) =>
      adapter.withAdminTransaction(
        { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1880" },
        (tx) =>
          renderReadChangeKeys(tx, [
            {
              table: `${SCHEMA}.settings`,
              pluginId: pid,
              rowId,
              op: "update",
              changedColumns: ["value"],
            },
          ]),
      );
    expect(await settingKeys(keyOf("mode"))).toEqual([
      readKey.pluginRow(pid, "settings", "key", "mode"),
    ]);
    expect(await settingKeys(keyOf("other"))).toEqual([]);
  });

  it("counts what travels as the point sees it: a hidden column's size moves no read across the limit (#1880)", async () => {
    const plugin = loadedPlugins.bySlug(SLUG) as LoadedPlugin;
    const [row] = (await asPlugin(
      (tx) => tx`INSERT INTO ${tx(SCHEMA)}.langs (code, blurb)
                 VALUES ('xx', ${"x".repeat(300 * 1024)}) RETURNING id::text AS id`,
    )) as { id: string }[];
    try {
      const readWith = (columns?: Record<string, string[]>) =>
        renderOwnRowsFor(
          {
            ...plugin,
            definition: {
              ...plugin.definition,
              renderOwnRows: {
                contributions: { tables: ["langs"], ...(columns ? { columns } : {}) },
              },
            },
          } as LoadedPlugin,
          "contributions",
          [page.a],
          renderInvocation(MAIN_RENDER),
        );
      // The point sees `code` only: the 300 KB in `blurb` neither travel nor count.
      const narrow = await readWith({ langs: ["code"] });
      expect(narrow?.args.ownRows.langs?.map((r) => r.code)).toEqual(
        expect.arrayContaining(["en", "de", "xx"]),
      );
      expect(narrow?.args.ownRows.langs?.some((r) => "blurb" in r)).toBe(false);
      // The negative control: a point that sees every column takes them, past the limit.
      await expect(readWith()).rejects.toThrow(`more than the ${RENDER_OWN_ROWS_BYTES} bytes`);
    } finally {
      await asPlugin((tx) => tx`DELETE FROM ${tx(SCHEMA)}.langs WHERE id = ${row?.id}::uuid`);
    }
  });

  it("holds back even the table key of an update of columns no point sees (#1880)", () => {
    const pid = loadedPlugins.bySlug(SLUG)?.pluginId as string;
    const change = (c: Partial<Parameters<typeof renderUnseenChanges>[0][number]>) => ({
      table: `${SCHEMA}.versions`,
      pluginId: pid,
      rowId: crypto.randomUUID(),
      op: "update" as const,
      changedColumns: ["note", "caelo_version", "caelo_updated_at"] as string[] | null,
      ...c,
    });
    const unseen = change({});
    const held = renderUnseenChanges([
      unseen,
      change({ changedColumns: ["lang"] }),
      change({ changedColumns: ["created_at"] }),
      change({ changedColumns: ["caelo_deleted_at"] }),
      change({ changedColumns: null }),
      change({ op: "insert", changedColumns: null }),
      // A table no point reads: not the render reads' to hold back.
      change({ table: `${SCHEMA}.notes`, changedColumns: ["text"] }),
    ]);
    expect([...held]).toEqual([unseen]);
    // The oracle's negative control: nothing is held back.
    setUnseenColumnsOffForTest(true);
    try {
      expect(renderUnseenChanges([unseen]).size).toBe(0);
    } finally {
      setUnseenColumnsOffForTest(false);
    }
  });

  it("builds every page for a change of a table read by a kind without proof, naming it", async () => {
    const pid = loadedPlugins.bySlug(SLUG)?.pluginId as string;
    const [row] = (await asPlugin(
      (tx) => tx`SELECT id::text AS id FROM ${tx(SCHEMA)}.versions LIMIT 1`,
    )) as { id: string }[];
    const keys = await adapter.withAdminTransaction(
      { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1880" },
      (tx) =>
        renderReadChangeKeys(
          tx,
          [
            {
              table: `${SCHEMA}.versions`,
              pluginId: pid,
              rowId: row?.id as string,
              op: "update",
              changedColumns: ["lang"],
            },
          ],
          { ...PRECISE_RENDER_READS, group: [] },
        ),
    );
    expect(keys).toEqual([
      `full:the ${SLUG} plugin's contributions reads its versions rows by group, which a Stage does not yet follow page by page`,
    ]);
  });

  it("names the keys an import's stamp releases into a table a point reads", async () => {
    const pid = loadedPlugins.bySlug(SLUG)?.pluginId as string;
    const importId = crypto.randomUUID();
    await asPlugin(
      (tx) => tx`INSERT INTO ${tx(SCHEMA)}.versions (page_id, group_id, lang, note, caelo_import_id)
                 VALUES (${page.c}::uuid, ${GROUP}::uuid, 'pt', '', ${importId}::uuid)`,
    );
    const stamp = (id: string) =>
      adapter.withAdminTransaction(
        { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1880" },
        (tx) => stampedImportRenderKeys(tx, [{ id, owner: SLUG }]),
      );
    try {
      expect(await stamp(importId)).toEqual(
        expect.arrayContaining([
          pluginTableKey(pid, "versions"),
          readKey.pluginRow(pid, "versions", "page_id", page.c),
          readKey.pluginRow(pid, "versions", "group_id", GROUP),
        ]),
      );
      // An import whose rows are gone (undone): every reader of the table.
      expect(await stamp(crypto.randomUUID())).toEqual(
        expect.arrayContaining([
          pluginTableKey(pid, "versions"),
          readKey.pluginReaders(pid, "versions"),
        ]),
      );
      // Another plugin's import names nothing here.
      expect(
        await adapter.withAdminTransaction(
          { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1880" },
          (tx) => stampedImportRenderKeys(tx, [{ id: importId, owner: "another" }]),
        ),
      ).toEqual([]);
    } finally {
      await asPlugin(
        (tx) => tx`DELETE FROM ${tx(SCHEMA)}.versions WHERE caelo_import_id = ${importId}::uuid`,
      );
    }
  });
});
