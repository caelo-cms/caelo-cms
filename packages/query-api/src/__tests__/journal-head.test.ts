// SPDX-License-Identifier: MPL-2.0

/**
 * #1845's flow budget — a drain skips a caught-up draft subscriber when
 * the snapshot it last started at has seen every journal row there is,
 * read from the journal's newest row and its garbage collection's horizon.
 * Only a snapshot with no transaction in flight can say that from the
 * newest row alone: a transaction in flight then may have committed rows
 * below it since. And a row collection deleted no longer shows at the head.
 */

import { describe, expect, it } from "bun:test";
import { snapshotCoversJournal } from "../change-journal.js";

const journal = (head: string | null, horizon: string | null = null) => ({ head, horizon });

describe("snapshotCoversJournal (#1845)", () => {
  it("covers an empty journal and every row older than its xmax", () => {
    expect(snapshotCoversJournal("100:105:", journal(null))).toBe(true);
    expect(snapshotCoversJournal("100:105:", journal("104"))).toBe(true);
  });

  it("does not cover a row of its xmax or later", () => {
    expect(snapshotCoversJournal("100:105:", journal("105"))).toBe(false);
    expect(snapshotCoversJournal("100:105:", journal("200"))).toBe(false);
  });

  it("does not decide for a snapshot with a transaction in flight", () => {
    // 103 may have committed a row since: older than xmax, unseen.
    expect(snapshotCoversJournal("100:105:103", journal("99"))).toBe(false);
  });

  it("does not cover a journal whose collection reached its xmin", () => {
    // A row written after the snapshot and deleted since leaves the head older.
    expect(snapshotCoversJournal("100:105:", journal("90", "110"))).toBe(false);
    expect(snapshotCoversJournal("100:105:", journal("90", "100"))).toBe(false);
    expect(snapshotCoversJournal("100:105:", journal("90", "99"))).toBe(true);
  });

  it("refuses text that is not a snapshot", () => {
    expect(() => snapshotCoversJournal("not a snapshot", journal(null))).toThrow();
  });
});
