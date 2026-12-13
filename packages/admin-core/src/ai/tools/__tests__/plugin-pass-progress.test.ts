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
    const [line] = pluginBackgroundLines({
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
    });
    expect(line).toContain("re-reading every draft item (new): 120000 of about 1900000 items done");
    expect(line).toMatch(/expected to end in about 2[45] min \(by \d{4}-\d\d-\d\d \d\d:\d\d UTC\)/);
    expect(line).toContain("a Stage's quality check waits for it");
    expect(line).toContain("no second Stage needed");
  });

  it("says the end is estimated after the first chunk while it cannot say yet", () => {
    const [line] = pluginBackgroundLines({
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
    });
    expect(line).toContain("0 of about 50000 items done, end estimated after its first chunk");
  });
});
