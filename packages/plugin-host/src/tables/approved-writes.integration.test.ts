// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a table declared `writes: "approved"` on real Postgres,
 * through the real loader and storage handle (tables/approved-writes.ts):
 *
 *   - every write method (insert, update, updateMany, delete,
 *     compareAndSwap, upsert, insertMany, upsertMany, deleteMany) is
 *     refused from every origin that is no person's decision: a chat, a
 *     worker, a render, the content feed, a batch, the plugin's own system
 *     call and a visitor; the rows stay as they were;
 *   - a batch job's report (`brokerSandboxCall`, the route the job's
 *     handles take) and the content feed's answer rows (kept at a Stage,
 *     applied at its commit) are refused the same way;
 *   - a data import is refused even from the Owner panel;
 *   - an approved call and the Owner panel write with every method, and a
 *     publish-now table of approved writes still goes outside at once;
 *   - a table without the declaration takes the same writes from a worker.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  definePlugin,
  type PluginContextTier1,
  type PluginInvocation,
  type PluginTables,
  type PublicOperationDef,
} from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { makePluginContext } from "../capabilities.js";
import { applyStageRows, recordStageRows } from "../content-feed/pending-rows.js";
import type { HostAdminQuery } from "../host-admin-query.js";
import { bootstrap, loadedPlugins, resetPluginHost } from "../index.js";
import { brokerSandboxCall } from "../sandbox-runtime.js";

const actorId = "00000000-0000-0000-0000-00000000ffff";
const SLUG = "t1893-approved";
const SCHEMA = "plugin_t1893_approved";
const RUN_ID = "5e1d1893-0000-4000-8000-000000000001";

const TABLES = {
  recipients: {
    description: "Who gets a mail for each new message of a form.",
    columns: { form: "string", addresses: { list: "email", max: 5 } },
    direction: { adminOnly: { draft: false } },
    writes: "approved",
    indexes: [["form"]],
  },
  blocked: {
    description: "Addresses the gateway refuses at once.",
    columns: { address: "email", reason: "string" },
    direction: { publish: { when: "now", columns: ["address"] } },
    writes: "approved",
    indexes: [["address"]],
  },
  notes: {
    description: "Operational notes anyone of the team may write.",
    columns: { form: "string", addresses: { list: "email", max: 5 } },
    direction: { adminOnly: { draft: false } },
    indexes: [["form"]],
  },
} as const satisfies PluginTables;

let adapter: DatabaseAdapter;
let stagingAdapter: DatabaseAdapter;
const registry = new OperationRegistry();
let pluginId: string;

/** Run `fn` on `url` as the system, scoped to the plugin's rows. */
async function as<T>(url: string, fn: (tx: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL(url);
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`SELECT set_config('caelo.plugin_id', ${pluginId ?? ""}, true)`;
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await sql.end();
  }
}
const admin = <T>(fn: (tx: SQL) => Promise<T>) => as(process.env.ADMIN_DATABASE_URL as string, fn);
const outsideLive = <T>(fn: (tx: SQL) => Promise<T>) =>
  as(process.env.PUBLIC_ADMIN_DATABASE_URL as string, fn);

/** The rows of `table` in the admin (a delete is soft), by form or address, sorted. */
async function rows(table: "recipients" | "notes" | "blocked"): Promise<unknown[]> {
  return admin(
    (tx) =>
      tx.unsafe(
        `SELECT ${table === "blocked" ? "address" : "form, addresses"} FROM ${SCHEMA}.${table}
          WHERE caelo_deleted_at IS NULL ORDER BY 1`,
      ) as Promise<unknown[]>,
  );
}

/** The refused origins, each as its call reaches the storage handle. */
const REFUSED: ReadonlyArray<{
  readonly origin: PluginInvocation["origin"];
  readonly invocation: () => PluginInvocation;
  readonly visitor?: true;
  readonly refusal: RegExp;
}> = [
  {
    origin: "chat",
    invocation: () => ({
      origin: "chat",
      actorId,
      operatorActorId: actorId,
      chatBranchId: crypto.randomUUID(),
    }),
    refusal: /a chat call, which no person approved, is none\. Call set_recipients:/,
  },
  {
    origin: "worker",
    invocation: () => ({ origin: "worker", actorId }),
    refusal: /a background job is none/,
  },
  {
    origin: "render",
    invocation: () => ({ origin: "render", actorId }),
    // A render never writes at all (#1212): that refusal comes first.
    refusal: /cannot write from a render call/,
  },
  {
    origin: "feed",
    invocation: () => ({ origin: "feed", actorId, feed: "stage" }),
    refusal: /a content-feed call is none/,
  },
  {
    origin: "batch",
    invocation: () => ({ origin: "batch", actorId, batchRunId: RUN_ID }),
    refusal: /a batch job is none/,
  },
  {
    origin: "system",
    invocation: () => ({ origin: "system", actorId }),
    refusal: /a call the plugin makes on its own \(its setup, a prompt or consent hook\) is none/,
  },
  {
    origin: "visitor",
    invocation: () => ({ origin: "visitor", actorId: "anonymous-visitor" }),
    visitor: true,
    // A visitor never writes the admin at all: that refusal comes first.
    refusal: /cannot write its private storage from a visitor call/,
  },
];

