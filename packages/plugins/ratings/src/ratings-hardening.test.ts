// SPDX-License-Identifier: MPL-2.0

/**
 * #1333 / epic #1893 — the recount. Votes are collected into the admin;
 * `_refresh` collects what is waiting, counts each consented visitor's
 * newest live vote and every anonymous one, adds the imported totals, and
 * writes only the pages whose numbers changed. Collected votes are
 * untrusted: one no visitor could have cast does not count. Test votes
 * from the staging site never count.
 */

import { describe, expect, test } from "bun:test";
import {
  checkManifestFormat,
  indexCheckedQuery,
  manifestFromDefinition,
  type PluginContextTier1,
  pluginManifest,
} from "@caelo-cms/plugin-sdk";
import plugin from "./index.js";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const P3 = "33333333-3333-4333-8333-333333333333";

interface Vote {
  id: string;
  page_id: string;
  visitor_id: string | null;
  score: number;
  created_at: string;
  environment?: string;
}

/** An admin storage handle over `votes` and `aggregates`, with the host's read rule on `list`. */
function harness(opts: {
  votes: Vote[];
  aggregates?: Record<string, unknown>[];
  imported?: { pageId: string; votes: number; starSum: number }[];
  /** Every `list` of votes answers a full page of new votes (a site too big to read). */
  endless?: boolean;
}) {
  const calls: string[] = [];
  const listFilters: Record<string, unknown>[] = [];
  const upserts: { key: Record<string, unknown>; values: Record<string, unknown> }[] = [];
  const deletes: { table: string; ids: string[] }[] = [];
  let served = 0;
  const adminQuery = indexCheckedQuery(plugin, "tables", {
    collectNow: async (table: string) => {
      calls.push(`collect:${table}`);
      return { collected: 0 };
    },
    list: async (table: string, filter: Record<string, unknown>) => {
      calls.push(`list:${table}`);
      listFilters.push(filter);
      if (opts.endless) {
        served += 1;
        return Array.from({ length: 1000 }, (_, i) => ({
          id: `v-${served}-${i}`,
          page_id: P1,
          visitor_id: null,
          score: 3,
          created_at: "2026-11-01T10:00:00Z",
        }));
      }
      return opts.votes.filter((v) => (v.environment ?? "live") === filter.environment);
    },
    readAll: async (table: string) => {
      calls.push(`readAll:${table}`);
      return opts.aggregates ?? [];
    },
    upsertMany: async (
      table: string,
      rows: { key: Record<string, unknown>; values: Record<string, unknown> }[],
    ) => {
      calls.push(`upsert:${table}`);
      upserts.push(...rows);
      return [];
    },
    deleteMany: async (table: string, ids: string[]) => {
      calls.push(`delete:${table}`);
      deletes.push({ table, ids });
    },
  });
  const ctx = {
    invocation: { origin: "worker", actorId: "w" },
    adminQuery,
    imports: {
      rows: async (kind: string) =>
        kind === "rating_totals"
          ? (opts.imported ?? []).map((t, i) => ({
              rowId: `r${i}`,
              sourceKey: `wp:${i}`,
              parentRowId: null,
              pageId: t.pageId,
              values: { votes: t.votes, starSum: t.starSum },
            }))
          : [],
    },
  } as unknown as PluginContextTier1;
  return { ctx, calls, listFilters, upserts, deletes };
}

const refresh = (ctx: PluginContextTier1) => {
  const op = plugin.operations._refresh;
  if (!op) throw new Error("_refresh missing");
  return op(ctx, {});
};

const vote = (
  id: string,
  page: string,
  visitor: string | null,
  score: number,
  at: string,
): Vote => ({
  id,
  page_id: page,
  visitor_id: visitor,
  score,
  created_at: at,
});

