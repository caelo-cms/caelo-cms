// SPDX-License-Identifier: MPL-2.0

/**
 * #1845 review — the own rows an answer's `needs` named, in parts a call
 * can carry.
 *
 * A handler names own rows by value (up to 1,000 values per table, each of
 * which may match many rows), and the answer used to bring every one of
 * them in a single call. A runtime-installed plugin's call crosses the
 * sandbox's 1 MB line, so one large answer failed the call, and the chunk
 * came again and failed again. The rows now come in parts of at most the
 * bytes a call has beside its run inputs, the way pages and items do.
 */

import type { ContentFeedRow } from "@caelo-cms/plugin-sdk";

/**
 * `ownRows` split into parts of at most `room` bytes (a row larger than
 * that alone gets a part of its own), table by table, rows in their order.
 * Every table named comes in the first part, with no rows when none
 * matched, so "asked, nothing there" reads as before.
 *
 * @returns no part when no table was named.
 */
export function ownRowParts(
  ownRows: Readonly<Record<string, readonly ContentFeedRow[]>>,
  room: number,
): Record<string, ContentFeedRow[]>[] {
  const tables = Object.keys(ownRows);
  if (tables.length === 0) return [];
  const parts: Record<string, ContentFeedRow[]>[] = [];
  let part: Record<string, ContentFeedRow[]> = Object.fromEntries(tables.map((t) => [t, []]));
  let bytes = 0;
  let rows = 0;
  for (const table of tables) {
    for (const row of ownRows[table] ?? []) {
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (rows > 0 && bytes + size > room) {
        parts.push(part);
        part = {};
        bytes = 0;
        rows = 0;
      }
      part[table] ??= [];
      part[table].push(row);
      bytes += size;
      rows++;
    }
  }
  parts.push(part);
  return parts;
}
