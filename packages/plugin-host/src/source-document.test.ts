// SPDX-License-Identifier: MPL-2.0

/**
 * #1990 — `ctx.source`: the document as text, and the parts a sandboxed
 * plugin joins. A part may end inside a character of two code units; the
 * joined text is the document.
 */

import { describe, expect, it } from "bun:test";
import { SANDBOX_MESSAGE_BYTES, SANDBOX_PART_UNITS } from "./sandbox-protocol.js";
import { makeSourceDocument } from "./source-document.js";

const doc = (text: string | Uint8Array, contentType: string | null = "text/plain") =>
  makeSourceDocument({
    name: "updates",
    bytes: typeof text === "string" ? new TextEncoder().encode(text) : text,
    contentType,
    settings: null,
  });

function joined(d: ReturnType<typeof doc>): string {
  let text = "";
  for (let i = 0; ; i++) {
    const part = d.readChunk(i);
    text += part.text;
    if (part.done) return text;
  }
}

describe("makeSourceDocument (#1990)", () => {
  it("names the source, its size in bytes and its media type", async () => {
    const d = doc("Größe", "application/json");
    expect({ name: d.name, bytes: d.bytes, contentType: d.contentType }).toEqual({
      name: "updates",
      bytes: 7,
      contentType: "application/json",
    });
    expect(await d.text()).toBe("Größe");
  });

  it("drops a byte order mark and reads bytes that are no UTF-8 as U+FFFD", async () => {
    expect(await doc(new Uint8Array([0xef, 0xbb, 0xbf, 0x61])).text()).toBe("a");
    expect(await doc(new Uint8Array([0x61, 0xff, 0x62])).text()).toBe("a�b");
  });

  it("gives a small document as one part, and an empty one as an empty part", () => {
    expect(doc("abc").readChunk(0)).toEqual({ text: "abc", done: true });
    expect(doc("").readChunk(0)).toEqual({ text: "", done: true });
  });

  it("joins to the document when a part ends inside a surrogate pair", () => {
    const text = `${"a".repeat(SANDBOX_PART_UNITS - 1)}🚀${"b".repeat(SANDBOX_PART_UNITS)}c`;
    const d = doc(text);
    const first = d.readChunk(0);
    expect(first.done).toBe(false);
    expect(first.text).toHaveLength(SANDBOX_PART_UNITS);
    expect(joined(d)).toBe(text);
  });

  it("keeps every part below one sandbox message, whatever the text holds", () => {
    // Control characters grow to six bytes each as JSON.
    const d = doc("\u0001".repeat(SANDBOX_PART_UNITS * 2 + 5));
    for (let i = 0; i < 3; i++)
      expect(Buffer.byteLength(JSON.stringify(d.readChunk(i)))).toBeLessThan(SANDBOX_MESSAGE_BYTES);
    expect(d.readChunk(2).done).toBe(true);
  });

  it("refuses a part that is not there", () => {
    const d = doc("abc");
    expect(() => d.readChunk(-1)).toThrow("named by its index");
    expect(() => d.readChunk(1.5)).toThrow("named by its index");
    expect(() => d.readChunk(2)).toThrow("no such part");
  });
});