async function handle(
  invocation: PluginInvocation,
  opts: { readonly visitor?: true } = {},
): Promise<HostAdminQuery> {
  const plugin = loadedPlugins.bySlug(SLUG);
  if (!plugin) throw new Error("not loaded");
  const c = (await makePluginContext({
    plugin,
    infra: { adapter, stagingAdapter, registry },
    invocation,
    ...(opts.visitor
      ? {
          visitorContext: {
            visitorId: null,
            sessionToken: null,
            captcha: { enforced: true, proofVerified: true },
          },
          publicOperation: { name: "probe" } as unknown as PublicOperationDef,
        }
      : {}),
  })) as PluginContextTier1;
  if (!c.adminQuery) throw new Error(`no adminQuery for origin ${invocation.origin}`);
  return c.adminQuery as HostAdminQuery;
}

/** Every write method on `table`, against the row `id` holds. */
function writes(
  table: "recipients" | "notes",
  id: () => string,
): ReadonlyArray<readonly [string, (q: HostAdminQuery) => Promise<unknown>]> {
  const values = { addresses: ["new@approved.test"] };
  return [
    ["insert", (q) => q.insert(table, { form: "other", ...values })],
    ["update", (q) => q.update(table, id(), values)],
    ["updateMany", (q) => q.updateMany(table, [id()], values)],
    ["delete", (q) => q.delete(table, id())],
    ["compareAndSwap", (q) => q.compareAndSwap(table, id(), { form: "contact" }, values)],
    ["upsert", (q) => q.upsert(table, { form: "contact" }, values)],
    ["insertMany", (q) => q.insertMany(table, [{ form: "other", ...values }])],
    ["upsertMany", (q) => q.upsertMany(table, [{ key: { form: "contact" }, values }])],
    ["deleteMany", (q) => q.deleteMany(table, [id()])],
  ];
}

const SEEDED = [{ form: "contact", addresses: ["team@approved.test"] }];
let seededId = "";

/** A new "contact" row, written as the Owner panel would. */
async function addContact(table: "recipients" | "notes"): Promise<string> {
  const q = await handle({ origin: "owner-panel", actorId });
  return (await q.insert(table, { form: "contact", addresses: ["team@approved.test"] })).id;
}

/** The table holding one "contact" row and nothing else. */
async function seed(table: "recipients" | "notes"): Promise<string> {
  const q = await handle({ origin: "owner-panel", actorId });
  const ids = ((await q.readAll<string, { id: string }>(table)) ?? []).map((r) => r.id);
  if (ids.length > 0) await q.deleteMany(table, ids);
  return addContact(table);
}

beforeAll(async () => {
  for (const url of [
    process.env.ADMIN_DATABASE_URL,
    process.env.PUBLIC_ADMIN_DATABASE_URL,
    process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL,
  ]) {
    const sql = new SQL(url as string);
    try {
      await sql.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
        await tx.unsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      });
    } finally {
      await sql.end();
    }
  }
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: process.env.ADMIN_DATABASE_URL as string,
    publicDatabaseUrl: process.env.PUBLIC_ADMIN_DATABASE_URL as string,
  });
  stagingAdapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL as string,
    publicDatabase: "cms_public_staging",
    expectedRoles: { admin: null, public: ["admin_role"] },
  });
  const result = await bootstrap({
    infra: { adapter, stagingAdapter, registry },
    systemActorId: actorId,
    pluginsRoot: "/unused",
    testPlugins: [
      {
        definition: definePlugin<PluginContextTier1>({
          slug: SLUG,
          tier: 1,
          version: "1.0.0",
          manifestFormat: 2,
          schema: {},
          tables: TABLES,
          requestedCapabilities: ["chat_runner_tools"],
          capabilityReasons: { chat_runner_tools: "Asks a person who gets the mails." },
          operations: { set_recipients: async () => ({}) },
          tools: [
            {
              name: "set_recipients",
              description: "TWO-STEP: PAUSES for a person's Approve; sets who gets the mails.",
              operationName: "set_recipients",
              inputJsonSchema: { type: "object" },
              approvalMode: "user-approval",
            },
          ],
        }),
      },
    ],
  });
  expect(result.failed).toEqual([]);
  const loaded = loadedPlugins.bySlug(SLUG);
  if (!loaded) throw new Error("not loaded");
  pluginId = loaded.pluginId;
});

afterAll(async () => {
  resetPluginHost();
  await adapter.close();
  await stagingAdapter.close();
});

