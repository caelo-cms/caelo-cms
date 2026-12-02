// SPDX-License-Identifier: MPL-2.0

/**
 * #1853 — a tool call holds the change consumers' wake-ups, and its end
 * drains once (`withChangeConsumersHeld`). What a wake-up does under the
 * holds: wait while one is open, at most the cap; run at once otherwise.
 */

import { describe, expect, it } from "bun:test";
import { ChangeConsumerHolds } from "./change-consumers.js";

describe("ChangeConsumerHolds (#1853)", () => {
  it("runs a wake-up at once when no hold is open", () => {
    const holds = new ChangeConsumerHolds(1000);
    expect(holds.defer(0)).toBeNull();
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
    // The call ends: its one drain runs now.
    expect(holds.close()).toBe(true);
    // Nothing waits any more.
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
    // The next wake-up waits again, from its own time.
    expect(holds.defer(1200)).toBe(2200);
    expect(holds.close()).toBe(true);
  });
});
