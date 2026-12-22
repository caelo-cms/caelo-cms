// SPDX-License-Identifier: MPL-2.0

/**
 * #1297 — `forms.summarize` with `since` must pass the host's `since`
 * filter, which ranges over `created_at`. Format 1 kept `submitted_at`
 * only and filtered in the plugin; in manifest format 2 (epic #1893) the
 * admin twin of `form_submissions` has `created_at` and `environment`, so
 * the window and the live/staging choice are the host's filter. The
 * handle here applies the host's real filter rule (`parseListFilter`
 * against the admin twin's columns), so a filter the host would refuse
 * fails the test the way it would fail the plugin.
 */

import { describe, expect, it } from "bun:test";
import formsPlugin from "@caelo-cms/plugin-forms";
import { adminSchemaMapOf, parseListFilter } from "@caelo-cms/plugin-host";
import type { PluginContextTier1 } from "@caelo-cms/plugin-sdk";

const ROWS = [
  { id: "3", status: null, environment: "live", data: { m: "newest" } },
  { id: "2", status: "read", environment: "live", data: { m: "middle" } },
];

function ctxWithHostRule(seen: Record<string, unknown>[], rows = ROWS): PluginContextTier1 {
  const tables = formsPlugin.tables;
  if (!tables) throw new Error("forms declares no tables");
  const columns = adminSchemaMapOf(tables).form_submissions;
  if (!columns) throw new Error("forms declares no form_submissions table");
  return {
    invocation: { origin: "chat", actorId: "a", aiDelegated: true },
    adminQuery: {
      list: async (table: string, filter: Record<string, unknown>) => {
        expect(table).toBe("form_submissions");
        const plan = parseListFilter("plugin_storage.list", columns, filter);
        if (typeof plan === "string") throw new Error(plan);
        seen.push(filter);
        return rows;
      },
    },
  } as unknown as PluginContextTier1;
}

const summarize = formsPlugin.operations.summarize;
if (!summarize) throw new Error("forms has no summarize operation");

describe("#1297 — forms.summarize with since", () => {
  it("reads the live messages after since through a filter the host accepts", async () => {
    const seen: Record<string, unknown>[] = [];
    const result = (await summarize(ctxWithHostRule(seen), {
      formSlug: "contact",
      since: "2026-10-30T00:00:00Z",
    })) as { totalConsidered: number; workItem: { instructions: { user: string } } };
    expect(seen).toEqual([
      {
        environment: "live",
        limit: 50,
        orderBy: "created_at",
        orderDir: "desc",
        form_slug: "contact",
        since: "2026-10-30T00:00:00.000Z",
      },
    ]);
    expect(result.totalConsidered).toBe(2);
    expect(result.workItem.instructions.user).toContain("newest");
  });

  it("answers an empty window when nothing arrived after since", async () => {
    expect(await summarize(ctxWithHostRule([], []), { since: "2026-11-02T00:00:00Z" })).toEqual({
      summary: "No submissions in the requested window.",
    });
  });

  it("refuses a since that is not a timestamp before reading anything", async () => {
    const seen: Record<string, unknown>[] = [];
    for (const since of ["last week", ""]) {
      await expect(summarize(ctxWithHostRule(seen), { since })).rejects.toThrow(
        /not an ISO timestamp/,
      );
    }
    expect(seen).toEqual([]);
  });
});
