-- SPDX-License-Identifier: MPL-2.0
--
-- 1242 — what a pipeline Stage changes against the live record, by
-- generation (epic #1872, docs/dev/stage-pipeline.md, "The record").
--
-- A Stage keeps, for the Publish live that ships it, every page that
-- differs from what is live (`staged_page_changes`, docs/dev/
-- search-engine-feed.md). That table holds one row per such page and run,
-- so every Stage wrote the whole set again: on a site that has not been
-- published yet that is every page, also when the Stage changed one
-- (5.5 s of a one-page Stage at 50,000 pages on the smallest database).
--
-- A Stage built by the pipeline keeps the same set by generation instead,
-- like its record (1240):
--
--   stage_pipeline_changes — one row per page that differs from live and
--       generation span. A Stage writes generation gen: a row only for a
--       page whose change is another one than the Stage before recorded,
--       and it closes the row that no longer holds.
--   stage_pipeline_gens    — per Stage, its generation and the head of the
--       live record its changes are measured against: Publish live reads a
--       Stage's set at its generation, and a Stage knows from the head
--       whether the pages it did not render can have another change than
--       before.
--
-- The rows of the two newest generations stay (the Stage before the newest
-- may still be going live), and those of a Stage a running Publish live
-- ships; older spans are deleted with the commit.
--
-- Derived state: a Stage that builds every page writes the set anew, and
-- the incremental Stages' rows must equal it (pipeline-stage.integration
-- .test.ts). No foreign key to deploy_targets on the row table, as for the
-- record's row tables; a deleted target takes its rows with it.
--
-- Expand only: new tables. v0.12.33 writes and reads staged_page_changes
-- for the Stages it builds; a Stage the pipeline built is not read by it.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS stage_pipeline_changes (
  target_id           uuid NOT NULL,
  page_id             uuid NOT NULL,
  gen_from            bigint NOT NULL,
  gen_to              bigint NULL,
  kind                text NOT NULL,
  url                 text NULL,
  fingerprint         text NULL,
  fingerprint_version smallint NOT NULL,
  plugin_fingerprint  text NULL,
  title               text NULL,
  summary             text NULL,
  prev_url            text NULL,
  changed_at          timestamptz NOT NULL,
  PRIMARY KEY (target_id, page_id, gen_from)
);

-- The spans a commit deletes: closed at or below the oldest generation
-- anything still reads.
CREATE INDEX IF NOT EXISTS stage_pipeline_changes_closed_idx
  ON stage_pipeline_changes (target_id, gen_to) WHERE gen_to IS NOT NULL;

CREATE TABLE IF NOT EXISTS stage_pipeline_gens (
  run_id    uuid PRIMARY KEY REFERENCES deploy_runs(id) ON DELETE CASCADE,
  target_id uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  gen       bigint NOT NULL,
  -- `live_page_versions`' head the Stage's changes are against; NULL while
  -- the live record is empty.
  live_base bigint NULL
);

CREATE INDEX IF NOT EXISTS stage_pipeline_gens_target_idx
  ON stage_pipeline_gens (target_id, gen);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stage_pipeline_changes', 'stage_pipeline_gens'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_authenticated_scope', t);
    -- As the record's tables (1240): the Stage as system, the actor who
    -- staged, the Publish live that reads a Stage's changes.
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      'USING (NULLIF(current_setting(''caelo.actor_kind'', true), '''') IS NOT NULL) '
      'WITH CHECK (NULLIF(current_setting(''caelo.actor_kind'', true), '''') IS NOT NULL)',
      t || '_authenticated_scope', t);
  END LOOP;
END $$;

-- A deleted deploy target takes the change rows with it (1240's trigger,
-- with the new table).
CREATE OR REPLACE FUNCTION caelo_stage_pipeline_on_target_delete() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  DELETE FROM stage_pipeline_pages p USING old_rows o WHERE p.target_id = o.id;
  DELETE FROM stage_pipeline_keys k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_pipeline_group_keys k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_pipeline_key_groups g USING old_rows o WHERE g.target_id = o.id;
  DELETE FROM stage_pipeline_findings f USING old_rows o WHERE f.target_id = o.id;
  DELETE FROM stage_pipeline_run_chunks c USING old_rows o WHERE c.target_id = o.id;
  DELETE FROM stage_pipeline_changes c USING old_rows o WHERE c.target_id = o.id;
  -- A statement trigger's result is ignored; NEW costs no cached plan (1188).
  RETURN NEW;
END
$fn$;

COMMIT;
