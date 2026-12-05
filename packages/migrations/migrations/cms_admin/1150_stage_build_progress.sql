-- SPDX-License-Identifier: MPL-2.0
--
-- 1150 — a Stage's progress, so the next Stage continues a stopped build
-- (epic #1872 step G, #1883; docs/dev/build-record.md).
--
-- A build writes the record of each chunk of pages directly, as that
-- chunk commits (no pending rows applied at the end). Should it stop before
-- it ends (the request's limit, a failure), the record holds the rows of
-- the pages it built, under its run, and this row says what that run
-- planned:
--
--   stage_build_progress        — per staging target: the runs of the build
--                                 that has not ended yet (one, or a stopped
--                                 one and the Stages that continued it), the
--                                 site key it builds under, the changed-key
--                                 mark it planned from, and whether it
--                                 builds every page.
--   stage_build_progress_pages  — the pages an incremental build planned:
--                                 those its runs did not write yet are
--                                 built by the next Stage.
--   stage_run_plugin_reads      — per run, what the plugins' per-page calls
--                                 read so far (tables, core operations).
--                                 The admin writes it before it answers the
--                                 call that read something new, so every
--                                 page a run committed has its reads here;
--                                 a Stage that continues the run plans with
--                                 them, and the Stage that ends the build
--                                 merges them into the record.
--
-- A Stage that ends clears both. A Stage under the same site key continues
-- the build (it keeps what the stopped runs built); one under another site
-- key builds every page.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS stage_build_progress (
  target_id     uuid PRIMARY KEY REFERENCES deploy_targets(id) ON DELETE CASCADE,
  -- The runs of this build, oldest first: the stopped ones and the one that
  -- continues them. No FK: run history may be trimmed.
  run_ids       uuid[] NOT NULL CHECK (cardinality(run_ids) BETWEEN 1 AND 100),
  site_key      text NOT NULL CHECK (char_length(site_key) BETWEEN 1 AND 200),
  -- The changed-key mark the FIRST run planned from: every run that
  -- continues plans every key noted after it, so a change to a page an
  -- earlier run built reaches that page.
  keys_through  bigint NULL,
  full_build    boolean NOT NULL,
  -- The key facts the last run planned with (module verdicts, placement
  -- counts): the run that continues plans the readers of every fact that
  -- changed since.
  key_facts     jsonb NOT NULL CHECK (jsonb_typeof(key_facts) = 'object'),
  started_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS stage_build_progress_pages (
  target_id     uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  page_id       uuid NOT NULL,
  PRIMARY KEY (target_id, page_id)
);

CREATE TABLE IF NOT EXISTS stage_run_plugin_reads (
  run_id        uuid PRIMARY KEY REFERENCES deploy_runs(id) ON DELETE CASCADE,
  plugin_reads  jsonb NOT NULL CHECK (jsonb_typeof(plugin_reads) = 'object')
);

-- The pages a run of the build wrote (its continuation keeps them).
CREATE INDEX IF NOT EXISTS stage_page_records_run_idx ON stage_page_records (target_id, run_id);
-- Whether a run belongs to a build that has not ended: the feed backstop
-- at every site build's start keeps what such a run delivered (the Stage
-- that continues it takes it over).
CREATE INDEX IF NOT EXISTS stage_build_progress_runs_idx ON stage_build_progress USING gin (run_ids);

ALTER TABLE stage_build_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_build_progress FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_build_progress_authenticated_scope ON stage_build_progress;
CREATE POLICY stage_build_progress_authenticated_scope ON stage_build_progress
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_build_progress_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_build_progress_pages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_build_progress_pages_authenticated_scope ON stage_build_progress_pages;
CREATE POLICY stage_build_progress_pages_authenticated_scope ON stage_build_progress_pages
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_run_plugin_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_run_plugin_reads FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_run_plugin_reads_authenticated_scope ON stage_run_plugin_reads;
CREATE POLICY stage_run_plugin_reads_authenticated_scope ON stage_run_plugin_reads
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

COMMIT;
