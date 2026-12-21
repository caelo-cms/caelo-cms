// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — reading what a shard wrote, which is
 * untrusted (`docs/dev/stage-pipeline.md`, section 8).
 *
 * A shard runs where the admin cannot see, and on a cloud install anyone
 * who holds the render job's token can create objects in the run's
 * `out/` prefix. So the coordinator reads no such object on trust:
 *
 * - **Its size first.** The object's size is asked of the store before a
 *   byte is read, held to a hard limit per kind and, where the chunk's
 *   result names it, to the size the result names. Then exactly that many
 *   bytes are read (`getRange`), so an object that grows or lies about its
 *   size cannot make the admin download more. A 3 GB "pack" would take the
 *   2 GiB admin down otherwise.
 * - **Its age.** An object created before the run's shards were started
 *   was not written by them: someone put it there to be taken for theirs.
 *   It is refused. (A shard's create-only write over such an object fails,
 *   so one created after the start fails the run from the other side.)
 *
 * What the bytes say is checked by the caller: the schemas, the digests
 * the result names, the paths the plan allows (`pack-check.ts` in the
 * generator).
 */

import { siteData } from "@caelo-cms/shared";
import { PipelineRunError } from "./errors.js";
import type { PipelineStore } from "./store.js";

const MiB = 1024 * 1024;

/**
 * The most a shard's object of each kind may hold. A chunk is at most 200
 * pages; a page of the measurement's fixture is about 66 KB, its entries
 * about 1.6 KB. The limits leave an order of magnitude above that and stay
 * far below what the admin (2 GiB) can hold beside a Stage.
 */
export const SHARD_OBJECT_LIMITS = {
  /** A chunk's result: its phases and the sizes and digests of its objects. */
  result: 1 * MiB,
  /** A chunk's pack index: every page's entries, reads, findings and files. */
  packIndex: 64 * MiB,
  /** A chunk's files back to back, each as its gzip member. */
  pack: 256 * MiB,
  /**
   * What a chunk's files inflate to, together (the sizes its pack index
   * names; no member inflates past its own): checked before one is.
   */
  packPlain: 256 * MiB,
  /** What one consumer attached to a chunk. */
  attachment: 64 * MiB,
  /** A shard's summary: its timings and the verdict keys it found clean. */
  summary: 64 * MiB,
  /** What a render task that failed says (render-task.ts keeps it to 2,000 characters). */
  failureNote: 8 * 1024,
} as const;

/** The kinds of {@link SHARD_OBJECT_LIMITS}. */
export type ShardObjectKind = keyof typeof SHARD_OBJECT_LIMITS;

/**
 * File timestamps come from a coarse clock (a kernel tick behind the time
 * a process reads): an object written right after the start may carry a
 * time a few milliseconds before it. A second covers that and gives an
 * object put there before the run started nothing.
 */
export const CREATED_SLACK_MS = 1000;

/** Where a shard's objects are read from, and since when its run's shards run. */
export interface ShardOutputSource {
  readonly store: PipelineStore;
  /** When the launcher started the run's shards ({@link ShardRun.startedAt}). */
  readonly startedAt: Date;
}

/**
 * Whether a shard's object is there, without reading it: what the
 * coordinator polls for a chunk's result.
 */
export async function shardObjectThere(store: PipelineStore, key: string): Promise<boolean> {
  return (await store.stat(key)) !== null;
}

/**
 * Read one object a shard wrote: its size held to the limit of its kind
 * (and to `bytes`, when the chunk's result names it), its creation not
 * before the shards started, then exactly that many bytes.
 *
 * @param what - the object in words, for the message (`the pack of chunk 3`).
 * @returns the bytes, or null when the object is not there.
 * @throws PipelineRunError when the object breaks a rule: the run fails,
 *   naming the object.
 */
export async function readShardObject(
  from: ShardOutputSource,
  key: string,
  kind: ShardObjectKind,
  what: string,
  bytes?: number,
): Promise<Uint8Array | null> {
  const stat = await from.store.stat(key);
  if (stat === null) return null;
  const limit = SHARD_OBJECT_LIMITS[kind];
  if (stat.bytes > limit) {
    throw new PipelineRunError(
      `${what} is ${stat.bytes} bytes, more than the ${limit} a shard's ${kind} may hold: the run's output is refused unread. ${NEXT_STEP}`,
    );
  }
  if (bytes !== undefined && stat.bytes !== bytes) {
    throw new PipelineRunError(
      `${what} is ${stat.bytes} bytes, and the chunk's result names ${bytes}: the run's output is refused unread. ${NEXT_STEP}`,
    );
  }
  if (stat.createdAt.getTime() < from.startedAt.getTime() - CREATED_SLACK_MS) {
    throw new PipelineRunError(
      `${what} was created at ${stat.createdAt.toISOString()}, before this run's shards started (${from.startedAt.toISOString()}): no shard of this run wrote it, and it is refused. ${NEXT_STEP}`,
    );
  }
  return stat.bytes === 0 ? new Uint8Array(0) : from.store.getRange(key, 0, stat.bytes);
}

