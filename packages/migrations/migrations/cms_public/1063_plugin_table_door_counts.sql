-- SPDX-License-Identifier: MPL-2.0
--
-- 1063 — epic #1893 part B (package A): the door limit of a plugin's
-- collect and both tables (docs/plugin-tables.md, `dailyCap`).
--
--   plugin_table_door_counts  per plugin table and UTC day, how many
--       visitor inserts the gateway let in (`accepted`), how many it
--       refused because the table's `dailyCap` was reached (`refused`)
--       and when it refused the first one (`capped_at`).
--
-- The gateway counts each insert before it writes the row, in one
-- statement: a row past the cap is refused with a structured error. The
-- admin always collects every row that is outside, so the cap bounds what
-- a flood leaves outside per day; the admin reads `capped_at` for the
-- plugin's health (as untrusted data, like everything here). Each public
-- database counts its own environment. The admin's daily retention task
-- deletes days older than two.
--
-- The gateway's rate-limit buckets do not fit this count: their windows
-- start at a client's first request and are keyed per client, while the
-- door counts per table and UTC day and keeps the time it closed.
--
-- Expand-only: a new table the previous release does not read.

CREATE TABLE IF NOT EXISTS plugin_table_door_counts (
  plugin_id  uuid NOT NULL,
  table_name text NOT NULL CHECK (table_name ~ '^[a-z_][a-z0-9_]{0,62}$'),
  day        date NOT NULL,
  accepted   integer NOT NULL DEFAULT 0 CHECK (accepted >= 0),
  refused    integer NOT NULL DEFAULT 0 CHECK (refused >= 0),
  capped_at  timestamptz NULL,
  PRIMARY KEY (plugin_id, table_name, day)
);
-- The retention task deletes by day.
CREATE INDEX IF NOT EXISTS plugin_table_door_counts_day_idx
  ON plugin_table_door_counts (day);

ALTER TABLE plugin_table_door_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_table_door_counts FORCE ROW LEVEL SECURITY;

-- The gateway counts a plugin's tables only while it serves that plugin.
DROP POLICY IF EXISTS plugin_table_door_counts_gateway ON plugin_table_door_counts;
CREATE POLICY plugin_table_door_counts_gateway ON plugin_table_door_counts
  TO public_role
  USING (caelo_setting_is('caelo.plugin_id', plugin_id::text))
  WITH CHECK (caelo_setting_is('caelo.plugin_id', plugin_id::text));
-- The admin reads the counts and deletes old days; it never writes one.
DROP POLICY IF EXISTS plugin_table_door_counts_admin ON plugin_table_door_counts;
CREATE POLICY plugin_table_door_counts_admin ON plugin_table_door_counts
  TO admin_role
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (false);

GRANT SELECT, INSERT, UPDATE ON plugin_table_door_counts TO public_role;