describe('writes: "approved" (#1893)', () => {
  it("refuses every write method from every origin that is no person's decision", async () => {
    seededId = await seed("recipients");
    for (const r of REFUSED) {
      const q = await handle(r.invocation(), r.visitor ? { visitor: true } : {});
      for (const [method, write] of writes("recipients", () => seededId)) {
        const attempt = write(q);
        await expect(attempt, `${r.origin} ${method}`).rejects.toThrow(r.refusal);
        await expect(attempt, `${r.origin} ${method}`).rejects.toThrow(
          new RegExp(`ctx\\.adminQuery\\.${method}: `),
        );
      }
    }
    expect(await rows("recipients")).toEqual(SEEDED);
  });

  it("refuses a batch job's report, which the admin answers with the same handle", async () => {
    const ctx = (await makePluginContext({
      plugin: loadedPlugins.bySlug(SLUG) as NonNullable<ReturnType<typeof loadedPlugins.bySlug>>,
      infra: { adapter, stagingAdapter, registry },
      invocation: { origin: "batch", actorId, batchRunId: RUN_ID },
    })) as PluginContextTier1;
    const value = { form: "other", addresses: ["new@approved.test"] };
    for (const [method, args] of [
      ["adminQuery.insert", ["recipients", value]],
      ["adminQuery.update", ["recipients", seededId, value]],
      ["adminQuery.delete", ["recipients", seededId]],
      ["adminQuery.upsert", ["recipients", { form: "contact" }, value]],
      ["adminQuery.insertMany", ["recipients", [value]]],
      ["adminQuery.upsertMany", ["recipients", [{ key: { form: "contact" }, values: value }]]],
      ["adminQuery.deleteMany", ["recipients", [seededId]]],
    ] as const) {
      await expect(brokerSandboxCall(ctx as never, method, [...args]), method).rejects.toThrow(
        /changes only with a person's decision .*a batch job is none/,
      );
    }
    expect(await rows("recipients")).toEqual(SEEDED);
  });

  it("refuses the content feed's answer rows when a Stage keeps them and when it commits", async () => {
    const plugin = loadedPlugins.bySlug(SLUG);
    if (!plugin) throw new Error("not loaded");
    const answer = {
      recipients: { upsert: [{ key: { form: "contact" }, values: { addresses: ["x@a.test"] } }] },
    };
    await expect(recordStageRows(plugin, RUN_ID, answer)).rejects.toThrow(
      /^content-feed answer rows: "recipients" of plugin "t1893-approved" changes only with a person's decision .*a content-feed call is none/,
    );
    expect(
      await applyStageRows(pluginId, [{ table: "recipients", writes: answer.recipients }]),
    ).toMatch(/could not be stored at the Stage's end: content-feed answer rows: "recipients"/);
    expect(await rows("recipients")).toEqual(SEEDED);
  });

  it("refuses a data import's rows even from the Owner panel", async () => {
    const q = await handle({ origin: "owner-panel", actorId, importId: crypto.randomUUID() });
    for (const [method, write] of writes("recipients", () => seededId))
      await expect(write(q), method).rejects.toThrow(/a data import's rows are none/);
    expect(await rows("recipients")).toEqual(SEEDED);
  });

  it("takes every write method from an approved call and from the Owner panel", async () => {
    for (const invocation of [
      { origin: "approved", actorId },
      { origin: "owner-panel", actorId },
    ] as const) {
      seededId = await seed("recipients");
      const q = await handle(invocation);
      for (const [method, write] of writes("recipients", () => seededId)) {
        await write(q);
        // A delete takes the row away: the next method gets a fresh one.
        if (method === "delete" || method === "deleteMany")
          seededId = await addContact("recipients");
      }
      // A bulk upsert writes a list column as the array it is.
      await q.upsertMany("recipients", [
        { key: { form: "contact" }, values: { addresses: ["last@approved.test"] } },
      ]);
      expect(await rows("recipients")).toEqual([
        { form: "contact", addresses: ["last@approved.test"] },
        { form: "other", addresses: ["new@approved.test"] },
        { form: "other", addresses: ["new@approved.test"] },
      ]);
    }
  });

  it("publishes an approved write to a publish-now table outside at once", async () => {
    const q = await handle({ origin: "approved", actorId });
    await expect(
      (await handle({ origin: "worker", actorId })).insert("blocked", {
        address: "spam@approved.test",
        reason: "x",
      }),
    ).rejects.toThrow(/"blocked" of plugin "t1893-approved" changes only with a person's decision/);
    await q.insert("blocked", { address: "spam@approved.test", reason: "flood" });
    expect(await rows("blocked")).toEqual([{ address: "spam@approved.test" }]);
    expect(await outsideLive((tx) => tx.unsafe(`SELECT address FROM ${SCHEMA}.blocked`))).toEqual([
      { address: "spam@approved.test" },
    ]);
  });

  it("leaves a table without the declaration to every authoring origin", async () => {
    let current = await seed("notes");
    const q = await handle({ origin: "worker", actorId });
    for (const [method, write] of writes("notes", () => current)) {
      await write(q);
      if (method === "delete" || method === "deleteMany") current = await addContact("notes");
    }
  });
});
