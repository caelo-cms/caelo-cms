// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a batch's `ctx.adminQuery` in the job offers what the
 * sandbox's offers: the bulk reads paged through the admin's broker, the
 * collect, and the bulk writes as one report each (one statement, one
 * change). Every call is a report to the admin (`call`).
 */

import { describe, expect, it } from "bun:test";
import type { PluginAdminQuery } from "@caelo-cms/plugin-sdk";
import { remoteBatchContext } from "./job.js";
import type { BatchOrder } from "./job-kind.js";

const ORDER = {
  handles: { hasAdminQuery: true, hasPrivateFiles: false, hasConfig: false, collections: [] },
  invocation: { origin: "batch", actorId: "00000000-0000-0000-0000-00000000ffff" },
} as unknown as BatchOrder;

/** A broker that answers each paged read in two pages and records every call. */
function broker() {
  const calls: Array<[string, unknown[]]> = [];
  const call = async (method: string, args: unknown[]): Promise<unknown> => {
    calls.push([method, args]);
    if (method === "adminQuery.readAllPage")
      return args[2] === null
        ? { rows: [{ id: "a" }], next: "a" }
        : { rows: [{ id: "b" }], next: null };
    if (method === "adminQuery.readByKeysPage")
      return args[3] === null
        ? { rows: [{ id: "k1" }], next: { chunk: 0, afterId: "k1" } }
        : { rows: [{ id: "k2" }], next: null };
    if (method === "adminQuery.insertMany") return { ids: ["n1", "n2"] };
    if (method === "adminQuery.upsertMany") return [{ id: "u1" }];
    if (method === "adminQuery.distinct") return ["x", "y"];
    if (method === "adminQuery.collectNow") return { collected: 3 };
    return undefined;
  };
  const q = remoteBatchContext(ORDER, call).adminQuery as PluginAdminQuery;
  return { calls, q };
}

describe("a batch's adminQuery in the job (#1893)", () => {
  it("pages the bulk reads to the end", async () => {
    const { calls, q } = broker();
    expect(await q.readAll("feedback", { environment: "live" })).toEqual([
      { id: "a" },
      { id: "b" },
    ]);
    expect(await q.readByKeys("gaps", "id", ["k1", "k2"])).toEqual([{ id: "k1" }, { id: "k2" }]);
    expect(calls.map(([m, a]) => [m, a.at(-1)])).toEqual([
      ["adminQuery.readAllPage", null],
      ["adminQuery.readAllPage", "a"],
      ["adminQuery.readByKeysPage", null],
      ["adminQuery.readByKeysPage", { chunk: 0, afterId: "k1" }],
    ]);
  });

  it("collects, reads distinct values and writes in bulk, one report each", async () => {
    const { calls, q } = broker();
    expect(await q.collectNow("feedback")).toEqual({ collected: 3 });
    expect(await q.distinct("feedback", "lang")).toEqual(["x", "y"]);
    expect(await q.insertMany("gaps", [{ key: "a" }, { key: "b" }])).toEqual({ ids: ["n1", "n2"] });
    expect(await q.upsertMany("gaps", [{ key: { key: "a" }, values: { days: 1 } }])).toEqual([
      { id: "u1" },
    ]);
    await q.upsertMany("gaps", [{ key: { key: "a" }, values: { days: 1 } }], { ifExists: "keep" });
    await q.deleteMany("gaps", ["n1", "n2"]);
    expect(calls).toEqual([
      ["adminQuery.collectNow", ["feedback"]],
      ["adminQuery.distinct", ["feedback", "lang", {}]],
      ["adminQuery.insertMany", ["gaps", [{ key: "a" }, { key: "b" }]]],
      // Options left out stay out of the report (JSON would send null).
      ["adminQuery.upsertMany", ["gaps", [{ key: { key: "a" }, values: { days: 1 } }]]],
      [
        "adminQuery.upsertMany",
        ["gaps", [{ key: { key: "a" }, values: { days: 1 } }], { ifExists: "keep" }],
      ],
      ["adminQuery.deleteMany", ["gaps", ["n1", "n2"]]],
    ]);
  });
});