describe("ratings recount (#1333, epic #1893)", () => {
  test("collects first, counts a consented visitor's newest live vote and prunes the older ones", async () => {
    const h = harness({
      votes: [
        vote("a", P1, "v1", 1, "2026-11-01T10:00:00Z"),
        vote("b", P1, "v1", 5, "2026-11-01T11:00:00Z"),
        vote("c", P1, null, 3, "2026-11-01T09:00:00Z"),
        { ...vote("t", P1, null, 1, "2026-11-01T09:00:00Z"), environment: "staging" },
      ],
    });
    const r = await refresh(h.ctx);
    expect(h.calls[0]).toBe("collect:ratings");
    // Only live votes are read: staging votes are test data.
    expect(h.listFilters[0]).toMatchObject({ environment: "live", orderBy: "id", orderDir: "asc" });
    expect(h.upserts).toEqual([
      {
        key: { page_id: P1 },
        values: {
          count: 2,
          sum: 8,
          average: 400,
          average_whole: 4,
          average_tenth: 0,
          half_stars: 8,
          updated_at: expect.any(String),
        },
      },
    ]);
    expect(h.deletes).toEqual([{ table: "ratings", ids: ["a"] }]);
    // The averages are written before any vote is deleted.
    expect(h.calls.indexOf("upsert:rating_aggregates")).toBeLessThan(
      h.calls.indexOf("delete:ratings"),
    );
    expect(r).toEqual({ rated: 1, refreshed: 1, removed: 0, pruned: 1 });
  });

  test("adds the imported totals to the votes", async () => {
    const h = harness({
      votes: [vote("a", P1, null, 5, "2026-11-01T10:00:00Z")],
      imported: [
        { pageId: P1, votes: 9, starSum: 36 },
        { pageId: P2, votes: 2, starSum: 10 },
      ],
    });
    await refresh(h.ctx);
    expect(
      h.upserts.map((u) => [u.key.page_id, u.values.count, u.values.sum, u.values.average]),
    ).toEqual([
      [P1, 10, 41, 410],
      [P2, 2, 10, 500],
    ]);
    expect(h.upserts[0]?.values).toMatchObject({
      average_whole: 4,
      average_tenth: 1,
      half_stars: 8,
    });
  });

  test("writes only the pages whose numbers changed, and removes the ratings of pages without votes", async () => {
    const h = harness({
      votes: [
        vote("a", P1, null, 4, "2026-11-01T10:00:00Z"),
        vote("b", P2, null, 2, "2026-11-01T10:00:00Z"),
      ],
      aggregates: [
        {
          id: "agg1",
          page_id: P1,
          count: 1,
          sum: 4,
          average: 400,
          average_whole: 4,
          average_tenth: 0,
          half_stars: 8,
        },
        // Copied from ratings 1.x: the display columns are still empty.
        {
          id: "agg2",
          page_id: P2,
          count: 1,
          sum: 2,
          average: 200,
          average_whole: null,
          average_tenth: null,
          half_stars: null,
        },
        {
          id: "agg3",
          page_id: P3,
          count: 3,
          sum: 9,
          average: 300,
          average_whole: 3,
          average_tenth: 0,
          half_stars: 6,
        },
      ],
    });
    const r = await refresh(h.ctx);
    expect(h.upserts.map((u) => u.key.page_id)).toEqual([P2]);
    expect(h.deletes).toEqual([{ table: "rating_aggregates", ids: ["agg3"] }]);
    expect(r).toMatchObject({ rated: 2, refreshed: 1, removed: 1 });
  });

  test("does not count a collected vote no visitor could have cast, and deletes it", async () => {
    const h = harness({
      votes: [
        vote("ok", P1, null, 5, "2026-11-01T10:00:00Z"),
        vote("big", P1, null, 1000, "2026-11-01T10:00:00Z"),
        vote("neg", P1, null, -5, "2026-11-01T10:00:00Z"),
      ],
    });
    await refresh(h.ctx);
    expect(h.upserts[0]?.values).toMatchObject({ count: 1, sum: 5 });
    expect(h.deletes).toEqual([{ table: "ratings", ids: ["big", "neg"] }]);
  });

  test("a site too big to read in one recount changes no average and says so", async () => {
    const h = harness({ votes: [], endless: true });
    await expect(refresh(h.ctx)).rejects.toThrow(/more than 100000 live votes/);
    expect(h.upserts).toEqual([]);
  });

  test("check_rating_totals refuses a star sum no 1-5 votes can make", async () => {
    const row = (votes: number, starSum: number) => ({
      rowId: `11111111-1111-4111-8111-11111111111${votes}`,
      sourceKey: `k${votes}`,
      parentRowId: null,
      pageId: null,
      values: { page: "/x", votes, starSum },
      update: false,
    });
    const check = plugin.operations.check_rating_totals;
    if (!check) throw new Error("check_rating_totals missing");
    const r = (await check({} as PluginContextTier1, {
      importId: "00000000-0000-0000-0000-000000000000",
      rows: [row(2, 10), row(3, 2), row(4, 21)],
    })) as { refused: { rowId: string }[] };
    expect(r.refused.map((x) => x.rowId)).toEqual([
      "11111111-1111-4111-8111-111111111113",
      "11111111-1111-4111-8111-111111111114",
    ]);
  });
});

describe("what the Owner approves (epic #1893)", () => {
  test("is a valid format-2 manifest with nothing of format 1 left", () => {
    const manifest = manifestFromDefinition(plugin);
    const parsed = pluginManifest.safeParse(manifest);
    expect(parsed.success).toBe(true);
    const issues: string[] = [];
    checkManifestFormat(manifest, (path, message) => issues.push(`${path.join(".")}: ${message}`));
    expect(issues).toEqual([]);
    expect(plugin.schema).toEqual({});
    expect(plugin.component).toBeUndefined();
  });

  test("votes are collected; the averages live only in the admin, without a draft", () => {
    expect(plugin.tables?.ratings?.direction).toEqual({ collect: { within: "1h" } });
    expect(plugin.tables?.rating_aggregates?.direction).toEqual({ adminOnly: { draft: false } });
    const w = plugin.workers?.find((x) => x.name === "refresh_aggregates");
    expect(w).toMatchObject({ cron: "*/5 * * * *", operationName: "_refresh" });
    expect(w).not.toHaveProperty("publicDatabases");
  });

  test("the panel shows the newest votes with the Live/Test filter", () => {
    const votes = plugin.adminPanels?.[0]?.sections.find((s) => s.id === "votes") as {
      environments?: { arg: string };
    };
    expect(votes.environments).toEqual({ arg: "environment" });
  });

  test("the skill names only tools that exist", () => {
    const allowed = plugin.skills?.[0]?.allowlistedTools ?? [];
    const own = plugin.tools?.map((t) => t.name) ?? [];
    for (const name of allowed) if (name.includes("rating")) expect(own).toContain(name);
    expect(allowed).toContain("insert_module_template");
    expect(allowed).not.toContain("add_plugin_to_page");
  });
});
