// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — where a run's objects live, and how a
 * shard reaches them (`docs/dev/stage-pipeline.md`, section 10).
 *
 * The coordinator writes the manifest, the bundle and the chunk inputs and
 * reads the packs and results; a shard reads and writes the same objects by
 * the URLs the store hands out. A self-hosted install keeps them in a
 * directory beside the target's builds and hands out `file://` URLs
 * ({@link DirectoryStore}); a cloud install supplies a bucket.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat as statFile, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

/** What a store knows of an object without reading it. */
export interface ObjectStat {
  /** Its size. */
  readonly bytes: number;
  /**
   * When it was created (a bucket's `timeCreated`; a file's last write,
   * which a write by rename is). A shard's output older than the shards
   * of its run was not written by them.
   */
  readonly createdAt: Date;
}

/** Where a run's objects live. Keys are `/`-separated and relative. */
export interface PipelineStore {
  put(key: string, body: Uint8Array | string): Promise<void>;
  /** The object, or null when it is not there. */
  get(key: string): Promise<Uint8Array | null>;
  /**
   * The object's size and creation time without its bytes, or null when it
   * is not there. A shard's output is untrusted: the coordinator asks how
   * large it is before it reads it (`coordinator.ts`, `readShardObject`).
   */
  stat(key: string): Promise<ObjectStat | null>;
  /** `length` bytes of an object from `start`. */
  getRange(key: string, start: number, length: number): Promise<Uint8Array>;
  delete(keys: readonly string[]): Promise<void>;
  /** Everything under a key prefix (a run's objects, once nothing names them). */
  deletePrefix(prefix: string): Promise<void>;
  /** The URL a shard reads `key` from, valid for the run. */
  readUrl(key: string): Promise<string>;
  /** The URL a shard writes `key` to, valid for the run. */
  writeUrl(key: string): Promise<string>;
}

/**
 * The segment a page's per-page objects are kept in: the first two hex
 * digits of its id, the bucket the sitemap's parts use at their largest
 * split (`sitemap-index.ts`). 256 segments, about 200 pages each at 50,000
 * pages: a Stage of one page reads and writes one segment's objects, never
 * every page's.
 */
export function segmentOf(pageId: string): string {
  return pageId.slice(0, 2).toLowerCase();
}

/** Every segment's name, in order. */
export const SEGMENTS: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

/** {@link PipelineStore} in a directory, with `file://` URLs. */
export class DirectoryStore implements PipelineStore {
  readonly #root: string;

  /** @param root the directory the keys resolve in; created on first write. */
  constructor(root: string) {
    this.#root = resolve(root);
  }

  /** The file of `key`, refusing a key that leaves the store. */
  #path(key: string): string {
    const path = resolve(this.#root, key);
    if (!path.startsWith(`${this.#root}${sep}`)) {
      throw new Error(`pipeline store: key "${key}" leaves the store`);
    }
    return path;
  }