/**
 * {@link readShardObject} for an object whose size the chunk's result
 * names: the size is held to the limit of its kind before anything is
 * asked, and then the object's metadata and its `bytes` bytes are asked
 * at once. On a bucket each is a round trip (a stat about 25 ms, then the
 * range), and the intake reads three or four such objects per chunk.
 *
 * The rules are the same: nothing beyond `bytes` (at most the limit) is
 * read, an object of another size or created before the run's shards
 * started is refused, and the bytes are returned only once the metadata
 * allows them. A shorter object fails the range read, which reads exactly
 * `bytes`. Null when the object is not there.
 */
export async function readSizedShardObject(
  from: ShardOutputSource,
  key: string,
  kind: ShardObjectKind,
  what: string,
  bytes: number,
): Promise<Uint8Array | null> {
  const limit = SHARD_OBJECT_LIMITS[kind];
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > limit) {
    throw new PipelineRunError(
      `${what} is named with ${bytes} bytes, more than the ${limit} a shard's ${kind} may hold: the run's output is refused unread. ${NEXT_STEP}`,
    );
  }
  // The range read fails for an object that is not there or is shorter;
  // the metadata says which, so that failure waits for the stat.
  const range: Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: unknown }> =
    bytes === 0
      ? Promise.resolve({ ok: true, bytes: new Uint8Array(0) })
      : from.store.getRange(key, 0, bytes).then(
          (b) => ({ ok: true as const, bytes: b }),
          (error: unknown) => ({ ok: false as const, error }),
        );
  const stat = await from.store.stat(key);
  if (stat === null) {
    await range;
    return null;
  }
  if (stat.bytes !== bytes) {
    await range;
    throw new PipelineRunError(
      `${what} is ${stat.bytes} bytes, and the chunk's result names ${bytes}: the run's output is refused unread. ${NEXT_STEP}`,
    );
  }
  if (stat.createdAt.getTime() < from.startedAt.getTime() - CREATED_SLACK_MS) {
    await range;
    throw new PipelineRunError(
      `${what} was created at ${stat.createdAt.toISOString()}, before this run's shards started (${from.startedAt.toISOString()}): no shard of this run wrote it, and it is refused. ${NEXT_STEP}`,
    );
  }
  const read = await range;
  if (!read.ok) throw read.error;
  return read.bytes;
}

/** The most of a task's note a message quotes. */
const NOTE_QUOTED_CHARS = 1000;

/**
 * What a failed render task left for the admin
 * (`pipelineKeys.failureNote`, render-task.ts), as a quote for the Stage's
 * error: null when it left none or what it left breaks the rules. It is a
 * shard's output, so untrusted: held to its limit and its age like every
 * other one, decoded as text, its control characters, quotes and angle
 * brackets taken out and cut to {@link NOTE_QUOTED_CHARS}, and only ever
 * shown as the task's words inside `<site-data>` (the coordinator), never
 * acted on.
 */
export async function readShardFailureNote(
  from: ShardOutputSource,
  key: string,
  shard: number,
): Promise<string | null> {
  let bytes: Uint8Array | null;
  try {
    bytes = await readShardObject(from, key, "failureNote", `the failure note of shard ${shard}`);
  } catch {
    // A note that breaks the rules is no message worth a second failure.
    return null;
  }
  if (bytes === null) return null;
  const text = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes)
    // Control characters (bidi and zero-width ones included), quotes and
    // angle brackets: the note is one line of plain text, no markup can
    // open or close an element in a message.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff"<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NOTE_QUOTED_CHARS);
  return text === "" ? null : text;
}

/**
 * A shard's failure with what the shard itself said ({@link readShardFailureNote}),
 * the note inside `<site-data>`: it is a shard's output, untrusted, and the
 * AI reads the Stage's error (stage_changes, get_stage_status) and must take
 * it as data, as it takes crawled text.
 */
export function withShardNote(message: string, note: string | null): string {
  return note === null ? message : `${message}. The task said: ${siteData(`"${note}"`)}`;
}

/** What the operator does when a shard's output is refused. */
const NEXT_STEP =
  "Nothing of this Stage was kept; Stage again. If it happens again, report it with bug_report: a shard's output that breaks the rules is a fault, or someone else writing into the Stage's store.";
