// SPDX-License-Identifier: MPL-2.0

/**
 * The SEO rows of a batch of pages: one statement over `pages`,
 * `pages_seo` and the page's type, read by the SEO pass (`seo-pass.ts`) and
 * by the Stage pipeline's content read (`pipeline/chunk-read.ts`).
 *
 * A file of its own because what this statement selects is part of what a
 * kept content object holds: `pipeline/content.ts` records a digest of this
 * file, and a change here reads every page's content again at the next
 * Stage.
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";

/** The `pages_seo` head columns of a bundle row (#1752). */
export interface HeadFieldRow {
  seo_title: string;
  meta_description: string;
  og_title: string;
  og_description: string;
  noindex: boolean;
  nofollow: boolean;
  noarchive: boolean;
  nosnippet: boolean;
  noimageindex: boolean;
  max_snippet: number | string | null;
  max_image_preview: string;
  max_video_preview: number | string | null;
  value_origins: unknown;
  autofilled_at: Date | string | null;
  optimized_at: Date | string | null;
}

/** A page's SEO row as the SEO pass reads it ({@link readSeoBundleRows}). */
export type SeoBundleRow = HeadFieldRow & {
  page_id: string;
  slug: string;
  current_path: string;
  title: string;
  short_title: string;
  type_seo: unknown;
  page_type_id: string;
  changefreq: string;
  priority: number | string;
  canonical_override: string | null;
  og_image_asset_id: string | null;
  updated_at: Date | string;
  first_published_at: Date | string | null;
  own_rows_at: Date | string;
  /** The later of the page's and its `pages_seo` row's `updated_at`. */
  page_rows_at?: Date | string;
};

/**
 * The SEO rows of `ids` (one statement, the ids bound as jsonb): each page
 * with its `pages_seo` row, its page type's SEO and the latest date of
 * those rows. A page without a `pages_seo` row reads as the column defaults
 * (migrations 0027, 0894): the coalesces spell those defaults where the
 * LEFT JOIN finds no row.
 */
export async function readSeoBundleRows(
  tx: TransactionRunner,
  ids: readonly string[],
): Promise<SeoBundleRow[]> {
  if (ids.length === 0) return [];
  return (await tx.execute(sql`
    SELECT
      p.id::text AS page_id, p.slug, p.current_path, p.title, p.short_title,
      coalesce(s.seo_title, '') AS seo_title,
      coalesce(s.meta_description, '') AS meta_description,
      coalesce(s.og_title, '') AS og_title,
      coalesce(s.og_description, '') AS og_description,
      coalesce(s.noindex, false) AS noindex,
      coalesce(s.nofollow, false) AS nofollow,
      coalesce(s.noarchive, false) AS noarchive,
      coalesce(s.nosnippet, false) AS nosnippet,
      coalesce(s.noimageindex, false) AS noimageindex,
      s.max_snippet, coalesce(s.max_image_preview, 'large') AS max_image_preview,
      s.max_video_preview, coalesce(s.value_origins, '{}'::jsonb) AS value_origins,
      s.autofilled_at, s.optimized_at,
      coalesce(s.changefreq, 'weekly') AS changefreq,
      coalesce(s.priority, 0.5) AS priority,
      s.canonical_url AS canonical_override,
      s.og_image_asset_id::text AS og_image_asset_id,
      pt.definition->'seo' AS type_seo, pt.id::text AS page_type_id,
      p.updated_at, p.first_published_at,
      GREATEST(p.updated_at, s.updated_at, pt.updated_at) AS own_rows_at,
      -- Epic #1872 — the same date without the page type's: what a kept
      -- content object holds (pipeline/content.ts adds the type's back).
      GREATEST(p.updated_at, s.updated_at) AS page_rows_at
    FROM pages p
    JOIN page_types pt ON pt.id = p.page_type_id
    LEFT JOIN pages_seo s ON s.page_id = p.id
    WHERE p.id = ANY(${uuidArray(ids)})
      AND p.deleted_at IS NULL
  `)) as unknown as SeoBundleRow[];
}
