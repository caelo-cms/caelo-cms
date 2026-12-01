// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — the per-flow budget check (scripts/scale-gate/flow-budget.ts):
 * what fails the gate and what does not.
 */

import { describe, expect, it } from "bun:test";
import { checkFlowBudgets, type FlowBudgets, recordFlowBudgets } from "./scale-gate/flow-budget.ts";

const budgets: FlowBudgets = {
  pages: [100, 1000],
  flows: {
    "editor load": { statements: 300, buffers: 2000, growth: "flat", noise: 0.05 },
    stage: {
      statements: 2000,
      buffers: 30_000,
      growth: "pages",
      perPage: { statements: 2, buffers: 100 },
      noise: 0.05,
    },
    "agent reads": {
      statements: 700,
      buffers: 4000,
      growth: "flat",
      noise: 0.05,
      notFlat: "FIXME(#1853) the unbounded instance list",
      // (720 - 700) / 900 pages and (36,000 - 4,000) / 900 pages, rounded up.
      perPage: { statements: 0.03, buffers: 35.6 },
    },
  },
};
const small = {
  "editor load": { statements: 300, buffers: 2000 },
  stage: { statements: 2000, buffers: 30_000 },
  "agent reads": { statements: 700, buffers: 4000 },
};
const large = {
  "editor load": { statements: 300, buffers: 2100 },
  stage: { statements: 3800, buffers: 120_000 },
  "agent reads": { statements: 720, buffers: 36_000 },
};

describe("flow budget (#1853)", () => {
  it("passes when every flow is within its budget and its growth bar", () => {
    expect(checkFlowBudgets(budgets, small, large).failures).toEqual([]);
  });

  it("fails a flow over its budget at the small size", () => {
    const f = checkFlowBudgets(
      budgets,
      { ...small, "editor load": { statements: 350, buffers: 2000 } },
      { ...large, "editor load": { statements: 350, buffers: 2100 } },
    ).failures;
    expect(f).toHaveLength(1);
    expect(f[0]).toContain("editor load: 350 statements at 100 pages, budget 300");
  });

  it("fails a flat flow that grows with the site, by statements or by buffers", () => {
    const bySt = checkFlowBudgets(budgets, small, {
      ...large,
      "editor load": { statements: 360, buffers: 2000 },
    }).failures;
    expect(bySt[0]).toContain("editor load: grows with the site");
    const byBuf = checkFlowBudgets(budgets, small, {
      ...large,
      "editor load": { statements: 300, buffers: 9000 },
    }).failures;
    expect(byBuf[0]).toContain("buffers 2000 → 9000");
  });

  it("holds a page-rebuilding flow to its statements and buffers per added page", () => {
    const f = checkFlowBudgets(budgets, small, {
      ...large,
      stage: { statements: 11_000, buffers: 120_000 },
    }).failures;
    expect(f).toEqual(["stage: 11000 statements at 1000 pages, budget 2000 + 2 per added page"]);
  });

  it("only shrinks: a notFlat flow that is flat now, and a flow well below its budget, must be recorded", () => {
    const flat = checkFlowBudgets(budgets, small, {
      ...large,
      "agent reads": { statements: 700, buffers: 4000 },
    }).failures;
    expect(flat[0]).toContain("agent reads: costs the same at 1000 pages now");
    const lower = checkFlowBudgets(
      budgets,
      { ...small, "editor load": { statements: 200, buffers: 1500 } },
      { ...large, "editor load": { statements: 200, buffers: 1500 } },
    ).failures;
    expect(lower[0]).toContain("well below the budget of 300");
  });

  it("holds a notFlat flow to what it adds per page today", () => {
    const f = checkFlowBudgets(budgets, small, {
      ...large,
      "agent reads": { statements: 720, buffers: 90_000 },
    }).failures;
    expect(f).toEqual([
      "agent reads: 90000 buffers at 1000 pages, budget 4000 + 35.6 per added page",
    ]);
    const { perPage: _none, ...unrecorded } = budgets.flows["agent reads"] ?? budgets.flows.stage;
    expect(
      checkFlowBudgets(
        { ...budgets, flows: { ...budgets.flows, "agent reads": unrecorded as never } },
        small,
        large,
      ).failures,
    ).toEqual(["agent reads: a notFlat flow needs perPage in its budget (--record)"]);
  });

  it("allows the plugin host's timed work on top of the noise, and no more", () => {
    // A heartbeat and a consumer retry in the same flow: 22 statements.
    const within = { ...small, "editor load": { statements: 322, buffers: 2100 } };
    expect(checkFlowBudgets(budgets, within, large).failures).toEqual([]);
    expect(
      checkFlowBudgets(budgets, small, {
        ...large,
        "editor load": { statements: 344, buffers: 2100 },
      }).failures,
    ).toEqual([]);
  });

  it("fails a flow that was not measured, has no budget, or failed", () => {
    const { "editor load": _gone, ...withoutEditor } = small;
    expect(checkFlowBudgets(budgets, withoutEditor, large).failures[0]).toContain(
      "editor load: not measured at 100 pages",
    );
    expect(
      checkFlowBudgets(budgets, { ...small, "new flow": { statements: 1, buffers: 1 } }, large)
        .failures[0],
    ).toContain("new flow: measured but has no budget");
    expect(
      checkFlowBudgets(
        budgets,
        { ...small, stage: { statements: 2000, buffers: 30_000, note: "failed: build" } },
        large,
      ).failures[0],
    ).toContain("stage: failed at 100 pages");
  });

  it("records the small size's numbers and a page flow's growth, keeping the decisions", () => {
    const recorded = recordFlowBudgets(budgets, [100, 1000], small, large);
    expect(recorded.flows.stage).toEqual({
      statements: 2000,
      buffers: 30_000,
      growth: "pages",
      perPage: { statements: 2, buffers: 100 },
      noise: 0.05,
    });
    expect(recorded.flows["agent reads"]?.notFlat).toContain("FIXME(#1853)");
    expect(recorded.flows["agent reads"]?.perPage).toEqual({ statements: 0.03, buffers: 35.6 });
    expect(recordFlowBudgets(null, [100, 1000], small, large).flows["editor load"]).toEqual({
      statements: 300,
      buffers: 2000,
      growth: "flat",
      noise: 0.05,
    });
  });
});
