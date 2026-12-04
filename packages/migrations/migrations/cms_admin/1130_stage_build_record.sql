-- SPDX-License-Identifier: MPL-2.0
--
-- 1130 — the Stage's build record (epic #1872, steps B and E: #1878, #1881;
-- docs/dev/build-record.md).
--
-- A Stage builds only the pages a change can reach. It knows which ones
-- from a record of what every page's last build read and wrote, joined with
-- what changed since:
--
--   stage_build_state   — per staging target: the run the record belongs to
--                         (its files are the base the next Stage keeps files
--                         from), the site key the build took over everything
--                         that reaches every page, and what the plugins'
--                         per-page render points read.
--   stage_page_records  — per target and live main-line page: its face (what
--                         other pages read of it, as a digest and the part
--                         page sets filter by), and for a page the build
--                         shipped its files with their hashes, the keys and
--                         page sets its render read, whether it showed the
--                         run's start time, and its site-file entries.
--   stage_page_records_pending — the rows a running build wrote: they become
--                         the record when the Stage that built them
--                         finishes (deploy.finish_trigger), never before.
--   stage_changed_keys  — what changed on the main line since the record:
--                         the Stage's change consumer (core:stage-build/<target>)
--                         drains the journal into it.
--   stage_run_pages     — the run's page changes: per page it built, added,
--                         changed, moved or the same bytes, and the pages it
--                         removed. Later steps read it instead of recomputing.
--
-- All of it is derived state with a rebuild: a full build writes the whole
-- record again ("Build everything again", or any Stage without a record).
-- Expand only: a previous image never reads these tables, and a Stage of a
-- previous image leaves the record stale, which the run id in
-- stage_build_state detects (the next Stage builds everything).

BEGIN;

