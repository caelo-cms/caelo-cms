// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import {
  type ChunkRef,
  chunkResultSchema,
  chunksOfShard,
  PIPELINE_FORMAT,
  packFileSchema,
  type RunManifest,
  runManifestSchema,
  SEGMENT_NAMES,
} from "./formats.js";

const RUN = "00000000-0000-4000-8000-000000000001";
const SHA = "a".repeat(64);

function chunk(index: number): ChunkRef {
  const at = `file:///tmp/run/chunks/${index}`;
  return {
    index,
    pages: 200,
    input: `${at}.in.json`,
    content: `${at}.content.json`,
    pack: `${at}.pack`,
    packIndex: `${at}.index.json`,
    result: `${at}.result.json`,
  };
}

function manifest(shards: number, chunks: number): RunManifest {
  return {
    v: PIPELINE_FORMAT,
    runId: RUN,
    shards,
    bundle: SEGMENT_NAMES.map((name) => ({
      name,
      url: `file:///tmp/run/bundle/${name}`,
      sha256: SHA,
      bytes: 1,
    })),
    chunks: Array.from({ length: chunks }, (_, i) => chunk(i)),
    summaries: Array.from({ length: shards }, (_, i) => `file:///tmp/run/shards/${i}.json`),
    inputWaitMs: 60_000,
  };
}

describe("the run manifest", () => {
  it("gives every chunk to exactly one shard, in order", () => {
    const m = runManifestSchema.parse(manifest(3, 8));
    const taken = [0, 1, 2].map((s) => chunksOfShard(m, s).map((c) => c.index));
    expect(taken).toEqual([
      [0, 3, 6],
      [1, 4, 7],
      [2, 5],
    ]);
  });

  it("refuses a manifest whose chunks skip a number, lack a summary or a segment", () => {
    const gap = manifest(1, 2);
    expect(
      runManifestSchema.safeParse({ ...gap, chunks: [chunk(0), chunk(2)] }).success,
    ).toBeFalse();
    expect(runManifestSchema.safeParse({ ...manifest(2, 1), summaries: [] }).success).toBeFalse();
    expect(
      runManifestSchema.safeParse({ ...gap, bundle: gap.bundle.slice(1) }).success,
    ).toBeFalse();
  });

  it("names objects by URL: any scheme with a transport, never plain http", () => {
    const m = manifest(1, 1);
    const withSummary = (url: string) =>
      runManifestSchema.safeParse({ ...m, summaries: [url] }).success;
    expect(withSummary("https://storage.example/x?sig=1")).toBeTrue();
    expect(withSummary("gs://bucket/runs/1/out/0.json")).toBeTrue();
    expect(withSummary("http://example.com/x")).toBeFalse();
    expect(withSummary("/tmp/x")).toBeFalse();
  });
});

describe("what a shard writes", () => {
  it("names served files by build-relative paths only", () => {
    const file = (path: string) =>
      packFileSchema.safeParse({ path, start: 0, length: 1, size: 1 }).success;
    expect(file("about/index.html")).toBeTrue();
    for (const bad of ["/etc/passwd", "../x", "a/../b", "a//b", "a\\b", ""]) {
      expect(file(bad)).toBeFalse();
    }
  });

  it("is refused with a field the coordinator does not know", () => {
    const ok = {
      v: PIPELINE_FORMAT,
      runId: RUN,
      chunk: 0,
      shard: 0,
      ok: true,
      pages: 1,
      files: 1,
      pack: { bytes: 1 },
      packIndex: { bytes: 1, sha256: SHA },
      phases: [],
    };
    expect(chunkResultSchema.safeParse(ok).success).toBeTrue();
    // Format 2: the pack is named by its size; its members are what is checked.
    expect(
      chunkResultSchema.safeParse({ ...ok, pack: { bytes: 1, sha256: SHA } }).success,
    ).toBeFalse();
    expect(chunkResultSchema.safeParse({ ...ok, extra: 1 }).success).toBeFalse();
  });
});
