// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (maintainer decision 2026-12-17) — a Stage the admin's own
 * child renders runs in its caller's request; only one that needs the
 * render job waits for a build carrier.
 */

import { describe, expect, it } from "bun:test";
import {
  decideStageRoute,
  RENDER_JOB_FROM_PAGES,
  SAMPLE_PAGES,
  type StageRouteFacts,
} from "./stage-route.js";

/** A 50,000-page site on the pipeline whose record staging serves, one page changed. */
const ONE_PAGE: StageRouteFacts = {
  stagingTargets: 1,
  lastStagedPages: 50_000,
  pendingPages: 1,
  rebuildAll: false,
  onPipeline: true,
  recordUnusable: null,
  unfollowed: null,
  readers: 1,
};

describe("decideStageRoute", () => {
  it("builds a one-page Stage of a 50,000-page site in the caller's request", () => {
    const route = decideStageRoute(ONE_PAGE);
    expect(route.inRequest).toBe(true);
    expect(route.why).toContain("reach about 1 of 50,001 pages");
  });

  it("builds any Stage of a site below the render job's threshold in the caller's request", () => {
    for (const facts of [
      { ...ONE_PAGE, lastStagedPages: 2_001 - 600, rebuildAll: true },
      { ...ONE_PAGE, lastStagedPages: 5, recordUnusable: "Caelo was updated since the last Stage" },
      {
        ...ONE_PAGE,
        lastStagedPages: 100,
        onPipeline: false,
        unfollowed: "a theme change reaches every page",
      },
    ]) {
      expect(decideStageRoute(facts).inRequest).toBe(true);
    }
    // The bound counts the pages the chats add and the sample check's pages.
    const edge = RENDER_JOB_FROM_PAGES - SAMPLE_PAGES - 10;
    expect(
      decideStageRoute({ ...ONE_PAGE, lastStagedPages: edge, pendingPages: 9, rebuildAll: true })
        .inRequest,
    ).toBe(true);
    expect(
      decideStageRoute({ ...ONE_PAGE, lastStagedPages: edge, pendingPages: 10, rebuildAll: true })
        .inRequest,
    ).toBe(false);
  });

  it("sends a Stage that renders every page of a large site, or many of them, to the carrier", () => {
    const cases: [Partial<StageRouteFacts>, string][] = [
      [{ lastStagedPages: null }, "the first Stage builds every page"],
      [{ rebuildAll: true }, "Build everything again"],
      [{ recordUnusable: "Caelo was updated since the last Stage" }, "Caelo was updated"],
      [{ unfollowed: "a theme change reaches every page" }, "theme change"],
      [{ readers: RENDER_JOB_FROM_PAGES - SAMPLE_PAGES }, "reach 1,495 pages or more"],
      [{ onPipeline: false }, "active plugin"],
      [{ stagingTargets: 2 }, "2 staging targets"],
    ];
    for (const [change, why] of cases) {
      const route = decideStageRoute({ ...ONE_PAGE, ...change });
      expect([why, route.inRequest]).toEqual([why, false]);
      expect(route.why).toContain(why);
    }
  });

  it("renders in the admin's own child exactly below the render job's threshold", () => {
    expect(
      decideStageRoute({ ...ONE_PAGE, readers: RENDER_JOB_FROM_PAGES - SAMPLE_PAGES - 1 })
        .inRequest,
    ).toBe(true);
    expect(
      decideStageRoute({ ...ONE_PAGE, readers: RENDER_JOB_FROM_PAGES - SAMPLE_PAGES }).inRequest,
    ).toBe(false);
  });
});
