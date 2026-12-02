// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — how a feed answer's delete key names its rows, as SQL equality
 * does. Apart from answers.ts so the Stage's pending rows (pending-rows.ts)
 * apply deletes with the same rule without importing the answer module.
 */

import type { ContentFeedRow } from "@caelo-cms/plugin-sdk";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A key value as storage compares it: exactly, a uuid in any case alike. */
function keyValue(v: unknown): string {
  const text = String(v ?? "");
  return UUID.test(text) ? text.toLowerCase() : text;
}

/**
 * Rows of `rows` whose columns equal every value of `key`, as SQL equality
 * does: `/Author` and `/author` are different keys (a lowercased compare
 * deleted both, Codex on #1845).
 */
export function matching(
  rows: readonly ContentFeedRow[],
  key: Readonly<Record<string, unknown>>,
): ContentFeedRow[] {
  return rows.filter((r) => Object.entries(key).every(([c, v]) => keyValue(r[c]) === keyValue(v)));
}
