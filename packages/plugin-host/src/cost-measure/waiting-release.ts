// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5) — the cost per page of a shipped plugin's release
 * that waits for the Owner's approval (#1420), for its approval card. The
 * loader remembers the release it did not start; the card measures it once
 * per process, in-process, as CI measures every shipped plugin
 * (admin-core `shipped-feed-cost.test.ts`).
 */

import { manifestFromDefinition, type PluginDefinition } from "@caelo-cms/plugin-sdk";
import { type CostMeasurement, describeCost, measureFeedCost } from "./measure.js";

const waiting = new Map<string, PluginDefinition>();
const measured = new Map<string, Promise<CostMeasurement>>();

/** The loader did not start `def` because its release waits for approval. */
export function rememberWaitingRelease(def: PluginDefinition): void {
  waiting.set(def.slug, def);
}

/**
 * The measurement of the waiting release of `slug` at `version`, in the
 * Owner's words; null when this process holds no such release (an approval
 * card then says nothing about cost) or it has no content-feed handler.
 */
export async function waitingReleaseCost(slug: string, version: string): Promise<string[] | null> {
  const def = waiting.get(slug);
  if (!def || def.version !== version || !def.contentFeed) return null;
  const key = `${slug}@${version}`;
  let m = measured.get(key);
  if (!m) {
    m = measureFeedCost(manifestFromDefinition(def), async (op, ctx, args) =>
      (def.operations[op] as (c: unknown, a: unknown) => Promise<unknown>)(ctx, args),
    );
    measured.set(key, m);
    m.catch(() => measured.delete(key));
  }
  return describeCost(await m);
}
