// SPDX-License-Identifier: MPL-2.0

/**
 * #1536 — the read rule as a plugin's unit tests apply it: index leads
 * derived from the manifest, and a fake store that refuses what the host
 * refuses. (The rule itself: plugin-host `index-coverage.test.ts`; the
 * derivation against the catalog: admin-core
 * `plugin-indexes-shipped.integration.test.ts`.)
 */

import { describe, expect, it } from "bun:test";
import { declaredIndexLeads, indexCheckedQuery, listAccessOfFilter } from "./index-coverage.js";

const manifest = {
  schema: { entries: { slug: "string", status: "string", email: "string" } },
  adminSchema: {
    notes: { page_id: "ref:pages:cascade", locale_code: "string", address: "string" },
  },
  indexes: {
    schema: { entries: [["status", "slug"], { columns: ["email"], method: "hash" as const }] },
    adminSchema: { notes: [["locale_code", "address"]] },
  },
};

describe("declaredIndexLeads", () => {
  it("holds the primary key and each declared index's first column; a hash index never orders", () => {
    const leads = declaredIndexLeads({
      zone: "schema",
      columns: manifest.schema.entries,
      indexes: manifest.indexes,
      table: "entries",
    });
    expect([...leads.any].sort()).toEqual(["email", "id", "status"]);
    expect([...leads.ordered].sort()).toEqual(["id", "status"]);
  });

  it("adds the ref: columns and the branch column in private storage", () => {
    const leads = declaredIndexLeads({
      zone: "adminSchema",
      columns: manifest.adminSchema.notes,
      indexes: manifest.indexes,
      table: "notes",
    });
    expect([...leads.ordered].sort()).toEqual([
      "caelo_chat_branch_id",
      "id",
      "locale_code",
      "page_id",
    ]);
  });

  it("is the primary key alone for a table that declares nothing", () => {
    const leads = declaredIndexLeads({
      zone: "schema",
      columns: {},
      indexes: undefined,
      table: "x",
    });
    expect([...leads.any]).toEqual(["id"]);
  });
});

describe("listAccessOfFilter", () => {
  it("splits the column filters from the options", () => {
    expect(
      listAccessOfFilter({
        status: null,
        anyOf: { slug: ["a"] },
        orderBy: "created_at",
        orderDir: "asc",
        limit: 3,
        before: "2026-01-01T00:00:00Z",
      }),
    ).toEqual({
      equals: ["status"],
      isNull: ["status"],
      anyOf: ["slug"],
      orderBy: "created_at",
      createdAtRange: true,
    });
  });
});

describe("indexCheckedQuery", () => {
  const rows = [{ id: "r1" }];
  const inner = { list: async () => rows, insert: async () => ({ id: "r2" }) };

  it("answers a read an index drives and passes the other methods through", async () => {
    const q = indexCheckedQuery(manifest, "adminSchema", inner);
    expect(await q.list("notes", { locale_code: "de", anyOf: { address: ["a"] } })).toEqual(rows);
    expect(await q.list("notes", { page_id: "p" })).toEqual(rows);
    expect(await q.list("notes", { limit: 1 })).toEqual(rows);
    expect(await q.insert()).toEqual({ id: "r2" });
  });

  it("throws the host's refusal for a read no declared index drives (#1536)", async () => {
    const q = indexCheckedQuery(manifest, "adminSchema", inner);
    await expect(q.list("notes", { anyOf: { address: ["a"] } })).rejects.toThrow(
      'plugin_storage.list: no index covers this read of "notes" (it filters by address)',
    );
  });

  it("names the public zone's operation, and refuses an order a hash index cannot give", async () => {
    const q = indexCheckedQuery(manifest, "schema", inner);
    expect(await q.list("entries", { email: "a@b.c" })).toEqual(rows);
    await expect(q.list("entries", { orderBy: "email" })).rejects.toThrow(
      'plugin_public_storage.list: no index covers this read of "entries" (it orders by email)',
    );
  });

  it("refuses a table the zone does not declare", async () => {
    const q = indexCheckedQuery(manifest, "schema", inner);
    await expect(q.list("notes", {})).rejects.toThrow('table "notes" is not declared in schema');
  });

  it("checks an upsert's key like a read, as the host does (#1659)", async () => {
    const calls: unknown[][] = [];
    const q = indexCheckedQuery(manifest, "adminSchema", {
      list: async () => rows,
      upsert: async (...args: unknown[]) => {
        calls.push(args);
        return { id: "r3", created: true };
      },
    });
    const key = { locale_code: "de", address: "a" };
    expect(await q.upsert("notes", key, {}, { ifExists: "keep" })).toEqual({
      id: "r3",
      created: true,
    });
    expect(calls).toEqual([["notes", key, {}, { ifExists: "keep" }]]);
    await expect(q.upsert("notes", { address: "a" }, {})).rejects.toThrow(
      'plugin_storage.upsert: no index covers this read of "notes" (it filters by address)',
    );
  });

  it("adds no upsert to a fake that has none", () => {
    expect("upsert" in indexCheckedQuery(manifest, "adminSchema", inner)).toBe(false);
  });
});

