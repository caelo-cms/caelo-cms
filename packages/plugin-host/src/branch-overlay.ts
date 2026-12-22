// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1669 — a branch's pending rows of one plugin table, carried by the
 * change journal between reads.
 *
 * A `list` on a chat branch overlays every pending row of the table onto
 * the main-line rows (private-storage.ts), so it read all of them from the
 * draft head on every call: 271 rows per call on average in a two-minute
 * local gate run, 26.5 million in all, and more with every variant the
 * agents created, because each one adds pending rows to the shared draft
 * that every later read of the table pays for. The pending rows of a table
 * change only through the journal, so they are a cached read like the
 * site view (`docs/dev/state-and-changes.md`): one journal check per read
 * proves the remembered rows still exact, and only a change re-reads them.
 *
 * What changes them, and the filter therefore asks for:
 *
 * - a pending row of the table on the branch (`plugin_row`, an insert of
 *   its snapshot, or a delete when a discard drops it);
 * - a Stage, an undo or a lock takeover: an update or delete of a snapshot
 *   header, wherever it is (a takeover moves a header off the branch).
 *
 * The rows are the same for every reader of the table on the branch: a
 * `list` reads with the plugin's own id (`plugin_row_snapshots` RLS), and
 * the draft head is readable by every actor. A read that saw its own
 * transaction's uncommitted writes is never kept, since a rollback would
 * undo them without a journal row (`JournalMark.dirty`).
 *
 * #1965 — a change does not throw the remembered rows away: the journal
 * rows between their mark and now name the pending rows that changed (a
 * `plugin_row` insert names its row), and only those are read again. A
 * chat that writes N rows of a table, reading it before each write (an
 * upsert reads it to find the row), so reads each row about once, not
 * 1 + 2 + … + N times. Everything the journal rows cannot narrow is read
 * whole, as before: a pending row discarded, a Stage, an undo or a
 * takeover (a snapshot header changed), more journal rows than one read, a
 * reader older than the remembered rows, a reader that wrote rows itself.
 */

import {
  checkJournalMark,
  type JournalFilter,
  type JournalMark,
  readChanges,
  snapshotFollows,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { loadBranchRowStates, type PluginRowState } from "./row-snapshots.js";

/** The journal rows that change a table's pending rows on `chatBranchId`. */
export function branchOverlayJournalFilter(input: {
  readonly pluginId: string;
  readonly table: string;
  readonly chatBranchId: string;
}): JournalFilter {
  return {
    kinds: ["plugin_row", "snapshot"],
    branchId: input.chatBranchId,
    pluginIds: [input.pluginId],
    pluginTables: [input.table],
    kindOps: { snapshot: ["update", "delete", "truncate"] },
    unscopedOps: ["update", "delete", "truncate"],
    branchOnlyKinds: ["plugin_row"],
  };
}

interface CachedOverlay {
  readonly mark: JournalMark;
  readonly states: ReadonlyMap<string, PluginRowState>;
}

/**
 * Overlays per (branch, plugin, table), most recently used last. Bounded:
 * the tables being edited right now are few, and each entry holds only
 * that table's pending rows on one branch.
 */
const cache = new Map<string, CachedOverlay>();
const MAX_CACHED_OVERLAYS = 64;

/** How many overlays this process read from the draft head (test seam). */
let overlayReads = 0;
/** How many pending rows this process read from the draft head, whole or changed (test seam). */
let overlayRowsRead = 0;

/** Most journal rows one carry-forward reads; past it the overlay is read whole. */
export const MAX_OVERLAY_DELTA = 500;

/**
 * The latest pending state of every row of `table` on `chatBranchId`, as
 * `tx` sees it: from memory when no journaled change reached it since it
 * was read, else read now and kept. Callers must not change the map.
 */
export async function loadBranchOverlay(
  tx: TransactionRunner,
  input: { readonly pluginId: string; readonly table: string; readonly chatBranchId: string },
): Promise<ReadonlyMap<string, PluginRowState>> {
  const key = `${input.chatBranchId}|${input.pluginId}|${input.table}`;
  const hit = cache.get(key);
  // One statement, hit or miss: the check, and the mark of the read below
  // (taken before it, so a change committing during the read is unseen by
  // the mark and invalidates once).
  const { fresh, mark } = await checkJournalMark(
    tx,
    hit?.mark ?? null,
    branchOverlayJournalFilter(input),
  );
  if (hit && fresh) {
    // Exact now, so keep the newer mark: the next check then costs what
    // was written since this one, not everything since the rows were read.
    if (!mark.dirty) remember(key, { mark, states: hit.states });
    return hit.states;
  }
  // #1965 — the remembered rows carried forward by the rows that changed.
  // Not for a reader that wrote rows itself: its own transaction's journal
  // rows may lie past its snapshot's bounds, so they are read whole.
  const changed = hit && !mark.dirty ? await changedPendingRows(tx, input, hit.mark, mark) : null;
  if (hit && changed !== null) {
    const states = new Map(hit.states);
    if (changed.length > 0) {
      const now = await loadBranchRowStates(tx, { ...input, rowIds: changed });
      overlayRowsRead += now.size;
      for (const id of changed) {
        const state = now.get(id);
        if (state === undefined) states.delete(id);
        else states.set(id, state);
      }
    }
    remember(key, { mark, states });
    return states;
  }
  overlayReads += 1;
  const states = await loadBranchRowStates(tx, input);
  overlayRowsRead += states.size;
  if (!mark.dirty) remember(key, { mark, states });
  return states;
}

/**
 * #1965 — the pending rows of the table whose state may have changed
 * between the remembered mark `from` and `to` (the journal rows other
 * transactions committed between them; `to` is clean), or null when they
 * cannot be narrowed and the overlay is read whole (see the file header).
 */
async function changedPendingRows(
  tx: TransactionRunner,
  input: { readonly pluginId: string; readonly table: string; readonly chatBranchId: string },
  from: JournalMark,
  to: JournalMark,
): Promise<string[] | null> {
  if (!snapshotFollows(from.snapshot, to.snapshot, from.ownXid)) return null;
  const read = await readChanges(tx, {
    cursor: from.snapshot,
    target: to.snapshot,
    after: null,
    filter: branchOverlayJournalFilter(input),
    limit: MAX_OVERLAY_DELTA,
    ownXid: from.ownXid,
  });
  if (read.needsRebuild || read.more) return null;
  const rows = new Set<string>();
  for (const c of read.changes) {
    // A new pending state of a row on the branch names that row; anything
    // else (a discard, a Stage, an undo, a takeover) may change any row.
    if (c.kind !== "plugin_row" || c.op !== "insert") return null;
    rows.add(c.rowId);
  }
  return [...rows];
}

function remember(key: string, entry: CachedOverlay): void {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_CACHED_OVERLAYS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Test seam: forget every remembered overlay. */
export function clearBranchOverlayCache(): void {
  cache.clear();
}

/** Test seam: how many overlays were read from the draft head so far. */
export function branchOverlayReadCount(): number {
  return overlayReads;
}

/** Test seam (#1965): how many pending rows were read from the draft head so far. */
export function branchOverlayRowsRead(): number {
  return overlayRowsRead;
}
