// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the objects of one Stage pipeline run, version 2
 * (`docs/dev/stage-pipeline.md`): the run manifest the coordinator writes,
 * the chunk input it streams, the pack and result a shard writes per chunk,
 * and a shard's summary. The content object, the one object a later run
 * reads, is `content-format.ts`.
 *
 * The coordinator (the admin, the only process with a database) and the
 * shards (no database, no secret) share nothing but these objects, each
 * named by a URL in the manifest. What a shard writes is untrusted input to
 * the coordinator, so every schema here is strict where the coordinator
 * reads it: a field it does not know fails the run instead of being carried
 * into the record.
 */

import { phaseTimingSchema } from "@caelo-cms/shared";
import { z } from "zod";
import { pageEntriesSchema } from "../build-record/entries.js";
import {
  chunkInstanceSchema,
  chunkPlacementSchema,
  seoRowSchema,
  uuidSchema as uuid,
} from "./content-format.js";

/**
 * The format version every object of a run carries. 2: a pack holds each
 * file as its Hosting gzip (section 7), and a result names the pack's size
 * alone.
 */
export const PIPELINE_FORMAT = 2;

/** Pages one chunk holds at most. */
export const CHUNK_PAGES = 200;

/** How often a shard looks for a chunk input that is not written yet. */
export const INPUT_POLL_MS = 250;

/** The bundle's segments. */
export const SEGMENT_NAMES = ["site", "targets", "pages", "media", "verdicts"] as const;
export type SegmentName = (typeof SEGMENT_NAMES)[number];

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
/**
 * An object's URL. The scheme decides the transport (`transports.ts`): a
 * shard ships `file` and `https` and takes further schemes by registration
 * (a bucket scheme a job's own identity reads and writes, say), so the
 * manifest does not fix the set. Plain `http` is refused: nothing of a run
 * travels unencrypted.
 */
