// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the activation and uninstall previews an Owner approves
 * name a format-2 plugin's tables: every table in cms_admin, and the
 * outside twins of its collect, both and publish-now tables in the public
 * databases. The uninstall preview counts the admin rows that go, as the
 * plugin (its tables' row policy).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { bootstrap, resetPluginHost, runPluginOperation } from "@caelo-cms/plugin-host";
import { definePlugin, type PluginContextTier1 } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, execute, OperationRegistry } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { SQL } from "bun";
import { stagingPublicAdapter } from "../public-projection.js";
import { registerAdminOps } from "../register.js";
import { ensureRoleUser } from "./fixtures/role-user.js";

const ADMIN_URL = process.env.ADMIN_DATABASE_URL as string;
const PUBLIC_URL = process.env.PUBLIC_ADMIN_DATABASE_URL as string;
const STAGING_URL = process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string;
if (!ADMIN_URL || !PUBLIC_URL || !STAGING_URL) throw new Error("DB URLs required");

const SLUG = "t1893-previews";
const SCHEMA = "plugin_t1893_previews";
const SYS: ExecutionContext = {
  actorId: "00000000-0000-0000-0000-00000000ffff",
  actorKind: "system",
  requestId: "t1893-previews",
};
const HUMAN: ExecutionContext = {
  ...SYS,
  actorId: "00000000-0000-0000-0000-0000018930e1",
  actorKind: "human",
};
const AI: ExecutionContext = { ...SYS, actorKind: "ai" };

const plugin = definePlugin<PluginContextTier1>({
  slug: SLUG,
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  schema: {},
  tables: {
    entries: {
      description: "What visitors sent.",
      columns: { title: "string" },
      direction: { collect: { within: "1h" } },
      visitors: { insert: ["title"] },
      retention: { live: "30d" },
      dailyCap: 100,
    },
    settings: {
      description: "Released settings.",
      columns: { open: "bool" },
      direction: { publish: { when: "release", columns: ["open"] } },
    },
    notes: {
      description: "The Owner's notes.",
      columns: { body: "text" },
      direction: { adminOnly: { draft: false } },
    },
  },
  operations: {
    add_note: async (ctx, args) => {
      await ctx.adminQuery?.insert("notes", { body: (args as { body: string }).body });
      return {};
    },
  },
});

let adapter: DatabaseAdapter;
let staging: DatabaseAdapter;
const registry = new OperationRegistry();

async function onDb(url: string, fn: (tx: SQL) => Promise<unknown>): Promise<void> {
  const conn = new SQL(url);
  try {
    await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await fn(tx as unknown as SQL);
    });
  } finally {
    await conn.end();
  }
}

async function cleanup(): Promise<void> {
  resetPluginHost();
  for (const url of [ADMIN_URL, PUBLIC_URL, STAGING_URL])
    await onDb(url, (tx) => tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`));
  await onDb(ADMIN_URL, async (tx) => {
    const of = tx`SELECT id FROM plugins WHERE slug = ${SLUG}`;
    await tx`DELETE FROM plugin_pending_actions WHERE plugin_id IN (${of})`;
    await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    await tx`DELETE FROM plugin_collect_state WHERE plugin_id IN (${of})`;
    await tx`DELETE FROM audit_events WHERE actor_id IN (SELECT id FROM actors WHERE plugin_id IN (${of}))`;
    await tx`DELETE FROM actors WHERE plugin_id IN (${of})`;
    await tx`DELETE FROM plugins WHERE slug = ${SLUG}`;
  });
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({ adminDatabaseUrl: ADMIN_URL, publicDatabaseUrl: PUBLIC_URL });
  staging = stagingPublicAdapter(STAGING_URL);
  registerAdminOps(registry);
  await cleanup();
  await ensureRoleUser(ADMIN_URL, HUMAN.actorId, "owner");
  const report = await bootstrap({
    infra: { adapter, stagingAdapter: staging, registry },
    pluginsRoot: "/dev/null/unused",
    systemActorId: SYS.actorId,
    testPlugins: [{ definition: plugin }],
  });
  if (report.failed.length > 0) throw new Error(JSON.stringify(report.failed));
  for (const body of ["first", "second"]) {
    const r = await runPluginOperation({
      pluginSlug: SLUG,
      operationName: "add_note",
      args: { body },
      invocation: { origin: "owner-panel", actorId: HUMAN.actorId },
    });
    if (!r.ok) throw new Error(JSON.stringify(r.error));
  }
}, 120_000);

afterAll(async () => {
  await cleanup();
  await staging.close();
  await adapter.close();
});

async function proposed(ctx: ExecutionContext, op: string): Promise<Record<string, unknown>> {
  const r = await execute(registry, adapter, ctx, op, { slug: SLUG, reason: "the previews" });
  if (!r.ok) throw new Error(`${op}: ${JSON.stringify(r.error)}`);
  return (r.value as { preview: Record<string, unknown> }).preview;
}

describe("the previews name a format-2 plugin's tables (#1893)", () => {
  it("activation: every table in cms_admin, the outside twin in the public databases", async () => {
    const off = await execute(registry, adapter, HUMAN, "plugins.disable", { slug: SLUG });
    if (!off.ok) throw new Error(JSON.stringify(off.error));
    const preview = await proposed(AI, "plugins.propose_activation");
    expect([...(preview.schemasProvisioned as string[])].sort()).toEqual([
      "cms_admin.entries",
      "cms_admin.notes",
      "cms_admin.settings",
      "cms_public.entries",
    ]);
  });

  it("uninstall: counts the admin rows that go, names the outside twins", async () => {
    const preview = await proposed(SYS, "plugins.propose_uninstall");
    expect(preview.adminSchemaTables).toEqual({ entries: 0, settings: 0, notes: 2 });
    expect(preview.publicSchemaTables).toEqual(["entries"]);
  });
});
