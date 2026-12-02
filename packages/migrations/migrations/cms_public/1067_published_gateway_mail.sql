-- SPDX-License-Identifier: MPL-2.0
--
-- 1067 — epic #1893 part C (#1896): what a gateway sends mail with, and
-- the site's mail design it renders with.
--
-- `published_gateway_settings` gains the environment's mail settings
-- (cms_admin 1057 `gateway_mail_config`, published with the `settings`
-- section): the sender, the SMTP server of an SMTP key, the caps, and the
-- site address its mails link to (live: the base URL's origin, staging:
-- the staging host). `mail_from` NULL: this gateway sends no mail. The key
-- is never here; the gateway reads it from its own file
-- (CAELO_GATEWAY_MAIL_KEY_FILE).
--
-- `published_mail_frame` holds the active theme's mail frame, the site's
-- name and the theme's logo as the last Stage froze them (staging) or the
-- last Publish live shipped them (live); a NULL frame: the neutral one. The site's template overrides and the
-- team addresses go into `published_plugin_rows` with the same release
-- (`caelo_mail_templates`, `caelo_mail_team`).
--
-- `published_staging_mail_team` holds the SHA-256 of every team address
-- (the site's users and the plugins' team recipients) as of the last
-- Stage: the staging gateway mails only those addresses, so testing a
-- confirmation flow on staging never reaches a stranger.
--
-- Expand-only.

ALTER TABLE published_gateway_settings ADD COLUMN IF NOT EXISTS mail_from text NULL;
ALTER TABLE published_gateway_settings ADD COLUMN IF NOT EXISTS mail_smtp jsonb NULL;
ALTER TABLE published_gateway_settings ADD COLUMN IF NOT EXISTS mail_per_recipient_per_day int NULL;
ALTER TABLE published_gateway_settings ADD COLUMN IF NOT EXISTS mail_site_per_hour int NULL;
ALTER TABLE published_gateway_settings ADD COLUMN IF NOT EXISTS mail_team_per_hour int NULL;
ALTER TABLE published_gateway_settings ADD COLUMN IF NOT EXISTS mail_site_url text NULL;

CREATE TABLE IF NOT EXISTS published_mail_frame (
  id        smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  frame     text NULL,
  site_name text NULL,
  logo_path text NULL
);

CREATE TABLE IF NOT EXISTS published_staging_mail_team (
  recipient_hash text PRIMARY KEY CHECK (recipient_hash ~ '^[0-9a-f]{64}$')
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['published_mail_frame', 'published_staging_mail_team'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_publisher', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I TO admin_role USING (caelo_setting_is(''caelo.actor_kind'', ''system'')) WITH CHECK (caelo_setting_is(''caelo.actor_kind'', ''system''))',
      t || '_publisher', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_gateway_read', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT TO public_role USING (true)',
      t || '_gateway_read', t);
    EXECUTE format('GRANT SELECT ON %I TO public_role', t);
  END LOOP;
END
$$;
