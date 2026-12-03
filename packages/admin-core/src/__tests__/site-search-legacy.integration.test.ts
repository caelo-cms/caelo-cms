// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — an install's site search data survives the move to manifest
 * format 2. The format-1 plugin (fixture below: its tables exactly as
 * version 1.1.0 declared them) is loaded first and given rows the way it
 * wrote them: counted searches in the public inbox of the live and the
 * staging site, and the moderation and report rows in its admin tables.
 * Then the shipped format-2 plugin loads in its place, and the loader's
 * legacy step (`plugin-host/src/tables/legacy.ts`) moves the data:
 *
 * - the old inbox `search_events` has its rows copied into the admin with
 *   their time, the staging site's marked as test data
 *   (`plugin-host/src/tables/legacy-history.ts`), then is altered in place;
 * - the admin tables keep their names and rows (now without a draft).
 *
 * The format-1 `public_settings` table is not declared any more and stays
 * behind unused in the admin database; its published copy is left to the
 * final clean-up of the epic.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  resetPluginHost,
  resetPluginHostSync,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import { definePlugin } from "@caelo-cms/plugin-sdk";
import siteSearch from "@caelo-cms/plugin-site-search";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
const VISITOR_URL = process.env.PUBLIC_DATABASE_URL;
const STAGING_VISITOR_URL = process.env.PUBLIC_STAGING_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL || !VISITOR_URL || !STAGING_VISITOR_URL)
  throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "site-search";

/** The site search as version 1.1.0 declared its storage (manifest format 1). */
const formatOne = definePlugin({
  slug: SLUG,
  version: "1.1.0",
  tier: 1,
  requestedCapabilities: [
    "cms_admin",
    "cms_admin_schema",
    "page_output",
    "collections",
    "batch_jobs",
    "client_assets",
    "chat_runner_tools",
    "companion_skills",
    "list_types",
    "ai_provider",
    "background_workers",
  ],
  schema: {
    search_events: {
      id: "uuid",
      kind: "enum:search,click",
      text: "string",
      lang: "string",
      day: "string",
      results: "int",
      target: "string",
      previous: "string",
      created_at: "timestamp",
    },
  },
  tableKinds: { search_events: "inbox" },
  adminSchema: {
    module_counting: {
      module_id: "string",
      name: "string",
      zone: "string",
      placement: "int",
      weighting: "string",
      reason: "string",
      run_id: "string",
    },
    index_report: { notes: "text", run_id: "string" },
    popular_queries: {
      text: "string",
      lang: "string",
      key: "string",
      status: "enum:pending,approved,rejected",
      searches: "int",
      days: "int",
      reason: "text",
      decided_by: "string",
    },
    insights: {
      kind: "enum:zero_results,reformulation",
      key: "string",
      query: "string",
      alternative: "string",
      lang: "string",
      count: "int",
      status: "enum:open,dismissed",
    },
    public_settings: { counting: "bool" },
  },
  visitorProjection: { public_settings: ["counting"] },
  indexes: {
    schema: { search_events: [["created_at"]] },
    adminSchema: {
      module_counting: [["module_id"]],
      popular_queries: [["status", "lang"], ["key"]],
      insights: [["status"], ["key"]],
    },
  },
  operations: {},
});

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
let registry: OperationRegistry;

