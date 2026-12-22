// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 review — a Stage's steps before its build are measured timings the
 * Stage flow hands its build out of band; no caller of `deploy.trigger`
 * (the AI included) can set them.
 */

import { describe, expect, it } from "bun:test";
import { triggerDeployOp } from "../ops/deploy-trigger.js";
import { buildWithStagePhases, stagePhasesOfThisBuild } from "./stage-phases-of-build.js";

describe("stage phases reach the build out of band (#1875)", () => {
  it("deploy.trigger refuses stagePhases as an input", () => {
    const parsed = triggerDeployOp.input.safeParse({
      targetName: "staging",
      stagePhases: [{ phase: "merge", ms: 1 }],
    });
    expect(parsed.success).toBe(false);
  });

  it("the build inside the Stage flow's scope sees the Stage's steps, across awaits", async () => {
    const phases = [{ phase: "merge", ms: 12 }];
    const seen = await buildWithStagePhases(phases, async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 1));
      return stagePhasesOfThisBuild();
    });
    expect(seen).toEqual(phases);
  });

  it("a build outside a Stage records none", () => {
    expect(stagePhasesOfThisBuild()).toEqual([]);
  });
});