const url = z
  .string()
  .max(8192)
  .regex(/^[a-z][a-z0-9+.-]*:\/\//)
  .refine((u) => !u.startsWith("http://"), "plain http is not a transport");

export const segmentRefSchema = z
  .object({
    name: z.enum(SEGMENT_NAMES),
    url,
    sha256: sha256Hex,
    bytes: z.number().int().nonnegative(),
  })
  .strict();
/** One content-addressed segment of the bundle. */
export type SegmentRef = z.infer<typeof segmentRefSchema>;

export const chunkRefSchema = z
  .object({
    index: z.number().int().nonnegative(),
    pages: z.number().int().positive().max(CHUNK_PAGES),
    input: url,
    /**
     * The content object the chunk's pages are in (section 6): written by
     * this run, or kept from an earlier one. It may hold more pages than
     * the chunk renders. It is there once the chunk's input is.
     */
    content: url,
    pack: url,
    packIndex: url,
    result: url,
    /**
     * Per consumer that attaches (by name): where the shard writes its
     * attachment for this chunk, when it answers one.
     */
    attachments: z.record(z.string(), url).optional(),
  })
  .strict();
/** One chunk of a run: where its input is read and its outputs are written. */
export type ChunkRef = z.infer<typeof chunkRefSchema>;

export const runManifestSchema = z
  .object({
    v: z.literal(PIPELINE_FORMAT),
    runId: uuid,
    shards: z.number().int().min(1).max(64),
    bundle: z.array(segmentRefSchema),
    chunks: z.array(chunkRefSchema),
    summaries: z.array(url),
    inputWaitMs: z.number().int().positive(),
    /**
     * `name@version` of every consumer the run's batches go through, in
     * order (`consumerVersions`). A shard that has other consumers than
     * these refuses the run: its answers would not be what the coordinator
     * planned and recorded. Absent (a manifest written by hand): unchecked.
     */
    consumers: z.array(z.string()).optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (m.summaries.length !== m.shards) {
      ctx.addIssue({ code: "custom", message: "summaries must name one URL per shard" });
    }
    m.chunks.forEach((c, i) => {
      if (c.index !== i) {
        ctx.addIssue({ code: "custom", message: `chunk ${i} carries index ${c.index}` });
      }
    });
    for (const name of SEGMENT_NAMES) {
      if (m.bundle.filter((s) => s.name === name).length !== 1) {
        ctx.addIssue({ code: "custom", message: `the bundle must hold segment "${name}" once` });
      }
    }
  });
/** Everything a shard is told: the run's objects by URL. */
export type RunManifest = z.infer<typeof runManifestSchema>;

/** The chunks shard `shard` of a run renders, in order. */
export function chunksOfShard(manifest: RunManifest, shard: number): ChunkRef[] {
  return manifest.chunks.filter((c) => c.index % manifest.shards === shard);
}

// ─── Chunk input ────────────────────────────────────────────────────────────

/** A module's definition as a bundle or a chunk carries it. */
export const moduleDefinitionRowSchema = z
  .object({
    id: uuid,
    /** The row version it was read at (`xmin`). */
    version: z.string(),
    slug: z.string(),
    displayName: z.string(),
    html: z.string(),
    css: z.string(),
    js: z.string(),
    /** The `fields` column as stored, JSON text; null when the column is null. */
    fields: z.string().nullable(),
    /** `updated_at` in milliseconds. */
    updatedAt: z.number(),
  })
  .strict();
export type ModuleDefinitionRow = z.infer<typeof moduleDefinitionRowSchema>;

export const chunkPageSchema = z
  .object({
    id: uuid,
    slug: z.string(),
    path: z.string(),
    title: z.string(),
    status: z.enum(["draft", "published"]),
    templateId: uuid,
    layoutId: uuid,
    seo: seoRowSchema,
    placements: z.array(chunkPlacementSchema),
  })
  .strict();
export type ChunkPage = z.infer<typeof chunkPageSchema>;

/** One page of a chunk as the chunk's input names it: what the page's row says now. */
export const chunkHeadPageSchema = z
  .object({
    id: uuid,
    slug: z.string(),
    path: z.string(),
    title: z.string(),
    status: z.enum(["draft", "published"]),
    templateId: uuid,
    layoutId: uuid,
  })
  .strict();

/**
 * The input of one chunk of a run: which pages of its content object the
 * chunk renders, with what each page's row says now, and the module
 * definitions that moved since the bundle was read.
 */
export const chunkHeadSchema = z
  .object({
    v: z.literal(PIPELINE_FORMAT),
    runId: uuid,
    chunk: z.number().int().nonnegative(),
    /**
     * The content object was read by an earlier run: its pages' own rows
     * have not changed since, and every module's code is the bundle's.
     */
    reuse: z.boolean(),
    modules: z.array(moduleDefinitionRowSchema),
    /** Modules the chunk's pages name that are gone since the bundle was read. */
    gone: z.array(uuid),
    pages: z.array(chunkHeadPageSchema).min(1).max(CHUNK_PAGES),
  })
  .strict();
export type ChunkHead = z.infer<typeof chunkHeadSchema>;

export const chunkInputSchema = z
  .object({
    v: z.literal(PIPELINE_FORMAT),
    runId: uuid,
    chunk: z.number().int().nonnegative(),
    /** Its content was read by an earlier run ({@link chunkHeadSchema}). */
    reuse: z.boolean(),
    modules: z.array(moduleDefinitionRowSchema),
    /** Modules the chunk's pages name that are gone since the bundle was read. */
    gone: z.array(uuid),
    instances: z.record(z.string(), chunkInstanceSchema),
    pages: z.array(chunkPageSchema).max(CHUNK_PAGES),
  })
  .strict();
/**
 * What one chunk's render reads beyond the bundle. Not an object of its
 * own: the shard puts it together from the chunk's head and its content
 * object (`content.ts` `chunkInputOf`).
 */
export type ChunkInput = z.infer<typeof chunkInputSchema>;

// ─── Pack ───────────────────────────────────────────────────────────────────

/** A served path as a pack may name it: relative, no empty, `.` or `..` segment. */
const servedPath = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (p) =>
      !p.startsWith("/") &&
      !p.includes("\\") &&
      !p.includes("\0") &&
      p.split("/").every((s) => s.length > 0 && s !== "." && s !== ".."),
    "not a build-relative path",
  );

export const packFileSchema = z
  .object({
    path: servedPath,
    /** The file's gzip member in the pack object: where it starts, and its bytes. */
    start: z.number().int().nonnegative(),
    length: z.number().int().nonnegative(),
    /** The file's own bytes, inflated. */
    size: z.number().int().nonnegative(),
    contentType: z.string().max(200).optional(),
  })
  .strict();
/**
 * One file of a pack: its served path, its gzip member in the pack object
 * (gzipped as Hosting keeps it, `gzipHostingBytes`) and its own size.
 */
export type PackFile = z.infer<typeof packFileSchema>;

