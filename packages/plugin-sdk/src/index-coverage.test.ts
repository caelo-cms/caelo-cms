// SPDX-License-Identifier: MPL-2.0

/**
 * #1536 — the read rule as a plugin's unit tests apply it: index leads
 * derived from the manifest, and a fake store that refuses what the host
 * refuses. (The rule itself: plugin-host `index-coverage.test.ts`; the
 * derivation against the catalog: admin-core
 * `plugin-indexes-shipped.integration.test.ts`.)
 */

import { describe, expect, it } from "bun:test";
import { indexCheckedQuery, listAccessOfFilter } from "./index-coverage.js";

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

describe("indexCheckedQuery (epic #1893)", () => {
  const rows = [{ id: "r1" }];
  const inner = { list: async () => rows, insert: async () => ({ id: "r2" }) };
  const format2 = {
    manifestFormat: 2,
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

  it("passes the other methods through", async () => {
    expect(await indexCheckedQuery(format2, "tables", inner).insert()).toEqual({ id: "r2" });
  });

  it("names the index to declare on the table, outside: true for the outside twin", async () => {
    await expect(
      indexCheckedQuery(format2, "tables", inner).list("subscribers", { email: "a@b.c" }),
    ).rejects.toThrow('tables.subscribers.indexes: [["email"]]');
    await expect(
      indexCheckedQuery(format2, "outside", inner).list("subscribers", { email: "a@b.c" }),
    ).rejects.toThrow('tables.subscribers.indexes: [{ columns: ["email"], outside: true }]');
  });

  it("checks an upsert's key like a read, as the host does (#1659)", async () => {
    const calls: unknown[][] = [];
    const q = indexCheckedQuery(format2, "tables", {
      list: async () => rows,
      upsert: async (...args: unknown[]) => {
        calls.push(args);
        return { id: "r3", created: true };
      },
    });
    const key = { key: "k" };
    expect(await q.upsert("mappings", key, {}, { ifExists: "keep" })).toEqual({
      id: "r3",
      created: true,
    });
    expect(calls).toEqual([["mappings", key, {}, { ifExists: "keep" }]]);
    await expect(q.upsert("subscribers", { email: "a@b.c" }, {})).rejects.toThrow(
      'plugin_storage.upsert: no index covers this read of "subscribers" (it filters by email)',
    );
  });

  it("adds no upsert to a fake that has none", () => {
    expect("upsert" in indexCheckedQuery(format2, "tables", inner)).toBe(false);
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
