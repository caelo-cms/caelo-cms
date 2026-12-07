// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1853 — which tables a flow read whole (`profile-flows.ts`, the
 * flow budget's rule 2).
 *
 * A table is read whole when the flow's sequential scans returned at least
 * as many rows as it holds, or when one scan of one of its indexes read
 * (nearly) every entry of that index. The second is the read a partial
 * index hides: an uncapped `count(*) … WHERE deleted_at IS NULL` is an
 * index-only or bitmap read of the partial index on `deleted_at IS NULL`,
 * which holds every live row, and since each flow starts vacuumed (every
 * page all-visible) the planner prefers it to a sequential scan.
 *
 * An index is judged per scan, not by the flow's sum: a statement that
 * looks up 1, then 2, then … 69 keys of one index in 72 calls reads more
 * entries in total than the index holds, without any one scan reading it
 * whole (the translation step's plugin overlay read, #1965). The statistics
 * give no per-scan maximum, so the measure is the mean entries per scan
 * (`idx_tup_read / idx_scan`). Its blind spot (#1966): one whole read of an
 * index that the same flow also uses for many lookups averages below the bar.
 */

/** Tables smaller than this are not named: the planner scans them by choice. */
export const WHOLE_READ_MIN_ROWS = 1000;

/**
 * The share of an index's entries one scan must read on average to count
 * as reading it whole. Below 1: the entries are counted before the flows,
 * and a flow that removed rows before reading the index whole reads a
 * little fewer than that count.
 */
export const WHOLE_INDEX_SHARE = 0.9;

/** Rows a flow's sequential scans returned from one table (`pg_stat_user_tables`). */
export interface SeqTableReads {
  /** Schema-qualified. */
  readonly table: string;
  readonly rows: number;
}

/** A flow's scans of one index (`pg_stat_user_indexes`). */
export interface IndexReads {
  /** Schema-qualified table of the index. */
  readonly table: string;
  /** Schema-qualified, the key of `indexEntries`. */
  readonly index: string;
  /** Entries the scans returned (`idx_tup_read`). */
  readonly entriesRead: number;
  /** Scans started (`idx_scan`): a nested loop's inner index counts one per outer row. */
  readonly scans: number;
}

/** An index one scan read whole: the evidence for its table in `wholeReads`. */
export interface WholeIndexRead extends IndexReads {
  /** The index's entries, counted before the flows. */
  readonly entries: number;
}

/** The tables a flow read whole, and the indexes that showed it. */
export interface WholeReads {
  /** Sorted, `public.` dropped. */
  readonly tables: string[];
  readonly indexes: WholeIndexRead[];
}

/**
 * The tables a flow read whole.
 *
 * @param tableRows - rows per schema-qualified table, counted before the flows
 * @param indexEntries - entries per schema-qualified index, counted before
 *   the flows (the table's rows that meet the index's predicate). Not
 *   `pg_class.reltuples`: VACUUM leaves that at ANALYZE's estimate when it
 *   skips vacuuming the index, so it can sit above the live count.
 */
export function wholeReadsOf(
  seq: readonly SeqTableReads[],
  tableRows: ReadonlyMap<string, number>,
  indexes: readonly IndexReads[],
  indexEntries: ReadonlyMap<string, number>,
): WholeReads {
  const whole = new Set<string>();
  for (const s of seq) {
    const rows = tableRows.get(s.table) ?? 0;
    if (rows >= WHOLE_READ_MIN_ROWS && s.rows >= rows) whole.add(s.table);
  }
  const wholeIndexes: WholeIndexRead[] = [];
  for (const i of indexes) {
    const entries = indexEntries.get(i.index) ?? 0;
    if (entries < WHOLE_READ_MIN_ROWS || i.scans === 0) continue;
    if (i.entriesRead / i.scans >= entries * WHOLE_INDEX_SHARE) {
      whole.add(i.table);
      wholeIndexes.push({ ...i, entries });
    }
  }
  return {
    tables: [...whole].map((t) => t.replace(/^public\./, "")).sort(),
    indexes: wholeIndexes.sort((a, b) => a.index.localeCompare(b.index)),
  };
}
