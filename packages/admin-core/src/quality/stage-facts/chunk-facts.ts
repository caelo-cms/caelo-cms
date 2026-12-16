// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the facts of one rendered chunk's
 * pages, as one object (`docs/quality-checks.md`, "Facts taken while the
 * page is rendered").
 *
 * The `quality:facts` consumer writes it in the shard, right behind the
 * render (consumer.ts); the coordinator's host part keeps it as it is
 * (host.ts) for as long as a page row of the pipeline's record names the
 * chunk; the audit of a pipeline Stage reads it and judges (stored.ts).
 * The admin never reads the facts themselves: it checks the header and
 * keeps the bytes.
 *
 * Layout: one line of JSON, the header ({@link ChunkFactsHeader}), ended
 * by a newline, then the gzip of the body's JSON ({@link ChunkFactsBody}).
 * The header is plain so the coordinator can tell what the object is and
 * which pages it holds without inflating it.
 *
 * A page's facts are kept the way the audit that reads pages keeps them
 * (page-facts-parts.ts): each check's facts, with the arrays a check names
 * as shared cut into runs of one module, and each run once per object
 * under the digest of its JSON. The chrome's facts are in a chunk's object
 * once, not once per page, and every object is whole by itself: a page's
 * facts never need another chunk's object. The same holds for the module
 * script a page names: its text is in the object of every chunk whose
 * pages name it, once.
 */

import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";

/** The consumer's name: it decides the kept object's key (`packs/<run>/<chunk>.quality.facts`). */
export const STAGE_FACTS_CONSUMER = "quality:facts";

/** The format of the object. */
export const CHUNK_FACTS_FORMAT = 1;

/**
 * The largest object the host keeps and the audit reads. A chunk is at
 * most 200 pages and a page's facts are capped where they are taken (5,000
 * URLs, the JSON-LD budget), so a chunk far below this is the rule; one
 * above it fails loudly instead of filling a store or an audit's memory.
 */
export const CHUNK_FACTS_MAX_BYTES = 64 * 1024 * 1024;

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

/** What took the facts: the stamp an audit compares with its own. */
export const factsStampSchema = z
  .object({
    /** `AUDIT_FACTS_EPOCH` when the facts were taken. */
    epoch: z.number().int(),
    /** Caelo's release that took them. */
    release: z.string().min(1).max(100),
    /** The checks that took facts, in the order they ran. */
    checks: z.array(z.string().min(1).max(100)).max(100),
  })
  .strict();
export type FactsStamp = z.infer<typeof factsStampSchema>;

const headerSchema = z
  .object({
    v: z.literal(CHUNK_FACTS_FORMAT),
    taken: factsStampSchema,
    /** The pages the object holds facts of, in the chunk's order. */
    pages: z.array(uuid).max(10_000),
  })
  .strict();
/** The plain first line of a chunk's facts object. */
export type ChunkFactsHeader = z.infer<typeof headerSchema>;

const pageSchema = z
  .object({
    /** The page's path, and the URL path its file is served at, as the facts saw them. */
    path: z.string().max(4096),
    urlPath: z.string().max(8192),
    notFound: z.boolean(),
    /** The hash of the file the facts were taken from (`fileHash`): the record's `output_hash`. */
    hash: z.string().min(1).max(100),
    /** `<checkId>/<dependency>` → its digest when the facts were taken. */
    deps: z.record(z.string().min(1).max(300), z.string().max(200)),
    /** Check id → its facts, each shared array as the digests of its parts. */
    facts: z.record(z.string().min(1).max(100), z.unknown()),
    /**
     * Check id → why its facts step failed on this page; the page then
     * carries no facts of that check. Absent: every step took its facts.
     */
    failed: z.record(z.string().min(1).max(100), z.string().max(4000)).optional(),
  })
  .strict();

const bodySchema = z
  .object({
    /** Part digest → its items (page-facts-parts.ts). */
    parts: z.record(z.string().regex(/^[A-Za-z0-9_-]{22}$/), z.array(z.unknown())),
    pages: z.record(uuid, pageSchema),
    /**
     * The module script files the chunk's pages name (their facts'
     * `js.bundle.file`), by that path, with their text: files of the build
     * named by their content, which the `structure` check reads. Carried
     * here, the audit reads none of them from staging.
     */
    scripts: z.record(z.string().min(1).max(2048), z.string()).optional(),
  })
  .strict();
/** The gzipped part of a chunk's facts object. */
export type ChunkFactsBody = z.infer<typeof bodySchema>;

const NEWLINE = 0x0a;

/** The object of one chunk, as the shard attaches it. */
export function encodeChunkFacts(header: ChunkFactsHeader, body: ChunkFactsBody): Uint8Array {
  const head = Buffer.from(`${JSON.stringify(header)}\n`, "utf8");
  return Buffer.concat([head, gzipSync(JSON.stringify(body))]);
}

/** Where the header's line ends, or -1. A header is short: it is looked for in the first megabyte. */
function headerEnd(bytes: Uint8Array): number {
  const limit = Math.min(bytes.length, 1024 * 1024);
  for (let i = 0; i < limit; i += 1) if (bytes[i] === NEWLINE) return i;
  return -1;
}

/**
 * The header of a chunk's facts object, without inflating its body.
 *
 * @throws when the bytes are not such an object (untrusted: a shard wrote them).
 */
export function readChunkFactsHeader(bytes: Uint8Array): ChunkFactsHeader {
  if (bytes.length > CHUNK_FACTS_MAX_BYTES) {
    throw new Error(
      `a chunk's facts are ${bytes.length} bytes, more than the ${CHUNK_FACTS_MAX_BYTES} kept`,
    );
  }
  const end = headerEnd(bytes);
  if (end === -1) throw new Error("a chunk's facts carry no header line");
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes.subarray(0, end)).toString("utf8"));
  } catch {
    throw new Error("the header of a chunk's facts is not JSON");
  }
  const parsed = headerSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`the header of a chunk's facts is not valid: ${parsed.error.message}`);
  }
  return parsed.data;
}

/**
 * The most a chunk's facts body may hold inflated. A shard wrote it and is
 * not trusted (`docs/dev/stage-pipeline.md`, section 8): a few kilobytes
 * of gzip may claim gigabytes, and the audit's job has 2 GiB. A chunk of
 * 200 pages holds a few megabytes of facts.
 */
export const CHUNK_FACTS_MAX_BODY = 128 * 1024 * 1024;

/**
 * A chunk's facts object, read whole.
 *
 * @throws when the bytes are not such an object, or the body does not hold
 *   exactly the pages the header names.
 */
export function decodeChunkFacts(bytes: Uint8Array): {
  readonly header: ChunkFactsHeader;
  readonly body: ChunkFactsBody;
} {
  const header = readChunkFactsHeader(bytes);
  const end = headerEnd(bytes);
  let json: unknown;
  try {
    json = JSON.parse(
      gunzipSync(bytes.subarray(end + 1), { maxOutputLength: CHUNK_FACTS_MAX_BODY }).toString(
        "utf8",
      ),
    );
  } catch (e) {
    throw new Error(
      `the body of a chunk's facts cannot be read: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`the body of a chunk's facts is not valid: ${parsed.error.message}`);
  }
  const held = Object.keys(parsed.data.pages);
  if (
    held.length !== header.pages.length ||
    header.pages.some((id) => !(id in parsed.data.pages))
  ) {
    throw new Error("a chunk's facts do not hold the pages their header names");
  }
  return { header, body: parsed.data };
}
