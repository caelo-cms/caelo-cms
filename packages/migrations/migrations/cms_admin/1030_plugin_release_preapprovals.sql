-- SPDX-License-Identifier: MPL-2.0
--
-- 1030 — approve a release's plugin changes before installing it (#1894).
--
-- A shipped plugin's approval is bound to the digest of its whole manifest
-- (#1332, `plugins.approved_manifest_digest`): an update that changes the
-- manifest stops the plugin in the admin and the gateways until the Owner
-- approves the new release. The signed release manifest now carries every
-- shipped plugin's manifest (#1894), so Settings → Updates shows the changes
-- of the offered release and the Owner approves them BEFORE installing.
--
-- plugin_release_preapprovals: one row per (slug, manifest digest) the Owner
-- approved besides the plugin's current approval.
--   - source 'owner': the Owner approved it on Settings → Updates
--     (`plugins.preapprove_releases`, human-only).
--   - source 'replaced': the approval a pre-approval replaced when the
--     plugin host applied it. It stays approved for the gateways, so one the
--     update has not rolled yet, or rolled back, keeps serving the release
--     before (the Owner approved it and never withdrew it). The admin never
--     runs it: its load provisions schemas, and the older one would drop
--     what the newer release added.
-- The plugin host applies a row when it loads a release whose verified
-- manifest has exactly that digest: it writes the approval onto `plugins`
-- (journaled there) and stamps `applied_at`. A digest that matches no row
-- applies nothing; the plugin waits for the Owner as before.
--
-- The gateways read the digests through the published registry
-- (cms_public 1031), so a gateway whose image already runs the pre-approved
-- release serves it before the admin has applied anything.
--
-- release_check_cache.latest_plugins: the plugin entries of the newest
-- release's manifest (slug, version, digest, manifest), written by the
-- release check, read by Settings → Updates, the AI and the auto-update
-- scheduler. NULL: the manifest names no plugins (a release before #1894)
-- or could not be read.
--
-- Expand-only: a new table and a nullable column; the previous release
-- ignores both.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS plugin_release_preapprovals (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug              text NOT NULL CHECK (slug ~ '^[a-z][a-z0-9-]{0,54}$'),
  -- The plugin version the manifest names (the digest covers it too). NULL
  -- only for a 'replaced' approval whose manifest was never recorded (a
  -- plugin approved before #1420 stored approved manifests).
  plugin_version    text NULL CHECK (char_length(plugin_version) BETWEEN 1 AND 40),
  manifest_digest   text NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  source            text NOT NULL CHECK (source IN ('owner', 'replaced')),
  -- The Caelo release whose manifest the Owner was shown; NULL for 'replaced'.
  release_version   text NULL CHECK (char_length(release_version) BETWEEN 1 AND 64),
  -- Who approved it; NULL for 'replaced' (the approval it keeps was given
  -- earlier, and the audit trail names who). No foreign key: the record of
  -- an approval outlives the user who gave it, as audit events do.
  approved_by       uuid NULL,
  approved_at       timestamptz NOT NULL DEFAULT now(),
  -- When the plugin host last made it the plugin's approval; NULL: never.
  applied_at        timestamptz NULL,
  CONSTRAINT plugin_release_preapprovals_owner_fields
    CHECK ((source = 'owner') = (release_version IS NOT NULL)
           AND (source <> 'owner' OR (plugin_version IS NOT NULL AND approved_by IS NOT NULL)))
);

-- One row per approved manifest of a plugin; also serves every read by slug
-- (the plugin host's load, the projection, Settings → Updates).
CREATE UNIQUE INDEX IF NOT EXISTS plugin_release_preapprovals_slug_digest_uidx
  ON plugin_release_preapprovals (slug, manifest_digest);

ALTER TABLE plugin_release_preapprovals ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_release_preapprovals FORCE ROW LEVEL SECURITY;

-- The Owner's click writes (the op is human-only and checks the approver's
-- permission); the plugin host applies as the system actor.
DROP POLICY IF EXISTS plugin_release_preapprovals_write ON plugin_release_preapprovals;
CREATE POLICY plugin_release_preapprovals_write ON plugin_release_preapprovals
  USING (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'system']))
  WITH CHECK (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'system']));
-- The AI reads which changes are approved, to tell the operator what an
-- update will ask (get_caelo_update); it never writes one.
DROP POLICY IF EXISTS plugin_release_preapprovals_ai_read ON plugin_release_preapprovals;
CREATE POLICY plugin_release_preapprovals_ai_read ON plugin_release_preapprovals FOR SELECT
  USING (caelo_setting_is('caelo.actor_kind', 'ai'));

-- A pre-approval changes what the gateways may run: republish the registry.
DROP TRIGGER IF EXISTS caelo_projection_plugins ON plugin_release_preapprovals;
CREATE TRIGGER caelo_projection_plugins
  AFTER INSERT OR UPDATE OR DELETE ON plugin_release_preapprovals FOR EACH STATEMENT
  EXECUTE FUNCTION caelo_mark_public_projection('plugins');

ALTER TABLE release_check_cache
  ADD COLUMN IF NOT EXISTS latest_plugins jsonb NULL
    CHECK (latest_plugins IS NULL OR jsonb_typeof(latest_plugins) = 'array');

COMMENT ON TABLE plugin_release_preapprovals IS
  '#1894: shipped-plugin manifests the Owner approved besides the current approval (before an update, or the approval a pre-approval replaced); the plugin host applies one whose digest matches the release it loads.';
COMMENT ON COLUMN release_check_cache.latest_plugins IS
  '#1894: the newest release''s shipped plugins from its manifest (slug, version, manifestDigest, manifest). NULL = none named or unknown.';

COMMIT;
