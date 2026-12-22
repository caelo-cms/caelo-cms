// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — the per-flow budget check (scripts/scale-gate/flow-budget.ts):
 * what fails the gate and what does not. Every rule has a case that passes
 * and one that fails.
 */

import { describe, expect, it } from "bun:test";
import {
  checkFlowBudgets,
  type FlowBudgets,
  type MeasuredFlow,
  recordFlowBudgets,
} from "./scale-gate/flow-budget.ts";
import { WHOLE_INDEX_SHARE, wholeReadsOf } from "./scale-gate/whole-reads.ts";

const budgets: FlowBudgets = {
  pages: [100, 1000],
  flows: {
    "editor load": {
      statements: 300,
      buffers: 2000,
      growth: "flat",
      noise: 0.01,
      wholeReads: { small: [], large: ["page_types"] },
    },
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
      noise: 0.02,
      notFlat: "FIXME(#1853) the unbounded instance list",
      // (720 - 700) / 900 pages and (36,000 - 4,000) / 900 pages, rounded up.
      perPage: { statements: 0.03, buffers: 35.6 },
    },
  },
};
const small: Record<string, MeasuredFlow> = {
  "editor load": { statements: 300, buffers: 2000, wholeReads: [], undeclaredReads: [] },
  stage: { statements: 2000, buffers: 30_000 },
  "agent reads": { statements: 700, buffers: 4000, undeclaredReads: [] },
};
const large: Record<string, MeasuredFlow> = {
  "editor load": {
    statements: 300,
    buffers: 2200,
    wholeReads: ["page_types"],
    undeclaredReads: [],
  },
  stage: { statements: 3800, buffers: 120_000 },
  "agent reads": { statements: 720, buffers: 36_000, undeclaredReads: [] },
};
/** Every profile here recorded its undeclared reads (none), unless a case says otherwise. */
const withReads = (flows: Record<string, MeasuredFlow>): Record<string, MeasuredFlow> =>
  Object.fromEntries(
    Object.entries(flows).map(([name, f]) => [name, { undeclaredReads: [], ...f }]),
  );
const check = (s: Record<string, MeasuredFlow> = {}, l: Record<string, MeasuredFlow> = {}) =>
  checkFlowBudgets(budgets, withReads({ ...small, ...s }), withReads({ ...large, ...l })).failures;