  async put(key: string, body: Uint8Array | string): Promise<void> {
    const path = this.#path(key);
    await mkdir(dirname(path), { recursive: true });
    // A reader (a shard polling for a chunk input) never sees a part of it.
    // The store may lie under /tmp (a cloud target's out dir): the part is
    // created exclusively and readable by this user only, so no file or
    // link left at its name is written through.
    const tmp = `${path}.tmp-${randomUUID()}`;
    await writeFile(tmp, body, { mode: 0o600, flag: "wx" });
    await rename(tmp, path);
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      return await readFile(this.#path(key));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  async stat(key: string): Promise<ObjectStat | null> {
    try {
      const st = await statFile(this.#path(key));
      if (!st.isFile()) return null;
      return { bytes: st.size, createdAt: st.mtime };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  async getRange(key: string, start: number, length: number): Promise<Uint8Array> {
    const out = await Bun.file(this.#path(key))
      .slice(start, start + length)
      .bytes();
    if (out.byteLength !== length) {
      throw new Error(
        `pipeline store: "${key}" holds ${out.byteLength} of the ${length} bytes asked from ${start}`,
      );
    }
    return out;
  }

  async delete(keys: readonly string[]): Promise<void> {
    await Promise.all(keys.map((key) => rm(this.#path(key), { force: true })));
  }

  async deletePrefix(prefix: string): Promise<void> {
    await rm(this.#path(prefix), { recursive: true, force: true });
  }

  async readUrl(key: string): Promise<string> {
    return pathToFileURL(this.#path(key)).href;
  }

  async writeUrl(key: string): Promise<string> {
    return pathToFileURL(this.#path(key)).href;
  }
}

/**
 * Where a run's failed shards leave their messages, as the URL prefix a
 * shard appends `<shard>.txt` to (`pipelineKeys.failureNotesPrefix`). A
 * store hands out URLs for whole keys only, a cloud one only for a run's
 * outputs, so the prefix is taken from the write URL of shard 0's note.
 *
 * @throws when the store names that note at a URL that does not end with
 *   its key (a store that maps keys otherwise has no prefix to give).
 */
export async function failureNotesUrl(store: PipelineStore, runId: string): Promise<string> {
  const key = pipelineKeys.failureNote(runId, 0);
  const url = await store.writeUrl(key);
  if (!url.endsWith(key)) {
    throw new Error(
      `pipeline store: it names ${key} at ${url}, which does not end with the key, so the run's failure notes have no prefix`,
    );
  }
  return `${url.slice(0, url.length - key.length)}${pipelineKeys.failureNotesPrefix(runId)}`;
}

/**
 * The keys of the pipeline's objects. A key's first segments say who
 * writes it and how long it lives ({@link keyClass}); a shard does not
 * depend on the names, the manifest hands it URLs.
 *
 * - `runs/<run>/in/…`: written by the coordinator, read by the shards,
 *   needed until the run ends.
 * - `runs/<run>/out/…`: written by the shards, read by the coordinator,
 *   needed until the run ends. Untrusted.
 * - `runs/<run>/own/…`: written and read by the coordinator alone, needed
 *   until the run ends: the lines it writes by segment at the end, spilled
 *   chunk by chunk (line-spill.ts).
 * - `entries/<run>/<segment>.jsonl`: the entries of the built pages of one
 *   segment for the site files and their files' paths, as the run's Stage
 *   had them (a Stage that folds the segment again reads them there), kept
 *   while the record names it; `entries/<run>/summary.json`: that Stage's
 *   summary of every segment. `entries/<run>.jsonl` is the one object of
 *   every page a Stage wrote before (record version 2): only ever deleted.
 * - `packs/<run>/<chunk>.<owner>.<check>`: what a consumer's host part
 *   keeps of a chunk, for as long as a page row names the chunk.
 * - `faces/<run>/<segment>.json`: what page sets read of the pages of one
 *   segment ({@link segmentOf}) when the run's Stage was built, kept while
 *   the record names it: a Stage rewrites only the segments whose faces
 *   moved.
 * - `record/<run>/<segment>.jsonl`: the record's row of every page of one
 *   segment as the run's Stage left it (record-segments.ts), kept while
 *   the record names it: a Stage rewrites only the segments with a row it
 *   changed. Only the coordinator writes and reads it.
 */
export const pipelineKeys = {
  /** Everything of one run that ends with it. */
  runPrefix: (runId: string): string => `runs/${runId}`,
  manifest: (runId: string): string => `runs/${runId}/in/manifest.json`,
  segment: (runId: string, name: string, sha256: string): string =>
    `runs/${runId}/in/bundle/${name}.${sha256.slice(0, 16)}`,
  input: (runId: string, chunk: number): string => `runs/${runId}/in/chunks/${chunk}.json`,
  /**
   * A chunk's content object for this run alone: a run whose shards read
   * another store than the one that keeps content objects (a small Stage
   * rendered beside the admin on an install with a render job), and a
   * build without a record, read their content here.
   */
  runContent: (runId: string, chunk: number): string => `runs/${runId}/in/content/${chunk}.json`,
  pack: (runId: string, chunk: number): string => `runs/${runId}/out/chunks/${chunk}.pack`,
  packIndex: (runId: string, chunk: number): string =>
    `runs/${runId}/out/chunks/${chunk}.index.json`,
  result: (runId: string, chunk: number): string => `runs/${runId}/out/chunks/${chunk}.result.json`,
  /** What consumer `<owner>:<check>` attached to a chunk, in the consumer's own format. */
  attachment: (runId: string, chunk: number, consumer: string): string =>
    `runs/${runId}/out/chunks/${chunk}.att.${consumer.replace(":", ".")}`,
  summary: (runId: string, shard: number): string => `runs/${runId}/out/shards/${shard}.json`,
  /**
   * Issue #2053 — part `part` of the lines of one kind the coordinator
   * writes by segment at the run's end (line-spill.ts): `entries`, each
   * built page's entries for the next Stage; `record`, the record's page
   * rows. A part is a chunk, or a batch of rows written after the chunks.
   */
  spill: (runId: string, kind: "entries" | "record", part: number): string =>
    `runs/${runId}/own/${kind}/${part}.jsonl`,
  /**
   * Where a render task that failed leaves its message for the admin
   * (`<prefix><task index>.txt`, render-task.ts): a task's log is out of
   * the admin's reach, and Cloud Run reports only its exit code.
   */
  failureNotesPrefix: (runId: string): string => `runs/${runId}/out/failed/`,
  failureNote: (runId: string, shard: number): string => `runs/${runId}/out/failed/${shard}.txt`,
  /** What the consumers' host parts kept of one run's chunks. */
  keptPrefix: (runId: string): string => `packs/${runId}`,
  /**
   * What a Stage keeps of every built page for the Stage that keeps the
   * page: its entries for the site files and its files' paths, a line per
   * page. Kept while that Stage is the record.
   */
  entries: (runId: string): string => `entries/${runId}.jsonl`,
  /**
   * The entries a Stage kept of the built pages of one segment
   * ({@link segmentOf}): a line per page, its entries for the site files
   * and its files' paths. The record names, per segment, the run whose
   * object holds it.
   */
  entriesSegment: (runId: string, segment: string): string => `entries/${runId}/${segment}.jsonl`,
  /** A Stage's summary of every segment and the build's shared assets (`SiteSummary`). */
  entriesSummary: (runId: string): string => `entries/${runId}/summary.json`,
  /** Every entries object one run wrote by segment, and its summary. */
  entriesPrefix: (runId: string): string => `entries/${runId}`,
  /**
   * What the host part of consumer `<owner>:<check>` keeps of a chunk
   * (`ConsumerHost.keep`): it lives while a page row names the chunk.
   */
  consumerKept: (runId: string, chunk: number, consumer: string): string =>
    `packs/${runId}/${chunk}.${consumer.replace(":", ".")}`,
  /**
   * The one object of every page's faces a Stage wrote before the faces
   * were kept by segment (record version 2): only ever deleted.
   */
  faces: (runId: string): string => `faces/${runId}.json`,
  /**
   * What page sets read of the pages of one segment as the run's Stage saw
   * them (the next plan's "before"). The record names, per segment, the
   * run whose object holds it.
   */
  facesSegment: (runId: string, segment: string): string => `faces/${runId}/${segment}.json`,
  /**
   * The content object a run read for one of its chunks (section 6): the
   * coordinator writes it, shards of that run and of later runs read it,
   * and it lives while a page row names it.
   */
  content: (runId: string, chunk: number): string => `content/${runId}/${chunk}.json`,
  /** Every content object one run wrote. */
  contentPrefix: (runId: string): string => `content/${runId}`,
  /**
   * The record's rows of the pages of one segment as the run's Stage left
   * them (record-segments.ts). The record names, per segment, the run
   * whose object holds it.
   */
  recordSegment: (runId: string, segment: string): string => `record/${runId}/${segment}.jsonl`,
  /** Every record segment one run wrote. */
  recordPrefix: (runId: string): string => `record/${runId}`,
} as const;

/**
 * Who writes a key and how long it lives:
 * - `run-in`: the coordinator writes it, shards read it, it ends with its run;
 * - `run-out`: a shard writes it, it ends with its run;
 * - `run-own`: the coordinator writes and reads it, it ends with its run;
 * - `kept`: the coordinator writes it, and it outlives its run;
 * - `kept-in`: the coordinator writes it, shards read it, and it outlives
 *   its run (a content object).
 *
 * A store hands out a write URL only for `run-out` keys and a read URL only
 * for `run-in` and `kept-in` keys; a lifecycle rule may delete under
 * `runs/` and must leave every other prefix alone.
 *
 * @throws for a key no builder of {@link pipelineKeys} makes.
 */
export function keyClass(key: string): "run-in" | "run-out" | "run-own" | "kept" | "kept-in" {
  if (
    /^runs\/[0-9a-f-]{36}\/in\/(manifest\.json|bundle\/[a-z]+\.[0-9a-f]{16}|(chunks|content)\/\d+\.json)$/.test(
      key,
    )
  )
    return "run-in";
  if (
    /^runs\/[0-9a-f-]{36}\/out\/(chunks\/\d+\.(pack|index\.json|result\.json|att\.[a-z0-9-]+\.[a-z0-9-]+)|shards\/\d+\.json|failed\/\d+\.txt)$/.test(
      key,
    )
  )
    return "run-out";
  if (/^runs\/[0-9a-f-]{36}\/own\/(entries|record)\/\d+\.jsonl$/.test(key)) return "run-own";
  if (/^packs\/[0-9a-f-]{36}\/\d+\.[a-z0-9-]+\.[a-z0-9-]+$/.test(key)) return "kept";
  if (/^entries\/[0-9a-f-]{36}\.jsonl$/.test(key)) return "kept";
  if (/^entries\/[0-9a-f-]{36}\/([0-9a-f]{2}\.jsonl|summary\.json)$/.test(key)) return "kept";
  if (/^faces\/[0-9a-f-]{36}\.json$/.test(key)) return "kept";
  if (/^faces\/[0-9a-f-]{36}\/[0-9a-f]{2}\.json$/.test(key)) return "kept";
  if (/^record\/[0-9a-f-]{36}\/[0-9a-f]{2}\.jsonl$/.test(key)) return "kept";
  if (/^content\/[0-9a-f-]{36}\/\d+\.json$/.test(key)) return "kept-in";
  throw new Error(`pipeline store: "${key}" is no key of the Stage pipeline`);
}
