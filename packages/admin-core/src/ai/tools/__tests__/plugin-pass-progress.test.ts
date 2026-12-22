// SPDX-License-Identifier: MPL-2.0

/**
 * #1998 — get_plugin says how far a plugin's draft-feed pass is and when
 * it is expected to end, and what that means for a Stage, so the AI can
 * tell the operator without asking anything.
 */

import { describe, expect, it } from "bun:test";
import { pluginBackgroundLines } from "../operator-dashboard-tools.js";

const quiet = { since: null, calls: 0, totalMs: 0, ops: [] };

describe("get_plugin's line for a draft-feed pass (#1998)", () => {
  it("names the progress, the expected end and what waits for it", () => {
    const end = new Date(Date.now() + 25 * 60_000).toISOString();
    const [line] = pluginBackgroundLines(
      {
        consumerBackoff: null,
        consumerRebuild: {
          resumable: true,
          since: "2026-12-13T10:00:00.000Z",
          done: 120_000,
          total: 1_900_000,
          reason: "new",
          expectedEndAt: end,
        },
        callCost: quiet,
      },
      "consent-manager",
    );
    // The wording of the Stage audit's wait, not the reason's enum.
    expect(line).toContain(
      "consent-manager is re-reading every draft item after its activation, 120000 of 1900000 done",
    );
    expect(line).toMatch(/expected to end in about 2[45] min \(by \d{4}-\d\d-\d\d \d\d:\d\d UTC\)/);
    expect(line).toContain("a Stage's quality check waits for it");
    expect(line).toContain("no second Stage needed");
  });

  it("says the end is estimated after the first chunk while it cannot say yet", () => {
    const [line] = pluginBackgroundLines(
      {
        consumerBackoff: null,
        consumerRebuild: {
          resumable: false,
          since: "2026-12-13T10:00:00.000Z",
          done: 0,
          total: 50_000,
          reason: "version",
          expectedEndAt: null,
        },
        callCost: quiet,
      },
      "international-site",
    );
    expect(line).toContain(
      "international-site is re-reading every draft item for its new version, 0 of 50000 done (its end is estimated after its first chunk)",
    );
  });

  it("says a rebuild that is not a draft pass (a publish-now table's) rebuilds, without a pass's words", () => {
    const [line] = pluginBackgroundLines(
      {
        consumerBackoff: null,
        consumerRebuild: {
          resumable: false,
          since: "2026-12-13T10:00:00.000Z",
          done: 0,
          total: 0,
          reason: null,
          expectedEndAt: null,
        },
        callCost: quiet,
      },
      "comments",
    );
    expect(line).toStartWith("change consumer rebuilding (last progress");
    expect(line).not.toContain("draft item");
  });
});
