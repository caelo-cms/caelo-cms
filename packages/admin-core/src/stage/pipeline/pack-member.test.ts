// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a file of a shard's pack is its Hosting gzip (format 2), and
 * the coordinator takes it as untrusted input (pack-member.ts): one plain
 * gzip, inflated under the size the index names, framed by the coordinator.
 */

import { describe, expect, it } from "bun:test";
import { crc32, deflateRawSync } from "node:zlib";
import { gzipHostingBytes } from "@caelo-cms/static-generator";
import { memberHeader, PackMemberError, takeMember } from "./pack-member.js";

const page = Buffer.from(`<!doctype html><title>A page</title>${"<p>words</p>".repeat(400)}`);

/** A gzip member from its parts. */
function member(parts: {
  readonly header?: Uint8Array;
  readonly deflate?: Uint8Array;
  readonly crc?: number;
  readonly size?: number;
  readonly after?: Uint8Array;
}): Buffer {
  const deflate = parts.deflate ?? deflateRawSync(page);
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(parts.crc ?? crc32(page), 0);
  trailer.writeUInt32LE(parts.size ?? page.length, 4);
  return Buffer.concat([
    parts.header ?? memberHeader(),
    deflate,
    ...(parts.after ? [parts.after] : []),
    trailer,
  ]);
}

describe("a pack's gzip member, taken as untrusted input", () => {
  it("is the file inflated, and the very member the shard wrote", () => {
    const gz = gzipHostingBytes(page);
    const taken = takeMember(gz, page.length, "the page");
    expect(Buffer.from(taken.plain).equals(page)).toBe(true);
    // The shard's gzip and the coordinator's frame are one compressor's:
    // the member is kept byte for byte, on every system. A kept file the
    // publisher gzips again from its plain bytes hashes as Hosting's copy
    // (static-publisher-firebase.ts #keptBytes).
    expect(Buffer.from(taken.gzip).equals(Buffer.from(gz))).toBe(true);
    expect(Buffer.from(taken.gzip.subarray(0, 10)).equals(Buffer.from(memberHeader()))).toBe(true);
    expect(Bun.gunzipSync(taken.gzip as Uint8Array<ArrayBuffer>).length).toBe(page.length);
  });

  it("frames a member written elsewhere (MTIME, XFL, OS) with the coordinator's header", () => {
    const elsewhere = Uint8Array.of(0x1f, 0x8b, 0x08, 0x00, 1, 2, 3, 4, 0x02, 0x13);
    const taken = takeMember(member({ header: elsewhere }), page.length, "the page");
    expect(Buffer.from(taken.gzip.subarray(0, 10)).equals(Buffer.from(memberHeader()))).toBe(true);
    expect(Buffer.from(Bun.gunzipSync(taken.gzip as Uint8Array<ArrayBuffer>)).equals(page)).toBe(
      true,
    );
  });

  it("refuses header fields: a name, a comment, an extra field, a header CRC", () => {
    for (const flag of [0x08, 0x10, 0x04, 0x02, 0x01]) {
      const header = Uint8Array.from(memberHeader());
      header[3] = flag;
      expect(() => takeMember(member({ header }), page.length, "the page")).toThrow(
        PackMemberError,
      );
    }
  });

  it("refuses a second member and trailing bytes", () => {
    const one = member({});
    expect(() => takeMember(Buffer.concat([one, one]), page.length, "the page")).toThrow(
      "after its DEFLATE stream",
    );
    expect(() =>
      takeMember(
        member({ after: Buffer.from("a script tag nobody checked") }),
        page.length,
        "the page",
      ),
    ).toThrow("after its DEFLATE stream");
  });

  it("refuses a gzip bomb: inflating stops past the size the index names", () => {
    const zeros = Buffer.alloc(64 * 1024 * 1024);
    const bomb = Buffer.concat([
      memberHeader(),
      deflateRawSync(zeros),
      Buffer.from(Uint32Array.of(crc32(zeros), zeros.length).buffer),
    ]);
    expect(bomb.length).toBeLessThan(200_000);
    expect(() => takeMember(bomb, 1000, "the page")).toThrow("does not inflate to the 1000 bytes");
  });

  it("refuses a gzip that inflates to other bytes than the pack and its own trailer name", () => {
    // Another size than the index names.
    expect(() => takeMember(member({}), page.length - 1, "the page")).toThrow(PackMemberError);
    expect(() => takeMember(member({}), page.length + 10, "the page")).toThrow(
      `inflates to ${page.length} bytes`,
    );
    // A trailer whose CRC or size is not the inflated bytes'.
    expect(() => takeMember(member({ crc: 12345 }), page.length, "the page")).toThrow("CRC-32");
    expect(() => takeMember(member({ size: 7 }), page.length, "the page")).toThrow("CRC-32");
    // A DEFLATE stream that is cut short, and bytes that are no gzip.
    const cut = member({ deflate: deflateRawSync(page).subarray(0, 20) });
    expect(() => takeMember(cut, page.length, "the page")).toThrow(PackMemberError);
    expect(() => takeMember(Buffer.from("<html>plain</html>xxxxxx"), 24, "the page")).toThrow(
      "no gzip",
    );
  });
});
