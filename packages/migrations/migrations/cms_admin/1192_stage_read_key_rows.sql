-- SPDX-License-Identifier: MPL-2.0
--
-- 1192 — the readers of changed keys as an indexed equality join (#1964;
-- docs/dev/build-record.md "Readers of changed keys" and "The reference
-- check").
--
-- The Stage planner asked `stage_page_deps.deps && $keys`, and the reference
-- check `stage_reference_pages.keys && $keys`. `&&` (arrayoverlap) is not
-- leakproof, so under the row security every table has FORCEd (CLAUDE.md
-- §2) Postgres cannot use it as an index condition: the GIN indexes on both
-- arrays were never used, and each read walked every record of the target
-- (about 11,000 buffers at 3,620 pages, 150,000 at 50,000, on every Stage
-- and every draft link check). Text equality is leakproof, so the same
-- keys stored one per row are found through a btree:
--
--   stage_page_dep_keys   one row per read key of a built page: the
--                         planner's readers of the changed keys.
--   stage_reference_keys  one row per read key of a page's references:
--                         the reference check's readers.
--
-- Both are derived from the arrays beside them, which stay each page's own
-- list (the per-page reads and the diff a write makes): a write changes
-- the rows of the keys a page gained or lost, in the same transaction,
-- nothing for a page whose keys stayed. Each is rebuilt from its arrays
-- when a writer since did not keep the rows (the marks below);
-- `stage_build.rebuild_read_keys` rebuilds both.
--
-- No backfill, and no mark set here: every mark starts unset, so nothing
-- vouches for rows a writer of another release may still change (a run of
-- a build that has not ended, a check in flight). The first Stage after an
-- update builds every page (its site key carries the release) and writes
-- the rows once, in bulk, when it ends; the first reference check of every
-- page does the same. That also keeps this migration short: it writes no
-- row under its locks.
--
-- No foreign key to deploy_targets: one would check every row written (a
-- target's first Stage writes about 87 rows a page, and the check was
-- about half of their cost). A deleted deploy target takes its rows with
-- it through the trigger below instead, in the same statement.
--
-- Expand-only. The releases before this one, v0.12.29 and v0.12.30, ship
-- the record tables of 1150 and 1152: they read and write
-- `stage_page_deps.deps`, `stage_build_runs` and the reference records as
-- before and never touch the new tables or columns. The GIN indexes they
-- had are dropped, which changes none of their plans (row security kept
-- them unused) and only spares their writes the upkeep. They set none of
-- the marks (`build_facts.keyRows`, `stage_build_runs.key_rows` keep their
-- default, `stage_reference_state.key_rows_at` stays behind its
-- `updated_at`), so after a rollback to one of them and the next update
-- the rows are written anew from the arrays it left. The two columns added
-- below are new and defaulted or nullable.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS stage_page_dep_keys (
  target_id  uuid NOT NULL,
  key        text COLLATE "C" NOT NULL,
  page_id    uuid NOT NULL,
  -- The readers of a key: an equality on (target_id, key); also a
  -- target's rows, which the trigger below deletes with it.
  PRIMARY KEY (target_id, key, page_id)
);

CREATE TABLE IF NOT EXISTS stage_reference_keys (
  target_id  uuid NOT NULL,
  key        text COLLATE "C" NOT NULL,
  page_id    uuid NOT NULL,
  PRIMARY KEY (target_id, key, page_id)
);

-- Who kept the rows in step with the arrays; a writer that predates the
-- rows sets none of these, so the rows are written anew from the arrays
-- (and only then; a release that keeps them rewrites nothing):
--   stage_build_runs.key_rows        a run of a build that has not ended
--                                    wrote its record rows with their keys
--                                    as rows (the Stage that ended last says
--                                    so in stage_build_state.build_facts,
--                                    `keyRows`);
--   stage_reference_state.key_rows_at the `updated_at` of the check that
--                                    wrote the reference records with their
--                                    keys as rows (another writer moves
--                                    `updated_at` and not this).
ALTER TABLE stage_build_runs ADD COLUMN IF NOT EXISTS key_rows boolean NOT NULL DEFAULT false;
ALTER TABLE stage_reference_state ADD COLUMN IF NOT EXISTS key_rows_at timestamptz NULL;

-- Unused under row security (see above): an `&&` is never an index condition.
DROP INDEX IF EXISTS stage_page_deps_idx;
DROP INDEX IF EXISTS stage_reference_pages_keys_idx;

ALTER TABLE stage_page_dep_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_page_dep_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_page_dep_keys_authenticated_scope ON stage_page_dep_keys;
CREATE POLICY stage_page_dep_keys_authenticated_scope ON stage_page_dep_keys
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_reference_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_reference_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_reference_keys_authenticated_scope ON stage_reference_keys;
CREATE POLICY stage_reference_keys_authenticated_scope ON stage_reference_keys
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

-- A deleted deploy target's keys as rows go with it, in the deleting
-- statement and under its caller's row security (the same policy as
-- deploy_targets', so whoever may delete the target may delete these).
CREATE OR REPLACE FUNCTION caelo_stage_key_rows_on_target_delete() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  DELETE FROM stage_page_dep_keys k USING old_rows o WHERE k.target_id = o.id;
  DELETE FROM stage_reference_keys k USING old_rows o WHERE k.target_id = o.id;
  -- A statement trigger's result is ignored; NEW costs no cached plan (1188).
  RETURN NEW;
END
$fn$;

DROP TRIGGER IF EXISTS caelo_stage_key_rows_target_delete ON deploy_targets;
CREATE TRIGGER caelo_stage_key_rows_target_delete
  AFTER DELETE ON deploy_targets
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_stage_key_rows_on_target_delete();

COMMIT;
