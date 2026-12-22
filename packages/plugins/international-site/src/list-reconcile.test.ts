// SPDX-License-Identifier: MPL-2.0

/**
 * #1269 — a stored list translation names its target: the list, instance
 * or plugin source its address belongs to.
 */

import { describe, expect, it } from "bun:test";
import { targetOfAddress } from "./list-translation.js";

describe("#1269 — targetOfAddress", () => {
  it("names the list, instance or plugin source of a value address", () => {
    expect(targetOfAddress("list/L/item/I/label")).toBe("list:L");
    expect(targetOfAddress("instance/C/menu/item/I/label")).toBe("instance:C");
    expect(targetOfAddress("source/consent/item/I/text")).toBe("source:consent");
    expect(() => targetOfAddress("page/P/props/author")).toThrow("names no list");
  });
});