async function as<T>(url: string, kind: string, fn: (tx: Bun.SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(url);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL caelo.actor_kind = '${kind}'`);
      return fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

/** The plugin's id, read on the admin database. */
async function pluginId(): Promise<string> {
  return as(ADMIN_URL as string, "system", async (tx) => {
    const [row] = (await tx`SELECT id::text AS id FROM plugins WHERE slug = ${SLUG}`) as {
      id: string;
    }[];
    if (!row) throw new Error("site-search is not registered");
    return row.id;
  });
}

/** Run `fn` as a visitor of `url`'s site, scoped to the plugin. */
async function asVisitor(url: string, fn: (tx: Bun.SQL) => Promise<void>): Promise<void> {
  const id = await pluginId();
  const sql = new SQL(url);
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'visitor'");
      await tx`SELECT set_config('caelo.plugin_id', ${id}, true)`;
      await fn(tx as unknown as Bun.SQL);
    });
  } finally {
    await sql.end();
  }
}

async function plugin<T>(operation: string, args: unknown): Promise<T> {
  const r = await runPluginOperation({
    pluginSlug: SLUG,
    operationName: operation,
    args,
    invocation: { origin: "owner-panel", actorId: SYSTEM_ACTOR_ID },
  });
  if (!r.ok) throw new Error(`${operation}: ${r.error.kind}: ${r.error.message}`);
  return r.value as T;
}

async function wipe(): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  await as(ADMIN_URL as string, "system", async (tx) => {
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM site_snapshots WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = ${SLUG})`;
    await tx`DELETE FROM list_types WHERE slug LIKE 'site-search-%'`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
    await tx.unsafe("DROP SCHEMA IF EXISTS plugin_site_search CASCADE");
  });
  for (const url of [PUBLIC_URL, STAGING_URL])
    await as(url as string, "system", (tx) =>
      tx.unsafe("DROP SCHEMA IF EXISTS plugin_site_search CASCADE"),
    );
}

async function load(definition: typeof siteSearch): Promise<void> {
  resetPluginHost();
  resetPluginHostSync();
  const report = await bootstrap({
    infra: { adapter, registry, stagingAdapter },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition }],
  });
  expect(report.failed).toEqual([]);
  await syncPluginHost(true);
}

beforeAll(async () => {
  await wipe();
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  stagingAdapter = stagingPublicAdapter(STAGING_URL);
  registry = new OperationRegistry();
  registerAdminOps(registry);

  // Version 1.1.0 runs and writes what it wrote.
  await load(formatOne as unknown as typeof siteSearch);
  const search = (text: string, results: number) => async (tx: Bun.SQL) => {
    await tx`INSERT INTO plugin_site_search.search_events (kind, text, lang, day, results, target, previous)
             VALUES ('search', ${text}, 'de', '2026-11-30', ${results}, '', '')`;
  };
  await asVisitor(VISITOR_URL as string, search("Preise", 3));
  await asVisitor(VISITOR_URL as string, search("Rabattcode", 0));
  await asVisitor(STAGING_VISITOR_URL as string, search("Testsuche", 1));
  // A search counted three days ago (it keeps its time through the update).
  const formatOneId = await pluginId();
  await as(PUBLIC_URL as string, "system", async (tx) => {
    await tx`SELECT set_config('caelo.plugin_id', ${formatOneId}, true)`;
    await tx.unsafe(
      `UPDATE plugin_site_search.search_events SET created_at = now() - interval '3 days' WHERE text = 'Rabattcode'`,
    );
  });
  // The admin rows, written as the plugin wrote them (its own storage, main line).
  const id = await pluginId();
  await as(ADMIN_URL as string, "plugin", async (tx) => {
    await tx`SELECT set_config('caelo.plugin_id', ${id}, true)`;
    await tx.unsafe(`
      INSERT INTO plugin_site_search.popular_queries (text, lang, key, status, searches, days, reason, decided_by)
        VALUES ('Preise', 'de', 'de|preise', 'approved', 7, 3, 'approved by a person', 'owner'),
               ('Spam', 'de', 'de|spam', 'rejected', 9, 4, 'not about the site', 'ai');
      INSERT INTO plugin_site_search.insights (kind, key, query, alternative, lang, count, status)
        VALUES ('zero_results', 'z:de|rabattcode', 'Rabattcode', '', 'de', 4, 'open');
      INSERT INTO plugin_site_search.module_counting (module_id, name, zone, placement, weighting, reason, run_id)
        VALUES ('11111111-1111-4111-8111-111111111111', 'Footer', 'layout', 40, 'never', 'chrome', 'r1');
      INSERT INTO plugin_site_search.index_report (notes, run_id) VALUES ('["The synonyms list is empty."]', 'r1');
      INSERT INTO plugin_site_search.public_settings (counting) VALUES (true);`);
  });

  // The release that moves to format 2. It asks for one new capability
  // (list_sources, its page data), so it waits for the Owner's approval
  // like any release that does; approved, it loads and the legacy step runs.
  await load(siteSearch);
  const waiting = await as(
    ADMIN_URL as string,
    "system",
    async (tx) =>
      (await tx`SELECT status FROM plugins WHERE slug = ${SLUG}`) as { status: string }[],
  );
  expect(waiting[0]?.status).toBe("active");
  const approved = await execute(
    registry,
    adapter,
    { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: "t1893-ss-legacy" },
    "plugins.approve_capabilities",
    { slug: SLUG },
  );
  if (!approved.ok) throw new Error(JSON.stringify(approved.error));
  expect((approved.value as { approved: string[] }).approved).toContain("list_sources");
  await load(siteSearch);
});

