// SPDX-License-Identifier: MPL-2.0

/**
 * The domain of a from-address, and that reading it stays linear in the
 * address's length (CodeQL js/polynomial-redos on the angle-bracket pattern).
 */

import { describe, expect, it } from "bun:test";
import { senderDomainOf } from "./sender-domain.js";

describe("senderDomainOf", () => {
  it("reads the domain of a bare address and of a named one", () => {
    expect(senderDomainOf("web@example.de")).toBe("example.de");
    expect(senderDomainOf("Example Team <web@example.de>")).toBe("example.de");
    expect(senderDomainOf('"Team, Example" <Web@Mail.Example.DE>')).toBe("mail.example.de");
    expect(senderDomainOf("  web@example.de  ")).toBe("example.de");
  });

  it("takes the address in the brackets, not the name before them", () => {
    expect(senderDomainOf("me@old.example <web@example.de>")).toBe("example.de");
    expect(senderDomainOf("a <b <web@example.de>")).toBe("example.de");
  });

  it("falls back to the whole text when no bracket pair holds anything", () => {
    expect(senderDomainOf("<>web@example.de")).toBe("example.de");
    expect(senderDomainOf("<web@example.de")).toBe("example.de");
  });

  it("reads a run of opening brackets that is never closed in linear time", () => {
    // `[^>]+` read on to the end of the text from each `<`: about 20 s for
    // this input, against well under a millisecond.
    const t0 = performance.now();
    expect(senderDomainOf("<".repeat(200_000))).toBe("<".repeat(200_000));
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});
