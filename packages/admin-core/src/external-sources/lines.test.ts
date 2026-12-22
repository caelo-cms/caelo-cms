// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — what people and the AI read about an external source: the line
 * of the approval dialog, the health lines, and how a run is described.
 */

import { describe, expect, it } from "bun:test";
import { externalSourceProblems } from "../ops/plugins/health.js";
import { describeManifestChanges, externalSourceLines } from "../ops/plugins/manifest-changes.js";
import { describeSourceRun } from "./run-now.js";

const source = {
  name: "updates",
  description: "Updates of an outside feed.",
  url: "https://example.org/updates.json",
  schedule: "17 * * * *",
  maxBytes: 4_000_000,
  operation: "read_updates",
  fills: "updates",
  key: "entry_id",
  mode: "mirror",
  maxRows: 5000,
};

describe("externalSourceLines (#1990)", () => {
  it("names the address, the schedule, the limits and what happens to the table", () => {
    expect(externalSourceLines([source])).toEqual([
      `updates: fetches https://example.org/updates.json on the schedule "17 * * * *" (up to 4.0 MB, up to 5000 rows) and keeps its table "updates" equal to it (rows the document drops are removed)`,
    ]);
    expect(externalSourceLines([{ ...source, mode: "append" }])[0]).toContain(
      `adds and changes rows of its table "updates" (never removes one)`,
    );
    expect(externalSourceLines(undefined)).toEqual([]);
  });

  it("shows a changed address as one line removed and one added", () => {
    const moved = { ...source, url: "https://example.net/other.json" };
    const [change] = describeManifestChanges(
      { externalSources: [source] },
      { externalSources: [moved] },
    );
    expect(change?.area).toBe("Web addresses Caelo fetches for it, and the table each one fills");
    expect(change?.added).toEqual([expect.stringContaining("https://example.net/other.json")]);
    expect(change?.removed).toEqual([expect.stringContaining("https://example.org/updates.json")]);
  });
});

describe("externalSourceProblems (#1990)", () => {
  const base = {
    name: "updates",
    paused: false,
    lastRunAt: "2026-03-01T10:17:00.000Z",
    lastSuccessAt: "2026-03-01T09:17:00.000Z",
    lastError: null,
    lastErrorAt: null,
    failures: 0,
    heldSince: null,
  };

  it("says nothing about a source that runs", () => {
    expect(externalSourceProblems([base])).toEqual([]);
  });

  it("names a failing, a held and a paused source, the outside text through the caller's marker", () => {
    const lines = externalSourceProblems(
      [
        {
          ...base,
          lastError: "answered HTTP 503",
          lastErrorAt: "2026-03-01T10:17:00.000Z",
          failures: 3,
        },
        { ...base, name: "prices", heldSince: "2026-03-01T10:17:00.000Z" },
        { ...base, name: "events", paused: true },
      ],
      (text) => `<<${text}>>`,
    );
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("source updates: failing since 2026-03-01T10:17:00.000Z (3 run(s)");
    expect(lines[0]).toContain("<<answered HTTP 503>>");
    expect(lines[1]).toContain("source prices: a result is held since");
    expect(lines[2]).toBe("source events: paused; it fetches nothing until someone resumes it");
  });
});

describe("describeSourceRun (#1990)", () => {
  const counts = { stored: 30, result: 31, inserted: 2, updated: 1, removed: 1 };

  it("says what a run did in one line", () => {
    expect(describeSourceRun("updates", { outcome: "applied", changed: true, counts })).toBe(
      `"updates": 2 new, 1 changed and 1 removed; the table now holds 31 rows.`,
    );
    expect(describeSourceRun("updates", { outcome: "unchanged" })).toContain("has not changed");
    expect(describeSourceRun("updates", { outcome: "paused" })).toContain("is paused");
    expect(describeSourceRun("updates", { outcome: "failed", message: "HTTP 503" })).toBe(
      `"updates" failed: HTTP 503`,
    );
  });

  it("says that a held result wrote nothing, and what a trial run would do", () => {
    expect(
      describeSourceRun("updates", {
        outcome: "held",
        digest: "0".repeat(64),
        summary: { stored: 30, result: 5, inserted: 0, updated: 0, removed: 25, removedKeys: [] },
      }),
    ).toContain("is held and nothing was written. It would leave 5 of 30 rows (25 removed)");
    expect(
      describeSourceRun("updates", {
        outcome: "dry-run",
        counts,
        wouldHold: true,
        removedKeys: [],
      }),
    ).toContain("would be held for a person's decision");
  });
});
