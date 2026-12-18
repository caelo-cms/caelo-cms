// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #2053 (epic #1872) — the per-page lines a run writes by segment at
 * its end (each built page's entries for the next Stage, the record's page
 * rows), kept in the run store as the chunks come in instead of in the
 * admin's memory.
 *
 * A chunk's pages spread over most of the 256 segments (the chunks follow
 * where the pages' rows lie on disk, not their segments), so a segment's
 * lines are complete only once every chunk is in, and holding them until
 * then cost about 2.5 KB a page: 125 MB of a 2 GiB admin at 50,000 pages.
 * Here the lines gather into objects of about {@link OBJECT_BYTES} each,
 * written by the coordinator alone (`runs/<run>/own/…`, which no shard may
 * write), their lines ordered by segment; the admin keeps where each
 * segment's lines lie in each object. The end step reads them back a group
 * of segments at a time, one range of each object per group, so it holds a
 * part of the lines, never all of them.
 *
 * Why objects of several chunks, not one a chunk: the end step reads one
 * range per object and group. A chunk's object made that 2,000 range reads
 * at 50,000 pages, about two seconds of every full Stage on a bucket; an
 * object of 2 MiB makes it some 500.
 */

import { runBatched } from "@caelo-cms/shared";
import { type PipelineStore, segmentOf } from "./store.js";

/**
 * About how much of the lines one object holds: what the admin holds of
 * them before it writes one (and a copy of it while it does). 2 MiB keeps
 * that small against the per-page bar and makes some 60 objects at 50,000
 * pages.
 */
const OBJECT_BYTES = 2 * 1024 * 1024;
/** Objects written at once; the next waits for room. */
const PUTS_IN_FLIGHT = 2;
/** Ranges read at once by {@link LineSpill.read}. */
const READS_AT_ONCE = 32;

/**
 * One object: its key, and where each segment it holds lies in it. Typed
 * arrays, not a map: an object holds lines of most segments.
 */
interface SpilledObject {
  readonly key: string;
  /** The segments it holds (their numbers, `parseInt(segment, 16)`), ascending. */
  readonly segments: Uint8Array;
  /** `offsets[i]` to `offsets[i + 1]`: the bytes of `segments[i]`. */
  readonly offsets: Uint32Array;
}

/** A line is `<page id>\t<text>` and holds no newline. */
export class LineSpill {
  readonly #store: PipelineStore;
  readonly #keyOf: (part: number) => string;
  readonly #objects: SpilledObject[] = [];
  /** Lines not written yet, by segment, with the bytes each segment's take; and all their bytes. */
  #pending = new Map<string, { lines: string[]; bytes: number }>();
  #pendingBytes = 0;
  /** The bytes spilled per segment, to cut the read into groups. */
  readonly #bytes = new Map<string, number>();
  readonly #inFlight = new Set<Promise<void>>();
  #failure: unknown = null;
  #closed = false;

  /** @param keyOf the key of the run's `part`th object of this kind. */
  constructor(store: PipelineStore, keyOf: (part: number) => string) {
    this.#store = store;
    this.#keyOf = keyOf;
  }

