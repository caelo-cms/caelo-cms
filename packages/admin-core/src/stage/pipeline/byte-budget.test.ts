// SPDX-License-Identifier: MPL-2.0

/**
 * perf/stage-cloud-bounds — the coordinator's memory gates (coordinator.ts
 * `ByteBudget`): what the intake and the stream hold is bounded in bytes,
 * the tasks are let in in the order they asked, and one task always gets
 * in, whatever its size.
 */

import { describe, expect, it } from "bun:test";
import { ByteBudget } from "./coordinator.js";

const MB = 1024 * 1024;
const settled = () => new Promise((r) => setTimeout(r, 0));

describe("a byte budget of the coordinator", () => {
  it("lets tasks in while their bytes fit, and the next one when bytes are given back", async () => {
    const budget = new ByteBudget(48 * MB);
    const order: string[] = [];
    await budget.take(15 * MB);
    await budget.take(15 * MB);
    await budget.take(15 * MB);
    const fourth = budget.take(15 * MB).then(() => order.push("fourth"));
    await settled();
    expect(order).toEqual([]);
    expect(budget.held).toBe(45 * MB);
    budget.give(15 * MB);
    await fourth;
    expect(order).toEqual(["fourth"]);
    expect(budget.held).toBe(45 * MB);
  });

  it("never lets a later task pass an earlier one that waits", async () => {
    const budget = new ByteBudget(30 * MB);
    const order: string[] = [];
    await budget.take(20 * MB);
    const large = budget.take(20 * MB).then(() => order.push("large"));
    // Would fit beside the 20 MB held, but asked after the large one.
    const small = budget.take(5 * MB).then(() => order.push("small"));
    await settled();
    expect(order).toEqual([]);
    budget.give(20 * MB);
    await Promise.all([large, small]);
    expect(order).toEqual(["large", "small"]);
    expect(budget.held).toBe(25 * MB);
  });

  it("lets one task in alone whatever its size", async () => {
    const budget = new ByteBudget(10 * MB);
    await budget.take(64 * MB);
    expect(budget.held).toBe(64 * MB);
    const next = budget.take(1);
    let in2 = false;
    void next.then(() => {
      in2 = true;
    });
    await settled();
    expect(in2).toBe(false);
    budget.give(64 * MB);
    await next;
    expect(budget.held).toBe(1);
  });
});
