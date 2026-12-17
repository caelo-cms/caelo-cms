-- SPDX-License-Identifier: MPL-2.0
--
-- 1240 — the Stage pipeline's record (epic #1872, docs/dev/stage-pipeline.md,
-- "The record").
--
-- A Stage built by the pipeline keeps in Postgres only what an incremental
-- Stage must look up; everything else about a page (its files, its entries
-- for the site files, its read keys in full) lives in its pack index, in
-- the pipeline's store. Per staging target:
--
--   stage_pipeline_state      — the committed generation, the run that
--                               built it, the site key and facts it was
--                               built under, and the run that is writing
--                               the next generation, if one is.
--   stage_pipeline_pages      — one narrow row per page and generation
--                               span: its face and link digests, whether it
--                               is built, the pack that holds its index,
--                               the group of shared read keys it names.
--   stage_pipeline_key_groups,
--   stage_pipeline_group_keys — a set of read keys many pages share, stored
--                               once (the shape of 1197), and its keys as
--                               rows, for the readers of a changed key.
--   stage_pipeline_keys       — a page's read keys outside its group, one
--                               row per key and generation span.
--   stage_pipeline_findings   — what the Stage's internal checks found, for
--                               the pages that have a finding only.
--   stage_pipeline_run_chunks — per run and chunk, the pages it wrote: what
--                               a failed run leaves is removed by them, and
--                               what a commit supersedes is collected by
--                               them, without an index on the generations.
--
-- Generations. A row is valid from `gen_from` until `gen_to` (NULL: still
-- valid); the record a reader sees is the rows valid at the target's
-- committed generation (`stage_pipeline_state.gen`). A Stage writes
-- generation gen + 1: a page it renders gets a new row and its old row is
-- closed, a page it keeps is not touched. Commit is one update of the state
-- row. A run that fails leaves rows no reader sees.
--
-- No foreign key from the row tables to deploy_targets: one would check
-- every row written (as for 1192's key rows). A deleted target takes its
-- rows with it through a statement trigger, in the deleting statement and
-- under its caller's row security.
--
-- All of it is derived state with a rebuild (CLAUDE.md §2): a Stage that
-- builds every page writes the whole record anew
-- (`stage_pipeline.rebuild`, "Build everything again"); without a record
-- the first Stage builds every page, so there is no backfill.
--
-- Expand only: v0.12.33 neither reads nor writes these tables, and a Stage
-- it builds moves the generator's own record, which the pipeline does not
-- read: the two never plan from each other's record (which of them builds
-- is part of the site key).

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS stage_pipeline_state (
  target_id       uuid PRIMARY KEY REFERENCES deploy_targets(id) ON DELETE CASCADE,
  -- The committed generation: what staging serves. 0: no Stage committed yet.
  gen             bigint NOT NULL DEFAULT 0 CHECK (gen >= 0),
  -- The Stage that committed it. No FK: run history may be trimmed; a
  -- record whose run is gone builds every page again.
  run_id          uuid NULL,
  site_key        text NULL CHECK (site_key IS NULL OR char_length(site_key) BETWEEN 1 AND 200),
  site_key_parts  jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(site_key_parts) = 'object'),
  -- What the committed Stage took over the whole site: the facts by read
  -- key, the hash of each sitemap part it shipped.
  facts           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(facts) = 'object'),
  -- The run that writes generation gen + 1; NULL: none. A Stage that finds
  -- another run's here removes what that run left before it writes.
  building_run_id uuid NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((gen = 0) = (run_id IS NULL))
);

CREATE TABLE IF NOT EXISTS stage_pipeline_pages (
  target_id    uuid NOT NULL,
  page_id      uuid NOT NULL,
  gen_from     bigint NOT NULL CHECK (gen_from >= 1),
  gen_to       bigint NULL CHECK (gen_to IS NULL OR gen_to > gen_from),
  face_digest  text COLLATE "C" NOT NULL,
  link_digest  text COLLATE "C" NOT NULL,
  -- Whether the Stage ships the page. A page that is not built (a draft)
  -- keeps its digests only: other pages link to it.
  built        boolean NOT NULL,
  -- It showed the run's start time: built again at every Stage.
  clock        boolean NOT NULL DEFAULT false,
  -- The page sets its render scanned (few pages have any).
  page_sets    jsonb NULL CHECK (page_sets IS NULL OR jsonb_typeof(page_sets) = 'array'),
  -- The hash of its own file (page 1), the digest of all its files (paths
  -- and bytes) and the digest of their paths alone: a page whose paths
  -- moved is "moved" in the Publish live review, one whose bytes did is
  -- "changed".
  output_hash  text COLLATE "C" NULL,
  files_digest text COLLATE "C" NULL,
  paths_digest text COLLATE "C" NULL,
  -- The digest of its read keys: a page that reads the same keys again
  -- writes no key row.
  keys_digest  text COLLATE "C" NULL,
  -- The group of shared read keys it names (stage_pipeline_key_groups).
  key_group    text COLLATE "C" NULL,
  -- The run that rendered it and the chunk of that run's pack that holds
  -- its index (packs/<run>/<chunk>.json); NULL chunk: not built.
  run_id       uuid NOT NULL,
  chunk        integer NULL CHECK (chunk IS NULL OR chunk >= 0),
  PRIMARY KEY (target_id, page_id, gen_from),
  CHECK (built OR (chunk IS NULL AND output_hash IS NULL AND key_group IS NULL))
);

