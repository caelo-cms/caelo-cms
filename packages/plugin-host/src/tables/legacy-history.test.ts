// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — how the legacy step reads one row of a format-1 public
 * table for the admin twin (`historyRow`): the row's time, the values it
 * keeps, clears or drops the row for. The database side is
 * `legacy-history.integration.test.ts`.
 */

import { describe, expect, it } from "bun:test";
import type { PluginTableDecl } from "@caelo-cms/plugin-sdk";
import { historyRow } from "./legacy-history.js";

const INBOX: PluginTableDecl = {
  description: "What visitors sent.",
  columns: {
    name: "string",
    tags: { list: "string", max: 2, maxLength: 10 },
    status: "enum:open,done",
    reply_to: "uuid",
    sent_at: "timestamp",
  },
  direction: { collect: { within: "1h" } },
  visitors: { insert: ["name", "tags"] },
  team: { update: ["status"] },
  retention: { live: "forever" },
  dailyCap: 10,
};
const ID = "5d1f0c3a-8b2e-4c7d-9a61-189300000001";
const NOW = new Date("2026-12-03T10:00:00.000Z");

const old = (values: Record<string, unknown>) => ({
  id: ID,
  name: "Ann",
  tags: ["a"],
  status: "done",
  reply_to: null,
  sent_at: "2025-02-03T04:05:06+00:00",
  ...values,
});

describe("historyRow (#1893 legacy step)", () => {
  it("keeps the row's time from its time column and every value that fits", () => {
    expect(historyRow("inbox", INBOX, old({}), "sent_at", NOW)).toEqual({
      id: ID,
      row: {
        id: ID,
        created_at: "2025-02-03T04:05:06.000Z",
        name: "Ann",
        tags: ["a"],
        status: "done",
        reply_to: null,
        sent_at: "2025-02-03T04:05:06+00:00",
      },
      cleared: 0,
    });
  });

  it("dates a row without a time, or with one in the future, at the copy", () => {
    expect(historyRow("inbox", INBOX, old({}), null, NOW)?.row?.created_at).toBe(NOW.toISOString());
    const future = old({ sent_at: "2027-01-01T00:00:00Z" });
    expect(historyRow("inbox", INBOX, future, "sent_at", NOW)?.row?.created_at).toBe(
      NOW.toISOString(),
    );
    expect(historyRow("inbox", INBOX, old({ sent_at: "soon" }), "sent_at", NOW)?.row).toMatchObject(
      { created_at: NOW.toISOString() },
    );
  });

  it("clears a team value format 2 cannot hold: NULL, or the row's time for a required timestamp", () => {
    const r = historyRow(
      "inbox",
      INBOX,
      old({ status: "new", reply_to: "", sent_at: "2025-02-03T04:05:06Z" }),
      "sent_at",
      NOW,
    );
    expect(r?.cleared).toBe(2);
    expect(r?.row).toMatchObject({ status: null, reply_to: null });
    // A required timestamp the old row lacks takes the row's time, and is no clearing.
    const { sent_at: _gone, ...withoutTime } = old({});
    const lacking = historyRow("inbox", INBOX, withoutTime, null, NOW);
    expect(lacking?.row).toMatchObject({ sent_at: NOW.toISOString(), status: "done" });
    expect(lacking?.cleared).toBe(0);
  });

  it("drops the row when a visitor value does not fit, as the collect drops it", () => {
    for (const tags of [{ a: 1 }, ["a", "b", "c"], ["x".repeat(11)]])
      expect(historyRow("inbox", INBOX, old({ tags }), "sent_at", NOW)).toEqual({
        id: ID,
        row: null,
        cleared: 0,
      });
  });

  it("refuses a row without a uuid id", () => {
    expect(historyRow("inbox", INBOX, old({ id: "42" }), "sent_at", NOW)).toBeNull();
  });
});
