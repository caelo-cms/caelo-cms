// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — an install that ran consent-manager in manifest format 1
 * loads the format-2 plugin. Format 1 kept the consent records in the
 * live public database (`consent_log`, an inbox, `granted` as a jsonb
 * array) and the settings, categories, verdicts and tags in the admin's
 * private storage, of which the settings' policy version and the category
 * keys were published to the gateway (`visitorProjection`).
 *
 * The fixture builds that state the way format 1 did: a format-1
 * definition under the same slug is loaded first (the host emits its
 * schemas), rows go in as the old code wrote them, and the release
 * publishes the projection. Then the real plugin loads.
 *
 * What holds: the records arrive in the admin's `consent_log`, marked
 * live, with their consent id, categories and policy version; the admin
 * tables keep their rows (the policy version, the retention the Owner set,
 * the tags); the column nothing reads any more goes; the gateway keeps
 * answering from the released settings until the next Publish live.
 *
 * What the host's legacy step loses today (known host issue, reported):
 * an old record's `created_at` is clamped into [now − 1h − 1 day, now]
 * when it is collected, so a decision made months ago reads as made
 * yesterday. For consent evidence (GDPR Art. 7(1): the controller must be
 * able to show WHEN consent was given) that date is the point of the
 * record, so every pre-upgrade record loses its evidential value and the
 * retention worker would keep it a year too long.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import consentPlugin from "@caelo-cms/plugin-consent-manager";
import { bootstrap, resetPluginHost, runPluginOperation } from "@caelo-cms/plugin-host";
import { releaseManifestDigest } from "@caelo-cms/plugin-sandbox";
import {
  definePlugin,
  manifestFromDefinition,
  type PluginContextTier1,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { releaseProjectionForTests, stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";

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

/** consent-manager 0.3.0's storage declarations, as it shipped in manifest format 1. */
const formatOne = definePlugin<PluginContextTier1>({
  slug: "consent-manager",
  version: "0.3.0",
  tier: 1,
  // The grants 0.3.0 held: the update asks the Owner for nothing new.
  requestedCapabilities: [
    "cms_admin_schema",
    "chat_runner_tools",
    "cms_admin",
    "change_journal",
    "page_output",
    "background_workers",
    "list_sources",
    "consent_provider",
    "client_assets",
  ],
  schema: {
    consent_log: {
      consent_id: "uuid",
      granted: "jsonb",
      policy_version: "int",
      created_at: "timestamp",
    },
  },
  adminSchema: {
    categories: {
      key: "string",
      display_name: "string",
      description: "text",
      required: "bool",
      position: "int",
      created_at: "timestamp",
    },
    settings: {
      policy_version: "int",
      retention_days: "int",
      placeholder_module_slug: "string",
      declaration_updated_at: "timestamp",
      value_hosts_filled_at: "timestamp_nullable",
      created_at: "timestamp",
    },
    module_guards: {
      module_id: "ref:modules:cascade",
      category_key: "string",
      detected_hosts: "jsonb",
      status: "enum:pending,gated,allowed",
      decided_by: "string",
      created_at: "timestamp",
    },
    value_hosts: {
      module_id: "uuid",
      instance_id: "uuid",
      key: "string",
      host: "string",
      created_at: "timestamp",
    },
    tags: {
      name: "string",
      vendor: "string",
      category_key: "string",
      script_src: "text",
      inline_snippet: "text",
      position: "enum:head,body_end",
      justification: "text",
      enabled: "bool",
      config: "jsonb",
      cookies: "jsonb",
      vendor_info: "jsonb",
      scope: "jsonb",
      updated_at: "timestamp",
      created_at: "timestamp",
    },
  },
  indexes: {
    schema: { consent_log: [["created_at"]] },
    adminSchema: {
      settings: [["created_at"]],
      categories: [["position"], ["created_at"]],
      module_guards: [["status", "category_key"], ["created_at"]],
      value_hosts: [["instance_id"], ["module_id"]],
      tags: [["name"], ["category_key", "enabled"]],
    },
  },
  tableKinds: { consent_log: "inbox" },
  visitorProjection: { settings: ["policy_version"], categories: ["key", "position"] },
  operations: {},
});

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

/** What format 1 left behind: two records outside, the Owner's settings and a tag inside. */
async function seedFormatOne(): Promise<void> {
  await onDb(PUBLIC_URL as string, async (tx) => {
    await tx.unsafe(`INSERT INTO ${SCHEMA}.consent_log (consent_id, granted, policy_version, created_at)
      VALUES ('${OLD_DECISION}', '["necessary","analytics"]'::jsonb, 3, now() - interval '200 days'),
             ('${RECENT_DECISION}', '["necessary"]'::jsonb, 3, now() - interval '2 hours')`);
  });
  await onDb(ADMIN_URL as string, async (tx) => {
    await tx.unsafe(`INSERT INTO ${SCHEMA}.categories (key, display_name, description, required, position)
      VALUES ('necessary', 'Necessary', 'Needed for the site to work.', true, 0),
             ('functional', 'Functional', 'Remembers choices.', false, 1),
             ('analytics', 'Statistik', 'Counts visits.', false, 2),
             ('marketing', 'Marketing', 'Ads and embeds.', false, 3)`);
    await tx.unsafe(`INSERT INTO ${SCHEMA}.settings
        (policy_version, retention_days, placeholder_module_slug, declaration_updated_at, value_hosts_filled_at)
      VALUES (3, 400, 'consent-placeholder', now() - interval '30 days', now() - interval '60 days')`);
    await tx.unsafe(`INSERT INTO ${SCHEMA}.tags
        (name, vendor, category_key, script_src, inline_snippet, position, justification, enabled,
         config, cookies, vendor_info, scope, updated_at)
      VALUES ('Legacy stats', 'custom', 'analytics', 'https://stats.example.com/s.js', '', 'head', '', true,
              '{}'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, now())`);
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  staging = stagingPublicAdapter(STAGING_URL as string);
  registry = new OperationRegistry();
  registerAdminOps(registry);
  await wipe();
  await load(formatOne);
  pluginId = (
    (await onDb(ADMIN_URL as string, (tx) =>
      tx.unsafe(`SELECT id::text AS id FROM plugins WHERE slug = 'consent-manager'`),
    )) as { id: string }[]
  )[0]?.id as string;
  await seedFormatOne();
  // The format-1 projection, as the last Publish live before the update left it.
  await releaseProjectionForTests(adapter, staging);
  // 0.4.0 changes what it declares: the Owner approves the release (#1894).
  const digest = releaseManifestDigest(manifestFromDefinition(consentPlugin));
  await onDb(
    ADMIN_URL as string,
    (tx) =>
      tx`UPDATE plugins SET approved_manifest_digest = ${digest} WHERE slug = 'consent-manager'`,
  );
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
    // Known host issue (reported, see the header): the record made 200 days
    // ago is dated at most a day and an hour back. When the host keeps the
    // original time, assert it here instead.
    const oldAt = Date.parse(byId.get(OLD_DECISION)?.recordedAt ?? "");
    expect(Date.now() - oldAt).toBeLessThan(26 * 60 * 60 * 1000);
    // Collected rows leave the public database.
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

  // Needs a host fix (reported): the outside DDL adds missing columns but
  // never changes a column's type, so format 1's jsonb `granted` stays
  // jsonb and every decision after the update fails with Postgres 42804
  // "column "granted" is of type jsonb but expression is of type text[]".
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
