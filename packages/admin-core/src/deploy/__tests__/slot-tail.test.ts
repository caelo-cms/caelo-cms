// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a Stage's levelling of the other staging slot runs in a
 * request: a build carrier waits for it after recording the order's outcome
 * (the person waiting is answered first); without a carrier the Stage's own
 * request waits for it.
 */

import { describe, expect, it } from "bun:test";
import { describeStageRun, type StageStatusRun } from "@caelo-cms/shared";
import { awaitSlotTail, collectSlotTail, startSlotTail } from "../slot-tail.js";

describe("a Stage's tail", () => {
  it("is waited for by the Stage's own request when no carrier collects it", async () => {
    let done = false;
    const inline = startSlotTail("run-inline", async () => {
      await Bun.sleep(5);
      done = true;
    });
    expect(inline).not.toBeNull();
    await inline;
    expect(done).toBe(true);
  });

  it("is waited for by the carrier, after it recorded the outcome", async () => {
    let done = false;
    collectSlotTail("run-carried");
    const inline = startSlotTail("run-carried", async () => {
      await Bun.sleep(5);
      done = true;
    });
    expect(inline).toBeNull();
    expect(done).toBe(false);
    await awaitSlotTail("run-carried");
    expect(done).toBe(true);
    // Collected once: a later Stage with that id is waited for inline again.
    expect(startSlotTail("run-carried", async () => undefined)).not.toBeNull();
  });

  it("never fails the request that waits for it", async () => {
    await startSlotTail("run-failing", async () => {
      throw new Error("the slot could not be levelled");
    });
  });
});

describe("a Stage that waits for its slot", () => {
  it("says why in its status", () => {
    const run: StageStatusRun = {
      runId: "r",
      targetName: "staging",
      status: "running",
      phase: "preparing",
      pagesDone: null,
      pagesTotal: null,
      startedAt: "2026-12-18T10:00:00.000Z",
      finishedAt: null,
      elapsedMs: 12_000,
      error: null,
      failedPhase: null,
      eta: null,
      etaUnavailable: null,
      waitingFor:
        "the previous Stage (build b) is still bringing the other staging slot (a) up to date; this Stage starts as soon as it is done",
    };
    expect(describeStageRun(run)).toContain(
      "Waiting before the build (12 s so far): the previous Stage (build b) is still bringing the other staging slot (a) up to date",
    );
  });
});