  /**
   * Spill `lines`. Once the lines held reach {@link OBJECT_BYTES} they go
   * out as one object; this waits only while {@link PUTS_IN_FLIGHT} objects
   * are on their way, and throws a failed earlier put's error.
   */
  async put(lines: readonly string[]): Promise<void> {
    if (this.#closed) throw new Error("line-spill: the run has ended, nothing more is spilled");
    this.#throwFailure();
    for (const line of lines) {
      const tab = line.indexOf("\t");
      if (tab <= 0 || line.includes("\n")) {
        throw new Error(`line-spill: "${line.slice(0, 60)}" is no page's line (a Caelo bug)`);
      }
      const segment = segmentOf(line.slice(0, tab));
      const bytes = Buffer.byteLength(line) + 1;
      const held = this.#pending.get(segment);
      if (held) {
        held.lines.push(line);
        held.bytes += bytes;
      } else this.#pending.set(segment, { lines: [line], bytes });
      this.#pendingBytes += bytes;
      this.#bytes.set(segment, (this.#bytes.get(segment) ?? 0) + bytes);
    }
    if (this.#pendingBytes >= OBJECT_BYTES) await this.#writePending();
  }

  /** Write what is held, and wait for every object; throws a failed put's error. */
  async flush(): Promise<void> {
    this.#throwFailure();
    await this.#writePending();
    await this.#drain();
    this.#throwFailure();
  }

  /**
   * A run that failed: take no more lines, drop the ones held, and wait for
   * every object on its way, failed or not. Its prefix is deleted after
   * this; a put that ended after the deletion listed the prefix would leave
   * its object behind.
   */
  async close(): Promise<void> {
    this.#closed = true;
    this.#pending = new Map();
    this.#pendingBytes = 0;
    await this.#drain();
  }

  /**
   * `segments` (in order) cut into consecutive groups of about `1/parts`
   * of the bytes spilled each: the end step holds one group's lines at a
   * time. A segment is never split.
   */
  groups(segments: readonly string[], parts: number): string[][] {
    const total = segments.reduce((n, s) => n + (this.#bytes.get(s) ?? 0), 0);
    const per = Math.max(1, Math.ceil(total / Math.max(1, parts)));
    const out: string[][] = [];
    let group: string[] = [];
    let bytes = 0;
    for (const segment of segments) {
      group.push(segment);
      bytes += this.#bytes.get(segment) ?? 0;
      if (bytes >= per) {
        out.push(group);
        group = [];
        bytes = 0;
      }
    }
    if (group.length > 0) out.push(group);
    return out;
  }

  /**
   * The spilled lines of `segments`, by segment and page: one range of
   * each object that holds any of them. Flushes first.
   */
  async read(segments: readonly string[]): Promise<Map<string, Map<string, string>>> {
    await this.flush();
    const wanted = new Uint8Array(256);
    for (const segment of segments) wanted[Number.parseInt(segment, 16)] = 1;
    const out = new Map<string, Map<string, string>>();
    for (const segment of segments) out.set(segment, new Map());
    await runBatched(this.#objects, READS_AT_ONCE, async (object: SpilledObject) => {
      let start = -1;
      let end = -1;
      for (let i = 0; i < object.segments.length; i += 1) {
        if (wanted[object.segments[i] as number] !== 1) continue;
        if (start < 0) start = object.offsets[i] as number;
        end = object.offsets[i + 1] as number;
      }
      if (start < 0) return;
      const text = Buffer.from(await this.#store.getRange(object.key, start, end - start)).toString(
        "utf8",
      );
      for (const line of text.split("\n")) {
        if (line === "") continue;
        const tab = line.indexOf("\t");
        const pageId = line.slice(0, tab);
        const segment = segmentOf(pageId);
        // The range runs from the first asked segment the object has to
        // the last, and may pass one that was not asked for.
        const lines = out.get(segment);
        if (lines === undefined) continue;
        if (lines.has(pageId)) {
          throw new Error(`line-spill: page ${pageId} was spilled twice (a Caelo bug)`);
        }
        lines.set(pageId, line);
      }
    });
    return out;
  }

  /** The lines held go out as one object, ordered by segment. */
  async #writePending(): Promise<void> {
    if (this.#pendingBytes === 0) return;
    const pending = this.#pending;
    this.#pending = new Map();
    this.#pendingBytes = 0;
    const held = [...pending.keys()].sort();
    const segments = new Uint8Array(held.length);
    const offsets = new Uint32Array(held.length + 1);
    // One join of every line in segment order: a line takes its bytes and
    // its newline, as counted when it came.
    const ordered: string[] = [];
    let at = 0;
    for (const [i, segment] of held.entries()) {
      const { lines, bytes } = pending.get(segment) as { lines: string[]; bytes: number };
      segments[i] = Number.parseInt(segment, 16);
      for (const line of lines) ordered.push(line);
      at += bytes;
      offsets[i + 1] = at;
    }
    const body = `${ordered.join("\n")}\n`;
    const key = this.#keyOf(this.#objects.length);
    this.#objects.push({ key, segments, offsets });
    while (this.#inFlight.size >= PUTS_IN_FLIGHT) {
      await Promise.race(this.#inFlight);
      this.#throwFailure();
    }
    const put: Promise<void> = this.#store
      .put(key, body)
      .catch((e: unknown) => {
        this.#failure ??= e;
      })
      .finally(() => this.#inFlight.delete(put));
    this.#inFlight.add(put);
  }

  async #drain(): Promise<void> {
    // A put records its own failure and settles: the race never rejects.
    while (this.#inFlight.size > 0) await Promise.race(this.#inFlight);
  }

  #throwFailure(): void {
    if (this.#failure !== null) throw this.#failure;
  }
}
