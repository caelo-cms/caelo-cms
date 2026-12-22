// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { UploadLanes } from "../upload-lanes.js";

describe("UploadLanes", () => {
  it("never runs more than its size at once, also while tasks arrive one by one", async () => {
    const lanes = new UploadLanes(3);
    let running = 0;
    let peak = 0;
    const task = async () => {
      running += 1;
      peak = Math.max(peak, running);
      await Bun.sleep(2);
      running -= 1;
    };
    const all: Promise<void>[] = [];
    for (let i = 0; i < 20; i += 1) {
      all.push(lanes.run(task));
      if (i % 4 === 0) await Bun.sleep(1);
    }
    await Promise.all(all);
    expect(peak).toBe(3);
  });

  it("frees the lane of a failed task and hands back its result or error", async () => {
    const lanes = new UploadLanes(1);
    await expect(lanes.run(async () => Promise.reject(new Error("refused")))).rejects.toThrow(
      "refused",
    );
    expect(await lanes.run(async () => 42)).toBe(42);
  });

  it("refuses a size that is not a positive integer", () => {
    expect(() => new UploadLanes(0)).toThrow(/positive integer/);
  });
});
