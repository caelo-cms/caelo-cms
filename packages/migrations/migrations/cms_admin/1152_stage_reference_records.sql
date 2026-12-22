-- SPDX-License-Identifier: MPL-2.0
--
-- 1152 — the Stage's reference check, per page (#1926; docs/dev/build-record.md
-- "The reference check").
--
-- The check before a build read every stored link of the site at once: at
-- 50,000 pages a model of several GB. Now each page's part of it is kept,
-- with what its references read, and a Stage checks again only the pages a
-- change reaches:
--
--   stage_reference_pages  — per staging target and page of the main line:
--                            the read keys of its references (the build
--                            record's vocabulary, `reference-records.ts`),
--                            its issues and their places (NULL: none),
--                            whether it names a page an import still builds
--                            (checked again at every Stage), and what a link
--                            to it reads of it (its face: path, status,
--                            language, group), so a change of the page
--                            reaches the links to it only when that moved.
--   stage_reference_state  — per staging target: the Stage after whose
--                            drain the records were brought up to date, the
--                            build record's base then, the changed-key mark
--                            they cover, the fingerprint of the check that
--                            wrote them (release, its code, the reference
--                            plugins it ran with), and digests of what the
--                            link lookup answers besides pages (old paths,
--                            own hosts) and of what the reference plugins
--                            hand it (languages and groups, link locations).
--
-- Derived state with a rebuild (`links.rebuild_reference_records`): a check
-- of every page writes it anew (the first Stage, a change the check does not
-- follow page by page, another fingerprint). Backfill: none needed, the first
-- Stage after the update finds no state and checks every page. Expand only.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS stage_reference_pages (
  target_id      uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  page_id        uuid NOT NULL,
  keys           text[] NOT NULL,
  issues         jsonb NULL CHECK (issues IS NULL OR jsonb_typeof(issues) = 'object'),
  pending_import boolean NOT NULL DEFAULT false,
  target_face    jsonb NOT NULL CHECK (jsonb_typeof(target_face) = 'object'),
  PRIMARY KEY (target_id, page_id)
);
-- The join of a Stage's changed keys with what each page's references read.
CREATE INDEX IF NOT EXISTS stage_reference_pages_keys_idx ON stage_reference_pages USING gin (keys);
-- The pages with issues: the findings are read from them alone.
CREATE INDEX IF NOT EXISTS stage_reference_pages_issues_idx
  ON stage_reference_pages (target_id) WHERE issues IS NOT NULL;
-- The pages that name a page an import still builds.
CREATE INDEX IF NOT EXISTS stage_reference_pages_import_idx
  ON stage_reference_pages (target_id) WHERE pending_import;

CREATE TABLE IF NOT EXISTS stage_reference_state (
  target_id         uuid PRIMARY KEY REFERENCES deploy_targets(id) ON DELETE CASCADE,
  -- The build record's base when the records were last brought up to date,
  -- and the Stage that did it: a Stage that ended in between without
  -- updating them (an older image) cleared keys they never saw.
  base_run_id       uuid NULL,
  updated_by_run_id uuid NULL,
  -- The changed-key mark the records cover: the Stage that ends the build
  -- clears no key past it (applyBuildRecord).
  keys_through      bigint NULL,
  -- What wrote the records: another one checks every page again.
  check_fingerprint text NOT NULL CHECK (char_length(check_fingerprint) BETWEEN 1 AND 100),
  path_digest       text NOT NULL CHECK (char_length(path_digest) BETWEEN 1 AND 100),
  host_digest       text NOT NULL CHECK (char_length(host_digest) BETWEEN 1 AND 100),
  plugin_digest     text NOT NULL CHECK (char_length(plugin_digest) BETWEEN 1 AND 100),
  -- The languages and groups the link-resolve plugins gave the pages: when
  -- they moved, every page's face is compared with its record.
  variants_digest   text NOT NULL CHECK (char_length(variants_digest) BETWEEN 1 AND 100),
  updated_at        timestamptz NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE stage_reference_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_reference_pages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_reference_pages_authenticated_scope ON stage_reference_pages;
CREATE POLICY stage_reference_pages_authenticated_scope ON stage_reference_pages
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

ALTER TABLE stage_reference_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE stage_reference_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stage_reference_state_authenticated_scope ON stage_reference_state;
CREATE POLICY stage_reference_state_authenticated_scope ON stage_reference_state
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

COMMIT;
