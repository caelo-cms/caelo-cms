-- SPDX-License-Identifier: MPL-2.0
--
-- 1193 — when what a page shows of an image last changed (review of #1972).
--
-- A Stage dates a changed live page by the latest `updated_at` of the rows
-- its render read (static-generator `content-times.ts`). An image had no
-- such date: an alt text edit changed the pages that show the image, and
-- nothing could say when, so they took the run's start. The writes of what
-- a page shows of an image (alt text, size, focal point, visibility,
-- source) set this column (ops/media.ts, ops/media_regenerate.ts); the use
-- counter (`usage_count`, `last_used_at`) does not, since no page shows it.
--
-- No backfill: an image no write touched since this migration keeps NULL,
-- which dates nothing (it explains no change), and the migration writes no
-- row. A new image takes the time it was created.
--
-- Expand-only (#696): a nullable column with a default. The releases
-- before this one (v0.12.29 to v0.12.32) never name it; an image they edit
-- after a rollback keeps its older date, and a page changed by that edit
-- takes the run's start.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS updated_at timestamptz NULL;
ALTER TABLE media_assets ALTER COLUMN updated_at SET DEFAULT now();

COMMIT;
