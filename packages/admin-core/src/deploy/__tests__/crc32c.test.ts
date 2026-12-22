// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 — the slicing-by-8 CRC32C against known vectors (RFC 3720
 * appendix B.4 and the classic check value) and against a byte-at-a-time
 * reference, at every length around the eight-byte step.
 */

import { describe, expect, it } from "bun:test";
import { crc32c, crc32cBase64 } from "../crc32c.js";

/** The textbook byte-at-a-time CRC32C, independent of the tables under test. */
function reference(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

describe("crc32c", () => {
  it("matches the known check values", () => {
    expect(crc32c(Buffer.from("123456789"))).toBe(0xe3069283);
    expect(crc32c(new Uint8Array(0))).toBe(0);
    // RFC 3720 B.4: 32 bytes of zeros, of 0xff, ascending and descending.
    expect(crc32c(new Uint8Array(32))).toBe(0x8a9136aa);
    expect(crc32c(new Uint8Array(32).fill(0xff))).toBe(0x62a8ab43);
    expect(crc32c(Uint8Array.from({ length: 32 }, (_, i) => i))).toBe(0x46dd794e);
    expect(crc32c(Uint8Array.from({ length: 32 }, (_, i) => 31 - i))).toBe(0x113fdb5c);
  });

  it("matches the byte-at-a-time reference at every length and offset", () => {
    const data = Uint8Array.from({ length: 300 }, (_, i) => (i * 131 + 7) & 0xff);
    for (let start = 0; start < 9; start++) {
      for (let len = 0; len < 80; len++) {
        const slice = data.subarray(start, start + len);
        expect(crc32c(slice)).toBe(reference(slice));
      }
    }
  });

  it("reports base64 of the four big-endian bytes, as Cloud Storage does", () => {
    expect(crc32cBase64(Buffer.from("123456789"))).toBe(
      Buffer.from([0xe3, 0x06, 0x92, 0x83]).toString("base64"),
    );
    expect(crc32cBase64(new Uint8Array(0))).toBe("AAAAAA==");
  });
});
