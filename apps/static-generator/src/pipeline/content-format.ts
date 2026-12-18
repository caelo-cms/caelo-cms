// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the content object (`docs/dev/stage-pipeline.md`, section 5):
 * the own rows of a chunk's pages as the coordinator read them, and the one
 * object of a run that a later run reads. A Stage renders a page from the
 * object an earlier Stage kept while the content read's code is the same
 * (`CONTENT_READ_CODE`), so everything that decides whether a kept object
 * parses lives here, in a file that code covers (`content-code.test.ts`),
 * and imports nothing but zod: a change to its shape or its version is a
 * new code, and the next Stage reads every page's content again instead of
 * failing on an object it no longer parses.
 *
 * Its version is its own, not the run's (`PIPELINE_FORMAT`): a run format
 * that changes the pack or the result leaves the objects kept by an earlier
 * release readable.
 */

import { z } from "zod";

/** The content object's format version; it changes with the object's shape. */
export const CONTENT_FORMAT = 1;

/** A row id, as the pipeline's objects name it. */
export const uuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

const contentValues = z.record(z.string(), z.unknown()).nullable();

export const chunkPlacementSchema = z
  .object({
    /** Block name. */
    b: z.string(),
    /** Position in the block. */
    p: z.number().int(),
    /** Module id. */
    m: uuidSchema,
    /** Content instance id. */
    i: uuidSchema,
    /** The instance's `updated_at`, ISO. */
    u: z.string(),
    s: z.enum(["synced", "unsynced"]),
    /** The page keeps this placement's content out of snippets. */
    n: z.boolean(),
    /** The instance's values (null: none stored). */
    v: contentValues,
  })
  .strict();
export type ChunkPlacement = z.infer<typeof chunkPlacementSchema>;

export const chunkInstanceSchema = z
  .object({ m: uuidSchema, u: z.string(), v: contentValues })
  .strict();
/** A content instance a page reaches through a module or module-list field. */
export type ChunkInstance = z.infer<typeof chunkInstanceSchema>;

/**
 * A page's SEO row as the SEO pass reads it (`seo-pass.ts` `PageSeoBundle`),
 * written by the coordinator and parsed by the pass in the shard; the
 * schema of its inside is the pass's own.
 */
export const seoRowSchema = z.record(z.string(), z.unknown());

/**
 * A page's own rows as a content object keeps them: its `pages` and
 * `pages_seo` columns (the SEO pass's row without what the page type adds)
 * and its placements with their values.
 */
export const contentPageSchema = z
  .object({
    /**
     * `readSeoBundleRows`' row without `type_seo` and `own_rows_at`, which
     * follow the page type and are added from the bundle; `page_rows_at` is
     * the later of the page's and its SEO row's `updated_at`.
     */
    seo: seoRowSchema,
    placements: z.array(chunkPlacementSchema),
  })
  .strict();
export type ContentPage = z.infer<typeof contentPageSchema>;

/**
 * A content object: the own rows of up to 200 pages and the content
 * instances their placements list in their stored values, at any depth.
 * Nothing in it follows from a row another page shares, so it holds for a
 * page exactly as long as none of the page's own rows changed.
 */
export const chunkContentSchema = z
  .object({
    v: z.literal(CONTENT_FORMAT),
    /** The code of the read that wrote it (`CONTENT_READ_CODE`). */
    code: z.string(),
    pages: z.record(z.string(), contentPageSchema),
    instances: z.record(z.string(), chunkInstanceSchema),
  })
  .strict();
export type ChunkContent = z.infer<typeof chunkContentSchema>;
