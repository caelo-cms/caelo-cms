// SPDX-License-Identifier: MPL-2.0

/**
 * #1853 — which tool calls hold the change consumers' wake-ups, and which
 * commits drain them whatever holds are open (ai/consumer-hold.ts).
 */

import { describe, expect, it } from "bun:test";
import { drainsAfterCommit, holdsChangeConsumers } from "./consumer-hold.js";

describe("consumer holds (#1853)", () => {
  it("holds an ordinary call, never a Stage, a spawn or a retry", () => {
    expect(holdsChangeConsumers("set_page_module_content_many")).toBe(true);
    for (const tool of [
      "stage_changes",
      "deploy_staging",
      "spawn_subagent",
      "spawn_subagents",
      // A kept call runs again under its own tool's rule: a kept Stage is a Stage.
      "retry_tool_call",
    ]) {
      expect(holdsChangeConsumers(tool)).toBe(false);
    }
  });

  it("drains after Publish live, a revert and an approved write, not after a draft write", () => {
    for (const op of [
      "deploy.promote",
      "deploy.rollback",
      "snapshots.revert_site",
      "snapshots.revert_page",
      "snapshots.execute_proposal",
      "layouts.execute_proposal",
      "deploy.execute_proposal",
      "redirects.go_live_now",
    ]) {
      expect(drainsAfterCommit(op)).toBe(true);
    }
    for (const op of ["pages.update", "content_instances.set_values_many", "chat.merge_to_main"]) {
      expect(drainsAfterCommit(op)).toBe(false);
    }
  });
});
