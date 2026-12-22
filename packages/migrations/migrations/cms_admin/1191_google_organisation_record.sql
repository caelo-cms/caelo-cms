-- SPDX-License-Identifier: MPL-2.0
--
-- 1191 — the install's Google organisation domain, as a verified IAP
-- sign-in proved it (#914 follow-up, PR #1979 security review).
--
-- On Google Cloud the admin sits behind IAP. While no Google sign-in client
-- is set up, IAP signs people in with its Google-managed client, which
-- admits only accounts of the project's own Google organisation. The
-- identity gate (admin-core security/identity-gate.ts) needs that
-- organisation's domain to tell whether a new user could get past IAP. The
-- provisioner records it as `CAELO_GOOGLE_ORG_DOMAIN` only when the account
-- running it may read the organisation, which the in-cloud jobs never may.
--
-- This row is the other source: written by the system from the verified
-- IAP assertion of the Owner at /setup, or of an Owner confirming it under
-- Settings → Google sign-in (which replaces a wrong record with a fresh
-- proof), and only while IAP demonstrably signs in with its Google-managed
-- client (security/organisation-proof.ts). Never from a typed address. At
-- most one row (`id` is always true); no row = not proven.
--
-- Expand-only.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS google_organisation_record (
  id              boolean PRIMARY KEY DEFAULT true CHECK (id),
  -- A lower-case DNS name (the asserted account's email domain).
  domain          text NOT NULL
                  CHECK (domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$' AND length(domain) <= 253),
  -- The IAP-asserted account that proved it, for the audit trail.
  asserted_email  text NOT NULL CHECK (length(asserted_email) BETWEEN 3 AND 320),
  recorded_at     timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE google_organisation_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE google_organisation_record FORCE ROW LEVEL SECURITY;

-- Any authenticated session may read: the identity gate runs in human and
-- AI requests, and a domain is no secret. Only the system writes, after
-- the admin verified the IAP assertion (CLAUDE.md §2: at the Postgres
-- layer, not only in the route). The setting tests go through the 0475
-- helpers, which the planner estimates as "passes" (rls-planner gate).
DROP POLICY IF EXISTS google_organisation_record_read ON google_organisation_record;
CREATE POLICY google_organisation_record_read ON google_organisation_record FOR SELECT
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);
DROP POLICY IF EXISTS google_organisation_record_write ON google_organisation_record;
CREATE POLICY google_organisation_record_write ON google_organisation_record FOR INSERT
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));
-- A fresh proof replaces it (system only, audited by the op). The system
-- may delete it (a reset; the integration tests' cleanup), nobody else.
DROP POLICY IF EXISTS google_organisation_record_update ON google_organisation_record;
CREATE POLICY google_organisation_record_update ON google_organisation_record FOR UPDATE
  USING (caelo_setting_is('caelo.actor_kind', 'system'))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));
DROP POLICY IF EXISTS google_organisation_record_delete ON google_organisation_record;
CREATE POLICY google_organisation_record_delete ON google_organisation_record FOR DELETE
  USING (caelo_setting_is('caelo.actor_kind', 'system'));

-- users.set_email's duplicate check (`lower(email) = lower($1) AND
-- deleted_at IS NULL`) had no index to serve it: the unique constraint is
-- on `email` as typed. The organisation tests first ran that op under the
-- query index gate (docs/dev/query-index-gate.md), which found it.
CREATE INDEX IF NOT EXISTS users_lower_email_live_idx
  ON users (lower(email)) WHERE deleted_at IS NULL;

COMMIT;
