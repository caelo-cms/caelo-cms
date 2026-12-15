// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — an external source's schedule: at most every 15 minutes, checked
 * when a plugin is reviewed and held again by the run's own cadence; and
 * the capability a declared source needs.
 */

import { describe, expect, it } from "bun:test";
import { Cron } from "croner";
import {
  EXTERNAL_SOURCE_MIN_GAP_MINUTES,
  externalSourceScheduleProblem,
  nextSourceRun,
  validateInstallationPolicy,
  validateManifest,
} from "./index.js";

const source = {
  name: "updates",
  description: "Updates of an outside feed.",
  url: "https://example.org/updates.json",
  schedule: "17 * * * *",
  maxBytes: 100_000,
  operation: "read_updates",
  fills: "updates",
  key: "entry_id",
  mode: "mirror",
  maxRows: 100,
};
const manifest = (over: Record<string, unknown> = {}) => ({
  slug: "updates-feed",
  version: "1.0.0",
  tier: 1,
  manifestFormat: 2,
  tables: {
    updates: {
      description: "Updates.",
      columns: { entry_id: "string", title: "text" },
      direction: { adminOnly: { draft: false } },
      indexes: [["entry_id"]],
    },
  },
  operations: ["read_updates"],
  requestedCapabilities: ["external_data"],
  capabilityReasons: { external_data: "Show the updates of our public feed" },
  externalSources: [source],
  ...over,
});
const hints = (m: unknown, opts?: Parameters<typeof validateManifest>[1]) =>
  validateManifest(m, opts).failures.map((f) => `${f.kind}: ${f.hint}`);

describe("externalSourceScheduleProblem (#1990)", () => {
  it.each(["17 * * * *", "@hourly", "*/15 * * * *", "0 6 * * 1", "0,30 * * * *", "@daily"])(
    "accepts %s",
    (schedule) => {
      expect(externalSourceScheduleProblem(schedule)).toBeNull();
    },
  );

  it.each([
    ["* * * * *", "fetches every 1 minute(s)"],
    ["*/5 * * * *", "fetches every 5 minute(s)"],
    ["0,10 * * * *", "fetches every 10 minute(s)"],
    ["*/30 * * * * *", "fetches every 1 minute(s)"],
    ["0 9,9 * * *", null],
    ["61 * * * *", "is not a pattern the scheduler accepts"],
    ["soon", "is not a pattern the scheduler accepts"],
  ])("judges %s", (schedule, problem) => {
    const found = externalSourceScheduleProblem(schedule);
    if (problem === null) expect(found).toBeNull();
    else expect(found).toContain(problem);
  });
});

describe("nextSourceRun (#1990)", () => {
  const at = (iso: string) => new Date(iso);
  const cron = (pattern: string) => new Cron(pattern, { paused: true, timezone: "UTC" });

  it("is the schedule's next occurrence after the last run started", () => {
    const hourly = cron("17 * * * *");
    expect(nextSourceRun(hourly, at("2026-03-01T10:17:05Z"))).toEqual(at("2026-03-01T11:17:00Z"));
    // A run that started late still leaves the next occurrence its turn.
    expect(nextSourceRun(hourly, at("2026-03-01T10:40:00Z"))).toEqual(at("2026-03-01T11:17:00Z"));
    hourly.stop();
  });

  it("serves every occurrence of a quarter-hourly source on a tick that runs minutes late", () => {
    const quarterly = cron("*/15 * * * *");
    // Ticks at :02, :07, :12, :17 …: the run for 10:00 started at 10:02.
    const next = nextSourceRun(quarterly, at("2026-03-01T10:02:00Z")) as Date;
    // Due for the 10:15 occurrence (at 10:16, the gap), not skipped to 10:30.
    expect(next).toEqual(at("2026-03-01T10:16:00Z"));
    // The tick at 10:17 runs it; from there the 10:30 occurrence is next.
    expect(nextSourceRun(quarterly, at("2026-03-01T10:17:00Z"))).toEqual(
      at("2026-03-01T10:31:00Z"),
    );
    // A run that started within seconds of its occurrence is due at the next one.
    expect(nextSourceRun(quarterly, at("2026-03-01T10:00:20Z"))).toEqual(
      at("2026-03-01T10:15:00Z"),
    );
    quarterly.stop();
  });

  it("keeps the runs of a stored schedule that asks for more at least the gap apart", () => {
    // An older check accepted every five minutes: the gap decides, not the pattern.
    const eager = cron("*/5 * * * *");
    const from = at("2026-03-01T10:00:03Z");
    const next = nextSourceRun(eager, from) as Date;
    expect(next.getTime() - from.getTime()).toBe(EXTERNAL_SOURCE_MIN_GAP_MINUTES * 60_000);
    eager.stop();
  });
});

describe("a manifest with an external source (#1990)", () => {
  it("passes with the grant and a schedule of at most every 15 minutes", () => {
    expect(hints(manifest())).toEqual([]);
  });

  it("is refused for a schedule that fetches too often, in every review", () => {
    const eager = manifest({ externalSources: [{ ...source, schedule: "*/5 * * * *" }] });
    expect(hints(eager)[0]).toContain(
      `source-schedule: external source "updates": schedule "*/5 * * * *" fetches every 5 minute(s)`,
    );
    // An artifact that is already approved loads; the run's cadence holds the gap.
    expect(hints(eager, { workerCron: "record" })).toEqual([]);
  });

  it("is refused without the external_data capability", () => {
    expect(hints(manifest({ requestedCapabilities: [], capabilityReasons: {} }))[0]).toContain(
      "manifest-cap-missing: manifest declares `externalSources` but does not request the `external_data` capability",
    );
  });

  it("goes through the Owner's installation review when a plugin is submitted at runtime", () => {
    const external = manifest({ tier: 2 });
    // plugins.submit takes no grants: the hint names the grant and the review.
    expect(hints(external).join("\n")).toContain(
      "`externalSources` needs the `external_data` grant",
    );
    expect(hints(external, { allowExternalCapabilities: true })).toEqual([]);
    expect(() => validateInstallationPolicy(external as never)).not.toThrow();
    expect(() =>
      validateInstallationPolicy({
        ...external,
        requestedCapabilities: [],
        capabilityReasons: {},
      } as never),
    ).toThrow("external_data");
  });
});
