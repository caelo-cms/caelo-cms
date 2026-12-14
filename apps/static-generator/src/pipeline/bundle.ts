// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — a run's bundle as objects: the four
 * segments the coordinator writes once and every shard reads
 * (`docs/dev/stage-pipeline.md`, section 5).
 *
 * `site` is one JSON object; `pages` and `media` are JSON lines, a row
 * each, so a reader never holds the text and the rows of a whole table at
 * once; `verdicts` is the stored key runs back to back, each a count and
 * its 32-byte keys.
 */

import { createHash } from "node:crypto";
import type { VerdictRun } from "../check-verdicts.js";
import type { SegmentName } from "./formats.js";
import type { MediaRow, PageFaceRow, SiteSegment } from "./site-inputs.js";

const KEY_BYTES = 32;

/** One segment as an object: its bytes and their digest. */
export interface EncodedSegment {
  readonly name: SegmentName;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

/** The hex SHA-256 of `bytes`. */
export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function lines(rows: readonly unknown[]): Uint8Array {
  return Buffer.from(rows.map((r) => `${JSON.stringify(r)}\n`).join(""), "utf8");
}

function rowsOf<T>(bytes: Uint8Array): T[] {
  const text = Buffer.from(bytes).toString("utf8");
  const out: T[] = [];
  let at = 0;
  while (at < text.length) {
    const end = text.indexOf("\n", at);
    const line = end === -1 ? text.slice(at) : text.slice(at, end);
    if (line.length > 0) out.push(JSON.parse(line) as T);
    if (end === -1) break;
    at = end + 1;
  }
  return out;
}

/** The stored verdict runs as one object: per run its key count (u32 LE), then its keys. */
export function encodeVerdicts(runs: readonly VerdictRun[]): Uint8Array {
  const parts: Buffer[] = [];
  for (const run of runs) {
    const keys = Buffer.from(run.keys);
    const count = Buffer.alloc(4);
    count.writeUInt32LE(keys.length / KEY_BYTES);
    parts.push(count, keys);
  }
  return Buffer.concat(parts);
}

/** The runs of a `verdicts` segment, in order; a run's id is its place. */
export function decodeVerdicts(bytes: Uint8Array): VerdictRun[] {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const runs: VerdictRun[] = [];
  let at = 0;
  while (at < buf.length) {
    if (at + 4 > buf.length) throw new Error("the verdicts segment ends inside a run's count");
    const size = buf.readUInt32LE(at) * KEY_BYTES;
    at += 4;
    if (at + size > buf.length) throw new Error("the verdicts segment ends inside a run's keys");
    runs.push({ id: String(runs.length), keys: buf.subarray(at, at + size) });
    at += size;
  }
  return runs;
}

/** The bundle's segments as objects. */
export function encodeBundle(bundle: {
  readonly site: SiteSegment;
  readonly pages: readonly PageFaceRow[];
  readonly media: readonly MediaRow[];
  readonly verdicts: readonly VerdictRun[];
}): EncodedSegment[] {
  const segment = (name: SegmentName, bytes: Uint8Array): EncodedSegment => ({
    name,
    bytes,
    sha256: sha256Hex(bytes),
  });
  return [
    segment("site", Buffer.from(JSON.stringify(bundle.site), "utf8")),
    segment("pages", lines(bundle.pages)),
    segment("media", lines(bundle.media)),
    segment("verdicts", encodeVerdicts(bundle.verdicts)),
  ];
}

/** The bundle from its segments' bytes, by name. */
export function decodeBundle(segments: ReadonlyMap<SegmentName, Uint8Array>): {
  site: SiteSegment;
  pages: PageFaceRow[];
  media: MediaRow[];
  verdicts: VerdictRun[];
} {
  const of = (name: SegmentName): Uint8Array => {
    const bytes = segments.get(name);
    if (bytes === undefined) throw new Error(`the bundle lacks its "${name}" segment`);
    return bytes;
  };
  const site = JSON.parse(Buffer.from(of("site")).toString("utf8")) as SiteSegment;
  if (site.v !== 1) throw new Error(`the bundle's site segment is of format ${String(site.v)}`);
  return {
    site,
    pages: rowsOf<PageFaceRow>(of("pages")),
    media: rowsOf<MediaRow>(of("media")),
    verdicts: decodeVerdicts(of("verdicts")),
  };
}
