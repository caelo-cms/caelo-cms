// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — an install that ran consent-manager in manifest format 1
 * loads the format-2 plugin. Format 1 kept the consent records in the
 * live public database (`consent_log`, an inbox, `granted` as a jsonb
 * array) and the settings, categories, verdicts and tags in the admin's
 * private storage, of which the settings' policy version and the category
 * keys were published to the gateway with each release.
 *
 * Format-1 plugins no longer load, so the fixture builds that state by
 * SQL (`fixtures/format-one-table.ts`): the plugin loads once, the
 * release publishes its settings, then the old inbox replaces the
 * outside twin in both public databases with format 1's rows and the
 * admin tables lose what format 2 added and get back the column format 1
 * had. The next load is the update.
 *
 * What holds: the records arrive in the admin's `consent_log`, marked
 * live, with their consent id, categories, policy version and the time
 * the decision was made (GDPR Art. 7(1): the controller must be able to
 * show WHEN consent was given; the legacy step copies them before the
 * collect could date them to the update); the admin tables keep their
 * rows (the policy version, the retention the Owner set, the tags); the
 * column nothing reads any more goes; `granted`, jsonb in format 1,
 * becomes the declared list, so the gateway's next decision is stored;
 * the gateway keeps answering from the released settings until the next
 * Publish live.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import { bootstrap, resetPluginHost, runPluginOperation } from "@caelo-cms/plugin-host";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { releaseProjectionForTests, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { rewindAdminTableToFormatOne, rewindToFormatOne } from "./fixtures/format-one-table.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL;
const GATEWAY_URL = process.env.PUBLIC_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL || !GATEWAY_URL) throw new Error("DB URLs required");

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";
const SCHEMA = "plugin_consent_manager";
const OLD_DECISION = "11111111-2222-4333-8444-555555555555";
const RECENT_DECISION = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const NEW_DECISION = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
let registry: OperationRegistry;
let pluginId = "";

async function onDb<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(url);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      if (pluginId) await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}

