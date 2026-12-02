// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5), #1845 — the cost per page of a shipped plugin's
 * release that waits for the Owner's approval (#1420), for its approval
 * card. The loader remembers the release it did not start, with what its
 * package says it costs: the measurement CI took of exactly this release
 * (./shipped.ts). Nothing of the release runs to tell (activation is a
 * hard state, CLAUDE.md §2).
 */

import type { PluginDefinition, PluginManifest } from "@caelo-cms/plugin-sdk";
import { describeCost } from "./measure.js";
import { feedCostDigest, readShippedFeedCost, type ShippedCostReading } from "./shipped.js";

interface WaitingRelease {
  readonly version: string;
  readonly manifestDigest: string;
  /** Null for a release without a content-feed handler: nothing to say. */
  readonly reading: ShippedCostReading | null;
}

const waiting = new Map<string, WaitingRelease>();

/**
 * The loader did not start `def` because its release waits for approval.
 *
 * @param manifest the release's verified manifest.
 * @param manifestDigest its manifest digest (what the Owner approves).
 * @param pluginDir its package directory, which carries the measurement;
 *   null for a plugin handed to the host as a definition.
 */
export function rememberWaitingRelease(
  def: Pick<PluginDefinition<never>, "slug" | "version" | "contentFeed">,
  manifest: PluginManifest,
  manifestDigest: string,
  pluginDir: string | null,
): void {
  waiting.set(def.slug, {
    version: def.version,
    manifestDigest,
    reading: def.contentFeed
      ? readShippedFeedCost(pluginDir, {
          slug: def.slug,
          version: def.version,
          declarationsDigest: feedCostDigest(manifest),
        })
      : null,
  });
}

/**
 * The waiting release of `slug` (at `version`, with `manifestDigest`) in
 * the Owner's words: what its handlers read per page, as CI measured this
 * release, or that the release carries no measurement of itself. Null when
 * this process holds no such release (the card then says nothing about
 * cost) or it has no content-feed handler.
 */
export function waitingReleaseCost(
  slug: string,
  version: string,
  manifestDigest: string,
): string[] | null {
  const release = waiting.get(slug);
  if (
    !release ||
    release.version !== version ||
    release.manifestDigest !== manifestDigest ||
    !release.reading
  )
    return null;
  if (release.reading.kind === "measured") return describeCost(release.reading.cost);
  return [
    `Not measured: ${release.reading.why}. Caelo measures every shipped plugin before a release; this release came without its result, so what it reads per page is unknown. Report it (bug_report) before you approve it.`,
  ];
}
