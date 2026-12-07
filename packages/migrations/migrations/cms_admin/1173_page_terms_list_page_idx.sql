-- SPDX-License-Identifier: MPL-2.0
-- caelo:no-transaction
--
-- 1173 — a vocabulary's tagged pages in page order (#1853).
--
-- `lists.list` and `lists.get` report how many pages carry a vocabulary's
-- terms. A plugin's list check reads it after every content write, and
-- for a vocabulary every page carries (a news site's categories) the
-- count read `page_terms` and `pages` whole: 3,620 rows each on the flow
-- budget's larger site, on every agent write. The count now stops one
-- past a cap (`TAGGED_PAGE_COUNT_CAP` in lists/local.ts), reading the
-- vocabulary's pages in page order so a page with two of its terms counts
-- once: this index gives that order. `page_terms_term_idx` (list_id,
-- item_id) orders by term, and the primary key leads with the page.
--
-- Built CONCURRENTLY outside a transaction (`caelo:no-transaction`, as in
-- 0995): every page save writes page_terms. Dropped first, because an
-- interrupted CONCURRENTLY build leaves an INVALID index that
-- `IF NOT EXISTS` would keep.
--
-- Expand-only: an index the previous release does not use.

DROP INDEX CONCURRENTLY IF EXISTS page_terms_list_page_idx;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY page_terms_list_page_idx ON page_terms (list_id, page_id);
