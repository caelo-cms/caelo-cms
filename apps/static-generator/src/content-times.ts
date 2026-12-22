// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1972 — when each page's content last changed: the latest
 * `updated_at` of the rows its render read that make up what it shows.
 *
 * A page's own row does not move when its text changes inside a content
 * instance, when a module's markup changes or when its SEO title changes,
 * so `pages.updated_at` alone cannot date such a change
 * (docs/dev/search-engine-feed.md). The rows it read can: they move exactly
 * when what the page shows of them changes, and they do not move between
 * two Stages that change nothing, so the date is the same at every Stage.
 *
 * Dated (docs/dev/build-record.md keeps the list): the page, its SEO row
 * and its page type (seo-pass.ts); its template and layout, the lists it
 * renders (by id, by slug, by type: the site texts) and the page and list
 * types it looks up ({@link readSiteContentTimes}); the modules it renders,
 * nested ones, the chrome's and a content variant's override modules
 * included, and their content instances (page-batch.ts,
 * nested-modules-pass.ts, content-variants-pass.ts); the images it shows
 * (`media_assets.updated_at`, which moves with what a page shows of an
 * image: its alt text, size, focal point, visibility, source), by the
 * media keys its render read (list data, a field's `{{f.alt}}`) and by the
 * images its own HTML shows, as the media pass names them (generate.ts).
 * Not dated: another page's address or title as a link or a teaser shows
 * it, a new rendition of an image (a `media_variants` row), and what
 * plugins render into the page. A change that only they made takes the
 * run's start (content-states.ts).
 *
 * The dates are read with what they date, never in a statement of their
 * own while a batch is written: the site's rows once per build
 * ({@link readSiteContentTimes}), the chrome's modules with the layout
 * modules, and a batch's modules and content instances with its placements,
 * variants and nested modules (page-batch.ts, module-definitions.ts), in
 * the batch's read, which may run while the batch before it is written
 * (read-ahead.ts).
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import type { ReadKey } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

/** `updated_at` in milliseconds, by the read key of the row. */
export type ContentTimes = ReadonlyMap<ReadKey, number>;

/**
 * The dates of the site's rows a page may read by key, once per build: its
 * templates and layouts, every live list (by id, slug and type), list type
 * and page type, and every image edited since its date was kept (an image
 * untouched since migration 1193 has none and dates nothing).
 */
export async function readSiteContentTimes(
  tx: TransactionRunner,
  ids: { readonly templates: readonly string[]; readonly layouts: readonly string[] },
): Promise<ContentTimes> {
  const live = sql`chat_branch_id IS NULL AND deleted_at IS NULL`;
  const rows = (await tx.execute(sql`
    SELECT 'template:' || id::text AS key, updated_at FROM templates
     WHERE id = ANY(${uuidArray(ids.templates)})
    UNION ALL
    SELECT 'layout:' || id::text, updated_at FROM layouts
     WHERE id = ANY(${uuidArray(ids.layouts)})
    UNION ALL
    SELECT 'list:' || id::text, updated_at FROM lists WHERE ${live}
    UNION ALL
    SELECT 'listSlug:' || slug, updated_at FROM lists WHERE ${live}
    UNION ALL
    SELECT 'listsOfType:' || t.slug, max(l.updated_at)
      FROM lists l JOIN list_types t ON t.id = l.list_type_id
     WHERE l.chat_branch_id IS NULL AND l.deleted_at IS NULL
     GROUP BY t.slug
    UNION ALL
    SELECT 'listType:' || id::text, updated_at FROM list_types WHERE ${live}
    UNION ALL
    SELECT 'pageType:' || id::text, updated_at FROM page_types WHERE ${live}
    UNION ALL
    SELECT 'pageTypes:*', max(updated_at) FROM page_types WHERE ${live}
    UNION ALL
    SELECT 'media:' || id::text, updated_at FROM media_assets
     WHERE deleted_at IS NULL AND updated_at IS NOT NULL
  `)) as unknown as { key: string; updated_at: string | Date | null }[];
  return timesOf(rows);
}

function timesOf(rows: readonly { key: string; updated_at: string | Date | null }[]): ContentTimes {
  const out = new Map<ReadKey, number>();
  for (const r of rows) {
    // No page type at all, or no list of a type: nothing to date.
    if (r.updated_at !== null) out.set(r.key as ReadKey, new Date(r.updated_at).getTime());
  }
  return out;
}

/**
 * A page's content time, in ISO form: the latest of its own rows' date
 * (`ownRowsAt`) and the dates `times` hold for the keys its render read (a
 * key whose row none of them holds dates nothing).
 */
export function contentTimeOf(
  ownRowsAt: string,
  reads: Iterable<ReadKey>,
  times: readonly ContentTimes[],
): string {
  let latest = Date.parse(ownRowsAt);
  if (Number.isNaN(latest)) {
    throw new Error(`content-times: a page has no valid updated_at (${ownRowsAt})`);
  }
  for (const key of reads) {
    for (const t of times) {
      const at = t.get(key);
      if (at !== undefined && at > latest) latest = at;
    }
  }
  return new Date(latest).toISOString();
}
