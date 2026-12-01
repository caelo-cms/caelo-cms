-- SPDX-License-Identifier: MPL-2.0
-- caelo:no-transaction
--
-- 0995 — the newest snapshot headers that can record a page, per line.
--
-- `pages.list_recently_edited` (the editor's page search, on every /edit
-- load) walks a line's newest headers and looks up the pages each one
-- recorded, at most 500 headers. On a real site most headers are a
-- plugin's writes of its own rows: on searchVIU (2026-12-01) 18,377 of the
-- main line's 19,283, written by change consumers and Stage observers. So
-- most of the window held no page: at that shape a call read five batches
-- of headers where one should do, and on the main line alone the whole
-- window can pass without a page.
--
-- These two indexes hold the other headers only, in the order the read
-- wants: the read names the same predicate and gets its window of headers
-- that can record a page from one index range, however many plugin writes
-- lie between them.
--
-- Two, because the main line is `chat_branch_id IS NULL`, and Postgres
-- does not take `IS NULL` on a leading index column for a constant: an
-- index on (chat_branch_id, created_at) is no ordered path for "the main
-- line, newest first", so that arm walked the newest headers of every line
-- through `site_snapshots_created_at_idx` and filtered. The main line gets
-- an index of its own, with `chat_branch_id IS NULL` in the predicate and
-- the order in the columns; a branch is an equality, which the second
-- index serves.
--
-- Built CONCURRENTLY outside a transaction (`caelo:no-transaction`, as in
-- 0915): site_snapshots grows with every write, and a plain CREATE INDEX
-- would stall every write of the running admin during the upgrade. Each
-- index is dropped first, because an interrupted CONCURRENTLY build leaves
-- an INVALID index that `IF NOT EXISTS` would keep.
--
-- Expand-only: indexes the previous release does not use.

DROP INDEX CONCURRENTLY IF EXISTS site_snapshots_main_created_content_idx;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY site_snapshots_main_created_content_idx
  ON site_snapshots (created_at DESC, id DESC)
  WHERE chat_branch_id IS NULL
    AND op_kind <> ALL (ARRAY['plugin_storage.insert', 'plugin_storage.update', 'plugin_storage.delete']);
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS site_snapshots_branch_created_content_idx;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY site_snapshots_branch_created_content_idx
  ON site_snapshots (chat_branch_id, created_at DESC, id DESC)
  WHERE chat_branch_id IS NOT NULL
    AND op_kind <> ALL (ARRAY['plugin_storage.insert', 'plugin_storage.update', 'plugin_storage.delete']);
