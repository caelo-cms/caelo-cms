// SPDX-License-Identifier: MPL-2.0

/**
 * CRC32C (Castagnoli, reflected polynomial 0x82F63B78): the checksum Cloud
 * Storage keeps of every object. The GCS publisher names each file of a
 * build by it (the staging slot's manifest, the live manifest) and hands it
 * to the upload, so Cloud Storage verifies the bytes on arrival.
 *
 * #1877 — computed once per file, eight bytes per step (slicing-by-8): the
 * byte-at-a-time loop took 0.18 ms per 68 KB page, and the storage library
 * computed it a second time over the same bytes for its own check (now off:
 * the server checks the value we send).
 */

const TABLES = (() => {
  const t = new Uint32Array(8 * 256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
    t[i] = c >>> 0;
  }
  for (let i = 0; i < 256; i++) {
    // biome-ignore lint/style/noNonNullAssertion: every index below 2048 is set
    let c = t[i]!;
    for (let k = 1; k < 8; k++) {
      // biome-ignore lint/style/noNonNullAssertion: every index below 2048 is set
      c = (c >>> 8) ^ t[c & 0xff]!;
      t[k * 256 + i] = c >>> 0;
    }
  }
  return t;
})();

/** CRC32C of `bytes`, as an unsigned 32-bit integer. */
export function crc32c(bytes: Uint8Array): number {
  const t = TABLES;
  let c = 0xffffffff;
  let i = 0;
  const end8 = bytes.length - (bytes.length % 8);
  /* biome-ignore-start lint/style/noNonNullAssertion: indexes are inside the
     bytes and inside the 2048-entry table by construction */
  for (; i < end8; i += 8) {
    const lo =
      (c ^ (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24))) >>>
      0;
    c =
      t[1792 + (lo & 0xff)]! ^
      t[1536 + ((lo >>> 8) & 0xff)]! ^
      t[1280 + ((lo >>> 16) & 0xff)]! ^
      t[1024 + (lo >>> 24)]! ^
      t[768 + bytes[i + 4]!]! ^
      t[512 + bytes[i + 5]!]! ^
      t[256 + bytes[i + 6]!]! ^
      t[bytes[i + 7]!]!;
  }
  for (; i < bytes.length; i++) c = (c >>> 8) ^ t[(c ^ bytes[i]!) & 0xff]!;
  /* biome-ignore-end lint/style/noNonNullAssertion: see above */
  return (c ^ 0xffffffff) >>> 0;
}

/** CRC32C of `bytes` as Cloud Storage reports it (`crc32c` metadata): base64 of 4 big-endian bytes. */
export function crc32cBase64(bytes: Uint8Array): string {
  const crc = crc32c(bytes);
  return Buffer.from([
    (crc >>> 24) & 0xff,
    (crc >>> 16) & 0xff,
    (crc >>> 8) & 0xff,
    crc & 0xff,
  ]).toString("base64");
}
