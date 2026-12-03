-- SPDX-License-Identifier: MPL-2.0
-- caelo:no-transaction
--
-- 1096 — content instances in the order `list_content_instances` shows
-- them (#1853, #1269).
--
-- The AI tool read every instance of the site with its usage and ranked
-- them in memory: 168,000 instances on a 3,620-page site, and the call
-- outlasted the transaction's idle timeout (81 s, SQLSTATE 25P03). It now
-- pages `content_instances.list` with `order: "shared-first"`: the named
-- instances (a slug, a display name or a purpose: minted to be shared)
-- before the private ones a placement mints, oldest first in each. This
-- index holds exactly that key, so a page is one index range and reads
-- the rows it returns; a search walks the named group only (a private
-- instance has none of the three to match).
--
-- The expression must stay the one `content_instances.list` orders by
-- (`privateKey` in ops/content/content-instances.ts); a test asserts the
-- plan uses this index.
--
-- Built CONCURRENTLY outside a transaction (`caelo:no-transaction`, as in
-- 0995): every content write inserts into content_instances, and a plain
-- CREATE INDEX would stall the running admin's writes during the upgrade.
-- Dropped first, because an interrupted CONCURRENTLY build leaves an
-- INVALID index that `IF NOT EXISTS` would keep.
--
-- Expand-only: an index the previous release does not use.

DROP INDEX CONCURRENTLY IF EXISTS content_instances_shared_first_idx;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY content_instances_shared_first_idx
  ON content_instances ((slug IS NULL AND display_name IS NULL AND purpose IS NULL), created_at, id)
  WHERE deleted_at IS NULL;
