-- SPDX-License-Identifier: MPL-2.0
--
-- 1111 — the synced placements by their instance (issue #1882, step F of
-- epic #1872).
--
-- `pages.list_shared_content` lists the content instances placed synced
-- and the pages they show on: international-site's link locations read it
-- for the whole site once per reference check, its chrome planning and its
-- audit per batch. It filtered every placement of the site by
-- `sync_mode = 'synced'`; on a site of 50,000 pages that is a quarter of a
-- million placements for the few that share content. A partial index holds
-- only those, in the order the query groups them.
--
-- Expand-only: a new index.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE INDEX IF NOT EXISTS page_modules_synced_idx
  ON page_modules (content_instance_id, page_id)
  WHERE sync_mode = 'synced';

COMMIT;
