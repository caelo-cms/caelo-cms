// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — which tables a flow read whole (`profile-flows.ts`, the
 * flow budget's rule 2).
 *
 * A table is read whole when the flow's sequential scans returned at least
 * as many rows as it holds, or when its index scans read at least as many
 * entries as one of its indexes holds. The second is the read a partial
 * index hides: an uncapped `count(*) … WHERE deleted_at IS NULL` is an
 * index-only or bitmap read of the partial index on `deleted_at IS NULL`,
 * which holds every live row, and since each flow starts vacuumed (every
 * page all-visible) the planner prefers it to a sequential scan.
 */

/** Tables smaller than this are not named: the planner scans them by choice. */
export const WHOLE_READ_MIN_ROWS = 1000;

/** Rows a flow's sequential scans returned from one table (`pg_stat_user_tables`). */
export interface SeqTableReads {
  /** Schema-qualified. */
  readonly table: string;
  readonly rows: number;
}

/** Entries a flow's scans of one index returned (`pg_stat_user_indexes`). */
export interface IndexReads {
  /** Schema-qualified table of the index. */
  readonly table: string;
  readonly index: string;
  readonly entriesRead: number;
  /** The index's entries (`pg_class.reltuples`, exact after the flow's vacuum). */
  readonly entries: number;
}

/**
 * The tables read whole, sorted, `public.` dropped.
 *
 * @param tableRows - rows per schema-qualified table, counted before the flows
 */
export function wholeReadsOf(
  seq: readonly SeqTableReads[],
  tableRows: ReadonlyMap<string, number>,
  indexes: readonly IndexReads[],
): string[] {
  const whole = new Set<string>();
  for (const s of seq) {
    const rows = tableRows.get(s.table) ?? 0;
    if (rows >= WHOLE_READ_MIN_ROWS && s.rows >= rows) whole.add(s.table);
  }
  for (const i of indexes) {
    if (i.entries >= WHOLE_READ_MIN_ROWS && i.entriesRead >= i.entries) whole.add(i.table);
  }
  return [...whole].map((t) => t.replace(/^public\./, "")).sort();
}
