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
  it("is the schedule's next occurrence, at least 14 minutes after the last run started", () => {
    const at = (iso: string) => new Date(iso);
    const hourly = new Cron("17 * * * *", { paused: true, timezone: "UTC" });
    expect(nextSourceRun(hourly, at("2026-03-01T10:17:05Z"))).toEqual(at("2026-03-01T11:17:00Z"));
    // A run that started late still leaves the next occurrence its turn.
    expect(nextSourceRun(hourly, at("2026-03-01T10:40:00Z"))).toEqual(at("2026-03-01T11:17:00Z"));
    // A quarter-hourly source runs every quarter of an hour, though each
    // run starts some seconds after its occurrence.
    const quarterly = new Cron("*/15 * * * *", { paused: true, timezone: "UTC" });
    expect(nextSourceRun(quarterly, at("2026-03-01T10:00:20Z"))).toEqual(
      at("2026-03-01T10:15:00Z"),
    );
    quarterly.stop();
    // A stored schedule an older check accepted cannot fetch every five
    // minutes: its runs start at least EXTERNAL_SOURCE_MIN_GAP_MINUTES apart.
    const eager = new Cron("*/5 * * * *", { paused: true, timezone: "UTC" });
    const next = nextSourceRun(eager, at("2026-03-01T10:00:03Z")) as Date;
    expect(next).toEqual(at("2026-03-01T10:15:00Z"));
    expect(next.getTime() - at("2026-03-01T10:00:03Z").getTime()).toBeGreaterThanOrEqual(
      EXTERNAL_SOURCE_MIN_GAP_MINUTES * 60_000,
    );
    hourly.stop();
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
