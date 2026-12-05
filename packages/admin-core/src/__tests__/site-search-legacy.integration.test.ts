// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — an install's site search data survives the move to manifest
 * format 2. Format-1 plugins no longer load, so the state version 1.1.0
 * left behind is built by SQL (`fixtures/format-one-table.ts`, its tables
 * exactly as 1.1.0 declared them): counted searches in the old public
 * inbox of the live and the staging site, and the moderation and report
 * rows in its admin tables, which had no `created_at`. The release that
 * moves to format 2 asks for one new capability and loads once the Owner
 * approves it; the loader's legacy step
 * (`plugin-host/src/tables/legacy.ts`) moves the data:
 *
 * - the old inbox `search_events` has its rows copied into the admin with
 *   their time, the staging site's marked as test data
 *   (`plugin-host/src/tables/legacy-history.ts`), then is altered in place;
 * - the admin tables keep their names and rows (now without a draft).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  bootstrap,
  resetPluginHost,
  resetPluginHostSync,
  runPluginOperation,
  syncPluginHost,
} from "@caelo-cms/plugin-host";
import siteSearch from "@caelo-cms/plugin-site-search";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { rewindAdminTableToFormatOne, rewindToFormatOne } from "./fixtures/format-one-table.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "site-search";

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

  await load(siteSearch);
  const id = await pluginId();
  const HOUR = 60 * 60 * 1000;
  const search = (text: string, results: number, ageHours = 0) => ({
    id: crypto.randomUUID(),
    kind: "search",
    text,
    lang: "de",
    day: "2026-11-30",
    results,
    target: "",
    previous: "",
    created_at: new Date(Date.now() - ageHours * HOUR).toISOString(),
  });
  // What version 1.1.0 left behind; a search counted three days ago keeps its time.
  await rewindToFormatOne({
    slug: SLUG,
    pluginId: id,
    table: "search_events",
    columns: `kind text CHECK (kind IN ('search', 'click')), text text, lang text, day text,
      results integer, target text, previous text, created_at timestamptz NOT NULL DEFAULT now()`,
    rows: {
      live: [search("Preise", 3), search("Rabattcode", 0, 72)],
      staging: [search("Testsuche", 1)],
    },
  });
  // The admin rows, as the plugin wrote them (its own storage, main line).
  const admin = (table: string, rows: Record<string, unknown>[]) =>
    rewindAdminTableToFormatOne({
      slug: SLUG,
      pluginId: id,
      table,
      drop: ["created_at", "caelo_import_id"],
      rows: rows.map((r) => ({ id: crypto.randomUUID(), ...r })),
    });
  await admin("popular_queries", [
    {
      text: "Preise",
      lang: "de",
      key: "de|preise",
      status: "approved",
      searches: 7,
      days: 3,
      reason: "approved by a person",
      decided_by: "owner",
    },
    {
      text: "Spam",
      lang: "de",
      key: "de|spam",
      status: "rejected",
      searches: 9,
      days: 4,
      reason: "not about the site",
      decided_by: "ai",
    },
  ]);
  await admin("insights", [
    {
      kind: "zero_results",
      key: "z:de|rabattcode",
      query: "Rabattcode",
      alternative: "",
      lang: "de",
      count: 4,
      status: "open",
    },
  ]);
  await admin("module_counting", [
    {
      module_id: "11111111-1111-4111-8111-111111111111",
      name: "Footer",
      zone: "layout",
      placement: 40,
      weighting: "never",
      reason: "chrome",
      run_id: "r1",
    },
  ]);
  await admin("index_report", [{ notes: '["The synonyms list is empty."]', run_id: "r1" }]);
  // Version 1.1.0 did not read page data.
  await as(ADMIN_URL as string, "system", (tx) =>
    tx.unsafe(`UPDATE plugins SET approved_capabilities = array_remove(approved_capabilities, 'list_sources')
      WHERE slug = '${SLUG}'`),
  );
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