-- The pages that name a group: the readers of a key the group holds.
CREATE INDEX IF NOT EXISTS stage_pipeline_pages_key_group_idx
  ON stage_pipeline_pages (target_id, key_group) WHERE key_group IS NOT NULL;

-- The few pages a plan asks for by what they showed: the pages that showed
-- the run's start time, and the pages whose render scanned a page set.
CREATE INDEX IF NOT EXISTS stage_pipeline_pages_clock_idx
  ON stage_pipeline_pages (target_id, page_id) WHERE clock;
CREATE INDEX IF NOT EXISTS stage_pipeline_pages_sets_idx
  ON stage_pipeline_pages (target_id, page_id) WHERE page_sets IS NOT NULL;

CREATE TABLE IF NOT EXISTS stage_pipeline_key_groups (
  target_id  uuid NOT NULL,
  hash       text COLLATE "C" NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  keys       text[] NOT NULL,
  PRIMARY KEY (target_id, hash)
);

CREATE TABLE IF NOT EXISTS stage_pipeline_group_keys (
  target_id  uuid NOT NULL,
  key        text COLLATE "C" NOT NULL,
  hash       text COLLATE "C" NOT NULL,
  -- The groups that hold a key: an equality on (target_id, key).
  PRIMARY KEY (target_id, key, hash)
);

CREATE TABLE IF NOT EXISTS stage_pipeline_keys (
  target_id  uuid NOT NULL,
  page_id    uuid NOT NULL,
  key        text COLLATE "C" NOT NULL,
  gen_from   bigint NOT NULL CHECK (gen_from >= 1),
  gen_to     bigint NULL CHECK (gen_to IS NULL OR gen_to > gen_from),
  -- Keyed by page: a page's rows share a leaf, are read and closed by that
  -- prefix, and a write in page order fills the index in sequence (1197).
  PRIMARY KEY (target_id, page_id, key, gen_from)
);

-- The readers of a key: a hash and a row pointer per entry (1197 says why
-- not a btree on the key text).
CREATE INDEX IF NOT EXISTS stage_pipeline_keys_key_idx
  ON stage_pipeline_keys USING hash (key);

CREATE TABLE IF NOT EXISTS stage_pipeline_findings (
  target_id   uuid NOT NULL,
  page_id     uuid NOT NULL,
  gen_from    bigint NOT NULL CHECK (gen_from >= 1),
  gen_to      bigint NULL CHECK (gen_to IS NULL OR gen_to > gen_from),
  -- Its place among the page's findings of that generation.
  n           integer NOT NULL CHECK (n >= 0),
  consumer    text NOT NULL CHECK (char_length(consumer) BETWEEN 1 AND 120),
  code        text NOT NULL CHECK (char_length(code) BETWEEN 1 AND 200),
  severity    text NOT NULL CHECK (severity IN ('block', 'warning')),
  target_kind text NULL CHECK (target_kind IN ('page', 'media', 'list', 'term', 'module')),
  target_ref  text NULL CHECK (target_ref IS NULL OR char_length(target_ref) <= 200),
  message     text NOT NULL CHECK (char_length(message) <= 4000),
  detail      jsonb NULL,
  PRIMARY KEY (target_id, page_id, gen_from, n),
  CHECK ((target_kind IS NULL) = (target_ref IS NULL))
);

-- What still stands, blocks first: the Publish live gate and the Stage's
-- report read the findings that are not closed.
CREATE INDEX IF NOT EXISTS stage_pipeline_findings_open_idx
  ON stage_pipeline_findings (target_id, severity, page_id) WHERE gen_to IS NULL;

CREATE TABLE IF NOT EXISTS stage_pipeline_run_chunks (
  run_id     uuid NOT NULL,
  -- The chunk's number; -1 and below: rows the coordinator wrote outside a
  -- rendered chunk (pages that are not built, pages that left the build).
  chunk      integer NOT NULL,
  target_id  uuid NOT NULL,
  page_ids   uuid[] NOT NULL,
  PRIMARY KEY (run_id, chunk)
);

-- A deleted target's rows (the statement trigger below): a few per run in flight.
CREATE INDEX IF NOT EXISTS stage_pipeline_run_chunks_target_idx
  ON stage_pipeline_run_chunks (target_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'stage_pipeline_state', 'stage_pipeline_pages', 'stage_pipeline_key_groups',
    'stage_pipeline_group_keys', 'stage_pipeline_keys', 'stage_pipeline_findings',
    'stage_pipeline_run_chunks'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_authenticated_scope', t);
    -- What the Stage itself writes and reads, like the build record of
    -- 1130: every authenticated actor (the Stage as system, the actor who
    -- staged, the Publish live review).
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      'USING (NULLIF(current_setting(''caelo.actor_kind'', true), '''') IS NOT NULL) '
      'WITH CHECK (NULLIF(current_setting(''caelo.actor_kind'', true), '''') IS NOT NULL)',
      t || '_authenticated_scope', t);
  END LOOP;
END $$;

-- A deleted deploy target takes its rows with it (no FK: see the header).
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
  -- A statement trigger's result is ignored; NEW costs no cached plan (1188).
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS caelo_stage_pipeline_target_delete ON deploy_targets;
CREATE TRIGGER caelo_stage_pipeline_target_delete
  AFTER DELETE ON deploy_targets
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_stage_pipeline_on_target_delete();

COMMIT;