export const findingSchema = z
  .object({
    pageId: uuid,
    consumer: z.string().min(1).max(120),
    code: z.string().min(1).max(200),
    severity: z.enum(["block", "warning"]),
    target: z
      .object({
        kind: z.enum(["page", "media", "list", "term", "module"]),
        id: z.string().max(200),
      })
      .strict()
      .optional(),
    message: z.string().max(4000),
    detail: z.unknown().optional(),
  })
  .strict();
/** What a consumer found on one page. */
export type Finding = z.infer<typeof findingSchema>;

const pageSet = z.record(z.string(), z.unknown());

export const packPageSchema = z
  .object({
    pageId: uuid,
    files: z.array(packFileSchema).min(1),
    entries: pageEntriesSchema,
    reads: z
      .object({
        /**
         * The read keys of its render, without the keys of the content
         * instances it holds by structure (`held`).
         */
        keys: z.array(z.string()),
        /**
         * The content instances it read that it holds by structure (placed
         * on it, or listed in a placed instance's stored values): their
         * read keys are `instance:<id>`. The record stores no key row for
         * them; who holds an instance is in the site's own data.
         */
        held: z.array(z.string()),
        pageSets: z.array(pageSet).nullable(),
        clock: z.boolean(),
      })
      .strict(),
    references: z.object({ pages: z.array(uuid), media: z.array(uuid) }).strict(),
    findings: z.array(findingSchema),
    consumers: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
/** One page of a pack: its files and everything the record keeps of it. */
export type PackPage = z.infer<typeof packPageSchema>;

export const packIndexSchema = z
  .object({
    v: z.literal(PIPELINE_FORMAT),
    runId: uuid,
    chunk: z.number().int().nonnegative(),
    shared: z.array(packFileSchema),
    pages: z.array(packPageSchema).max(CHUNK_PAGES),
  })
  .strict();
/** The index of one chunk's pack. */
export type PackIndex = z.infer<typeof packIndexSchema>;

// ─── Result and summary ─────────────────────────────────────────────────────

const objectDigest = z
  .object({ bytes: z.number().int().nonnegative(), sha256: sha256Hex })
  .strict();

/**
 * The pack's size alone: every byte of it belongs to one file's gzip
 * member, which the coordinator inflates and checks (CRC, size) and hashes
 * as it publishes it, so a digest of the whole pack would hash it twice.
 */
const packObject = z.object({ bytes: z.number().int().nonnegative() }).strict();

export const chunkResultSchema = z.discriminatedUnion("ok", [
  z
    .object({
      v: z.literal(PIPELINE_FORMAT),
      runId: uuid,
      chunk: z.number().int().nonnegative(),
      shard: z.number().int().nonnegative(),
      ok: z.literal(true),
      pages: z.number().int().nonnegative(),
      files: z.number().int().nonnegative(),
      pack: packObject,
      packIndex: objectDigest,
      /** The attachments the chunk's consumers wrote, each with its digest. */
      attachments: z
        .array(
          z
            .object({
              consumer: z.string(),
              bytes: z.number().int().nonnegative(),
              sha256: sha256Hex,
            })
            .strict(),
        )
        .optional(),
      phases: z.array(phaseTimingSchema),
    })
    .strict(),
  z
    .object({
      v: z.literal(PIPELINE_FORMAT),
      runId: uuid,
      chunk: z.number().int().nonnegative(),
      shard: z.number().int().nonnegative(),
      ok: z.literal(false),
      error: z
        .object({ kind: z.enum(["refusal", "failure"]), message: z.string().max(20_000) })
        .strict(),
    })
    .strict(),
]);
/** What a shard reports of one chunk, written after the chunk's pack. */
export type ChunkResult = z.infer<typeof chunkResultSchema>;

export const shardSummarySchema = z
  .object({
    v: z.literal(PIPELINE_FORMAT),
    runId: uuid,
    shard: z.number().int().nonnegative(),
    chunks: z.array(z.number().int().nonnegative()),
    peakRssMb: z.number().nonnegative(),
    cpuMs: z.number().nonnegative(),
    phases: z.array(phaseTimingSchema),
    verdicts: z
      .object({
        /** Keys found clean in this shard that the bundle did not hold: sorted 32-byte keys, base64. */
        added: z.string(),
        /** One bit per shipped key, in the bundle's order, base64: the keys this shard asked for. */
        used: z.string(),
      })
      .strict(),
  })
  .strict();
/** What a shard reports once, after its last chunk. */
export type ShardSummary = z.infer<typeof shardSummarySchema>;