async function wipe(): Promise<void> {
  resetPluginHost();
  pluginId = "";
  await onDb(ADMIN_URL as string, async (tx) => {
    const owned = `SELECT id FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'consent-manager')`;
    await tx.unsafe(`DELETE FROM audit_events WHERE actor_id IN (${owned})`);
    await tx.unsafe(`DELETE FROM site_snapshots WHERE actor_id IN (${owned})`);
    await tx.unsafe(
      "DELETE FROM actors WHERE plugin_id IN (SELECT id FROM plugins WHERE slug = 'consent-manager')",
    );
    await tx.unsafe("DELETE FROM plugins WHERE slug = 'consent-manager'");
    await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  });
  for (const url of [PUBLIC_URL, STAGING_URL] as string[])
    await onDb(url, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
}

async function load(definition: unknown): Promise<void> {
  resetPluginHost();
  const report = await bootstrap({
    infra: { adapter, registry, stagingAdapter: staging },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYSTEM_ACTOR_ID,
    testPlugins: [{ definition: definition as typeof consentPlugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
}

/** The Owner's consent panel: its reads collect what is waiting outside first. */
async function panel(operationName: string, args: unknown = {}) {
  const r = await runPluginOperation({
    invocation: { origin: "owner-panel", actorId: SYSTEM_ACTOR_ID },
    pluginSlug: "consent-manager",
    operationName,
    args,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * The Owner's settings and categories, written before the release that
 * publishes them, in place of the defaults the first load wrote.
 */
async function seedSettings(): Promise<void> {
  await onDb(ADMIN_URL as string, async (tx) => {
    await tx.unsafe(`DELETE FROM ${SCHEMA}.categories; DELETE FROM ${SCHEMA}.settings;`);
    await tx.unsafe(`INSERT INTO ${SCHEMA}.categories (key, display_name, description, required, position)
      VALUES ('necessary', 'Necessary', 'Needed for the site to work.', true, 0),
             ('functional', 'Functional', 'Remembers choices.', false, 1),
             ('analytics', 'Statistik', 'Counts visits.', false, 2),
             ('marketing', 'Marketing', 'Ads and embeds.', false, 3)`);
    await tx.unsafe(`INSERT INTO ${SCHEMA}.settings
        (policy_version, retention_days, placeholder_module_slug, declaration_updated_at)
      VALUES (3, 400, 'consent-placeholder', now() - interval '30 days')`);
  });
}

/**
 * What format 1 left behind: two records in the old live inbox (`granted`
 * as jsonb), the settings column nothing reads since #1843, a tag.
 */
async function rewindToFormatOneState(): Promise<void> {
  await rewindToFormatOne({
    slug: "consent-manager",
    pluginId,
    table: "consent_log",
    columns: `consent_id uuid, granted jsonb, policy_version integer,
      created_at timestamptz NOT NULL DEFAULT now()`,
    rows: {
      live: [
        {
          id: crypto.randomUUID(),
          consent_id: OLD_DECISION,
          granted: ["necessary", "analytics"],
          policy_version: 3,
          created_at: new Date(Date.now() - 200 * DAY).toISOString(),
        },
        {
          id: crypto.randomUUID(),
          consent_id: RECENT_DECISION,
          granted: ["necessary"],
          policy_version: 3,
          created_at: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        },
      ],
      staging: [],
    },
  });
  for (const table of ["categories", "module_guards", "value_hosts"])
    await rewindAdminTableToFormatOne({
      slug: "consent-manager",
      pluginId,
      table,
      drop: ["caelo_import_id"],
      rows: [],
    });
  await rewindAdminTableToFormatOne({
    slug: "consent-manager",
    pluginId,
    table: "settings",
    drop: ["caelo_import_id"],
    add: ["value_hosts_filled_at timestamptz"],
    rows: [],
  });
  await onDb(ADMIN_URL as string, (tx) =>
    tx.unsafe(`UPDATE ${SCHEMA}.settings SET value_hosts_filled_at = now() - interval '60 days'`),
  );
  await rewindAdminTableToFormatOne({
    slug: "consent-manager",
    pluginId,
    table: "tags",
    drop: ["caelo_import_id"],
    rows: [
      {
        id: crypto.randomUUID(),
        name: "Legacy stats",
        vendor: "custom",
        category_key: "analytics",
        script_src: "https://stats.example.com/s.js",
        inline_snippet: "",
        position: "head",
        justification: "",
        enabled: true,
        config: {},
        cookies: [],
        vendor_info: {},
        scope: {},
        updated_at: new Date().toISOString(),
      },
    ],
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  staging = stagingPublicAdapter(STAGING_URL as string);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  await load(consentPlugin);
  pluginId = (
    (await onDb(ADMIN_URL as string, (tx) =>
      tx.unsafe(`SELECT id::text AS id FROM plugins WHERE slug = 'consent-manager'`),
    )) as { id: string }[]
  )[0]?.id as string;
  await seedSettings();
  // The last Publish live before the update released the settings.
  await releaseProjectionForTests(adapter, staging);
  await rewindToFormatOneState();
  // The update.
  await load(consentPlugin);
});

afterAll(async () => {
  await wipe();
  await adapter.close();
  await staging.close();
});

describe("consent-manager's legacy step (#1893)", () => {
  it("collects the format-1 records into the admin, marked live, with their decisions", async () => {
    const page = (await panel("list_log", { limit: 50 })) as {
      rows: Array<{
        consentId: string;
        granted: string[];
        policyVersion: number;
        environment: string;
        recordedAt: string;
      }>;
    };
    const byId = new Map(page.rows.map((r) => [r.consentId, r]));
    expect(byId.get(OLD_DECISION)).toMatchObject({
      granted: ["necessary", "analytics"],
      policyVersion: 3,
      environment: "live",
    });
    expect(byId.get(RECENT_DECISION)).toMatchObject({
      granted: ["necessary"],
      policyVersion: 3,
      environment: "live",
    });
    // The record made 200 days ago keeps its time.
    const oldAge = Date.now() - Date.parse(byId.get(OLD_DECISION)?.recordedAt ?? "");
    expect(oldAge).toBeGreaterThan(199 * DAY);
    expect(oldAge).toBeLessThan(201 * DAY);
    // Copied rows leave the public database.
    const left = (await onDb(PUBLIC_URL as string, (tx) =>
      tx.unsafe(`SELECT count(*)::int AS n FROM ${SCHEMA}.consent_log`),
    )) as { n: number }[];
    expect(left[0]?.n).toBe(0);
  });

  it("keeps the Owner's settings, the categories' wording and the tags", async () => {
    const status = (await panel("consent_status")) as {
      policyVersion: number;
      categories: Array<{ key: string; displayName?: string; label?: string }>;
    };
    expect(status.policyVersion).toBe(3);
    expect(status.categories.map((c) => c.key)).toEqual([
      "necessary",
      "functional",
      "analytics",
      "marketing",
    ]);
    const settings = (await panel("get_settings")) as { retentionDays: number };
    expect(settings.retentionDays).toBe(400);
    const tags = JSON.stringify(await panel("list_tags"));
    expect(tags).toContain("Legacy stats");
    // The gateway keeps checking decisions against what format 1 published
    // (same tables, same columns) until the next Publish live.
    const released = (await onDb(PUBLIC_URL as string, (tx) =>
      tx.unsafe(`SELECT row->>'policy_version' AS v FROM published_plugin_rows
        WHERE plugin_id = '${pluginId}' AND table_name = 'settings'`),
    )) as { v: string }[];
    expect(released.map((r) => r.v)).toEqual(["3"]);
  });

  it("drops the settings column nothing reads since #1843", async () => {
    const cols = (await onDb(ADMIN_URL as string, (tx) =>
      tx.unsafe(`SELECT column_name FROM information_schema.columns
        WHERE table_schema = '${SCHEMA}' AND table_name = 'settings'`),
    )) as { column_name: string }[];
    expect(cols.map((c) => c.column_name)).not.toContain("value_hosts_filled_at");
  });

  // The outside DDL never changes a column's type: the legacy step converts
  // format 1's jsonb `granted`, or every decision after the update would
  // fail with Postgres 42804 "column "granted" is of type jsonb but
  // expression is of type text[]".
  it("stores a new decision on the upgraded live site (granted as the declared list)", async () => {
    // Format 1's `granted` was jsonb; the declared list stores text[]. The
    // gateway binds the list as `ARRAY(...)::text[]` (storage-columns.ts),
    // exactly like this insert as its role.
    const sql = new SQL(GATEWAY_URL as string);
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`;
        await tx`INSERT INTO plugin_consent_manager.consent_log (consent_id, granted, policy_version)
                 VALUES (${NEW_DECISION}::uuid, ARRAY['necessary']::text[], 3)`;
      });
    } finally {
      await sql.end();
    }
    const page = (await panel("list_log", { limit: 50 })) as {
      rows: Array<{ consentId: string; granted: string[]; environment: string }>;
    };
    expect(page.rows.find((r) => r.consentId === NEW_DECISION)).toMatchObject({
      granted: ["necessary"],
      environment: "live",
    });
  });
});
