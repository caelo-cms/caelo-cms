-- SPDX-License-Identifier: MPL-2.0
--
-- 1031 — #1894: the manifest digests an Owner approved for a shipped plugin
-- besides its current approval (cms_admin `plugin_release_preapprovals`,
-- migration 1030) are published with the plugin registry. A gateway whose
-- image runs a release the Owner pre-approved on Settings → Updates serves
-- it at once, before the admin has loaded the new release and applied the
-- approval; one still on the release before keeps serving that one while the
-- update rolls the services (gateway-attach.ts).
--
-- Not a contract migration: the column is nullable; the previous admin
-- publishes without it and the previous gateway does not read it. NULL
-- reads as "none", the gate as before.

ALTER TABLE published_plugins
  ADD COLUMN IF NOT EXISTS preapproved_manifest_digests text[] NULL
  CHECK (
    preapproved_manifest_digests IS NULL
    OR cardinality(preapproved_manifest_digests) = 0
    OR (cardinality(preapproved_manifest_digests) <= 64
        AND array_to_string(preapproved_manifest_digests, ',') ~ '^([0-9a-f]{64})(,[0-9a-f]{64})*$')
  );
