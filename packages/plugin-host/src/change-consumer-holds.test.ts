// SPDX-License-Identifier: MPL-2.0

/**
 * #1853 — a tool call holds the change consumers' wake-ups, and its end
 * drains once (`withChangeConsumersHeld`). What a wake-up does under the
 * holds: wait while one is open, at most the cap; run at once otherwise.
 * A waiting wake-up stays due until a drain round that started after it
 * finished (`covered`): a round that read the journal before the commit
 * never drops it.
 */

import { describe, expect, it } from "bun:test";
import { ChangeConsumerHolds } from "./change-consumer-loop.js";

describe("ChangeConsumerHolds (#1853)", () => {
  it("runs a wake-up at once when no hold is open", () => {
    const holds = new ChangeConsumerHolds(1000);
    expect(holds.defer(0)).toBeNull();
    expect(holds.dueAt()).toBeNull();
    holds.open();
    expect(holds.close()).toBe(false);
  });

  it("holds wake-ups while a call runs, and its end drains once", () => {
    const holds = new ChangeConsumerHolds(1000);
    holds.open();
    // Every commit of the call wakes the loop; each waits, due at the cap.
    expect(holds.defer(10)).toBe(1010);
    expect(holds.defer(20)).toBe(1010);
    expect(holds.defer(400)).toBe(1010);
    expect(holds.dueAt()).toBe(1010);
    // The call ends: its one drain runs now.
    expect(holds.close()).toBe(true);
    // Another call without writes, before that drain finished: no second drain.
    holds.open();
    expect(holds.close()).toBe(false);
    // The drain's round started after the last wake-up: nothing waits any more.
    holds.covered(450);
    expect(holds.dueAt()).toBeNull();
    holds.open();
    expect(holds.close()).toBe(false);
  });

  it("drains when the last of overlapping holds ends, not before", () => {
    const holds = new ChangeConsumerHolds(1000);
    holds.open();
    holds.open();
    expect(holds.defer(5)).toBe(1005);
    expect(holds.close()).toBe(false);
    expect(holds.close()).toBe(true);
  });

  it("runs a wake-up that waited the cap although holds stay open", () => {
    const holds = new ChangeConsumerHolds(1000);
    holds.open();
    expect(holds.defer(0)).toBe(1000);
    // Overlapping calls keep a hold open: the cap still runs it.
    expect(holds.defer(1000)).toBeNull();
    // Its round covers it; the next wake-up waits again, from its own time.
    holds.covered(1000);
    expect(holds.defer(1200)).toBe(2200);
    expect(holds.close()).toBe(true);
  });

  it("keeps a wake-up due until a round that started after it finished", () => {
    const holds = new ChangeConsumerHolds(1000);
    holds.open();
    // A round starts at 100 (a drain begun before the hold, or the cap's).
    // A commit of the held call wakes the loop at 150, during that round.
    expect(holds.defer(150)).toBe(1150);
    // The round ends: it read before the commit, so the wake-up stays due,
    // and the next request start after 1150 runs it (resumeIfDue).
    holds.covered(100);
    expect(holds.dueAt()).toBe(1150);
    // A round that started after it covers it.
    holds.covered(200);
    expect(holds.dueAt()).toBeNull();
  });

  it("asks the end of the call for a drain again when the asked one read too early", () => {
    const holds = new ChangeConsumerHolds(1000);
    holds.open();
    expect(holds.defer(10)).toBe(1010);
    holds.open();
    // The first call ends while a second runs: no drain yet.
    expect(holds.close()).toBe(false);
    // A round started at 5 (before the wake-up) finishes.
    holds.covered(5);
    expect(holds.dueAt()).toBe(1010);
    // The last hold ends: it drains, since nothing covered the wake-up.
    expect(holds.close()).toBe(true);
  });
});
