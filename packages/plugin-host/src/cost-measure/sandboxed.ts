// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 (review of #1843, decision 5) — a runtime-installed plugin's
 * measurement: every content-feed handler in the Deno sandbox, against its
 * storage in memory, with a production feed call's handles as counted
 * stubs and no grant behind any of them (./measure.ts). It runs when the
 * plugin is submitted or revalidated, before any approval: a check before
 * activation, as the validator is. Nothing it does reaches the database.
 */

import type { PluginManifest } from "@caelo-cms/plugin-sdk";
import { runSandbox } from "../sandbox-runtime.js";
import { type CostMeasurement, measureFeedCost } from "./measure.js";

/**
 * Measure the submitted artifact (`manifest` + `source`).
 *
 * @returns null when it declares no content feed (nothing to measure).
 */
export async function measureSubmittedFeedCost(
  manifest: PluginManifest,
  source: string,
): Promise<CostMeasurement | null> {
  if (!manifest.contentFeed) return null;
  return measureFeedCost(manifest, (operation, ctx, args) =>
    runSandbox({
      source,
      manifest,
      operation,
      args,
      context: ctx as never,
      authorize: async () => {},
      kind: "rebuild",
    }),
  );
}
