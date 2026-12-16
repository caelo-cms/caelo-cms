-- SPDX-License-Identifier: MPL-2.0
--
-- 1230 — external data sources of plugins (#1990): where each one stands
-- (docs/plugin-external-sources.md).
--
--   plugin_source_state  per plugin and declared source (`externalSources`
--       in the manifest): the document the source's table equals now
--       (`applied_digest`, a SHA-256, with `applied_by`, the plugin version
--       and declaration it was read with), the validator the server sent
--       with the document Caelo knows (`etag` of `etag_digest`), a result
--       that waits for a person (`held_*`: the document's digest, the
--       reader that produced it, its counts and the decision), whether a
--       person paused the source, and how the last run went.
--
-- A held result is kept as the document's digest and counts, never as
-- rows: confirming it makes the next run apply that very document.
--
-- A run that reaches the sync writes the row in the same transaction as
-- the table's rows (plugin_storage.sync_rows, as the plugin whose table it
-- is), so the row never names a document the table does not equal; a run
-- that ends before the sync notes itself (plugin_sources.record). A person
-- or the AI pauses a source and decides on a held result
-- (plugin_sources.set_paused, .discard_held, .confirm_held). Plugin health reads it (list_plugins,
-- get_plugin, Settings → Plugins). Host bookkeeping: nothing is derived
-- from it, and the table a source fills is the data.
--
-- Expand-only (#696): a new table the previous release does not read.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS plugin_source_state (
  plugin_id       uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  source_name     text NOT NULL CHECK (source_name ~ '^[a-z][a-z0-9_]{0,39}$'),
  paused          boolean NOT NULL DEFAULT false,
  last_run_at     timestamptz NULL,
  last_outcome    text NULL CHECK (last_outcome IN ('unchanged', 'applied', 'held', 'discarded', 'failed')),
  last_success_at timestamptz NULL,
  last_change_at  timestamptz NULL,
  applied_digest  text NULL CHECK (applied_digest ~ '^[0-9a-f]{64}$'),
  applied_by      text NULL CHECK (applied_by ~ '^[0-9a-f]{64}$'),
  etag            text NULL CHECK (length(etag) <= 500),
  etag_digest     text NULL CHECK (etag_digest ~ '^[0-9a-f]{64}$'),
  row_count       integer NULL CHECK (row_count >= 0),
  inserted        integer NOT NULL DEFAULT 0 CHECK (inserted >= 0),
  updated         integer NOT NULL DEFAULT 0 CHECK (updated >= 0),
  removed         integer NOT NULL DEFAULT 0 CHECK (removed >= 0),
  held_digest     text NULL CHECK (held_digest ~ '^[0-9a-f]{64}$'),
  held_by         text NULL CHECK (held_by ~ '^[0-9a-f]{64}$'),
  held_at         timestamptz NULL,
  held_state      text NULL CHECK (held_state IN ('pending', 'confirmed', 'discarded')),
  held_summary    jsonb NULL,
  last_error      text NULL CHECK (length(last_error) <= 2000),
  last_error_at   timestamptz NULL,
  failures        integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plugin_id, source_name),
  -- A held result is whole or absent.
  CHECK ((held_digest IS NULL) = (held_state IS NULL)),
  CHECK ((held_digest IS NULL) = (held_by IS NULL)),
  CHECK ((held_digest IS NULL) = (held_summary IS NULL))
);

ALTER TABLE plugin_source_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_source_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plugin_source_state_scope ON plugin_source_state;
-- Any authenticated actor reads it (health); a plugin only its own rows,
-- which the sync writes as that plugin together with the table's rows.
CREATE POLICY plugin_source_state_scope ON plugin_source_state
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
