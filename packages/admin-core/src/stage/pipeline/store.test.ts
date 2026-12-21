// SPDX-License-Identifier: MPL-2.0

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DirectoryStore, keyClass, pipelineKeys, SEGMENTS, segmentOf } from "./store.js";

const RUN = "00000000-0000-4000-8000-000000000001";
const SHA = "ab".repeat(32);

describe("the pipeline's keys", () => {
  it("every builder makes a key of a known class", () => {
    const made: Record<keyof typeof pipelineKeys, string | null> = {
      runPrefix: null,
      keptPrefix: null,
      contentPrefix: null,
      manifest: pipelineKeys.manifest(RUN),
      segment: pipelineKeys.segment(RUN, "pages", SHA),
      input: pipelineKeys.input(RUN, 12),
      runContent: pipelineKeys.runContent(RUN, 12),
      pack: pipelineKeys.pack(RUN, 12),
      packIndex: pipelineKeys.packIndex(RUN, 12),
      result: pipelineKeys.result(RUN, 12),
      attachment: pipelineKeys.attachment(RUN, 12, "quality:facts"),
      summary: pipelineKeys.summary(RUN, 3),
      spill: pipelineKeys.spill(RUN, "entries", 12),
      entries: pipelineKeys.entries(RUN),
      entriesSegment: pipelineKeys.entriesSegment(RUN, "a7"),
      entriesSummary: pipelineKeys.entriesSummary(RUN),
      consumerKept: pipelineKeys.consumerKept(RUN, 12, "quality:facts"),
      faces: pipelineKeys.faces(RUN),
      facesSegment: pipelineKeys.facesSegment(RUN, "a7"),
      content: pipelineKeys.content(RUN, 12),
      recordSegment: pipelineKeys.recordSegment(RUN, "a7"),
    };
    const classes = Object.fromEntries(
      Object.entries(made).flatMap(([name, key]) => (key === null ? [] : [[name, keyClass(key)]])),
    );
    expect(classes).toEqual({
      manifest: "run-in",
      segment: "run-in",
      input: "run-in",
      runContent: "run-in",
      pack: "run-out",
      packIndex: "run-out",
      result: "run-out",
      attachment: "run-out",
      summary: "run-out",
      // The coordinator's own working objects of a run: no shard reads or writes them.
      spill: "run-own",
      entries: "kept",
      entriesSegment: "kept",
      entriesSummary: "kept",
      consumerKept: "kept",
      faces: "kept",
      facesSegment: "kept",
      // Kept, and read by shards: a content object.
      content: "kept-in",
      // The record's rows: the coordinator's alone (no shard gets a URL for it).
      recordSegment: "kept",
    });
    // What ends with a run sits under its prefix; what outlives it does not.
    for (const [name, key] of Object.entries(made)) {
      if (key === null) continue;
      expect({ name, underRun: key.startsWith(`${pipelineKeys.runPrefix(RUN)}/`) }).toEqual({
        name,
        underRun: classes[name] !== "kept" && classes[name] !== "kept-in",
      });
    }
    expect(
      pipelineKeys
        .consumerKept(RUN, 1, "quality:facts")
        .startsWith(`${pipelineKeys.keptPrefix(RUN)}/`),
    ).toBeTrue();
    expect(
      pipelineKeys.content(RUN, 1).startsWith(`${pipelineKeys.contentPrefix(RUN)}/`),
    ).toBeTrue();
  });

  it("puts a page into the segment of its id's first two hex digits", () => {
    expect(segmentOf("A7c0e2c4-0000-4000-8000-000000000000")).toBe("a7");
    expect(SEGMENTS).toHaveLength(256);
    expect(SEGMENTS[0]).toBe("00");
    expect(SEGMENTS[255]).toBe("ff");
  });

  it("a key no builder makes has no class", () => {
    for (const key of [
      "runs/x/in/manifest.json",
      `runs/${RUN}/other`,
      "elsewhere",
      `packs/${RUN}`,
      `faces/${RUN}/a.json`,
      `faces/${RUN}/0g.json`,
      `entries/${RUN}/a.jsonl`,
      `entries/${RUN}/other.json`,
    ]) {
      expect(() => keyClass(key)).toThrow();
    }
  });
});

describe("the directory store", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  it("writes whole objects, reads ranges, and drops a run's prefix alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pipeline-store-"));
    dirs.push(dir);
    const store = new DirectoryStore(dir);
    const input = pipelineKeys.input(RUN, 0);
    expect(await store.get(input)).toBeNull();
    await store.put(input, "0123456789");
    await store.put(pipelineKeys.entries(RUN), "kept");
    expect(Buffer.from((await store.get(input)) as Uint8Array).toString()).toBe("0123456789");
    expect(Buffer.from(await store.getRange(input, 3, 4)).toString()).toBe("3456");
    expect(await store.readUrl(input)).toStartWith("file://");
    // No temporary file is left beside an object.
    expect(await readdir(join(dir, "runs", RUN, "in", "chunks"))).toEqual(["0.json"]);
    await store.deletePrefix(pipelineKeys.runPrefix(RUN));
    expect(await store.get(input)).toBeNull();
    expect(await store.get(pipelineKeys.entries(RUN))).not.toBeNull();
    expect(() => store.get("../outside")).toThrow();
  });
});
