// SPDX-License-Identifier: MPL-2.0

/**
 * #1970 — a kind of list unit whose overlay a plugin says it reads
 * (`renderOwnRows.listResolve.units`) is asked in a list-resolve call of
 * its own, held to those reads: a read outside them is refused and names
 * the plugin, so what a page records for the unit is what the overlay
 * could read. The rest of the scope is asked as before, held to the whole
 * declaration.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { registerAdminOps } from "@caelo-cms/admin-core";
import { definePlugin, type ListResolveScope, renderRowsQuery } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { bootstrap, loadedPlugins, MAIN_RENDER, resetPluginHost } from "./index.js";
import { askListResolve } from "./list-resolve.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1970-units";
const SCHEMA = "plugin_t1970_units";
const PFX = "t1970u";

let adapter: DatabaseAdapter;
let pageId = "";
/** The scopes the plugin was asked with, in order. */
let asked: (ListResolveScope | undefined)[] = [];
/** Read every page's face (`pages.list`) in a call that carries plugin sources. */
let pagesForSources = false;
/** The content the scope names, and which call answers an address of its local list. */
const CONTENT = "19700000-0000-4000-8000-0000000000c1";
const CONTENT_ADDRESS = `instance/${CONTENT}/links/item/i1/label`;
let instanceAnsweredBy: "none" | "main" | "own" = "none";

const probe = definePlugin({
  slug: SLUG,
  version: "0.1.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    langs: {
      description: "The languages.",
      columns: { code: "string" },
      direction: { adminOnly: { draft: true } },
    },
    translations: {
      description: "Translations by list address.",
      columns: { address: "string", value: "string" },
      direction: { adminOnly: { draft: true } },
      indexes: [["address"]],
    },
  },
  requestedCapabilities: ["cms_admin", "list_resolve"],
  listResolveOperation: "resolve",
  renderOwnRows: {
    listResolve: {
      byKey: [{ table: "translations", column: "address", as: "address" }],
      tables: ["langs"],
      core: [{ operation: "pages.list", pages: "scope" }],
      // A plugin source's overlay reads the languages and its translations;
      // so does a content's local list.
      units: { source: { tables: ["langs"] }, instance: { tables: ["langs"] } },
    },
  },
  operations: {
    resolve: async (ctx, args) => {
      const scope = (args as { scope?: ListResolveScope }).scope;
      asked.push(scope);
      await renderRowsQuery(ctx.adminQuery as never, args).list("langs", {});
      const cms = ctx.cms as { call: (op: string, input: unknown) => Promise<unknown> };
      // The whole declaration allows it; the source call's does not.
      if ((scope?.pageIds.length ?? 0) > 0)
        await cms.call("pages.list", { pageIds: scope?.pageIds });
      if (pagesForSources && (scope?.sources?.length ?? 0) > 0)
        await cms.call("pages.list", { pageIds: [pageId] });
      // The call about the pages (`main`) or the call about the content (`own`).
      const answers =
        (instanceAnsweredBy === "main" && (scope?.pageIds.length ?? 0) > 0) ||
        (instanceAnsweredBy === "own" && (scope?.contentInstanceIds.length ?? 0) > 0);
      return {
        overlays: answers ? { de: { values: { [CONTENT_ADDRESS]: "Eintrag" }, hidden: [] } } : {},
      };
    },
  },
});

const sql = <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => {
  const db = new SQL(ADMIN_URL as string, { max: 1 });
  return db
    .begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })
    .finally(() => db.end()) as Promise<T>;
};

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
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: ADMIN_URL as string,
    publicDatabaseUrl: PUBLIC_URL as string,
  });
  const registry = new OperationRegistry();
  registerAdminOps(registry);
  await cleanup();
  const report = await bootstrap({
    infra: { adapter, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: probe }],
  });
  expect(report.failed).toEqual([]);
  const run = async <T>(op: string, input: unknown): Promise<T> => {
    const r = await execute(
      registry,
      adapter,
      { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1970" },
      op,
      input,
    );
    if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
    return r.value as T;
  };
  const { templateId } = await run<{ templateId: string }>("templates.create", {
    pageType: "home",
    slug: `${PFX}-tpl`,
    displayName: "T1970",
    html: '<body><caelo-slot name="content">_</caelo-slot></body>',
  });
  pageId = (
    await run<{ pageId: string }>("pages.create", {
      slug: `${PFX}-page`,
      title: "Page",
      templateId,
      status: "published",
    })
  ).pageId;
}, 120_000);

afterAll(async () => {
  await cleanup();
  await adapter.close();
});

const source = {
  name: "switch",
  label: "Switch",
  fields: [{ name: "label", kind: "text", label: "Label" }],
  entries: [{ id: "e1", values: { label: "English" } }],
} as unknown as NonNullable<ListResolveScope["sources"]>[number];

const ask = () =>
  askListResolve([loadedPlugins.bySlug(SLUG) as never], ["de"], MAIN_RENDER, () => ({
    listIds: [],
    contentInstanceIds: [CONTENT],
    pageIds: [pageId],
    sources: [source],
  }));

describe("#1970 — a declared kind of list unit is asked in a call of its own", () => {
  it("asks the plugin sources and the contents apart from the pages, each call naming its own units only", async () => {
    asked = [];
    await ask();
    expect(asked).toEqual([
      { listIds: [], contentInstanceIds: [], pageIds: [pageId] },
      { listIds: [], contentInstanceIds: [], pageIds: [], sources: [source] },
      { listIds: [], contentInstanceIds: [CONTENT], pageIds: [] },
    ]);
  });

  it("refuses a read the kind does not declare, naming the plugin and the declaration", async () => {
    // The negative control is the call above: the same pages.list in the
    // call about the pages, which the whole declaration allows, passes.
    pagesForSources = true;
    try {
      await expect(ask()).rejects.toThrow(
        `render point listResolve.units.source of plugin "${SLUG}" asks core only what renderOwnRows.listResolve.units.source.core declares`,
      );
    } finally {
      pagesForSources = false;
    }
  });

  it("refuses an answer a call was not asked about: a content's address from the call about the pages", async () => {
    // From wider reads (the whole declaration's): a page showing the content
    // records only what its units read, and would follow none of them.
    instanceAnsweredBy = "main";
    try {
      await expect(ask()).rejects.toThrow(
        `render point listResolve of plugin "${SLUG}" answered "${CONTENT_ADDRESS}" in the call about the rest of the scope, though instance units are asked in calls of their own (renderOwnRows.listResolve.units.instance)`,
      );
    } finally {
      instanceAnsweredBy = "none";
    }
  });

  it("refuses it too when no call about contents was made (a batch whose contents were all kept)", async () => {
    instanceAnsweredBy = "main";
    try {
      await expect(
        askListResolve([loadedPlugins.bySlug(SLUG) as never], ["de"], MAIN_RENDER, () => ({
          listIds: [],
          contentInstanceIds: [],
          pageIds: [pageId],
        })),
      ).rejects.toThrow("instance units are asked in calls of their own");
    } finally {
      instanceAnsweredBy = "none";
    }
  });

  it("takes the same address from the call about the content (the negative control)", async () => {
    instanceAnsweredBy = "own";
    try {
      const answer = await ask();
      expect(answer.plugins[0]?.overlays.de?.values[CONTENT_ADDRESS]).toBe("Eintrag");
    } finally {
      instanceAnsweredBy = "none";
    }
  });
});
