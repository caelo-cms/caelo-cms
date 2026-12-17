-- SPDX-License-Identifier: MPL-2.0
--
-- 1241 — the Stage pipeline keeps the content it read (epic #1872,
-- docs/dev/stage-pipeline.md, "Content reuse").
--
-- A Stage that renders every page again although no content changed (the
-- header menu, a module's code, the first Stage after a Caelo update) read
-- every page's content from Postgres again, and that read is what bounds
-- such a Stage on a small database. The coordinator now keeps each chunk's
-- content in the pipeline's store, and a later Stage renders a page from
-- its kept content while none of the page's own rows changed.
--
--   stage_pipeline_pages.content_run,
--   stage_pipeline_pages.content_chunk — the kept content object that holds
--       the page's content as it was last read (`content/<run>/<chunk>.json`
--       in the store); NULL: none kept, the page is read.
--   stage_pipeline_state.content_code — the code of the content read the
--       kept objects were written by. Another code reads everything again.
--   stage_pipeline_state.purge        — keys and prefixes of the store that
--       a committed Stage left without a row naming them and that are
--       still to be deleted. The store is not part of the transaction that
--       commits a Stage, so the list is written with the commit and
--       cleared once the objects are gone; a deletion that was cut short
--       is finished by the next Stage.
--
-- Derived state: after `stage_pipeline.rebuild` the next Stage reads all
-- content from Postgres and keeps it anew; what was kept before goes with
-- that Stage's commit.
--
-- Expand only: nullable columns and a column with a default on tables
-- v0.12.33 neither reads nor writes.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE stage_pipeline_pages
  ADD COLUMN IF NOT EXISTS content_run uuid NULL,
  ADD COLUMN IF NOT EXISTS content_chunk integer NULL;

ALTER TABLE stage_pipeline_state
  ADD COLUMN IF NOT EXISTS content_code text COLLATE "C" NULL,
  ADD COLUMN IF NOT EXISTS purge text[] NOT NULL DEFAULT '{}';

COMMIT;
