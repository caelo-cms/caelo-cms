-- SPDX-License-Identifier: MPL-2.0
--
-- 1066 — epic #1893 part C (#1896): the gateway's mail ledger.
--
-- A gateway sends the mails a visitor's write triggers, inside the request
-- (apps/api-gateway src/mail/, docs/dev/mail.md). Every mail it sends or
-- holds back is one row here, in its own database, so the caps hold across
-- instances:
--
--   - `field` / `request` mails (to an address a visitor typed): at most
--     `mail_per_recipient_per_day` per recipient hash in 24 hours;
--   - every mail: at most `mail_site_per_hour` in an hour;
--   - `team` mails: at most `mail_team_per_hour` an hour, then one
--     `summary` mail an hour that says how many were held back (#1848).
--
-- The recipient is kept only as a SHA-256 of the normalised address. A
-- compromised gateway can empty its own ledger; then only the provider's
-- quota on the send-only key limits it (the stated risk, docs/dev/mail.md).
-- The admin reads the ledger for the Settings → Email health line and
-- treats it as untrusted.
--
-- Expand-only.

CREATE TABLE IF NOT EXISTS gateway_mail_deliveries (
  id              bigserial PRIMARY KEY,
  plugin_id       uuid NOT NULL,
  mail            text NOT NULL CHECK (mail ~ '^[a-z][a-z0-9_]{0,63}$'),
  kind            text NOT NULL CHECK (kind IN ('team', 'field', 'request', 'summary')),
  recipient_hash  text NULL CHECK (recipient_hash ~ '^[0-9a-f]{64}$'),
  -- `held` rows are team mails past the flood budget, waiting for the
  -- hour's summary; `summarised` once a summary went out for them.
  outcome         text NOT NULL CHECK (outcome IN
                    ('reserved', 'sent', 'failed', 'capped', 'held', 'summarised', 'not-set-up')),
  error           text NULL CHECK (char_length(error) <= 500),
  message_id      text NULL CHECK (char_length(message_id) <= 200),
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gateway_mail_deliveries_created_idx
  ON gateway_mail_deliveries (created_at);
CREATE INDEX IF NOT EXISTS gateway_mail_deliveries_recipient_idx
  ON gateway_mail_deliveries (recipient_hash, created_at) WHERE recipient_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS gateway_mail_deliveries_team_idx
  ON gateway_mail_deliveries (plugin_id, mail, created_at) WHERE kind IN ('team', 'summary');
CREATE INDEX IF NOT EXISTS gateway_mail_deliveries_held_idx
  ON gateway_mail_deliveries (plugin_id, mail, created_at) WHERE outcome = 'held';

ALTER TABLE gateway_mail_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_mail_deliveries FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gateway_mail_deliveries_gateway ON gateway_mail_deliveries;
CREATE POLICY gateway_mail_deliveries_gateway ON gateway_mail_deliveries
  FOR SELECT TO public_role USING (true);
DROP POLICY IF EXISTS gateway_mail_deliveries_gateway_insert ON gateway_mail_deliveries;
CREATE POLICY gateway_mail_deliveries_gateway_insert ON gateway_mail_deliveries
  FOR INSERT TO public_role WITH CHECK (true);
DROP POLICY IF EXISTS gateway_mail_deliveries_gateway_update ON gateway_mail_deliveries;
CREATE POLICY gateway_mail_deliveries_gateway_update ON gateway_mail_deliveries
  FOR UPDATE TO public_role USING (outcome IN ('reserved', 'held'))
  WITH CHECK (outcome IN ('sent', 'failed', 'summarised'));
DROP POLICY IF EXISTS gateway_mail_deliveries_gc ON gateway_mail_deliveries;
CREATE POLICY gateway_mail_deliveries_gc ON gateway_mail_deliveries
  FOR DELETE TO public_role USING (created_at < now() - interval '30 days');
DROP POLICY IF EXISTS gateway_mail_deliveries_admin ON gateway_mail_deliveries;
CREATE POLICY gateway_mail_deliveries_admin ON gateway_mail_deliveries
  FOR SELECT TO admin_role
  USING (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'ai', 'system']));

GRANT SELECT, DELETE ON gateway_mail_deliveries TO public_role;
GRANT INSERT (plugin_id, mail, kind, recipient_hash, outcome, error, message_id)
  ON gateway_mail_deliveries TO public_role;
GRANT UPDATE (outcome, error, message_id) ON gateway_mail_deliveries TO public_role;
GRANT USAGE ON SEQUENCE gateway_mail_deliveries_id_seq TO public_role;
