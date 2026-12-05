-- SPDX-License-Identifier: MPL-2.0
--
-- 1050 — page data regions (epic #1893 part B, docs/plugin-page-data.md).
--
-- A build marks the section a module renders from a declared list source
-- over a table without a draft (a rating, approved comments) as a region,
-- and keeps the section's template with the run: the outer values it uses
-- (page fields, site texts) are frozen in, so the plugin-data build can
-- re-render the region from new rows alone, without the page, its module
-- or plugin code.
--
--   deploy_source_templates  one row per distinct region template of a
--                            run: the plugin and source it reads, the
--                            source declaration's digest the build used
--                            (a changed declaration waits for Publish
--                            live), the site language its dates were
--                            formatted in, and the frozen template text.
--   deploy_source_regions    one row per region of a run: the page it is
--                            on, its template, and the key value the
--                            region shows rows of (the page for a page
--                            key, the page's group for a group key, NULL
--                            for a site key). The page-data consumer maps
--                            a changed row's key to these.
--   deploy_runs.source_template_run_id  the run whose templates and
--                            regions the run's files carry: the run itself
--                            for a full build, the promoted Stage for a
--                            Publish live, the base run for a plugin-data
--                            build.
--
-- Expand-only: new tables and a nullable column nothing older reads.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE deploy_runs ADD COLUMN source_template_run_id uuid NULL;

CREATE TABLE deploy_source_templates (
  run_id        uuid NOT NULL REFERENCES deploy_runs(id) ON DELETE CASCADE,
  tpl_hash      text NOT NULL CHECK (tpl_hash ~ '^[0-9a-f]{16}$'),
  plugin_id     uuid NOT NULL,
  source        text NOT NULL CHECK (source ~ '^[a-z][a-z0-9_]{0,63}$'),
  source_digest text NOT NULL CHECK (source_digest ~ '^[0-9a-f]{64}$'),
  site_language text NOT NULL CHECK (site_language ~ '^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$'),
  template      text NOT NULL CHECK (octet_length(template) <= 262144),
  PRIMARY KEY (run_id, tpl_hash)
);

CREATE TABLE deploy_source_regions (
  run_id    uuid NOT NULL REFERENCES deploy_runs(id) ON DELETE CASCADE,
  plugin_id uuid NOT NULL,
  source    text NOT NULL,
  page_id   uuid NOT NULL,
  tpl_hash  text NOT NULL,
  key_value text NULL,
  PRIMARY KEY (run_id, plugin_id, source, page_id, tpl_hash),
  FOREIGN KEY (run_id, tpl_hash) REFERENCES deploy_source_templates(run_id, tpl_hash) ON DELETE CASCADE
);
-- The page-data consumer: the regions of a source that show one key value.
CREATE INDEX deploy_source_regions_key_idx
  ON deploy_source_regions (run_id, plugin_id, source, key_value);
-- The composite foreign key's own index.
CREATE INDEX deploy_source_regions_template_idx ON deploy_source_regions (run_id, tpl_hash);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['deploy_source_templates', 'deploy_source_regions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    -- Build bookkeeping: the generator and the plugin-data build (system).
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      'USING (caelo_setting_is(''caelo.actor_kind'', ''system'')) '
      'WITH CHECK (caelo_setting_is(''caelo.actor_kind'', ''system''))',
      t || '_system_scope', t);
  END LOOP;
END $$;

-- A page-data mark: a row of a no-draft table behind a declared source
-- changed, so the plugin-data build re-renders the page's regions.
ALTER TABLE plugin_data_stale_pages DROP CONSTRAINT plugin_data_stale_pages_last_source_check;
ALTER TABLE plugin_data_stale_pages ADD CONSTRAINT plugin_data_stale_pages_last_source_check
  CHECK (last_source IN ('operation', 'visitor', 'page-data'));

COMMIT;