CREATE TABLE IF NOT EXISTS stage_build_state (
  target_id     uuid PRIMARY KEY REFERENCES deploy_targets(id) ON DELETE CASCADE,
  -- The Stage whose build the record describes. No FK: run history may be
  -- trimmed; a record whose run is gone builds everything again.
  base_run_id   uuid NOT NULL,
  site_key      text NOT NULL CHECK (char_length(site_key) BETWEEN 1 AND 200),
  -- The digest of each part of the site key, to name what changed.
  site_key_parts jsonb NOT NULL CHECK (jsonb_typeof(site_key_parts) = 'object'),
  -- Per plugin with per-page render points: the tables of its own those
  -- points read in the base build, and whether they asked core for data.
  plugin_reads  jsonb NOT NULL CHECK (jsonb_typeof(plugin_reads) = 'object'),
  -- Facts kept with the record that are no page's: the module verdicts the
  -- build's withheld-module gate gave, the observers' placement counts.
  build_facts   jsonb NOT NULL CHECK (jsonb_typeof(build_facts) = 'object'),
  updated_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS stage_page_records (
  target_id     uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  -- No FK: a deleted page's row is what tells the next Stage to remove its files.
  page_id       uuid NOT NULL,
  run_id        uuid NOT NULL,
  face_digest   text NOT NULL CHECK (char_length(face_digest) BETWEEN 1 AND 100),
  -- What a link renders of the page (address, status, language, group).
  link_digest   text NOT NULL CHECK (char_length(link_digest) BETWEEN 1 AND 100),
  set_face      jsonb NOT NULL CHECK (jsonb_typeof(set_face) = 'object'),
  built         boolean NOT NULL,
  -- [{path, hash}] of the files the page ships (page 1 and follow-up pages).
  files         jsonb NULL CHECK (files IS NULL OR jsonb_typeof(files) = 'array'),
  page_sets     jsonb NULL CHECK (page_sets IS NULL OR jsonb_typeof(page_sets) = 'array'),
  clock         boolean NOT NULL DEFAULT false,
  -- What the page contributes to the site's files (sitemap, feed, routing,
  -- CSP, shared files), so a Stage writes them without rendering the page.
  entries       jsonb NULL CHECK (entries IS NULL OR jsonb_typeof(entries) = 'object'),
  PRIMARY KEY (target_id, page_id),
  CHECK (built = (files IS NOT NULL)),
  CHECK (built OR (entries IS NULL AND page_sets IS NULL AND NOT clock))
);
-- The read keys of a built page's last build, apart from the rest of its
-- record: a Stage rewrites the record of every page it builds, while the
-- keys rarely change, and an unchanged row costs the index nothing.
CREATE TABLE IF NOT EXISTS stage_page_deps (
  target_id     uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  page_id       uuid NOT NULL,
  deps          text[] NOT NULL CHECK (cardinality(deps) > 0),
  PRIMARY KEY (target_id, page_id)
);
-- The planner's join: the pages whose record holds a changed key.
CREATE INDEX IF NOT EXISTS stage_page_deps_idx ON stage_page_deps USING gin (deps);
-- Pages built again at every Stage (they show the run's start time).
CREATE INDEX IF NOT EXISTS stage_page_records_clock_idx ON stage_page_records (target_id) WHERE clock;
-- Readers whose page sets the planner evaluates.
CREATE INDEX IF NOT EXISTS stage_page_records_sets_idx
  ON stage_page_records (target_id) WHERE page_sets IS NOT NULL;

CREATE TABLE IF NOT EXISTS stage_page_records_pending (
  run_id        uuid NOT NULL REFERENCES deploy_runs(id) ON DELETE CASCADE,
  target_id     uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  page_id       uuid NOT NULL,
  -- True: the page leaves the record (deleted, or no longer live).
  removed       boolean NOT NULL DEFAULT false,
  face_digest   text NULL CHECK (face_digest IS NULL OR char_length(face_digest) BETWEEN 1 AND 100),
  link_digest   text NULL CHECK (link_digest IS NULL OR char_length(link_digest) BETWEEN 1 AND 100),
  set_face      jsonb NULL,
  built         boolean NULL,
  files         jsonb NULL,
  deps          text[] NULL,
  page_sets     jsonb NULL,
  clock         boolean NULL,
  entries       jsonb NULL,
  PRIMARY KEY (run_id, page_id),
  CHECK (removed = (face_digest IS NULL)),
  CHECK (removed OR (link_digest IS NOT NULL AND set_face IS NOT NULL AND built IS NOT NULL
                     AND deps IS NOT NULL AND clock IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS stage_page_records_pending_target_idx
  ON stage_page_records_pending (target_id);

CREATE SEQUENCE IF NOT EXISTS stage_changed_keys_seq;

CREATE TABLE IF NOT EXISTS stage_changed_keys (
  target_id     uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  -- A read key (`page:<id>`, `module:<id>`, …), or `full:<cause>` for a
  -- change the record cannot follow.
  key           text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 600),
  -- When the key was first noted since a Stage cleared it, and when last.
  -- A Stage plans from every key first noted up to its drain mark, and
  -- clears only the keys last noted up to it: a key noted again after the
  -- mark keeps its earlier change planned now and its later one for the
  -- next Stage (review of #1927).
  first_seq     bigint NOT NULL,
  last_seq      bigint NOT NULL,
  PRIMARY KEY (target_id, key),
  CHECK (first_seq <= last_seq)
);
CREATE INDEX IF NOT EXISTS stage_changed_keys_first_idx ON stage_changed_keys (target_id, first_seq);
CREATE INDEX IF NOT EXISTS stage_changed_keys_last_idx ON stage_changed_keys (target_id, last_seq);

CREATE TABLE IF NOT EXISTS stage_run_pages (
  run_id        uuid NOT NULL REFERENCES deploy_runs(id) ON DELETE CASCADE,
  page_id       uuid NOT NULL,
  change        text NOT NULL CHECK (change IN ('added', 'changed', 'moved', 'same', 'removed')),
  -- The hash of the page's files as built; NULL for a removed page.
  output_hash   text NULL CHECK (output_hash IS NULL OR char_length(output_hash) BETWEEN 1 AND 100),
  PRIMARY KEY (run_id, page_id),
  CHECK ((change = 'removed') = (output_hash IS NULL))
);

-- What the build itself writes and reads, like staged_page_changes: every
-- authenticated actor (the generator as system, deploy.finish_trigger as
-- the actor who staged, the AI's dry run).
ALTER TABLE stage_build_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_build_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_build_state_authenticated_scope ON stage_build_state;
CREATE POLICY stage_build_state_authenticated_scope ON stage_build_state
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_page_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_page_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_page_records_authenticated_scope ON stage_page_records;
CREATE POLICY stage_page_records_authenticated_scope ON stage_page_records
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_page_deps ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_page_deps FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_page_deps_authenticated_scope ON stage_page_deps;
CREATE POLICY stage_page_deps_authenticated_scope ON stage_page_deps
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_page_records_pending ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_page_records_pending FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_page_records_pending_authenticated_scope ON stage_page_records_pending;
CREATE POLICY stage_page_records_pending_authenticated_scope ON stage_page_records_pending
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_changed_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_changed_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_changed_keys_authenticated_scope ON stage_changed_keys;
CREATE POLICY stage_changed_keys_authenticated_scope ON stage_changed_keys
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_run_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_run_pages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_run_pages_authenticated_scope ON stage_run_pages;
CREATE POLICY stage_run_pages_authenticated_scope ON stage_run_pages
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

COMMIT;
