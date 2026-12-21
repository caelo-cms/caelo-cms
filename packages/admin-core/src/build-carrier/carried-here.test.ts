// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { carryingHere, endCarrying, startCarrying, waitForCarriedEnd } from "./carried-here.js";

const NEVER = new AbortController().signal;

describe("epic #1872 — a request waiting on an order this process carries", () => {
  it("is woken when the order's build ends here, long before its look is due", async () => {
    const id = crypto.randomUUID();
    startCarrying(id);
    expect(carryingHere(id)).toBe(true);
    const started = performance.now();
    const waits = [waitForCarriedEnd(id, 60_000, NEVER), waitForCarriedEnd(id, 60_000, NEVER)];
    setTimeout(() => endCarrying(id), 20);
    await Promise.all(waits);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(carryingHere(id)).toBe(false);
  });

  it("waits its time for an order carried elsewhere, and ends early on its signal", async () => {
    const id = crypto.randomUUID();
    expect(carryingHere(id)).toBe(false);
    let started = performance.now();
    await waitForCarriedEnd(id, 30, NEVER);
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
    const stop = new AbortController();
    started = performance.now();
    setTimeout(() => stop.abort(), 10);
    await waitForCarriedEnd(id, 60_000, stop.signal);
    expect(performance.now() - started).toBeLessThan(5_000);
    // Another order's end wakes nobody here.
    started = performance.now();
    const wait = waitForCarriedEnd(id, 40, NEVER);
    endCarrying(crypto.randomUUID());
    await wait;
    expect(performance.now() - started).toBeGreaterThanOrEqual(35);
  });
});