describe("flow budget (#1853)", () => {
  it("passes when every flow is within its budget and its growth bar", () => {
    expect(check()).toEqual([]);
  });

  it("holds the small size to the budget within the flow's own noise, and no further", () => {
    // 1 % of 300 statements, 2 % of 2,000 buffers.
    const within = { statements: 303, buffers: 2040, wholeReads: [] };
    expect(
      check({ "editor load": within }, { "editor load": { ...within, buffers: 2200 } }),
    ).toEqual([]);
    // A heartbeat's seven statements are not noise: there is no flat allowance.
    expect(
      check(
        { "editor load": { statements: 307, buffers: 2000, wholeReads: [] } },
        { "editor load": { statements: 307, buffers: 2200, wholeReads: [] } },
      ),
    ).toEqual(["editor load: 307 statements at 100 pages, budget 300"]);
    expect(
      check(
        { "editor load": { statements: 300, buffers: 2100, wholeReads: [] } },
        { "editor load": { statements: 300, buffers: 2200, wholeReads: [] } },
      ),
    ).toEqual(["editor load: 2100 buffers at 100 pages, budget 2000"]);
  });

  it("fails a flat flow that grows with the site, by statements or by buffers", () => {
    expect(check({}, { "editor load": { statements: 304, buffers: 2000 } })[0]).toContain(
      "editor load: grows with the site: statements 300 → 304",
    );
    // A quarter more buffers at ten times the pages is deeper indexes
    // (2,500, and 2 % noise on top); more than that follows the site.
    expect(check({}, { "editor load": { statements: 300, buffers: 2540 } })).toEqual([]);
    expect(check({}, { "editor load": { statements: 300, buffers: 2600 } })[0]).toContain(
      "buffers 2000 → 2600",
    );
  });

  it("#1853: fails a whole read through an index (a partial index read whole) at both sizes", () => {
    // The regression: an uncapped `count(*) … WHERE deleted_at IS NULL` added
    // to a page load. Each flow starts vacuumed, so the planner reads the
    // partial index on live rows (index only, or as a bitmap) instead of
    // the table: no sequential scan, every entry of the index.
    const measured = (instances: number): string[] =>
      wholeReadsOf(
        [],
        new Map([["public.content_instances", instances]]),
        [
          {
            table: "public.content_instances",
            index: "public.content_instances_shared_first_idx",
            entriesRead: instances,
            scans: 1,
          },
          // A lookup by key: one entry of the primary key.
          { table: "public.pages", index: "public.pages_pkey", entriesRead: 1, scans: 1 },
        ],
        new Map([
          ["public.content_instances_shared_first_idx", instances],
          ["public.pages_pkey", instances / 10],
        ]),
      ).tables;
    expect(measured(16_000)).toEqual(["content_instances"]);
    expect(measured(168_000)).toEqual(["content_instances"]);
    const at = (instances: number) => ({
      statements: 300,
      buffers: 2000,
      wholeReads: measured(instances),
    });
    expect(check({ "editor load": at(16_000) })).toEqual([
      "editor load: reads content_instances whole at 100 pages, which it did not before",
    ]);
    expect(check({}, { "editor load": { ...at(168_000), buffers: 2200 } })).toEqual([
      "editor load: reads content_instances whole at 1000 pages, which it did not before",
    ]);
    // A small index is not named: the planner reads it by choice.
    expect(
      wholeReadsOf(
        [],
        new Map(),
        [
          {
            table: "public.page_types",
            index: "public.page_types_pkey",
            entriesRead: 40,
            scans: 1,
          },
        ],
        new Map([["public.page_types_pkey", 40]]),
      ).tables,
    ).toEqual([]);
  });

  it("#1853 review: judges an index per scan, not by the flow's sum of lookups", () => {
    const entries = new Map([["public.draft_pending_entities_branch_idx", 2000]]);
    const reads = (entriesRead: number, scans: number) =>
      wholeReadsOf(
        [],
        new Map(),
        [
          {
            table: "public.draft_pending_entities",
            index: "public.draft_pending_entities_branch_idx",
            entriesRead,
            scans,
          },
        ],
        entries,
      );
    // The translation step's plugin overlay read: 72 lookups of a branch's
    // pending rows, 1 + 2 + … as the branch grows, 2,418 entries in all.
    // More than the index holds, and no scan read it whole.
    expect(reads(2418, 72)).toEqual({ tables: [], indexes: [] });
    // One scan over the whole index is a whole read, named with its index.
    expect(reads(2000, 1)).toEqual({
      tables: ["draft_pending_entities"],
      indexes: [
        {
          table: "public.draft_pending_entities",
          index: "public.draft_pending_entities_branch_idx",
          entriesRead: 2000,
          scans: 1,
          entries: 2000,
        },
      ],
    });
    // So is each of several scans that read it whole.
    expect(reads(6000, 3).tables).toEqual(["draft_pending_entities"]);
    // Nearly whole: the flow removed a few rows before it read the index.
    expect(reads(Math.ceil(2000 * WHOLE_INDEX_SHARE), 1).tables).toEqual([
      "draft_pending_entities",
    ]);
  });

  it("#1853 review: measures an index against its entries counted, not against the estimate", () => {
    // `pg_class.reltuples` after a VACUUM that skipped the index is
    // ANALYZE's sample estimate, here above the 3,000 live entries.
    const whole = (entries: number) =>
      wholeReadsOf(
        [],
        new Map(),
        [{ table: "public.pages", index: "public.pages_live_idx", entriesRead: 3000, scans: 1 }],
        new Map([["public.pages_live_idx", entries]]),
      ).tables;
    expect(whole(3000)).toEqual(["pages"]);
    // Measured against the estimate, the same whole read would pass unseen.
    expect(whole(4000)).toEqual([]);
    // An index that was not counted (its table is under the minimum) is not judged.
    expect(
      wholeReadsOf(
        [],
        new Map(),
        [{ table: "public.pages", index: "public.pages_live_idx", entriesRead: 3000, scans: 1 }],
        new Map(),
      ).tables,
    ).toEqual([]);
  });

  it("fails a whole-table read the budget does not name, by table", () => {
    expect(
      check({ "editor load": { statements: 300, buffers: 2000, wholeReads: ["pages"] } }),
    ).toEqual(["editor load: reads pages whole at 100 pages, which it did not before"]);
    expect(
      check(
        {},
        {
          "editor load": { statements: 300, buffers: 2200, wholeReads: ["page_types", "modules"] },
        },
      ),
    ).toEqual(["editor load: reads modules whole at 1000 pages, which it did not before"]);
    // A listed table that is no longer read whole is not a failure.
    expect(
      check({}, { "editor load": { statements: 300, buffers: 2200, wholeReads: [] } }),
    ).toEqual([]);
  });

  it("keeps a whole read's reason only while its table is listed", () => {
    const why = (wholeReadsWhy: Record<string, string>): FlowBudgets => ({
      ...budgets,
      flows: {
        ...budgets.flows,
        "editor load": {
          ...(budgets.flows["editor load"] as FlowBudgets["flows"][string]),
          wholeReadsWhy,
        },
      },
    });
    const withReason = why({ page_types: "FIXME(#1) the whole-site ask" });
    expect(checkFlowBudgets(withReason, small, large).failures).toEqual([]);
    expect(
      recordFlowBudgets(withReason, [100, 1000], [{ small, large }]).flows["editor load"]
        ?.wholeReadsWhy,
    ).toEqual({
      page_types: "FIXME(#1) the whole-site ask",
    });
    expect(checkFlowBudgets(why({ modules: "gone" }), small, large).failures).toEqual([
      "editor load: wholeReadsWhy names modules, which its wholeReads no longer list: remove the reason",
    ]);
  });

  it("holds a page-rebuilding flow to its growth per added page, from above and from below", () => {
    expect(check({}, { stage: { statements: 11_000, buffers: 120_000 } })).toEqual([
      "stage: 11000 statements at 1000 pages, budget 2000 + 2 per added page",
    ]);
    expect(check({}, { stage: { statements: 3800, buffers: 150_000 } })).toEqual([
      "stage: 150000 buffers at 1000 pages, budget 30000 + 100 per added page",
    ]);
    // A Stage that did a tenth of its work is not a pass.
    expect(check({}, { stage: { statements: 2200, buffers: 40_000 } })[0]).toContain(
      "stage: 2200 statements at 1000 pages is well below 2000 + 2 per added page",
    );
    // Within the noise of what it adds per page.
    expect(check({}, { stage: { statements: 3700, buffers: 118_000 } })).toEqual([]);
  });

  it("holds a notFlat flow to what it adds per page today", () => {
    expect(check({}, { "agent reads": { statements: 720, buffers: 90_000 } })).toEqual([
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

  it("takes a flow off the notFlat list only when it is flat with room to spare", () => {
    // Flat with half the allowance (1 % statements, an eighth more buffers
    // and 2 % noise on them): the entry must go.
    expect(check({}, { "agent reads": { statements: 705, buffers: 4400 } })[0]).toContain(
      "agent reads: costs the same at 1000 pages now: remove its notFlat entry",
    );
    // Between "clearly flat" and "grows": neither message. The same
    // numbers can never ask for removal in one run and fail as growing in
    // the next, because the two bars are half the allowance apart.
    expect(check({}, { "agent reads": { statements: 710, buffers: 4900 } })).toEqual([]);
    const withoutEntry: FlowBudgets = {
      ...budgets,
      flows: {
        ...budgets.flows,
        "agent reads": { statements: 700, buffers: 4000, growth: "flat", noise: 0.02 },
      },
    };
    for (const l of [
      { statements: 705, buffers: 4400 },
      { statements: 710, buffers: 4900 },
    ]) {
      expect(
        checkFlowBudgets(withoutEntry, small, {
          ...large,
          "agent reads": { ...l, undeclaredReads: [] },
        }).failures,
      ).toEqual([]);
    }
  });

  it("only shrinks: a flow well below its budget must be recorded", () => {
    const lower = { statements: 280, buffers: 1500, wholeReads: [] };
    expect(check({ "editor load": lower }, { "editor load": lower })[0]).toContain(
      "editor load: 280 statements at 100 pages is well below the budget of 300",
    );
  });

  it("fails a flat flow that ran an operation which wrote nothing and is not declared readOnly", () => {
    // An operation that writes on other calls passes; the flow keeps its numbers.
    expect(
      check({
        "editor load": { ...small["editor load"], undeclaredReads: ["auth.resolve_session"] },
      } as Record<string, MeasuredFlow>),
    ).toEqual([]);
    expect(
      check(
        {},
        {
          "editor load": {
            statements: 300,
            buffers: 2200,
            wholeReads: ["page_types"],
            undeclaredReads: ["pages.list", "auth.resolve_session"],
          },
        },
      ),
    ).toEqual([
      "editor load: pages.list wrote nothing at 1000 pages and is not declared readOnly: declare it (query-api operation.ts `readOnly: true`) after checking that no call of it writes, or name it in WRITES_ON_OTHER_CALLS with why it writes",
    ]);
    // A flow listed as not flat yet is held to its growth instead.
    expect(
      check(
        {},
        { "agent reads": { statements: 720, buffers: 36_000, undeclaredReads: ["pages.list"] } },
      ),
    ).toEqual([]);
    // A page-rebuilding flow writes by nature and is not held to it.
    expect(
      check({ stage: { statements: 2000, buffers: 30_000, undeclaredReads: ["pages.list"] } }),
    ).toEqual([]);
  });

  it("fails a flat flow whose profile did not record the undeclared reads", () => {
    const failures = checkFlowBudgets(
      budgets,
      { ...small, "editor load": { statements: 300, buffers: 2000, wholeReads: [] } },
      large,
    ).failures;
    expect(failures).toEqual([
      "editor load: the profile at 100 pages does not say which operations wrote nothing: start the admin with CAELO_UNDECLARED_READS_FILE and pass the same file to profile-flows.ts as --undeclared-reads",
    ]);
  });

  it("fails a flow that was not measured, has no budget, or failed", () => {
    const { "editor load": _gone, ...withoutEditor } = small;
    expect(checkFlowBudgets(budgets, withoutEditor, large).failures[0]).toContain(
      "editor load: not measured at 100 pages",
    );
    expect(check({ "new flow": { statements: 1, buffers: 1 } })[0]).toContain(
      "new flow: measured but has no budget",
    );
    // A failed flow fails once, with its reason; its numbers are not judged.
    expect(check({ stage: { statements: 20, buffers: 30, note: "failed: build" } })).toEqual([
      "stage: failed at 100 pages: failed: build",
    ]);
  });

  it("records the small size's numbers, whole reads and growth per page, keeping the decisions", () => {
    const recorded = recordFlowBudgets(budgets, [100, 1000], [{ small, large }]);
    expect(recorded.flows.stage).toEqual({
      statements: 2000,
      buffers: 30_000,
      growth: "pages",
      perPage: { statements: 2, buffers: 100 },
      noise: 0.05,
    });
    expect(recorded.flows["agent reads"]?.notFlat).toContain("FIXME(#1853)");
    expect(recorded.flows["agent reads"]?.perPage).toEqual({ statements: 0.03, buffers: 35.6 });
    expect(recorded.flows["editor load"]?.wholeReads).toEqual({ small: [], large: ["page_types"] });
    const noWholeReads = { ...large, "editor load": { ...large["editor load"], wholeReads: [] } };
    expect(
      recordFlowBudgets(null, [100, 1000], [{ small, large: noWholeReads }]).flows.stage,
    ).toEqual({
      statements: 2000,
      buffers: 30_000,
      growth: "flat",
      noise: 0.01,
    });
    // What it records passes its own check.
    expect(checkFlowBudgets(recorded, small, large).failures).toEqual([]);
  });

  it("records several runs: the highest counts, every whole read, and each flow's noise measured", () => {
    const again = {
      small: {
        ...small,
        "editor load": {
          statements: 300,
          buffers: 2300,
          wholeReads: ["modules"],
          undeclaredReads: [],
        },
        stage: { statements: 2050, buffers: 30_300 },
      },
      large: {
        ...large,
        stage: { statements: 3900, buffers: 121_000 },
      },
    };
    // `modules` is a whole read new at the small size: recorded with its reason.
    const withModulesWhy: FlowBudgets = {
      ...budgets,
      flows: {
        ...budgets.flows,
        "editor load": {
          ...(budgets.flows["editor load"] as FlowBudgets["flows"][string]),
          wholeReadsWhy: { modules: "FIXME(#1) the module picker" },
        },
      },
    };
    const recorded = recordFlowBudgets(withModulesWhy, [100, 1000], [{ small, large }, again]);
    // Statements repeat exactly: held exactly. Buffers spread 15 %.
    expect(recorded.flows["editor load"]).toEqual({
      statements: 300,
      buffers: 2300,
      growth: "flat",
      noise: 0.01,
      bufferNoise: 0.15,
      wholeReads: { small: ["modules"], large: ["page_types"] },
      wholeReadsWhy: { modules: "FIXME(#1) the module picker" },
    });
    // 2,000 and 2,050 statements: 2.5 %, rounded up; growth per page the
    // larger of (3,800 - 2,000) / 900 and (3,900 - 2,050) / 900.
    expect(recorded.flows.stage).toEqual({
      statements: 2050,
      buffers: 30_300,
      growth: "pages",
      perPage: { statements: 2.06, buffers: 100.8 },
      noise: 0.03,
      bufferNoise: 0.02,
    });
    // Each run passes what the runs recorded.
    expect(checkFlowBudgets(recorded, small, large).failures).toEqual([]);
    expect(checkFlowBudgets(recorded, again.small, again.large).failures).toEqual([]);
    // A failed run is no measurement.
    const failedRun = {
      small: { ...small, stage: { statements: 10, buffers: 10, note: "failed: build" } },
      large,
    };
    expect(
      recordFlowBudgets(budgets, [100, 1000], [failedRun, { small, large }]).flows.stage,
    ).toMatchObject({ statements: 2000, noise: 0.05 });
  });

  it("#1853 review: refuses to record a whole read the budget did not list and gives no reason for", () => {
    const readsModules = {
      small: { ...small, "editor load": { ...small["editor load"], wholeReads: ["modules"] } },
      large,
    };
    expect(() => recordFlowBudgets(budgets, [100, 1000], [readsModules])).toThrow(
      "editor load: reads modules whole at 100 pages, which the budget did not list",
    );
    // Listed at the large size only: still new at the small one.
    const readsPageTypes = {
      small: { ...small, "editor load": { ...small["editor load"], wholeReads: ["page_types"] } },
      large,
    };
    expect(() => recordFlowBudgets(budgets, [100, 1000], [readsPageTypes])).toThrow(
      "editor load: reads page_types whole at 100 pages",
    );
    // A flow new to the file has listed nothing.
    expect(() => recordFlowBudgets(null, [100, 1000], [{ small, large }])).toThrow(
      "editor load: reads page_types whole at 1000 pages",
    );
    // A table listed before at that size is recorded again without a reason.
    expect(
      recordFlowBudgets(budgets, [100, 1000], [{ small, large }]).flows["editor load"]?.wholeReads,
    ).toEqual({ small: [], large: ["page_types"] });
  });
});
