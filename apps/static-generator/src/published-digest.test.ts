// SPDX-License-Identifier: MPL-2.0

/**
 * #1875 (decision 5) — Hosting's files are gzipped at level 6, in memory in
 * one call. The bytes are pinned: a Bun or zlib-ng upgrade that changes
 * them changes every file's Hosting hash (one full upload), and that must
 * be seen in review, not discovered on a live Stage.
 */

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { gunzipSync } from "node:zlib";
import {
  digestProfile,
  digestStream,
  gzipHostingBytes,
  HOSTING_GZIP_LEVEL,
  hostingGzipOf,
} from "./published-digest.js";

/** A page-shaped text of about 22 KB: head CSS, a header, repeated sections, a footer. */
function fixturePage(): Uint8Array {
  const css = Array.from(
    { length: 300 },
    (_, i) =>
      `.m__e${i}{margin:${i % 7}px;color:#${(i * 1234567).toString(16).slice(0, 6).padStart(6, "0")}}`,
  ).join("\n");
  const sections = Array.from(
    { length: 40 },
    (_, i) =>
      `<section class="copy"><h2>Part ${i} of the migration guide</h2><p>A site migration moves URLs, templates and content at once; every redirect, canonical and internal link has to land where search engines expect it. Paragraph ${i}.</p><a href="/news-${i}/">Read more</a></section>`,
  ).join("\n");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fixture</title><style>${css}</style></head><body><header><nav>${Array.from({ length: 30 }, (_, i) => `<a href="/t/${i}/">Topic ${i}</a>`).join("")}</nav></header><main>${sections}</main><footer><p>Copyright 2026</p></footer></body></html>`;
  return new TextEncoder().encode(html);
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/**
 * `gz` with its header's OS byte (RFC 1952: byte 9) set to Unix, as the
 * admin's Linux container writes it: zlib-ng names the platform there (macOS
 * writes 0x13), and a file's hash is only ever compared with one taken on
 * the same machine. Everything else is pinned as it is.
 */
function asOnLinux(gz: Uint8Array): Uint8Array {
  expect([0x03, 0x13]).toContain(gz[9] as number);
  const out = gz.slice();
  out[9] = 0x03;
  return out;
}

describe("the hosting gzip (#1875)", () => {
  it("is level 6", () => {
    expect(HOSTING_GZIP_LEVEL).toBe(6);
  });

  it("gives these exact bytes for the fixture page (pinned: a change re-uploads every file)", () => {
    const page = fixturePage();
    const gz = gzipHostingBytes(page);
    expect(new Uint8Array(gunzipSync(gz))).toEqual(page);
    expect({ input: page.byteLength, size: gz.byteLength, sha256: sha(asOnLinux(gz)) }).toEqual(
      PINNED_PAGE,
    );
  });

  it("names its profile by its level and a hash of its output", async () => {
    // The hash covers the header's OS byte, so it differs by platform; a
    // stored digest with another profile is taken again before a build.
    expect(await digestProfile()).toMatch(/^gzip6-[0-9a-f]{16}$/);
  });
});

const PINNED_PAGE = {
  input: 22330,
  size: 3460,
  sha256: "6bdab889876506c13d9b7d8efd0288ba726d5e6c649c6184d216b367a16f8f14",
};

/** A media-sized text of `n` bytes, varied enough that the gzip is not trivial. */
function largeFile(n: number): Uint8Array {
  const parts: string[] = [];
  let len = 0;
  for (let i = 0; len < n; i += 1) {
    const line = `<section class="c${i % 13}"><h2>Part ${i}</h2><p>Moves ${i * 31} URLs; lands ${((i * 2654435761) >>> 0).toString(36)}.</p></section>\n`;
    parts.push(line);
    len += line.length;
  }
  return new TextEncoder().encode(parts.join("").slice(0, n));
}

/** `bytes` as a reader delivers them: chunk sizes from `cuts`, the last one repeating. */
function readAs(bytes: Uint8Array, cuts: readonly number[]): Readable {
  let at = 0;
  let k = 0;
  return new Readable({
    read() {
      if (at >= bytes.byteLength) {
        this.push(null);
        return;
      }
      const size = cuts[Math.min(k, cuts.length - 1)] as number;
      k += 1;
      const end = Math.min(at + size, bytes.byteLength);
      this.push(Buffer.from(bytes.buffer, bytes.byteOffset + at, end - at));
      at = end;
    },
  });
}

async function gzipOf(source: Readable): Promise<Uint8Array> {
  const parts: Buffer[] = [];
  for await (const c of hostingGzipOf(source)) parts.push(c as Buffer);
  return new Uint8Array(Buffer.concat(parts));
}

describe("a streamed file's gzip does not depend on how it is read (#1875 review)", () => {
  const file = largeFile(700_000);
  const readings: [string, number[]][] = [
    ["the upload's 64 KiB reads", [65536]],
    ["16 KiB reads", [16384]],
    ["100,000-byte reads", [100000]],
    ["one short read", [65536, 40000, 65536]],
    ["Bun.file().stream()'s 256 KiB then 512 KiB", [262144, 524288]],
    ["the whole file at once", [file.byteLength]],
  ];

  it("the stored digest and the upload's bytes agree for every reading", async () => {
    const upload = await gzipOf(readAs(file, [65536]));
    for (const [, cuts] of readings) {
      const digest = await digestStream(readAs(file, cuts));
      expect(digest.size).toBe(file.byteLength);
      expect(digest.gzipSha256).toBe(sha(upload));
      expect(digest.gzipSize).toBe(upload.byteLength);
      expect(sha(await gzipOf(readAs(file, cuts)))).toBe(sha(upload));
    }
    expect(new Uint8Array(gunzipSync(upload))).toEqual(file);
  });

  it("gives these exact bytes for a file larger than one chunk (pinned)", async () => {
    const gz = await gzipOf(readAs(file, [100000]));
    expect({ size: gz.byteLength, sha256: sha(asOnLinux(gz)) }).toEqual(PINNED_LARGE);
  });
});

const PINNED_LARGE = {
  size: 105521,
  sha256: "2cb540b0ae28f021a86eb67cfbe920b201e1fe2d9b05aa45f2b0a5de5b095b59",
};
