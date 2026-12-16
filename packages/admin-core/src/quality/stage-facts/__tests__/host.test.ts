// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the admin's side of the `quality:facts` consumer (host.ts):
 * it keeps a chunk's facts as the shard wrote them, once they are the
 * facts this Caelo's consumer writes for exactly the chunk's pages.
 */

import { describe, expect, it } from "bun:test";
import type { ConsumerChunk } from "../../../stage/pipeline/consumer-hosts.js";
import { CHUNK_FACTS_FORMAT, encodeChunkFacts, STAGE_FACTS_CONSUMER } from "../chunk-facts.js";
import { stageFactsStamp } from "../consumer.js";
import { factsConsumerHost } from "../host.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const pageFacts = (n: number) => ({
  path: `/p${n}`,
  urlPath: `/p${n}/`,
  notFound: false,
  hash: `h${n}`,
  deps: {},
  facts: {},
});

function attachment(pages: readonly number[], taken = stageFactsStamp()): Uint8Array {
  return encodeChunkFacts(
    { v: CHUNK_FACTS_FORMAT, taken, pages: pages.map(id) },
    { parts: {}, pages: Object.fromEntries(pages.map((n) => [id(n), pageFacts(n)])) },
  );
}

const chunkOf = (pages: readonly number[], bytes: Uint8Array | null): ConsumerChunk => ({
  targetId: id(800),
  runId: id(900),
  gen: 1,
  chunk: 4,
  pages: pages.map((n) => ({
    pageId: id(n),
    path: `/p${n}`,
    outputHash: `h${n}`,
    value: undefined,
  })),
  attachment: bytes,
});

const keep = (chunk: ConsumerChunk) => {
  if (!factsConsumerHost.keep) throw new Error("the host keeps nothing");
  return factsConsumerHost.keep(chunk);
};

describe("#1872 — the facts consumer's host part", () => {
  it("is named as the consumer and keeps the attachment as it is", () => {
    expect(factsConsumerHost.name).toBe(STAGE_FACTS_CONSUMER);
    const bytes = attachment([1, 2]);
    expect(keep(chunkOf([2, 1], bytes))).toBe(bytes);
  });

  it("refuses a chunk without facts: its shard ran without the consumer", () => {
    expect(() => keep(chunkOf([1], null))).toThrow(/came without the facts of its pages/);
  });

  it("refuses facts another Caelo took", () => {
    const other = { ...stageFactsStamp(), release: "9.9.9" };
    expect(() => keep(chunkOf([1], attachment([1], other)))).toThrow(
      /the shard runs another Caelo than the admin/,
    );
    const otherChecks = { ...stageFactsStamp(), checks: ["links"] };
    expect(() => keep(chunkOf([1], attachment([1], otherChecks)))).toThrow(/another Caelo/);
  });

  it("refuses facts of other pages than the chunk rendered", () => {
    expect(() => keep(chunkOf([1, 2], attachment([1])))).toThrow(/not the facts of its pages/);
    expect(() => keep(chunkOf([1, 2], attachment([1, 3])))).toThrow(/not the facts of its pages/);
  });

  it("refuses bytes that are no facts object", () => {
    expect(() => keep(chunkOf([1], Buffer.from("garbage")))).toThrow(/no header line/);
  });
});
