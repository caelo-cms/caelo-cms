-- SPDX-License-Identifier: MPL-2.0
--
-- 1043 — epic #1893 part B (package A): rows core holds for a plugin's
-- format-2 tables (docs/plugin-tables.md, legacy data).
--
--   plugin_legacy_rows  one row of a plugin table that core kept before
--       manifest format 2 (comment_archive's approved comments, copied in
--       by the contract migration 1076). The loader's one-time legacy
--       step drains a plugin's rows into its admin twin when the plugin
--       loads in format 2: each row is validated against the table's
--       declaration like collected data, inserted by its id (so a repeated
--       drain inserts nothing twice) and deleted here.
--
-- Keyed by the plugin's slug: the migration that fills it runs before the
-- plugin's format-2 release loads. Nothing is derived from it.
--
-- Expand-only: a new table the previous release does not read.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS plugin_legacy_rows (
  id          uuid PRIMARY KEY,
  plugin_slug text NOT NULL CHECK (plugin_slug ~ '^[a-z][a-z0-9-]{0,62}$'),
  table_name  text NOT NULL CHECK (table_name ~ '^[a-z_][a-z0-9_]{0,62}$'),
  row_values  jsonb NOT NULL CHECK (jsonb_typeof(row_values) = 'object'),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS plugin_legacy_rows_plugin_idx
  ON plugin_legacy_rows (plugin_slug, table_name, id);

ALTER TABLE plugin_legacy_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_legacy_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plugin_legacy_rows_system ON plugin_legacy_rows;
-- Only the host's system work reads and drains it.
CREATE POLICY plugin_legacy_rows_system ON plugin_legacy_rows
  USING (caelo_setting_is('caelo.actor_kind', 'system'))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));

COMMIT;
