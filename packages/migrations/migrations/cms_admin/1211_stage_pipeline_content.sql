-- SPDX-License-Identifier: MPL-2.0
--
-- 1211 — the Stage pipeline keeps the content it read (epic #1872,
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
--   stage_pipeline_state.purge_runs   — runs whose kept objects no row
--       names any more and that are still to be deleted from the store:
--       the store is not part of the transaction that empties the record,
--       so the next Stage deletes them and clears the list.
--
-- Derived state: `stage_pipeline.rebuild` empties the record and with it
-- every pointer; the next Stage reads all content and keeps it anew.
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
  ADD COLUMN IF NOT EXISTS purge_runs uuid[] NOT NULL DEFAULT '{}';

COMMIT;
