// SPDX-License-Identifier: MPL-2.0

/**
 * #1900 — `{{page.updated_at}}` in a render outside a build: the editor
 * preview and the tools that render like it. A render writes a token per
 * page it shows the date of (shared `lists/page-updated.ts`); this replaces
 * each with the date the page has live now, as the live record holds it
 * (docs/dev/search-engine-feed.md) — the date the built page shows until a
 * Publish live changes what it shows. A page that is not live shows its
 * first publication, as the render's list data has it (the next Publish
 * live's for a page that goes live with it).
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import { pageUpdatedTokenIds, setPageUpdatedDates } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

/**
 * Replace the `{{page.updated_at}}` tokens of `html` with the live dates.
 * Reads the record only for the pages the tokens name (one statement).
 */
export async function setLivePageUpdatedDates(
  tx: TransactionRunner,
  html: string,
  opts: {
    /** The page's first publication as the render's list data has it. */
    readonly firstPublishedAt: (pageId: string) => string | null;
    readonly formatDate: (iso: string) => string;
  },
): Promise<string> {
  const ids = pageUpdatedTokenIds(html);
  if (ids.length === 0) return html;
  const rows = (await tx.execute(sql`
    SELECT DISTINCT ON (page_id) page_id::text AS page_id, url, changed_at
    FROM live_page_versions
    WHERE page_id IN (SELECT jsonb_array_elements_text((${JSON.stringify(ids)}::text)::jsonb)::uuid)
    ORDER BY page_id, id DESC
  `)) as unknown as { page_id: string; url: string | null; changed_at: Date | string }[];
  const live = new Map<string, string>();
  for (const r of rows) {
    if (r.url === null) continue;
    live.set(
      r.page_id,
      (r.changed_at instanceof Date ? r.changed_at : new Date(r.changed_at)).toISOString(),
    );
  }
  return setPageUpdatedDates(
    html,
    (pageId) => {
      const at = live.get(pageId) ?? opts.firstPublishedAt(pageId);
      // A render writes a token only for a page with a first publication.
      if (at === null) {
        throw new Error(
          `page ${pageId} shows an updated date but has neither a live date nor a first publication`,
        );
      }
      return at;
    },
    opts.formatDate,
  );
}
