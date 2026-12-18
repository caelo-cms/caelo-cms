// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the object a chunk's facts are kept as (chunk-facts.ts):
 * its header reads without the body, the whole reads back as written, and
 * anything else is refused (a shard wrote it: untrusted).
 */

import { describe, expect, it } from "bun:test";
import { gzipSync } from "node:zlib";
import {
  CHUNK_FACTS_FORMAT,
  type ChunkFactsBody,
  type ChunkFactsHeader,
  decodeChunkFacts,
  encodeChunkFacts,
  readChunkFactsHeader,
} from "../chunk-facts.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PART = "AAAAAAAAAAAAAAAAAAAAAA";

const header: ChunkFactsHeader = {
  v: CHUNK_FACTS_FORMAT,
  taken: { epoch: 1, release: "0.0.0", checks: ["structure", "links"] },
  pages: [id(1), id(2)],
};

const body: ChunkFactsBody = {
  parts: { [PART]: [{ raw: "/a", moduleId: id(9) }] },
  pages: {
    [id(1)]: {
      path: "/",
      urlPath: "/",
      notFound: false,
      hash: "h1",
      deps: { "structure/module:x": "d" },
      facts: { links: { links: { $parts: [PART] }, baseHref: null, truncated: false } },
    },
    [id(2)]: {
      path: "/gone",
      urlPath: "/404.html",
      notFound: true,
      hash: "h2",
      deps: {},
      facts: {},
      failed: { structure: "boom" },
    },
  },
};

describe("#1872 — a chunk's facts object", () => {
  it("reads back as written", () => {
    const bytes = encodeChunkFacts(header, body);
    expect(decodeChunkFacts(bytes)).toEqual({ header, body });
  });

  it("gives its header without inflating the body", () => {
    const bytes = encodeChunkFacts(header, body);
    // The body cut off: the header still reads.
    const end = bytes.indexOf(0x0a);
    expect(readChunkFactsHeader(bytes.subarray(0, end + 3))).toEqual(header);
    expect(() => decodeChunkFacts(bytes.subarray(0, end + 3))).toThrow(/cannot be read/);
  });

  it("refuses bytes that are no such object", () => {
    expect(() => readChunkFactsHeader(Buffer.from("no newline here"))).toThrow(/no header line/);
    expect(() => readChunkFactsHeader(Buffer.from("not json\n"))).toThrow(/not JSON/);
    expect(() => readChunkFactsHeader(Buffer.from('{"v":2}\n'))).toThrow(/not valid/);
    expect(() =>
      readChunkFactsHeader(Buffer.from(`${JSON.stringify({ ...header, extra: 1 })}\n`)),
    ).toThrow(/not valid/);
  });

  it("refuses a body that does not hold the pages its header names", () => {
    const other = encodeChunkFacts({ ...header, pages: [id(1), id(3)] }, body);
    expect(() => decodeChunkFacts(other)).toThrow(/do not hold the pages/);
    const fewer = encodeChunkFacts({ ...header, pages: [id(1)] }, body);
    expect(() => decodeChunkFacts(fewer)).toThrow(/do not hold the pages/);
  });

  it("refuses a body of another shape", () => {
    const head = Buffer.from(`${JSON.stringify(header)}\n`);
    const bad = Buffer.concat([head, gzipSync(JSON.stringify({ parts: {}, pages: [] }))]);
    expect(() => decodeChunkFacts(bad)).toThrow(/not valid/);
    const notGzip = Buffer.concat([head, Buffer.from("plain")]);
    expect(() => decodeChunkFacts(notGzip)).toThrow(/cannot be read/);
  });
});
