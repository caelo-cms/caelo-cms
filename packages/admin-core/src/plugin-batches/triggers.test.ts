// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1889 — which scheduled batches become tick tasks. A batch whose
 * operation name cannot be a due-table key is reported, never dropped
 * without a line: before migration 1020 every batch key failed the rule
 * and no scheduled batch ran, silently.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { type LoadedPlugin, loadedPlugins } from "@caelo-cms/plugin-host";
import type { DatabaseAdapter, OperationRegistry } from "@caelo-cms/query-api";
import { pluginBatchTasks } from "./triggers.js";

const SLUG = "t1889-batches";

function load(batchOperations: readonly unknown[]): void {
  loadedPlugins.set({
    pluginId: "00000000-0000-4000-8000-000000001889",
    slug: SLUG,
    version: "1.0.0",
    tier: 1,
    provenance: "release-signed",
    // Only the fields pluginBatchTasks reads: the granted capability and the batches.
    definition: {
      slug: SLUG,
      version: "1.0.0",
      requestedCapabilities: ["batch_jobs"],
      batchOperations,
    } as unknown as LoadedPlugin["definition"],
    pluginActorId: "00000000-0000-4000-8000-000000001890",
  });
}

const deps = { adapter: {} as DatabaseAdapter, registry: {} as OperationRegistry };
const batch = (operation: string, triggers: string[] = ["schedule"]) => ({
  operation,
  description: "test batch",
  triggers,
  schedule: "17 3 * * *",
  maxRunSeconds: 900,
});

afterEach(() => loadedPlugins.unload(SLUG));

describe("pluginBatchTasks (#1889)", () => {
  it("turns a scheduled batch into a plugin-batch: task", () => {
    load([batch("learn"), batch("by-hand", ["operator"])]);
    const lines: string[] = [];
    const tasks = pluginBatchTasks(deps, (l) => lines.push(l));
    expect(tasks.map((t) => t.key)).toEqual([`plugin-batch:${SLUG}/learn`]);
    expect(lines).toEqual([]);
  });

  it("reports a scheduled batch whose name cannot be a key instead of dropping it silently", () => {
    load([batch("a/b"), batch("learn")]);
    const lines: string[] = [];
    const tasks = pluginBatchTasks(deps, (l) => lines.push(l));
    expect(tasks.map((t) => t.key)).toEqual([`plugin-batch:${SLUG}/learn`]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${SLUG}/a/b does not run`);
  });
});
