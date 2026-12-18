// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the record's page rows, kept in the
 * store by segment (`record/<run>/<segment>.jsonl`, docs/dev/stage-pipeline.md
 * §12), not in Postgres.
 *
 * A row per page: its face and link digests, whether it is built, whether it
 * showed the clock and which page sets it reads, the digests of its files,
 * their paths and its stored read keys, the key group it names, the run and
 * chunk it was last rendered in, and the kept content object that holds its
 * own rows. A Stage reads every segment the record names before it plans
 * and writes again only the segments with a row it changed; the record's
 * state row (`stage_pipeline_state.facts.segments.record`) names, per
 * segment, the run whose object holds it. Commit stays the one update of
 * that row: an object a Stage wrote and did not commit is named by nothing.
 *
 * Only the coordinator writes and reads these objects: a store hands no URL
 * for them to a shard (store.ts `keyClass`, "kept"), and a render task's
 * account may create objects under `runs/<run>/out/` alone.
 *
 * Why not Postgres: a Stage that renders every page closed, wrote and later
 * deleted a row per page there, with its index entries, WAL and the
 * autovacuum after it, on the smallest install's 0.06 vCPU (at 50,000
 * pages 150,000 row changes, about 380,000 index entries and most of
 * 110 MB of WAL a Stage); every Stage read every row back to plan.
 */

import type { PageSetPredicate } from "@caelo-cms/shared";
import { z } from "zod";
import type { LineSpill } from "./line-spill.js";
import type { RecordedRow } from "./record.js";
import { type PipelineStore, pipelineKeys, segmentOf } from "./store.js";

/** A page's row of the record, as the plan and the readers use it. */
export interface RecordRow extends RecordedRow {
  /** The page showed the run's start time: it is built again at every Stage. */
  readonly clock: boolean;
  /** The page sets the page reads; null: none (most pages). */
  readonly pageSets: readonly PageSetPredicate[] | null;
}

/** The rows of the record, by page. */
export type RecordRows = ReadonlyMap<string, RecordRow>;

/**
 * One row as a line holds it after the page id and a tab: short names, as
 * the record holds 50,000 of them a site.
 */
const lineSchema = z
  .object({
    /** Face digest. */
    f: z.string(),
    /** Link digest. */
    l: z.string(),
    /** Built. */
    b: z.boolean(),
    /** Clock. */
    c: z.boolean(),
    /** Page sets. */
    s: z.array(z.record(z.string(), z.unknown())).nullable(),
    /** Output hash: the page's own file. */
    o: z.string().nullable(),
    /** Files digest. */
    fd: z.string().nullable(),
    /** Paths digest. */
    pd: z.string().nullable(),
    /** Keys digest. */
    kd: z.string().nullable(),
    /** Key group. */
    g: z.string().nullable(),
    /** The run it was last rendered (or recorded) in. */
    r: z.string().uuid(),
    /** The chunk it was last rendered in; null: not built. */
    k: z.number().int().nullable(),
    /** The run and chunk of the content object that holds its own rows. */
    cr: z.string().uuid().nullable(),
    cc: z.number().int().nullable(),
  })
  .strict();

const PAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The line of `row` for page `pageId`. */
export function recordLine(pageId: string, row: RecordRow): string {
  const line: z.infer<typeof lineSchema> = {
    f: row.faceDigest,
    l: row.linkDigest,
    b: row.built,
    c: row.clock,
    s: row.pageSets === null ? null : (row.pageSets as unknown as Record<string, unknown>[]),
    o: row.outputHash,
    fd: row.filesDigest,
    pd: row.pathsDigest,
    kd: row.keysDigest,
    g: row.keyGroup,
    r: row.runId,
    k: row.chunk,
    cr: row.contentRun,
    cc: row.contentChunk,
  };
  return `${pageId}\t${JSON.stringify(line)}`;
}

/** A segment object the record names that is not there, or not one. */
export class RecordSegmentError extends Error {
  override readonly name = "RecordSegmentError";
}

