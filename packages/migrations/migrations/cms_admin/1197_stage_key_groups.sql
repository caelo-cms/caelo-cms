-- SPDX-License-Identifier: MPL-2.0
--
-- 1197 — the readers of changed keys as a group per page and its own keys
-- (#2001; docs/dev/build-record.md "Readers of changed keys").
--
-- 1192 (#1964) stored every read key of every page as a row. A page that
-- shows a mega menu, a footer and an article reads about 270 keys, some 230
-- of them the same on every page, so a first Stage of 50,000 pages wrote
-- 13.6 million rows per table, in one statement, and hit the statement
-- timeout. Here a page's keys are an exact union of two parts:
--
--   *_key_groups    a set of keys stored once (the chrome most pages share),
--                   by the hash of its keys;
--   *_group_keys    one row per key of a group: the readers of a key in a
--                   group are the pages that name the group;
--   *_own_keys      one row per key of a page outside its group, by page
--                   (the primary key) and by key (a hash index);
--   key_group       on the page's row of the arrays: the group it names.
--
-- for the build record (`stage_page_dep_*`, beside `stage_page_deps.deps`)
-- and the reference check (`stage_reference_*`, beside
-- `stage_reference_pages.keys`). The readers of a key are two equality
-- joins, leakproof under row security, so their indexes serve them.
--
-- No backfill, and no mark set here: `stage_build_runs.key_groups`,
-- `stage_build_state.build_facts.keyGroups` and
-- `stage_reference_state.key_groups_at` start unset, so nothing vouches for
-- rows yet. The first Stage after the update writes them from the arrays,
-- a chunk of pages at a time (static-generator `key-rows.ts`). The
-- migration writes no row under its locks.
--
-- No foreign key to deploy_targets, as in 1192: a deleted target takes its
-- rows with it through the statement trigger below.
--
-- Expand-only. v0.12.33 reads and writes `stage_page_deps.deps`, the
-- reference records, `stage_page_dep_keys` and `stage_reference_keys` as
-- before and never touches the new tables or columns:
--   - `key_group` is a new nullable column; v0.12.33 inserts its rows
--     without it and updates them without moving it;
--   - its own key rows (1192) are no longer written by this release, which
--     also never sets v0.12.33's marks (`build_facts.keyRows`,
--     `stage_build_runs.key_rows`, `stage_reference_state.key_rows_at`):
--     after a rollback v0.12.33 writes them anew from the arrays, as it does
--     after its own update;
--   - this release's marks are new; after a rollback and the next update
--     they are unset (v0.12.33 does not write them), and the rows are
--     written anew from the arrays.
-- A later contract release drops `stage_page_dep_keys`, `stage_reference_keys`
-- and their marks.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS stage_page_dep_key_groups (
  target_id  uuid NOT NULL,
  hash       text COLLATE "C" NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  keys       text[] NOT NULL,
  PRIMARY KEY (target_id, hash)
);
CREATE TABLE IF NOT EXISTS stage_page_dep_group_keys (
  target_id  uuid NOT NULL,
  key        text COLLATE "C" NOT NULL,
  hash       text COLLATE "C" NOT NULL,
  -- The groups that hold a key: an equality on (target_id, key).
  PRIMARY KEY (target_id, key, hash)
);
-- A page's own keys together: a chunk's writes land on its pages' leaves
-- (a first Stage writes about 45 a page, in no order of the key), and a
-- write reads and drops a page's rows by this prefix.
CREATE TABLE IF NOT EXISTS stage_page_dep_own_keys (
  target_id  uuid NOT NULL,
  page_id    uuid NOT NULL,
  key        text COLLATE "C" NOT NULL,
  PRIMARY KEY (target_id, page_id, key)
);
-- The readers of a key: an equality on the key. A hash index holds a hash
-- and a row pointer per entry, so it stays small enough to be kept in
-- memory while a first Stage inserts keys in no order; a btree on the key
-- text was 320 MB at 50,000 pages, and its random inserts read and wrote
-- the disk for most of the write's time (#2001).
CREATE INDEX IF NOT EXISTS stage_page_dep_own_keys_key_idx
  ON stage_page_dep_own_keys USING hash (key);

CREATE TABLE IF NOT EXISTS stage_reference_key_groups (
  target_id  uuid NOT NULL,
  hash       text COLLATE "C" NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  keys       text[] NOT NULL,
  PRIMARY KEY (target_id, hash)
);
CREATE TABLE IF NOT EXISTS stage_reference_group_keys (
  target_id  uuid NOT NULL,
  key        text COLLATE "C" NOT NULL,
  hash       text COLLATE "C" NOT NULL,
  PRIMARY KEY (target_id, key, hash)
);
CREATE TABLE IF NOT EXISTS stage_reference_own_keys (
  target_id  uuid NOT NULL,
  page_id    uuid NOT NULL,
  key        text COLLATE "C" NOT NULL,
  PRIMARY KEY (target_id, page_id, key)
);
CREATE INDEX IF NOT EXISTS stage_reference_own_keys_key_idx
  ON stage_reference_own_keys USING hash (key);

-- The group a page names; NULL for none (and on every row v0.12.33 writes).
ALTER TABLE stage_page_deps ADD COLUMN IF NOT EXISTS key_group text COLLATE "C" NULL;
ALTER TABLE stage_reference_pages ADD COLUMN IF NOT EXISTS key_group text COLLATE "C" NULL;
-- The pages that name a group: the readers' join, and whether a group is
-- still named. Partial: every existing row has none, so the index starts
-- empty and the migration builds it without writing an entry.
CREATE INDEX IF NOT EXISTS stage_page_deps_key_group_idx
  ON stage_page_deps (target_id, key_group) WHERE key_group IS NOT NULL;
CREATE INDEX IF NOT EXISTS stage_reference_pages_key_group_idx
  ON stage_reference_pages (target_id, key_group) WHERE key_group IS NOT NULL;

-- Who kept the rows in step with the arrays (see the header): a run of a
-- build that has not ended, and the check that wrote the reference records
-- (the same instant as its `updated_at`); the Stage that ended last says so
-- in stage_build_state.build_facts (`keyGroups`).
ALTER TABLE stage_build_runs ADD COLUMN IF NOT EXISTS key_groups boolean NOT NULL DEFAULT false;
ALTER TABLE stage_reference_state ADD COLUMN IF NOT EXISTS key_groups_at timestamptz NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'stage_page_dep_key_groups', 'stage_page_dep_group_keys', 'stage_page_dep_own_keys',
    'stage_reference_key_groups', 'stage_reference_group_keys', 'stage_reference_own_keys'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_authenticated_scope', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      'USING (NULLIF(current_setting(''caelo.actor_kind'', true), '''') IS NOT NULL) '
      'WITH CHECK (NULLIF(current_setting(''caelo.actor_kind'', true), '''') IS NOT NULL)',
      t || '_authenticated_scope', t);
  END LOOP;
END $$;

-- A deleted deploy target's keys go with it, in the deleting statement and
-- under its caller's row security (1192's trigger, now for these tables too).
CREATE OR REPLACE FUNCTION caelo_stage_key_rows_on_target_delete() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  DELETE FROM stage_page_dep_keys k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_reference_keys k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_page_dep_own_keys k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_page_dep_group_keys k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_page_dep_key_groups k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_reference_own_keys k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_reference_group_keys k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_reference_key_groups k USING old_rows o WHERE k.target_id = o.id;
  -- A statement trigger's result is ignored; NEW costs no cached plan (1188).
  RETURN NEW;
END
$fn$;

COMMIT;
