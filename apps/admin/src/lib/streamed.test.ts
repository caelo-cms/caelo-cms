// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { settle } from "./streamed.js";

describe("settle (#1268)", () => {
  it("resolves a step's value", async () => {
    expect(await settle("Pages", async () => [1, 2])).toEqual({ ok: true, value: [1, 2] });
  });

  it("turns a thrown error into a named failure instead of rejecting", async () => {
    const r = await settle("Other open chats", async () => {
      throw new Error("canceling statement due to statement timeout");
    });
    expect(r).toEqual({
      ok: false,
      error: "Other open chats could not be loaded: canceling statement due to statement timeout",
    });
  });

  it("tells the observer each step's name, duration and outcome", async () => {
    const seen: [string, boolean][] = [];
    const observe = (step: string, ms: number, ok: boolean) => {
      expect(ms).toBeGreaterThanOrEqual(0);
      seen.push([step, ok]);
    };
    await settle("A", async () => 1, observe);
    await settle("B", async () => Promise.reject(new Error("x")), observe);
    expect(seen).toEqual([
      ["A", true],
      ["B", false],
    ]);
  });
});
