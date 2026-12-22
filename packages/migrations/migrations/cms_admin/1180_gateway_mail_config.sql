-- SPDX-License-Identifier: MPL-2.0
--
-- 1180 — epic #1893 part C (#1896): how each gateway sends mail.
--
-- The mails a visitor triggers (a confirmation, a team notice) are sent by
-- the gateway that took the write, inside the visitor's request, with that
-- environment's own send-only key (docs/dev/mail.md). One row per
-- environment holds what is not secret: the sender, the SMTP server when
-- the key is an SMTP login, and the caps. The key is never here: a human
-- pastes it under Settings → Email, the admin adds it as a version of the
-- environment's secret (`gateway-mail-key` / `gateway-mail-staging-key`,
-- add-version only; self-hosted a file) and only that environment's
-- gateway reads it. `key_transport` and `key_set_at` record what was stored
-- and when, so the screen and the AI can tell whether a gateway can send.
--
-- `from_address` NULL: the environment sends no visitor mail (every send is
-- recorded as `not-set-up`).
--
-- Caps (#1848 kept): `per_recipient_per_day` for mails to an address a
-- visitor typed, `site_per_hour` for all of the environment's mails, and
-- `team_per_hour`, the flood budget of team mails: past it the team gets
-- one summary mail an hour instead of one mail per write.
--
-- Published to the gateways as columns of `published_gateway_settings`
-- with the `settings` section (cms_public 1067): the trigger marks it.
-- The AI proposes changes through the owner-settings gate (§11.A, kind
-- `set_gateway_mail`); `gateway_mail.set` applies them.
--
-- Expand-only.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS gateway_mail_config (
  environment           text PRIMARY KEY CHECK (environment IN ('live', 'staging')),
  from_address          text NULL CHECK (from_address ~ '^[^@\s<>"]{1,64}@[^@\s<>"]{1,253}$'),
  from_name             text NULL CHECK (char_length(from_name) BETWEEN 1 AND 120
                                         AND from_name !~ '[\r\n<>"]'),
  smtp_host             text NULL CHECK (char_length(smtp_host) <= 253),
  smtp_port             integer NULL CHECK (smtp_port BETWEEN 1 AND 65535),
  smtp_secure           boolean NULL,
  per_recipient_per_day integer NOT NULL CHECK (per_recipient_per_day BETWEEN 1 AND 100),
  site_per_hour         integer NOT NULL CHECK (site_per_hour BETWEEN 1 AND 100000),
  team_per_hour         integer NOT NULL CHECK (team_per_hour BETWEEN 1 AND 1000),
  key_transport         text NULL CHECK (key_transport IN ('resend', 'smtp')),
  key_set_at            timestamptz NULL,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  updated_by            uuid NULL REFERENCES actors(id) ON DELETE SET NULL,
  CHECK ((smtp_host IS NULL) = (smtp_port IS NULL) AND (smtp_host IS NULL) = (smtp_secure IS NULL))
);

CREATE INDEX IF NOT EXISTS gateway_mail_config_updated_by_idx ON gateway_mail_config (updated_by);

-- Defaults are data (CLAUDE.md §2): not set up, 5 mails a day to one
-- visitor address, 200 an hour live and 50 on staging, 30 team mails an
-- hour (#1848).
INSERT INTO gateway_mail_config (environment, per_recipient_per_day, site_per_hour, team_per_hour)
VALUES ('live', 5, 200, 30), ('staging', 5, 50, 30)
ON CONFLICT (environment) DO NOTHING;

ALTER TABLE gateway_mail_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE gateway_mail_config FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS gateway_mail_config_authenticated ON gateway_mail_config;
CREATE POLICY gateway_mail_config_authenticated ON gateway_mail_config
  USING (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'ai', 'system']))
  WITH CHECK (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'ai', 'system']));

DROP TRIGGER IF EXISTS caelo_projection_settings_gateway_mail ON gateway_mail_config;
CREATE TRIGGER caelo_projection_settings_gateway_mail
  AFTER INSERT OR UPDATE OR DELETE ON gateway_mail_config FOR EACH STATEMENT
  EXECUTE FUNCTION caelo_mark_public_projection('settings');

ALTER TABLE owner_settings_pending_actions
  DROP CONSTRAINT IF EXISTS owner_settings_pending_actions_kind_check;
ALTER TABLE owner_settings_pending_actions
  ADD CONSTRAINT owner_settings_pending_actions_kind_check
  CHECK (kind IN (
    'set_ai_budget',
    'set_ai_pricing',
    'set_gateway_settings',
    'set_translation_model',
    'set_plugin_ai_cost_cap',
    'rotate_gateway_cookie_secret',
    'set_staging_access',
    'rotate_staging_credentials',
    'set_staging_host',
    'set_mail_caps',
    'set_security_headers',
    'set_visitor_ai',
    'set_gateway_mail'
  ));

COMMIT;
