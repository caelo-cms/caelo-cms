// SPDX-License-Identifier: MPL-2.0

/**
 * #1864 — the gateway settings name what a proof-of-work target costs a
 * visitor. The target is met when a hash's first digits, as many as the
 * target has, are at most the target (the gateway's `meetsPowTarget`), so
 * "0000" is harder than "000fff", not easier — the misreading behind #1864.
 */

import { describe, expect, it } from "bun:test";
import { powCostText, powExpectedTries } from "../gateway.js";

describe("proof-of-work cost (#1864)", () => {
  it("counts the average tries the way the gateway checks a proof", () => {
    expect(powExpectedTries("000fff")).toBe(4096);
    expect(powExpectedTries("0000")).toBe(65_536);
    expect(powExpectedTries("00000")).toBe(1_048_576);
    expect(powExpectedTries("f")).toBe(1);
    expect(powExpectedTries("7")).toBe(2);
  });

  it("words the wait on a phone, and says when it is too long", () => {
    expect(powCostText("000fff")).toBe(
      "000fff: about 4,096 tries per visitor write, well under a second on a mid-range phone",
    );
    expect(powCostText("0000")).toBe(
      "0000: about 65,536 tries per visitor write, about 3 s on a mid-range phone",
    );
    expect(powCostText("00000")).toContain("too long");
    expect(powCostText("000000")).toContain("the form looks broken");
  });
});
