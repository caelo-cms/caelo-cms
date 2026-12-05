// SPDX-License-Identifier: MPL-2.0

/**
 * #1146 — a plugin version that stops declaring a column gets it dropped
 * on provisioning, in both databases, with an audit row; the row id and
 * the host-owned `caelo_` columns stay.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { adminGrantTarget, publicGrantTargets } from "@caelo-cms/plugin-sandbox";
import {
  adminTablesFromSpec,
  outsideTablesFromSpec,
} from "@caelo-cms/plugin-sandbox/tables-schema";
import type { PluginTableDecl } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter } from "@caelo-cms/query-api";
import { DEFAULT_INSTALL_NAMES } from "@caelo-cms/shared";
import { SQL } from "bun";

const LIVE_TARGET = publicGrantTargets(DEFAULT_INSTALL_NAMES.roles).live;
const ADMIN_TARGET = adminGrantTarget(DEFAULT_INSTALL_NAMES.roles);

const ADMIN_URL = process.env.ADMIN_DATABASE_URL;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!ADMIN_URL || !PUBLIC_URL) throw new Error("DB URLs required");

const SLUG = "t1146-drop";
const SCHEMA = "plugin_t1146_drop";
const PLUGIN_ID = "7c2e6b4f-5d3e-4f90-8b2c-3d4e5f6a7b81";
let adapter: DatabaseAdapter;

async function asSystem<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(url);
  try {
    return await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    });
  } finally {
    await sql.end();
  }
}

async function dropSchemas(): Promise<void> {
  for (const url of [ADMIN_URL, PUBLIC_URL] as const) {
    await asSystem(url, async (tx) => {
      await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await tx.unsafe(`DELETE FROM plugin_schema_provisions WHERE schema_name = '${SCHEMA}'`);
    });
  }
  await asSystem(ADMIN_URL as string, (tx) =>
    tx.unsafe(`DELETE FROM audit_events WHERE entity_id = '${PLUGIN_ID}'`),
  );
}

async function columns(url: string, table: string): Promise<string[]> {
  const rows = (await asSystem(url, (tx) =>
    tx.unsafe(`SELECT column_name FROM information_schema.columns
      WHERE table_schema = '${SCHEMA}' AND table_name = '${table}' ORDER BY column_name`),
  )) as { column_name: string }[];
  return rows.map((r) => r.column_name);
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  await dropSchemas();
});

afterAll(async () => {
  await dropSchemas();
  await adapter.close();
});

/** A collect table: its outside twin holds the columns visitors insert. */
const log = (insert: string[]): PluginTableDecl => ({
  description: "Consent decisions.",
  columns: { consent_id: "uuid", visitor_id: "string" },
  direction: { collect: { within: "1h" } },
  visitors: { insert },
  retention: { live: "30d" },
  dailyCap: 100,
});

/** An admin-only table with these columns. */
const notes = (columns: PluginTableDecl["columns"]): PluginTableDecl => ({
  description: "Notes.",
  columns,
  direction: { adminOnly: { draft: true } },
});

describe("#1146 — columns a new plugin version no longer declares", () => {
  it("outside twin: drops a column visitors no longer insert and audits the drop", async () => {
    const v1 = outsideTablesFromSpec({
      target: LIVE_TARGET,
      pluginId: PLUGIN_ID,
      slug: SLUG,
      tables: { log: log(["consent_id", "visitor_id"]) },
    });
    await adapter.provisionPluginPublicSchema({ pluginId: PLUGIN_ID, sql: v1.sql });
    expect(await columns(PUBLIC_URL, "log")).toContain("visitor_id");

    const v2 = outsideTablesFromSpec({
      target: LIVE_TARGET,
      pluginId: PLUGIN_ID,
      slug: SLUG,
      tables: { log: log(["consent_id"]) },
    });
    await adapter.provisionPluginPublicSchema({ pluginId: PLUGIN_ID, sql: v2.sql });
    const kept = await columns(PUBLIC_URL, "log");
    expect(kept).not.toContain("visitor_id");
    expect(kept).toEqual(expect.arrayContaining(["consent_id", "created_at", "id"]));

    const audit = (await asSystem(ADMIN_URL, (tx) =>
      tx.unsafe(`SELECT result_summary FROM audit_events
        WHERE entity_id = '${PLUGIN_ID}' AND operation = 'plugins.schema_drop_columns'`),
    )) as { result_summary: string }[];
    expect(audit.map((a) => a.result_summary)).toEqual([
      `cms_public.${SCHEMA}: dropped log.visitor_id`,
    ]);
  });

  it("admin twin: drops the column, keeps id and the host caelo_ columns", async () => {
    const v1 = adminTablesFromSpec({
      target: ADMIN_TARGET,
      pluginId: PLUGIN_ID,
      slug: SLUG,
      tables: { notes: notes({ body: "text", ip_hash: "string" }) },
      sources: [],
    });
    await adapter.provisionPluginAdminSchema({ pluginId: PLUGIN_ID, sql: v1.sql });
    const v2 = adminTablesFromSpec({
      target: ADMIN_TARGET,
      pluginId: PLUGIN_ID,
      slug: SLUG,
      tables: { notes: notes({ body: "text" }) },
      sources: [],
    });
    await adapter.provisionPluginAdminSchema({ pluginId: PLUGIN_ID, sql: v2.sql });
    const cols = await columns(ADMIN_URL, "notes");
    expect(cols).not.toContain("ip_hash");
    expect(cols).toEqual(
      expect.arrayContaining([
        "id",
        "body",
        "caelo_chat_branch_id",
        "caelo_deleted_at",
        "caelo_version",
      ]),
    );

    // An unchanged spec drops nothing and records nothing more.
    await adapter.provisionPluginAdminSchema({ pluginId: PLUGIN_ID, sql: v2.sql });
    const audit = (await asSystem(ADMIN_URL, (tx) =>
      tx.unsafe(`SELECT result_summary FROM audit_events
        WHERE entity_id = '${PLUGIN_ID}' AND operation = 'plugins.schema_drop_columns'
        ORDER BY created_at`),
    )) as { result_summary: string }[];
    expect(audit.map((a) => a.result_summary)).toEqual([
      `cms_public.${SCHEMA}: dropped log.visitor_id`,
      `cms_admin.${SCHEMA}: dropped notes.ip_hash`,
    ]);
  });
});
