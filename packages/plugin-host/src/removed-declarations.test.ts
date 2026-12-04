// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 — an approved release that still declares a field #1843 removed
 * loads without it; the SDK keeps refusing it everywhere else.
 */

import { describe, expect, it } from "bun:test";
import { pluginManifest } from "@caelo-cms/plugin-sdk";
import {
  noteRunsWithout,
  pluginsRunningWithout,
  removedDeclarationsOf,
  resetRunsWithout,
  runsWithoutReason,
  withoutRemovedDeclarations,
} from "./removed-declarations.js";

const approved = {
  slug: "p-old",
  version: "1.0.0",
  tier: 2,
  manifestFormat: 2,
  tables: {},
  operations: ["onChanges", "rebuild", "findings"],
  requestedCapabilities: ["change_journal"],
  capabilityReasons: { change_journal: "Follow page changes" },
  changeConsumer: {
    operationName: "onChanges",
    rebuildOperationName: "rebuild",
    kinds: ["page"],
    lines: "main",
  },
  auditFindingsOperation: "findings",
  pageOutputObserver: { operation: "onChanges" },
};

describe("an approved release that declares removed fields (#1845)", () => {
  it("names them, and loads without them where the SDK refuses them", () => {
    expect(removedDeclarationsOf(approved)).toEqual([
      "auditFindingsOperation",
      "changeConsumer",
      "pageOutputObserver",
    ]);
    expect(pluginManifest.safeParse(approved).success).toBe(false);
    const parsed = pluginManifest.parse(withoutRemovedDeclarations(approved));
    expect(parsed.operations).toEqual(["onChanges", "rebuild", "findings"]);
    // The stored manifest is untouched: its digest is the approved one.
    expect(approved.changeConsumer.operationName).toBe("onChanges");
  });

  it("leaves a manifest without them as it is", () => {
    const {
      changeConsumer: _c,
      auditFindingsOperation: _a,
      pageOutputObserver: _o,
      ...current
    } = approved;
    expect(removedDeclarationsOf(current)).toEqual([]);
    expect(withoutRemovedDeclarations(current)).toBe(current);
    for (const odd of [null, "x", [1]]) expect(removedDeclarationsOf(odd)).toEqual([]);
  });

  it("says what does not run and the next step", () => {
    const reason = runsWithoutReason(["changeConsumer"]);
    expect(reason).toContain("changeConsumer");
    expect(reason).toContain('feed: "draft"');
    expect(reason).not.toContain("auditFindingsOperation");
    expect(reason).toContain("submit_plugin");
    expect(reason).toContain("deactivating the plugin (Settings → Plugins) lifts that");
    expect(reason).toContain("stays as it was");
    expect(runsWithoutReason(["auditFindingsOperation"])).not.toContain("stays as it was");
    expect(runsWithoutReason(["auditFindingsOperation"])).toContain("siteAuditOperation");
    expect(runsWithoutReason(["pageOutputObserver"])).toContain('feed: "stage"');
  });

  it("keeps one note per loaded plugin, cleared by a load without them", () => {
    resetRunsWithout();
    noteRunsWithout("b", ["changeConsumer"]);
    noteRunsWithout("a", ["auditFindingsOperation"]);
    expect(pluginsRunningWithout().map((p) => p.slug)).toEqual(["a", "b"]);
    noteRunsWithout("b", []);
    expect(pluginsRunningWithout().map((p) => p.slug)).toEqual(["a"]);
    resetRunsWithout();
    expect(pluginsRunningWithout()).toEqual([]);
  });
});
