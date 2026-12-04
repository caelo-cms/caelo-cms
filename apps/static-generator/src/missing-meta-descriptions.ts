// SPDX-License-Identifier: MPL-2.0

/**
 * SEO fill-once at the build (CLAUDE.md §2): the pages a staging or
 * production build would ship without a meta description. The admin's start
 * gate asks it for every page (a production build); a Stage asks for the
 * pages it builds (#1882, by reach): a page it keeps had a description when
 * a Stage last built it, and a page whose description changed since is in
 * its reach. The refusal's text is the admin's
 * (`packages/admin-core/src/deploy/missing-seo.ts`).
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { BuildRefusal } from "./build-refusal.js";

/** How many pages a refusal lists by name and id (the count is always exact). */
export const MISSING_SEO_PAGES_LISTED = 50;

/** A page the build would ship without a meta description. */
export interface PageMissingMetaDescription {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  /** The fill-once marker is set: `autofill_page_seo_many` refuses this page. */
  readonly alreadyAutofilled: boolean;
}

/** Pages without a meta description: the exact count and the first few. */
export interface MissingMetaDescriptions {
  readonly count: number;
  readonly pages: readonly PageMissingMetaDescription[];
}

/**
 * The published main-line pages without a meta description (no `pages_seo`
 * row or a blank one), among `pageIds`, or among every page when null.
 */
export async function pagesMissingMetaDescription(
  tx: TransactionRunner,
  pageIds: readonly string[] | null,
): Promise<MissingMetaDescriptions> {
  if (pageIds !== null && pageIds.length === 0) return { count: 0, pages: [] };
  const scope = pageIds === null ? sql`` : sql` AND p.id = ANY(${uuidArray(pageIds)})`;
  const rows = (await tx.execute(sql`
    SELECT p.id::text AS id, p.title, p.current_path AS path,
           (s.autofilled_at IS NOT NULL) AS already_autofilled,
           count(*) OVER () AS total
    FROM pages p
    LEFT JOIN pages_seo s ON s.page_id = p.id
    WHERE p.status = 'published' AND p.deleted_at IS NULL AND p.chat_branch_id IS NULL
      AND btrim(coalesce(s.meta_description, '')) = ''${scope}
    ORDER BY p.current_path
    LIMIT ${MISSING_SEO_PAGES_LISTED}
  `)) as unknown as {
    id: string;
    title: string;
    path: string;
    already_autofilled: boolean;
    total: string | number;
  }[];
  return {
    count: rows.length > 0 ? Number(rows[0]?.total) : 0,
    pages: rows.map((r) => ({
      id: r.id,
      title: r.title,
      path: r.path,
      alreadyAutofilled: r.already_autofilled,
    })),
  };
}

/** A Stage that would build pages without a meta description: the admin words the refusal. */
export class MissingMetaDescriptionRefusal extends BuildRefusal {
  constructor(readonly missing: MissingMetaDescriptions) {
    super(`${missing.count} page(s) the build would ship have no meta description`);
  }
}
