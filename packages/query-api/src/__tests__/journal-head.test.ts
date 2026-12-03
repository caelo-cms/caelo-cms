// SPDX-License-Identifier: MPL-2.0

/**
 * #1845's flow budget — a drain skips a caught-up draft subscriber when
 * the snapshot it last started at has seen every journal row up to the
 * journal's newest one. Only a snapshot with no transaction in flight can
 * say that from the newest row alone: a transaction in flight then may
 * have committed rows below it since.
 */

import { describe, expect, it } from "bun:test";
import { snapshotCoversJournalHead } from "../change-journal.js";

describe("snapshotCoversJournalHead (#1845)", () => {
  it("covers an empty journal and every row older than its xmax", () => {
    expect(snapshotCoversJournalHead("100:105:", null)).toBe(true);
    expect(snapshotCoversJournalHead("100:105:", "104")).toBe(true);
  });

  it("does not cover a row of its xmax or later", () => {
    expect(snapshotCoversJournalHead("100:105:", "105")).toBe(false);
    expect(snapshotCoversJournalHead("100:105:", "200")).toBe(false);
  });

  it("does not decide for a snapshot with a transaction in flight", () => {
    // 103 may have committed a row since: older than xmax, unseen.
    expect(snapshotCoversJournalHead("100:105:103", "99")).toBe(false);
  });

  it("refuses text that is not a snapshot", () => {
    expect(() => snapshotCoversJournalHead("not a snapshot", null)).toThrow();
  });
});
