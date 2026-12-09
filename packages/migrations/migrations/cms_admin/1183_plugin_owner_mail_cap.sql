-- SPDX-License-Identifier: MPL-2.0
--
-- 1183 — epic #1893 part C (#1735): the Owner's own daily mail cap per
-- plugin.
--
-- A plugin that declares mails may send at most the cap approved with it
-- in any 24 hours (`capabilityConstraints.email.maxDailySends`, 1182). The
-- Owner can hold one plugin to less: one row here per plugin, set or
-- cleared at Settings → Plugins (`plugins.set_mail_cap`, human-only).
-- The admin's ledger counts the plugin's mails against the lower of the
-- two (admin-core ops/mail/plugin-caps.ts), so a later grant change never
-- lifts the Owner's cap, and an Owner's cap above a later, lower grant
-- never lifts the grant.
--
-- It is a live setting, like the site's mail caps (`mail_delivery_caps`):
-- an Owner limit on spending and the sending domain's reputation, read per
-- send, never draft content. The row goes with its plugin.
--
-- Expand-only.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS plugin_mail_caps (
  plugin_id   uuid PRIMARY KEY REFERENCES plugins(id) ON DELETE CASCADE,
  -- The upper bound is the SDK's MAIL_MAX_DAILY_SENDS; the op also keeps
  -- it at or below the granted cap when it is set.
  daily_cap   integer NOT NULL CHECK (daily_cap BETWEEN 1 AND 100000),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid NULL REFERENCES actors(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS plugin_mail_caps_updated_by_idx ON plugin_mail_caps (updated_by);

ALTER TABLE plugin_mail_caps ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_mail_caps FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS plugin_mail_caps_authenticated ON plugin_mail_caps;
CREATE POLICY plugin_mail_caps_authenticated ON plugin_mail_caps
  USING (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'ai', 'system']))
  WITH CHECK (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'ai', 'system']));

COMMIT;
