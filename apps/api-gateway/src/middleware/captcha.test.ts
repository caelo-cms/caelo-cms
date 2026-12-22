// SPDX-License-Identifier: MPL-2.0

/**
 * #1840 — the proof-of-work target is a threshold on the hash's first hex
 * digits, not a prefix the hash must start with. As a prefix, the default
 * `000fff` meant 24 bits (~16.7 million hashes) and every browser solver
 * gave up after 5 million, so most visitor submissions failed.
 */

import { describe, expect, it } from "bun:test";
import { meetsPowTarget } from "./captcha.js";

describe("meetsPowTarget", () => {
  it("accepts first digits at most the target, refuses larger ones", () => {
    expect(meetsPowTarget("000fff12", "000fff")).toBe(true);
    expect(meetsPowTarget("000abc99", "000fff")).toBe(true);
    expect(meetsPowTarget("000000ff", "000fff")).toBe(true);
    expect(meetsPowTarget("001000aa", "000fff")).toBe(false);
    expect(meetsPowTarget("f0000000", "000fff")).toBe(false);
  });

  it("reads an all-zero target exactly as the old prefix check did", () => {
    expect(meetsPowTarget("00ab", "00")).toBe(true);
    expect(meetsPowTarget("01ab", "00")).toBe(false);
    expect(meetsPowTarget("0fff", "0")).toBe(true);
    expect(meetsPowTarget("1000", "0")).toBe(false);
  });

  it("still accepts a proof that starts with the target (solvers from before #1840)", () => {
    expect(meetsPowTarget("000fff00", "000fff")).toBe(true);
  });

  it("refuses an empty target and a hash shorter than it; reads an upper-case target", () => {
    expect(meetsPowTarget("0000", "")).toBe(false);
    expect(meetsPowTarget("00", "000")).toBe(false);
    expect(meetsPowTarget("000abc", "000FFF")).toBe(true);
  });

  it("makes the default target one hash in 4,096: a browser's budget of 5 million always suffices", () => {
    // Exact share of 6-digit prefixes at most 000fff: (0x000fff + 1) / 16^6.
    expect((0x000fff + 1) / 16 ** 6).toBe(1 / 4096);
    // The chance a solver needs more than 5,000,000 tries is (1 - 1/4096)^5e6,
    // below e^-1000. As a prefix it was (1 - 1/16^6)^5e6, about 0.74.
    expect(5_000_000 * Math.log1p(-1 / 4096)).toBeLessThan(-1000);
    expect((1 - 1 / 16 ** 6) ** 5_000_000).toBeGreaterThan(0.7);
  });
});