describe("indexCheckedQuery over format-2 tables (epic #1893)", () => {
  const rows = [{ id: "r1" }];
  const inner = { list: async () => rows };
  const format2 = {
    schema: {},
    tables: {
      subscribers: {
        description: "Subscribers.",
        columns: { email: "email", email_hash: "hash", confirmed_at: "timestamp_nullable" },
        direction: { both: { within: "1h", checks: { email_hash: "row" } } },
        visitors: { insert: ["email", "email_hash"] },
        retention: { live: "forever" },
        dailyCap: 10,
        indexes: [
          { columns: ["email_hash"], unique: true, outside: true },
          { columns: ["confirmed_at"] },
        ],
      },
      mappings: {
        description: "Mappings.",
        columns: { page_id: "ref:pages:cascade", key: "string" },
        direction: { adminOnly: { draft: true } },
        indexes: [{ columns: ["key"], method: "hash" }],
      },
    },
  } as const;

  it("drives a read by a declared admin index, the environment, a ref column or the host columns", async () => {
    const q = indexCheckedQuery(format2, "tables", inner);
    expect(await q.list("subscribers", { confirmed_at: null })).toEqual(rows);
    expect(await q.list("subscribers", { environment: "live", orderBy: "created_at" })).toEqual(
      rows,
    );
    expect(await q.list("mappings", { page_id: "p" })).toEqual(rows);
    expect(await q.list("mappings", { key: "k" })).toEqual(rows);
  });

  it("refuses a read only an outside index drives, and an order a hash index cannot give", async () => {
    const q = indexCheckedQuery(format2, "tables", inner);
    await expect(q.list("subscribers", { email_hash: "x" })).rejects.toThrow(
      'plugin_storage.list: no index covers this read of "subscribers" (it filters by email_hash)',
    );
    await expect(q.list("mappings", { orderBy: "key" })).rejects.toThrow(
      'no index covers this read of "mappings" (it orders by key)',
    );
  });

  it("refuses a table tables does not declare", async () => {
    const q = indexCheckedQuery(format2, "tables", inner);
    await expect(q.list("nope", {})).rejects.toThrow('table "nope" is not declared in tables');
  });

  it("refuses a filter on a column the admin twin does not have, as the host does", async () => {
    const q = indexCheckedQuery(format2, "tables", inner);
    await expect(q.list("subscribers", { id: "r1" })).rejects.toThrow(
      'column "id" not declared in tables.subscribers (one row by id: readByKeys(table, "id", [id]))',
    );
    expect(await q.list("subscribers", { anyOf: { id: ["r1"] } })).toEqual(rows);
    await expect(q.list("subscribers", { nope: 1 })).rejects.toThrow(
      'column "nope" not declared in tables.subscribers',
    );
  });

  it("reads the outside twin by its outside indexes only (zone outside)", async () => {
    const q = indexCheckedQuery(format2, "outside", inner);
    expect(await q.list("subscribers", { email_hash: "x" })).toEqual(rows);
    expect(await q.list("subscribers", { id: "r1" })).toEqual(rows);
    await expect(q.list("subscribers", { confirmed_at: null })).rejects.toThrow(
      'plugin_public_storage.list: no index covers this read of "subscribers" (it filters by confirmed_at)',
    );
    await expect(q.list("mappings", {})).rejects.toThrow(
      'table "mappings" is not declared in tables with an outside twin',
    );
  });
});
