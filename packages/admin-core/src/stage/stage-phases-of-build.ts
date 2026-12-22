// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 review — the steps of a Stage that ran before its build (selecting
 * the chats, classifying, merging), which the build's run records first in
 * its `phase_timings` as `stage.<step>` (#1873).
 *
 * They are measured timings, so no caller of `deploy.trigger` (whose actor
 * scope includes the AI) may write them: they are carried in an
 * AsyncLocalStorage instead of an op input, like the merge's reference
 * check (`references-checked-by-build.ts`). Only the Stage flow in this
 * process sets them, around the one `deploy.trigger` it runs.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { PhaseTiming } from "@caelo-cms/shared";

const stagePhases = new AsyncLocalStorage<readonly PhaseTiming[]>();

/**
 * Run the Stage flow's build `fn`: the build records `phases` (the Stage's
 * own steps before it) first. Only the Stage flow calls this.
 */
export function buildWithStagePhases<T>(
  phases: readonly PhaseTiming[],
  fn: () => Promise<T>,
): Promise<T> {
  return stagePhases.run(phases, fn);
}

/** The Stage's steps before the build running in this async chain; none outside a Stage. */
export function stagePhasesOfThisBuild(): readonly PhaseTiming[] {
  return stagePhases.getStore() ?? [];
}
