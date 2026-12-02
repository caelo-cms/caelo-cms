-- SPDX-License-Identifier: MPL-2.0
--
-- 1042 — epic #1893 part B (package A): where the collect of each plugin
-- table stands (docs/plugin-tables.md, collect protocol).
--
--   plugin_collect_state  per plugin, collect or both table and
--       environment: when its outside twin was last drained to empty
--       (`last_full`, which decides when the tick drains it next), the
--       last run, the rows still outside after it (`backlog`), the rows
--       collected and the malformed rows dropped today, the time the
--       gateway's door closed today (`capped_at`, copied from the public
--       database's door count by the collect) and the last error.
--
-- Plugin health reads it (list_plugins, get_plugin, Settings → Plugins).
-- Host bookkeeping: nothing is derived from it, and the collect rewrites
-- it on every run.
--
-- Expand-only: a new table the previous release does not read.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS plugin_collect_state (
  plugin_id       uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  table_name      text NOT NULL CHECK (table_name ~ '^[a-z_][a-z0-9_]{0,62}$'),
  environment     text NOT NULL CHECK (environment IN ('live', 'staging')),
  last_full       timestamptz NULL,
  last_run        timestamptz NULL,
  backlog         integer NOT NULL DEFAULT 0 CHECK (backlog >= 0),
  day             date NULL,
  collected_today integer NOT NULL DEFAULT 0 CHECK (collected_today >= 0),
  dropped_today   integer NOT NULL DEFAULT 0 CHECK (dropped_today >= 0),
  capped_at       timestamptz NULL,
  last_error      text NULL CHECK (last_error IS NULL OR length(last_error) <= 2000),
  last_error_at   timestamptz NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plugin_id, table_name, environment)
);

ALTER TABLE plugin_collect_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_collect_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plugin_collect_state_scope ON plugin_collect_state;
-- Any authenticated actor reads it (health); a plugin only its own rows.
CREATE POLICY plugin_collect_state_scope ON plugin_collect_state
  USING (
    NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL
    AND (
      current_setting('caelo.actor_kind', true) <> 'plugin'
      OR plugin_id::text = current_setting('caelo.plugin_id', true)
    )
  )
  WITH CHECK (
    NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL
    AND (
      current_setting('caelo.actor_kind', true) <> 'plugin'
      OR plugin_id::text = current_setting('caelo.plugin_id', true)
    )
  );

COMMIT;