/**
 * The rows of segment `segment` as the object of run `run` holds them.
 *
 * @throws RecordSegmentError for a line that is no row of that segment.
 */
export function parseRecordSegment(
  text: string,
  segment: string,
  run: string,
): Map<string, RecordRow> {
  const rows = new Map<string, RecordRow>();
  if (text === "") return rows;
  for (const [n, line] of text.split("\n").entries()) {
    const tab = line.indexOf("\t");
    const pageId = tab === -1 ? "" : line.slice(0, tab);
    const where = `line ${n + 1} of record segment ${segment} (run ${run})`;
    if (!PAGE_ID.test(pageId) || segmentOf(pageId) !== segment) {
      throw new RecordSegmentError(`${where} names no page of the segment`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.slice(tab + 1));
    } catch {
      throw new RecordSegmentError(`${where} is not JSON`);
    }
    const row = lineSchema.safeParse(parsed);
    if (!row.success) throw new RecordSegmentError(`${where} is no row: ${row.error.message}`);
    const r = row.data;
    rows.set(pageId, {
      faceDigest: r.f,
      linkDigest: r.l,
      built: r.b,
      clock: r.c,
      pageSets: r.s as unknown as PageSetPredicate[] | null,
      outputHash: r.o,
      filesDigest: r.fd,
      pathsDigest: r.pd,
      keysDigest: r.kd,
      keyGroup: r.g,
      runId: r.r,
      chunk: r.k,
      contentRun: r.cr,
      contentChunk: r.cc,
    });
  }
  return rows;
}

/** Segment objects read at once: on a bucket each is a round trip. */
export const RECORD_READS_AT_ONCE = 16;

/**
 * Every row of the record whose segments `segments` names (segment → the
 * run whose object holds it).
 *
 * @throws RecordSegmentError when a named object is not there or not one.
 */
export async function readRecordRows(
  store: PipelineStore,
  segments: Readonly<Record<string, string>>,
): Promise<Map<string, RecordRow>> {
  const named = Object.entries(segments).sort(([a], [b]) => (a < b ? -1 : 1));
  const parts: Map<string, RecordRow>[] = new Array(named.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(RECORD_READS_AT_ONCE, named.length) }, async () => {
      for (;;) {
        const at = next;
        next += 1;
        const entry = named[at];
        if (entry === undefined) return;
        const [segment, run] = entry;
        const bytes = await store.get(pipelineKeys.recordSegment(run, segment));
        if (bytes === null) {
          throw new RecordSegmentError(
            `the record's segment ${segment} (run ${run}) is not in the store`,
          );
        }
        parts[at] = parseRecordSegment(Buffer.from(bytes).toString("utf8"), segment, run);
      }
    }),
  );
  const rows = new Map<string, RecordRow>();
  for (const part of parts) for (const [id, row] of part) rows.set(id, row);
  return rows;
}

/** The text of a segment holding `rows` (page id order). */
export function recordSegmentText(rows: ReadonlyMap<string, RecordRow>): string {
  return [...rows.keys()]
    .sort()
    .map((id) => recordLine(id, rows.get(id) as RecordRow))
    .join("\n");
}

/** The pages of `rows`, by segment. */
export function bySegment(rows: RecordRows): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const id of rows.keys()) {
    const segment = segmentOf(id);
    const ids = out.get(segment);
    if (ids) ids.push(id);
    else out.set(segment, [id]);
  }
  return out;
}

/** Each key group's pages among the built rows. */
export function pagesByGroup(rows: RecordRows): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [id, row] of rows) {
    if (!row.built || row.keyGroup === null) continue;
    const ids = out.get(row.keyGroup);
    if (ids) ids.push(id);
    else out.set(row.keyGroup, [id]);
  }
  return out;
}

/**
 * The generation a run writes, as its chunks' statement groups commit it:
 * each new page row's line spilled to the run store with its chunk
 * (line-spill.ts, #2053: held here, the lines cost the admin about 650
 * bytes a page of a Stage that renders every page), each page that left
 * the record, and how many built pages name each key group, kept up to
 * date as rows come. What stays here is the pages' ids in a list per
 * segment (a map of every page would cost about 100 bytes a page more).
 */
