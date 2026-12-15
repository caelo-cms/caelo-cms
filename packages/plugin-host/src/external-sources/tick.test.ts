// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — when a source is due, and when a result is held. The runs
 * themselves are covered against a database (sources.integration.test.ts).
 */

import { describe, expect, it } from "bun:test";
import { sourceResultHeld } from "../source-sync.js";
import { sourceDueAt } from "./tick.js";

const at = (iso: string) => new Date(iso);

describe("sourceDueAt (#1990)", () => {
  it("is due at once for a source that never ran", () => {
    expect(sourceDueAt({ schedule: "17 * * * *" }, null)).toEqual(new Date(0));
  });

  it("is due at the schedule's next occurrence after the last run", () => {
    const due = sourceDueAt({ schedule: "17 * * * *" }, at("2026-03-01T10:17:20Z")) as Date;
    expect(due.getUTCMinutes()).toBe(17);
    expect(due.getTime() - at("2026-03-01T10:17:20Z").getTime()).toBeGreaterThan(14 * 60_000);
    expect(due.getTime() - at("2026-03-01T10:17:20Z").getTime()).toBeLessThanOrEqual(60 * 60_000);
  });

  it("holds 15 minutes for a schedule that asks for less", () => {
    const due = sourceDueAt({ schedule: "* * * * *" }, at("2026-03-01T10:00:00Z")) as Date;
    expect(due.getTime() - at("2026-03-01T10:00:00Z").getTime()).toBeGreaterThanOrEqual(
      14 * 60_000,
    );
  });

  it("names the problem of a schedule that cannot be parsed", () => {
    expect(sourceDueAt({ schedule: "61 * * * *" }, null)).toMatchObject({
      problem: expect.stringContaining("minute"),
    });
  });
});

describe("sourceResultHeld (#1990)", () => {
  it("holds an empty result at any size", () => {
    expect(sourceResultHeld({ stored: 1, result: 0, removed: 1 })).toBe(true);
    expect(sourceResultHeld({ stored: 5000, result: 0, removed: 5000 })).toBe(true);
  });

  it("holds a result that removes more than half of at least 20 rows", () => {
    expect(sourceResultHeld({ stored: 20, result: 9, removed: 11 })).toBe(true);
    expect(sourceResultHeld({ stored: 20, result: 10, removed: 10 })).toBe(false);
    expect(sourceResultHeld({ stored: 1000, result: 499, removed: 501 })).toBe(true);
  });

  it("lets a small table shrink and never holds a result that removes nothing", () => {
    expect(sourceResultHeld({ stored: 19, result: 1, removed: 18 })).toBe(false);
    expect(sourceResultHeld({ stored: 0, result: 0, removed: 0 })).toBe(false);
    expect(sourceResultHeld({ stored: 100, result: 300, removed: 0 })).toBe(false);
  });
});
