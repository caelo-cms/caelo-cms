// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the record's page rows by segment (record-segments.ts): a
 * row reads back as it was written, a line that is no row of its segment
 * is refused, and a named segment the store lacks is an error the plan
 * turns into a build of every page.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LineSpill } from "./line-spill.js";
import {
  bySegment,
  NextRecord,
  pagesByGroup,
  parseRecordSegment,
  type RecordRow,
  RecordSegmentError,
  readRecordRows,
  recordLine,
  recordSegmentText,
} from "./record-segments.js";
import { DirectoryStore, pipelineKeys, segmentOf } from "./store.js";

const RUN = "00000000-0000-4000-8000-000000000001";
const OTHER_RUN = "00000000-0000-4000-8000-000000000002";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

function row(over: Partial<RecordRow> = {}): RecordRow {
  return {
    faceDigest: "face",
    linkDigest: "link",
    built: true,
    clock: false,
    pageSets: null,
    outputHash: "hash",
    filesDigest: "files",
    pathsDigest: "paths",
    keysDigest: "keys",
    keyGroup: null,
    runId: RUN,
    chunk: 3,
    contentRun: RUN,
    contentChunk: 3,
    ...over,
  };
}

/** A page id in segment `segment`. */
const pageIn = (segment: string, n: number): string =>
  `${segment}${n.toString(16).padStart(6, "0")}-0000-4000-8000-000000000000`;

describe("the record's rows by segment", () => {
  it("reads a row back as it was written, page sets and nulls included", () => {
    const a = pageIn("a7", 1);
    const b = pageIn("a7", 2);
    const rows = new Map<string, RecordRow>([
      [b, row({ clock: true, pageSets: [{ variant: null, pageType: "news" }], keyGroup: "g" })],
      [
        a,
        row({
          built: false,
          outputHash: null,
          filesDigest: null,
          pathsDigest: null,
          keysDigest: null,
          chunk: null,
          contentRun: null,
          contentChunk: null,
        }),
      ],
    ]);
    const text = recordSegmentText(rows);
    // Page id order, a line per page.
    expect(text.split("\n").map((l) => l.slice(0, 36))).toEqual([a, b]);
    expect(parseRecordSegment(text, "a7", RUN)).toEqual(rows);
  });

  it("refuses a line that names a page of another segment or is no row", () => {
    const a = pageIn("a7", 1);
    expect(() => parseRecordSegment(recordLine(a, row()), "b2", RUN)).toThrow(RecordSegmentError);
    expect(() => parseRecordSegment(`${a}\tnot json`, "a7", RUN)).toThrow("is not JSON");
    expect(() => parseRecordSegment(`${a}\t{"f":"face"}`, "a7", RUN)).toThrow("is no row");
    expect(parseRecordSegment("", "a7", RUN).size).toBe(0);
  });

  it("reads every segment the record names, and fails on one the store lacks", async () => {
    const root = await mkdtemp(join(tmpdir(), "caelo-record-segments-"));
    dirs.push(root);
    const store = new DirectoryStore(root);
    const a = pageIn("a7", 1);
    const c = pageIn("c3", 1);
    await store.put(pipelineKeys.recordSegment(RUN, "a7"), recordLine(a, row()));
    await store.put(
      pipelineKeys.recordSegment(OTHER_RUN, "c3"),
      recordLine(c, row({ runId: OTHER_RUN })),
    );
    const rows = await readRecordRows(store, { a7: RUN, c3: OTHER_RUN });
    expect([...rows.keys()].sort()).toEqual([a, c]);
    expect(rows.get(c)?.runId).toBe(OTHER_RUN);
    await expect(readRecordRows(store, { a7: RUN, d4: RUN })).rejects.toThrow(
      "the record's segment d4",
    );
  });

  it("groups rows by segment and built pages by key group", () => {
    const a = pageIn("a7", 1);
    const b = pageIn("a7", 2);
    const c = pageIn("c3", 1);
    const rows = new Map<string, RecordRow>([
      [a, row({ keyGroup: "g1" })],
      [b, row({ keyGroup: "g1" })],
      [c, row({ keyGroup: null })],
      // Not built: in no group's readers.
      [pageIn("c3", 2), row({ built: false, keyGroup: null, chunk: null })],
    ]);
    expect(bySegment(rows).get(segmentOf(a))).toEqual([a, b]);
    expect([...pagesByGroup(rows)]).toEqual([["g1", [a, b]]]);
  });

  it("writes a segment from the rows the run kept and the ones it wrote (spilled), and counts the groups", async () => {
    const a = pageIn("a7", 1);
    const b = pageIn("a7", 2);
    const c = pageIn("c3", 1);
    const before = new Map<string, RecordRow>([
      [a, row({ keyGroup: "g1", runId: OTHER_RUN, contentRun: OTHER_RUN })],
      [b, row({ keyGroup: "g1", runId: OTHER_RUN })],
      [c, row({ keyGroup: "g2", runId: OTHER_RUN })],
    ]);
    const dir = await mkdtemp(join(tmpdir(), "next-record-"));
    dirs.push(dir);
    const spill = new LineSpill(new DirectoryStore(dir), (part) =>
      pipelineKeys.spill(RUN, "record", part),
    );
    const next = new NextRecord(before, spill);
    await next.put(0, [[b, row({ keyGroup: "g2" })]]);
    next.drop(c);
    expect([...next.segments()].sort()).toEqual(["a7", "c3"]);
    const written = await next.read(["a7", "c3"]);
    const of = (segment: string) => written.get(segment) ?? new Map<string, string>();
    // a7: a as it was (pointer cleared when asked), b as the run wrote it.
    const kept = parseRecordSegment(next.segmentText("a7", [a, b], false, of("a7")), "a7", RUN);
    expect(kept.get(a)).toEqual(before.get(a));
    expect(kept.get(b)?.keyGroup).toBe("g2");
    const cleared = parseRecordSegment(next.segmentText("a7", [a, b], true, of("a7")), "a7", RUN);
    expect(cleared.get(a)?.contentRun).toBeNull();
    expect(cleared.get(b)?.contentRun).toBe(RUN);
    // c3 holds no page now.
    expect(next.segmentText("c3", [c], false, of("c3"))).toBe("");
    // A row the spill does not hold is a bug, not a page that left.
    expect(() => next.segmentText("a7", [a, b], false, new Map())).toThrow(
      "no row in the run's spill",
    );
    // g1: a; g2: b (c left); no group of zero.
    expect(next.groupPages()).toEqual({ g1: 1, g2: 1 });
    await expect(next.put(1, [[b, row()]])).rejects.toThrow("written twice");
  });
});