export class NextRecord {
  readonly #before: RecordRows;
  readonly #spill: LineSpill;
  /** The pages written and the pages dropped, by segment. */
  readonly #segments = new Map<string, { written: string[]; dropped: string[] }>();
  readonly #groups = new Map<string, number>();

  constructor(before: RecordRows, spill: LineSpill) {
    this.#before = before;
    this.#spill = spill;
    for (const row of before.values()) this.#count(row.built, row.keyGroup, 1);
  }

  /**
   * The rows of part `part` of the generation (a chunk, or a batch of rows
   * written after the chunks; each part once): counted here, their lines
   * spilled.
   */
  async put(part: number, rows: Iterable<readonly [string, RecordRow]>): Promise<void> {
    const lines: string[] = [];
    for (const [pageId, row] of rows) {
      this.#replace(pageId, true);
      lines.push(recordLine(pageId, row));
      this.#count(row.built, row.keyGroup, 1);
    }
    await this.#spill.put(part, lines);
  }

  /** Page `pageId` leaves the record. */
  drop(pageId: string): void {
    this.#replace(pageId, false);
  }

  /** The segments with a page this run wrote or dropped. */
  segments(): IterableIterator<string> {
    return this.#segments.keys();
  }

  /** `segments` cut into groups of about `1/parts` of the spilled rows each ({@link LineSpill.groups}). */
  groups(segments: readonly string[], parts: number): string[][] {
    return this.#spill.groups(segments, parts);
  }

  /** The lines this run wrote of `segments`, read back from the spill. */
  read(segments: readonly string[]): Promise<Map<string, Map<string, string>>> {
    return this.#spill.read(segments);
  }

  /**
   * The text of segment `segment`: the rows `before` holds of it that the
   * run did not write (`clear` takes their content pointers off), and the
   * run's own, `written` ({@link read}); empty when the segment holds no
   * page any more.
   */
  segmentText(
    segment: string,
    beforeIds: readonly string[],
    clear: boolean,
    written: ReadonlyMap<string, string>,
  ): string {
    const own = this.#segments.get(segment) ?? { written: [], dropped: [] };
    const touched = new Set([...own.written, ...own.dropped]);
    const lines = new Map<string, string>();
    for (const id of beforeIds) {
      if (touched.has(id)) continue;
      const row = this.#before.get(id) as RecordRow;
      lines.set(id, recordLine(id, clear ? { ...row, contentRun: null, contentChunk: null } : row));
    }
    for (const id of own.written) {
      const line = written.get(id);
      if (line === undefined) {
        throw new Error(`the record's page ${id} has no row in the run's spill (a Caelo bug)`);
      }
      lines.set(id, line);
    }
    return [...lines.keys()]
      .sort()
      .map((id) => lines.get(id) as string)
      .join("\n");
  }

  /** How many built pages of the generation name each key group. */
  groupPages(): Record<string, number> {
    return Object.fromEntries([...this.#groups].filter(([, n]) => n > 0).sort());
  }

  /** A page is written once a run; the row it had before stops counting. */
  #replace(pageId: string, written: boolean): void {
    const segment = segmentOf(pageId);
    let own = this.#segments.get(segment);
    if (own === undefined) {
      own = { written: [], dropped: [] };
      this.#segments.set(segment, own);
    }
    // A segment holds about 200 pages at 50,000: a scan costs less than a set.
    if (own.written.includes(pageId) || own.dropped.includes(pageId)) {
      throw new Error(`the record's page ${pageId} was written twice in one run (a Caelo bug)`);
    }
    (written ? own.written : own.dropped).push(pageId);
    const before = this.#before.get(pageId);
    if (before !== undefined) this.#count(before.built, before.keyGroup, -1);
  }

  #count(built: boolean, group: string | null, by: 1 | -1): void {
    if (!built || group === null) return;
    this.#groups.set(group, (this.#groups.get(group) ?? 0) + by);
  }
}
