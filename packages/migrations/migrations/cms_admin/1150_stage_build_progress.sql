-- SPDX-License-Identifier: MPL-2.0
--
-- 1150 — a Stage's progress, so the next Stage continues a stopped build
-- (epic #1872 step G, #1883; docs/dev/build-record.md).
--
-- A build writes the record of each chunk of pages directly, as that
-- chunk commits (no pending rows applied at the end). Should it stop before
-- it ends (the request's limit, a failure), the record holds the rows of
-- the pages it built, under its run, and these rows say what each run of
-- the build saw when it began:
--
--   stage_build_progress        — per staging target: the runs of the build
--                                 that has not ended yet (one, or a stopped
--                                 one and the Stages that continued it),
--                                 oldest first, the site key it builds under,
--                                 and whether it builds every page.
--   stage_build_runs            — per run of that build: the changed-key
--                                 mark it planned from and the facts it saw
--                                 (module verdicts, placement counts). A
--                                 page it built is planned again when a key
--                                 it reads was noted after the mark, or a
--                                 fact it reads differs now.
--   stage_build_face_changes    — per run: every page whose face, when the
--                                 run began, differed from the face the run
--                                 before saw (or the record, for the first),
--                                 with both faces. A page built by a run
--                                 saw the faces as that run's own changes
--                                 left them; only later runs' changes reach
--                                 it.
--   stage_run_plugin_reads      — per run, what the plugins' per-page calls
--                                 read so far (tables, core operations).
--                                 The admin writes it before it answers the
--                                 call that read something new, so every
--                                 page a run committed has its reads here;
--                                 a Stage that continues the run plans with
--                                 them, and the Stage that ends the build
--                                 merges them into the record.
--
-- A run writes its progress, its run row and its face changes in its first
-- transaction, before any record row of its own. A Stage that ends clears
-- them all. A Stage under the same site key continues the build (it keeps
-- what the stopped runs built); one under another site key builds every
-- page.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS stage_build_progress (
  target_id     uuid PRIMARY KEY REFERENCES deploy_targets(id) ON DELETE CASCADE,
  -- The runs of this build, oldest first: the stopped ones and the one that
  -- continues them. A run's place here orders it among them. No FK: run
  -- history may be trimmed.
  run_ids       uuid[] NOT NULL CHECK (cardinality(run_ids) BETWEEN 1 AND 100),
  site_key      text NOT NULL CHECK (char_length(site_key) BETWEEN 1 AND 200),
  -- The build's first run built every page: no page of an earlier build is
  -- kept.
  full_build    boolean NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS stage_build_runs (
  run_id        uuid PRIMARY KEY REFERENCES deploy_runs(id) ON DELETE CASCADE,
  target_id     uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  -- The changed-key mark the run planned from (NULL: there was no key).
  keys_through  bigint NULL,
  -- The facts the run planned with (module verdicts, placement counts).
  key_facts     jsonb NOT NULL CHECK (jsonb_typeof(key_facts) = 'object')
);
-- A new build drops the rows of runs no build continues.
CREATE INDEX IF NOT EXISTS stage_build_runs_target_idx ON stage_build_runs (target_id);

CREATE TABLE IF NOT EXISTS stage_build_face_changes (
  run_id        uuid NOT NULL REFERENCES stage_build_runs(run_id) ON DELETE CASCADE,
  page_id       uuid NOT NULL,
  -- {d, l, s}: face digest, link digest, set face. NULL: no such page.
  face_before   jsonb NULL CHECK (face_before IS NULL OR jsonb_typeof(face_before) = 'object'),
  face_after    jsonb NULL CHECK (face_after IS NULL OR jsonb_typeof(face_after) = 'object'),
  PRIMARY KEY (run_id, page_id),
  CHECK (face_before IS NOT NULL OR face_after IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS stage_run_plugin_reads (
  run_id        uuid PRIMARY KEY REFERENCES deploy_runs(id) ON DELETE CASCADE,
  plugin_reads  jsonb NOT NULL CHECK (jsonb_typeof(plugin_reads) = 'object')
);

-- The rows a run of the build wrote: the Stage that ends the build takes
-- them over (build-record.ts).
CREATE INDEX IF NOT EXISTS stage_page_records_run_idx ON stage_page_records (target_id, run_id);

ALTER TABLE stage_build_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_build_progress FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_build_progress_authenticated_scope ON stage_build_progress;
CREATE POLICY stage_build_progress_authenticated_scope ON stage_build_progress
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_build_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_build_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_build_runs_authenticated_scope ON stage_build_runs;
CREATE POLICY stage_build_runs_authenticated_scope ON stage_build_runs
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_build_face_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_build_face_changes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_build_face_changes_authenticated_scope ON stage_build_face_changes;
CREATE POLICY stage_build_face_changes_authenticated_scope ON stage_build_face_changes
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_run_plugin_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_run_plugin_reads FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_run_plugin_reads_authenticated_scope ON stage_run_plugin_reads;
CREATE POLICY stage_run_plugin_reads_authenticated_scope ON stage_run_plugin_reads
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

COMMIT;
