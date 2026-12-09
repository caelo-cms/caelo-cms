-- SPDX-License-Identifier: MPL-2.0
--
-- 1178 — where a module came from (epic #1893 part B, module templates).
--
-- A plugin may ship module templates the AI copies into the site
-- (`insert_module_template`). The copy belongs to the site; these columns
-- only remember its origin, so a newer template is offered
-- (`updateOffered`) and the Stage check `plugin-module-contract` can ask
-- the plugin about a copy made from an older version. NULL on every
-- module the site made itself.
--
--   source_plugin_id  the plugin whose template it copies
--   source_template   the template's name in that plugin's manifest
--   source_version    the plugin version the copy was made from
--   source_digest     sha256 of the template as copied
--
-- Expand-only: nullable columns nothing older reads.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE modules
  ADD COLUMN source_plugin_id uuid NULL,
  ADD COLUMN source_template  text NULL CHECK (source_template IS NULL OR source_template ~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$'),
  ADD COLUMN source_version   text NULL CHECK (source_version IS NULL OR char_length(source_version) <= 64),
  ADD COLUMN source_digest    text NULL CHECK (source_digest IS NULL OR source_digest ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT modules_source_complete CHECK (
    (source_plugin_id IS NULL AND source_template IS NULL AND source_version IS NULL AND source_digest IS NULL)
    OR (source_plugin_id IS NOT NULL AND source_template IS NOT NULL AND source_version IS NOT NULL AND source_digest IS NOT NULL)
  );

-- list_module_templates / get_plugin / the Stage check: the copies of one plugin's templates.
CREATE INDEX modules_source_plugin_idx ON modules (source_plugin_id, source_template)
  WHERE source_plugin_id IS NOT NULL;

COMMIT;
