-- SPDX-License-Identifier: MPL-2.0
--
-- 1190 — the readers of changed keys as an indexed equality join (#1964;
-- docs/dev/build-record.md "What is recorded" and "The reference check").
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
-- nothing for a page whose keys stayed. The source of both is the array; each is rebuilt from it
-- when a writer since did not keep the rows (the marks below).
-- `stage_build.rebuild_read_keys` rebuilds both. Backfill: below, from the
-- arrays the record holds now, with the marks set, so the first Stage
-- after the update writes no row it need not.
--
-- Expand-only. v0.12.28 (1130, released) reads and writes
-- `stage_page_deps.deps` as before and never touches the new tables; the
-- GIN indexes it had are dropped, which changes none of its plans (row
-- security kept them unused) and only spares its writes their upkeep.
-- After a rollback to v0.12.28 its first Stage builds every page (the
-- site key carries the release and the code digest) and so rewrites
-- every array that changed; after the next upgrade the first Stage
-- rebuilds the rows from those arrays. `stage_reference_pages` (1152) has
-- shipped in no release yet; its `keys` array stays, as the check's own
-- per-page list. The two columns added below are new and nullable or
-- defaulted; no released version reads their tables.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS stage_page_dep_keys (
  target_id  uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  key        text COLLATE "C" NOT NULL,
  page_id    uuid NOT NULL,
  -- The readers of a key: an equality on (target_id, key). Also the FK's index.
  PRIMARY KEY (target_id, key, page_id)
);

CREATE TABLE IF NOT EXISTS stage_reference_keys (
  target_id  uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  key        text COLLATE "C" NOT NULL,
  page_id    uuid NOT NULL,
  PRIMARY KEY (target_id, key, page_id)
);

-- Who kept the rows in step with the arrays: a writer that predates the
-- rows sets none of these, so the next Stage rebuilds the rows from the
-- arrays (and only then; a new release that keeps them rebuilds nothing):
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

-- The backfill: every array's keys as rows, and the marks that say so.
INSERT INTO stage_page_dep_keys (target_id, key, page_id)
SELECT DISTINCT d.target_id, k.key, d.page_id
  FROM stage_page_deps d CROSS JOIN LATERAL unnest(d.deps) AS k(key)
ORDER BY 1, 2, 3
ON CONFLICT DO NOTHING;
UPDATE stage_build_state SET build_facts = build_facts || '{"keyRows": true}'::jsonb
 WHERE NOT (build_facts ? 'keyRows');
UPDATE stage_build_runs SET key_rows = true WHERE NOT key_rows;
INSERT INTO stage_reference_keys (target_id, key, page_id)
SELECT DISTINCT x.target_id, k.key, x.page_id
  FROM stage_reference_pages x CROSS JOIN LATERAL unnest(x.keys) AS k(key)
ORDER BY 1, 2, 3
ON CONFLICT DO NOTHING;
UPDATE stage_reference_state SET key_rows_at = updated_at
 WHERE key_rows_at IS DISTINCT FROM updated_at;

ALTER TABLE stage_reference_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_reference_keys FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_reference_keys_authenticated_scope ON stage_reference_keys;
CREATE POLICY stage_reference_keys_authenticated_scope ON stage_reference_keys
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

COMMIT;
