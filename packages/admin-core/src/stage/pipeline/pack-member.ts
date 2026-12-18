// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — a file of a shard's pack, as the
 * coordinator takes it in: the shard gzips each file as Hosting keeps it
 * (format 2, `docs/dev/stage-pipeline.md` section 7), and the gzip is
 * untrusted input like every other byte a shard wrote.
 *
 * What is published is what was checked. The coordinator inflates the
 * member under the size the pack index names, checks, hashes and writes
 * the inflated bytes, and hands Hosting a gzip that inflates to exactly
 * them: the member's own DEFLATE stream, in a frame of the coordinator's
 * making. So a member is accepted only as one plain gzip:
 *
 * - its header is the ten bytes RFC 1952 asks for and no field more (no
 *   FEXTRA, FNAME, FCOMMENT or header CRC: bytes a shard could put into
 *   what Hosting serves); its MTIME, XFL and OS bytes are replaced by the
 *   coordinator's, so a member written on another system frames the same;
 * - its DEFLATE stream ends exactly where the trailer begins: no second
 *   member, no trailing bytes;
 * - its trailer's CRC-32 and ISIZE are those of the inflated bytes, whose
 *   count is the size the pack index names (which a gzip bomb cannot pass:
 *   inflating stops past it).
 *
 * The coordinator, not the shard, then computes the SHA-256 Hosting keys
 * the gzip by (the publisher hashes the exact bytes it uploads).
 */

import { crc32, inflateRawSync } from "node:zlib";
import { gzipHostingBytes } from "@caelo-cms/static-generator";

const HEADER_BYTES = 10;

/** {@link memberHeader}, once made. */
let header: Uint8Array | null = null;

/**
 * The header the coordinator frames every member with: the one its own
 * Hosting gzip writes (`gzipHostingBytes`: ID1 ID2, CM 8, no flags, MTIME
 * 0, XFL 0, and the OS byte of the system it runs on). A shard on the same
 * system writes the same, so its members are kept as they are; and a file
 * the publisher later gzips again from its plain bytes (a kept file Hosting
 * no longer has) comes out framed as the member Hosting was given.
 */
export function memberHeader(): Uint8Array {
  // Made on first use, not at import: the admin's build imports this
  // module to analyse its routes, outside Bun.
  if (header === null) {
    const made = Uint8Array.from(gzipHostingBytes(new Uint8Array(0)).subarray(0, HEADER_BYTES));
    if (made[3] !== 0) {
      throw new Error("the Hosting gzip writes header fields: a member could not be framed as it");
    }
    header = made;
  }
  return header;
}
const TRAILER_BYTES = 8;

/** A member that is no plain gzip of the bytes the pack index names. */
export class PackMemberError extends Error {
  override readonly name = "PackMemberError";
}

/** A file of a pack, inflated and checked. */
export interface PackMember {
  /** The file's own bytes. */
  readonly plain: Uint8Array;
  /** Its gzip, framed by the coordinator: what Hosting is given. */
  readonly gzip: Uint8Array;
}

/**
 * Take the gzip member `member` of a file the pack index says holds `size`
 * bytes.
 *
 * @throws PackMemberError when it is not one plain gzip of `size` bytes.
 */
export function takeMember(member: Uint8Array, size: number, what: string): PackMember {
  if (member.length < HEADER_BYTES + TRAILER_BYTES) {
    throw new PackMemberError(`${what} is no gzip: ${member.length} bytes`);
  }
  if (member[0] !== 0x1f || member[1] !== 0x8b || member[2] !== 0x08) {
    throw new PackMemberError(`${what} is no gzip of a DEFLATE stream`);
  }
  if (member[3] !== 0) {
    throw new PackMemberError(
      `${what} carries header fields (flags 0x${(member[3] as number).toString(16)}): a member is a plain gzip`,
    );
  }
  const deflate = member.subarray(HEADER_BYTES, member.length - TRAILER_BYTES);
  const trailer = Buffer.from(
    member.buffer,
    member.byteOffset + member.length - TRAILER_BYTES,
    TRAILER_BYTES,
  );
  let plain: Buffer;
  let consumed: number;
  try {
    // The size the index names is the most it may inflate to; one byte
    // more is room to see that it holds more than that.
    const inflated = inflateRawSync(deflate, {
      info: true,
      maxOutputLength: size + 1,
    } as Parameters<typeof inflateRawSync>[1]) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    plain = inflated.buffer;
    consumed = inflated.engine.bytesWritten;
  } catch (e) {
    throw new PackMemberError(
      `${what} does not inflate to the ${size} bytes its index names: ${(e as Error).message}`,
    );
  }
  if (consumed !== deflate.length) {
    throw new PackMemberError(
      `${what} holds ${deflate.length - consumed} bytes after its DEFLATE stream (a second member or trailing bytes)`,
    );
  }
  if (plain.length !== size) {
    throw new PackMemberError(
      `${what} inflates to ${plain.length} bytes, and its index names ${size}`,
    );
  }
  if (trailer.readUInt32LE(4) !== size % 2 ** 32 || trailer.readUInt32LE(0) !== crc32(plain)) {
    throw new PackMemberError(`${what}'s CRC-32 or size is not that of the bytes it inflates to`);
  }
  // A copy either way: the output holds a file's gzip until it is
  // uploaded, and a view would keep the whole pack alive with it.
  const frame = memberHeader();
  const framed = frame.every((b, i) => member[i] === b);
  const gzip = framed
    ? Buffer.from(member)
    : Buffer.concat([frame, deflate, trailer], member.length);
  return { plain, gzip };
}
