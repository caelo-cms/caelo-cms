// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a team insert into a format-2 table sends the mails
 * declared on it, through the admin's sender, once the rows are stored:
 * the loader provisions the plugin, the storage handle inserts (one row
 * and several), and the sender gets each mail with its row. A chat's
 * insert and a plugin without mails on the table send nothing. The rules
 * of who may trigger a mail are unit-tested in team-insert.test.ts.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  definePlugin,
  type PluginContextTier1,
  type PluginInvocation,
  type PluginTables,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { makePluginContext } from "../capabilities.js";
import type { LoadedPlugin, PluginHostInfra } from "../dispatch.js";
import type { HostAdminQuery } from "../host-admin-query.js";
import { bootstrap, loadedPlugins, resetPluginHost } from "../index.js";

const actorId = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1893-insert-mail";
const SCHEMA = "plugin_t1893_insert_mail";

const TABLES = {
  cases: {
    description: "Cases the team opens.",
    columns: { title: "string", urgent: "bool" },
    direction: { adminOnly: { draft: false } },
    team: { insert: ["title", "urgent"] },
  },
  notes: {
    description: "Notes without a mail.",
    columns: { text: "text" },
    direction: { adminOnly: { draft: false } },
    team: { insert: ["text"] },
  },
} as const satisfies PluginTables;

const PLUGIN = definePlugin<PluginContextTier1>({
  slug: SLUG,
  tier: 1,
  version: "1.0.0",
  manifestFormat: 2,
  schema: {},
  tables: TABLES,
  requestedCapabilities: ["email"],
  requires: ["email"],
  capabilityConstraints: { email: { maxDailySends: 100 } },
  config: {
    notify: {
      type: "emails",
      label: "Team",
      description: "Who hears about urgent cases.",
      effect: "none",
      default: ["team@example.com"],
    },
  },
  mails: {
    urgent_case: {
      description: "Tells the team of an urgent case.",
      on: { insert: "cases", unless: { urgent: false } },
      to: { team: "notify" },
      template: { subject: "Urgent case", text: ["An urgent case came in."] },
    },
  },
  operations: {},
});

let adapter: DatabaseAdapter;
const registry = new OperationRegistry();
const reached: Array<{ mail: string; row: unknown; origin: string }> = [];

/** The admin's sender, recording what it was asked to send. */
const infra: PluginHostInfra = {
  get adapter() {
    return adapter;
  },
  registry,
  mailSender: {
    send: async (_p: LoadedPlugin, invocation: PluginInvocation, args) => {
      reached.push({ mail: args.mail, row: args.row, origin: invocation.origin });
      return { sent: 1, skipped: {} };
    },
  },
};

async function dropSchema(): Promise<void> {
  const sql = new SQL(process.env.ADMIN_DATABASE_URL as string);
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await tx`DELETE FROM plugin_schema_provisions WHERE schema_name = ${SCHEMA}`;
    });
  } finally {
    await sql.end();
  }
}

async function handle(invocation: PluginInvocation): Promise<HostAdminQuery> {
  const plugin = loadedPlugins.bySlug(SLUG);
  if (!plugin) throw new Error("not loaded");
  const c = (await makePluginContext({ plugin, infra, invocation })) as PluginContextTier1;
  if (!c.adminQuery) throw new Error("no adminQuery");
  return c.adminQuery as HostAdminQuery;
}

beforeAll(async () => {
  resetPluginHost();
  await dropSchema();
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL as string,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL as string,
  });
  const report = await bootstrap({
    infra,
    pluginsRoot: "/dev/null/unused",
    systemActorId: actorId,
    testPlugins: [{ definition: PLUGIN }],
  });
  expect(report.failed).toEqual([]);
});

afterAll(async () => {
  resetPluginHost();
  await dropSchema();
  await adapter.close();
});

describe("a team insert sends the mails declared on it (#1893)", () => {
  it("sends the mail once the row is stored, with the row, honouring unless", async () => {
    reached.length = 0;
    const q = await handle({ origin: "owner-panel", actorId });
    const { id } = await q.insert("cases", { title: "Server down", urgent: true });
    await q.insert("cases", { title: "A question", urgent: false });
    expect(reached).toEqual([
      { mail: "urgent_case", row: { title: "Server down", urgent: true }, origin: "owner-panel" },
    ]);
    const stored = await q.list<{ id: string; title: string }>("cases", { limit: 10 });
    expect(stored.find((r) => r.id === id)?.title).toBe("Server down");
  });

  it("sends one mail per row of insertMany that the declaration matches", async () => {
    reached.length = 0;
    const q = await handle({ origin: "worker", actorId });
    const { ids } = await q.insertMany("cases", [
      { title: "Disk full", urgent: true },
      { title: "Typo", urgent: false },
      { title: "Outage", urgent: true },
    ]);
    expect(ids).toHaveLength(3);
    expect(reached.map((r) => [r.mail, (r.row as { title: string }).title, r.origin])).toEqual([
      ["urgent_case", "Disk full", "worker"],
      ["urgent_case", "Outage", "worker"],
    ]);
  });

  it("sends nothing for a table without a mail", async () => {
    reached.length = 0;
    const q = await handle({ origin: "worker", actorId });
    await q.insert("notes", { text: "just a note" });
    expect(reached).toEqual([]);
  });
});
