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
 * Here each chunk's lines become one object of the run, written by the
 * coordinator alone (`runs/<run>/own/…`, which no shard may write), its
 * lines ordered by segment; the admin keeps where each segment's lines
 * lie in it. The end step reads them back a group of segments at a time
 * (one range of each chunk's object per group), so it holds a part of the
 * lines, never all of them.
 */

import { runBatched } from "@caelo-cms/shared";
import { type PipelineStore, segmentOf } from "./store.js";

/** Objects written at once; a chunk waits for room past it. */
const PUTS_IN_FLIGHT = 4;
/** Ranges read at once by {@link LineSpill.read}. */
const READS_AT_ONCE = 32;

/**
 * One part's object: its key, and where each segment it holds lies in it.
 * Typed arrays, not a map: a chunk holds lines of some 150 segments, and a
 * map entry per segment and part would cost about 4 MB at 50,000 pages.
 */
interface SpilledPart {
  readonly key: string;
  /** The segments it holds (their numbers, `parseInt(segment, 16)`), ascending. */
  readonly segments: Uint8Array;
  /** `offsets[i]` to `offsets[i + 1]`: the bytes of `segments[i]`. */
  readonly offsets: Uint32Array;
}

/**
 * The lines of one kind a run spills, chunk by chunk. A line is
 * `<page id>\t<text>` and holds no newline.
 */
export class LineSpill {
  readonly #store: PipelineStore;
  readonly #keyOf: (part: number) => string;
  readonly #parts: SpilledPart[] = [];
  /** The bytes spilled per segment, to cut the read into groups. */
  readonly #bytes = new Map<string, number>();
  readonly #inFlight = new Set<Promise<void>>();
  #failure: unknown = null;
  #closed = false;

  /**
   * @param keyOf the key of the object of part `part` (a chunk, or a batch
   *   of rows the run writes after its chunks); each part is put once.
   */
  constructor(store: PipelineStore, keyOf: (part: number) => string) {
    this.#store = store;
    this.#keyOf = keyOf;
  }

  /**
   * Spill part `part`'s lines. It returns once the object is on its way;
   * it waits only while {@link PUTS_IN_FLIGHT} objects are, and throws a
   * failed earlier put's error.
   */
  async put(part: number, lines: readonly string[]): Promise<void> {
    if (this.#closed) throw new Error("line-spill: the run has ended, nothing more is spilled");
    this.#throwFailure();
    if (lines.length === 0) return;
    const bySegment = new Map<string, string[]>();
    for (const line of lines) {
      const tab = line.indexOf("\t");
      if (tab <= 0 || line.includes("\n")) {
        throw new Error(`line-spill: "${line.slice(0, 60)}" is no page's line (a Caelo bug)`);
      }
      const segment = segmentOf(line.slice(0, tab));
      const list = bySegment.get(segment);
      if (list) list.push(line);
      else bySegment.set(segment, [line]);
    }
    const held = [...bySegment.keys()].sort();
    const segments = new Uint8Array(held.length);
    const offsets = new Uint32Array(held.length + 1);
    const texts: string[] = [];
    let at = 0;
    for (const [i, segment] of held.entries()) {
      const text = `${(bySegment.get(segment) as string[]).join("\n")}\n`;
      const bytes = Buffer.byteLength(text);
      segments[i] = Number.parseInt(segment, 16);
      this.#bytes.set(segment, (this.#bytes.get(segment) ?? 0) + bytes);
      texts.push(text);
      at += bytes;
      offsets[i + 1] = at;
    }
    const key = this.#keyOf(part);
    this.#parts.push({ key, segments, offsets });
    while (this.#inFlight.size >= PUTS_IN_FLIGHT) {
      await Promise.race(this.#inFlight);
      this.#throwFailure();
    }
    const put: Promise<void> = this.#store
      .put(key, texts.join(""))
      .catch((e: unknown) => {
        this.#failure ??= e;
      })
      .finally(() => this.#inFlight.delete(put));
    this.#inFlight.add(put);
  }

  /** Wait for every object spilled so far; throws a failed put's error. */
  async flush(): Promise<void> {
    await this.#drain();
    this.#throwFailure();
  }

  /**
   * A run that failed: take no more parts, and wait for every put on its
   * way, failed or not. Its prefix is deleted after this; a put that ended
   * after the deletion listed the prefix would leave its object behind.
   */
  async close(): Promise<void> {
    this.#closed = true;
    await this.#drain();
  }

  async #drain(): Promise<void> {
    // A put records its own failure and settles: the race never rejects.
    while (this.#inFlight.size > 0) await Promise.race(this.#inFlight);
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
   * each part that holds any of them. Waits for the puts first.
   */
  async read(segments: readonly string[]): Promise<Map<string, Map<string, string>>> {
    await this.flush();
    const wanted = new Uint8Array(256);
    for (const segment of segments) wanted[Number.parseInt(segment, 16)] = 1;
    const out = new Map<string, Map<string, string>>();
    for (const segment of segments) out.set(segment, new Map());
    await runBatched(this.#parts, READS_AT_ONCE, async (part: SpilledPart) => {
      let start = -1;
      let end = -1;
      for (let i = 0; i < part.segments.length; i += 1) {
        if (wanted[part.segments[i] as number] !== 1) continue;
        if (start < 0) start = part.offsets[i] as number;
        end = part.offsets[i + 1] as number;
      }
      if (start < 0) return;
      const text = Buffer.from(await this.#store.getRange(part.key, start, end - start)).toString(
        "utf8",
      );
      for (const line of text.split("\n")) {
        if (line === "") continue;
        const tab = line.indexOf("\t");
        const pageId = line.slice(0, tab);
        const segment = segmentOf(pageId);
        // The range runs from the first asked segment the part has to the
        // last, and may pass one that was not asked for.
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

  #throwFailure(): void {
    if (this.#failure !== null) throw this.#failure;
  }
}