afterAll(async () => {
  await wipe();
  await adapter.close();
  await stagingAdapter.close();
});

describe("the site search's data after the move to manifest format 2 (#1893)", () => {
  it("collects the old inbox's searches, the staging site's as test data", async () => {
    const page = await plugin<{
      searches: { text: string; environment: string; results: number; lang: string; day: string }[];
    }>("list_searches", {});
    const rows = page.searches
      .map((r) => ({
        text: r.text,
        environment: r.environment,
        results: r.results,
        lang: r.lang,
        day: r.day,
      }))
      .sort((a, b) => a.text.localeCompare(b.text));
    expect(rows).toEqual([
      { text: "Preise", environment: "live", results: 3, lang: "de", day: "2026-11-30" },
      { text: "Rabattcode", environment: "live", results: 0, lang: "de", day: "2026-11-30" },
      { text: "Testsuche", environment: "staging", results: 1, lang: "de", day: "2026-11-30" },
    ]);
    // The search counted three days ago is still three days old.
    const id = await pluginId();
    const [rabattcode] = (await as(ADMIN_URL as string, "system", async (tx) => {
      await tx`SELECT set_config('caelo.plugin_id', ${id}, true)`;
      return tx`SELECT created_at FROM plugin_site_search.search_events WHERE text = 'Rabattcode'`;
    })) as { created_at: Date }[];
    const age = Date.now() - (rabattcode?.created_at.getTime() ?? Date.now());
    expect(age).toBeGreaterThan(71 * 60 * 60 * 1000);
    // Nothing waits outside any more.
    for (const url of [PUBLIC_URL, STAGING_URL]) {
      const [left] = (await as(url as string, "system", (tx) =>
        tx.unsafe("SELECT count(*)::int AS n FROM plugin_site_search.search_events"),
      )) as { n: number }[];
      expect(left?.n).toBe(0);
    }
  });

  it("keeps the moderated popular queries, the open insights and the counting report", async () => {
    const popular = await plugin<{ queries: { text: string; status: string; searches: number }[] }>(
      "list_popular",
      {},
    );
    expect(
      popular.queries
        .map((q) => [q.text, q.status, q.searches])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["Preise", "approved", 7],
      ["Spam", "rejected", 9],
    ]);
    const insights = await plugin<{ insights: { query: string; count: number }[] }>(
      "list_insights",
      {},
    );
    expect(insights.insights.map((i) => [i.query, i.count])).toEqual([["Rabattcode", 4]]);
    const report = await plugin<{ modules: { name: string; weighting: string }[] }>(
      "index_report",
      {},
    );
    expect(report.modules.map((m) => [m.name, m.weighting])).toEqual([["Footer", "never"]]);
  });

  it("a moved popular query is decided like a new one, on the main line at once", async () => {
    const before = await plugin<{ queries: { id: string; text: string }[] }>("list_popular", {
      status: "rejected",
    });
    const spam = before.queries.find((q) => q.text === "Spam");
    await plugin("decide_popular", { id: spam?.id, decision: "approved" });
    const after = await plugin<{ queries: { text: string }[] }>("list_popular", {
      status: "approved",
    });
    expect(after.queries.map((q) => q.text).sort()).toEqual(["Preise", "Spam"]);
  });
});
