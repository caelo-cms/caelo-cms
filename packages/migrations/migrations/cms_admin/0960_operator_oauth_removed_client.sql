-- SPDX-License-Identifier: MPL-2.0
--
-- 0960 — the operator-access sync job no longer clears a Google sign-in
-- client it does not know.
--
-- Until now the job made the project's IAP OAuth settings hold exactly the
-- client configured under Settings → Google sign-in, and cleared them when
-- none was configured (#914). An Owner whose Google account is outside the
-- project's organisation cannot pass IAP's built-in sign-in, so the page
-- that sets the client up is out of reach for them: they set a client in
-- Google directly to get in, the job removed it within the hour, and they
-- were locked out again.
--
-- The job now takes out only what Caelo put there:
--
--   * `operator_oauth_removed_client` records the client the Owner removed
--     under Settings → Google sign-in. With no client configured the job
--     removes exactly that one from IAP, leaves any other, and then deletes
--     the record (`operator_oauth.removal_applied`): the same client set in
--     Google directly afterwards is one Caelo does not know. At most one
--     row (`id` is always true).
--
--     A trigger on `operator_oauth_client` writes the record when the
--     configured client's row is deleted and drops it when a client is set,
--     so it holds whichever release of the admin makes the change: during
--     an update the sync job already runs the new release while the admin
--     may still run, or be rolled back to, the one before.
--   * `operator_access_sync_runs.unmanaged_sign_in_client` is what a run
--     found instead: the client IAP signs people in with although Caelo has
--     none configured. Settings → Google sign-in shows it and offers to
--     take it over.
--
-- Expand-only: a new table and a nullable column the previous release
-- neither reads nor writes.

CREATE TABLE IF NOT EXISTS operator_oauth_removed_client (
  id         boolean PRIMARY KEY DEFAULT true CHECK (id),
  -- Same shape as operator_oauth_client.client_id (0323): it was one.
  client_id  text NOT NULL
             CHECK (client_id ~ '^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$'),
  removed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE operator_oauth_removed_client ENABLE ROW LEVEL SECURITY;
ALTER TABLE operator_oauth_removed_client FORCE ROW LEVEL SECURITY;

-- Read and write as operator_oauth_client (0323): any authenticated session
-- reads (a client ID is not a secret), system or a human holding
-- settings.write writes, at the Postgres layer.
DROP POLICY IF EXISTS operator_oauth_removed_client_read ON operator_oauth_removed_client;
CREATE POLICY operator_oauth_removed_client_read ON operator_oauth_removed_client FOR SELECT
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);
DROP POLICY IF EXISTS operator_oauth_removed_client_insert ON operator_oauth_removed_client;
CREATE POLICY operator_oauth_removed_client_insert ON operator_oauth_removed_client FOR INSERT
  WITH CHECK (caelo_operator_oauth_writer());
DROP POLICY IF EXISTS operator_oauth_removed_client_update ON operator_oauth_removed_client;
CREATE POLICY operator_oauth_removed_client_update ON operator_oauth_removed_client FOR UPDATE
  USING (caelo_operator_oauth_writer()) WITH CHECK (caelo_operator_oauth_writer());
DROP POLICY IF EXISTS operator_oauth_removed_client_delete ON operator_oauth_removed_client;
CREATE POLICY operator_oauth_removed_client_delete ON operator_oauth_removed_client FOR DELETE
  USING (caelo_operator_oauth_writer());

-- One small function for both triggers: PL/pgSQL keeps a compiled copy per
-- trigger and connection (#1749), and these fire only when an Owner sets or
-- removes the client. It runs as the writer, whose rows the policies above
-- admit under the same rule as operator_oauth_client's.
CREATE OR REPLACE FUNCTION caelo_operator_oauth_track_removal() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO operator_oauth_removed_client (id, client_id, removed_at)
    VALUES (true, OLD.client_id, clock_timestamp())
    ON CONFLICT (id) DO UPDATE
      SET client_id = EXCLUDED.client_id, removed_at = EXCLUDED.removed_at;
    RETURN OLD;
  END IF;
  DELETE FROM operator_oauth_removed_client WHERE id;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS caelo_operator_oauth_client_removed ON operator_oauth_client;
CREATE TRIGGER caelo_operator_oauth_client_removed
  AFTER DELETE ON operator_oauth_client
  FOR EACH ROW EXECUTE FUNCTION caelo_operator_oauth_track_removal();
DROP TRIGGER IF EXISTS caelo_operator_oauth_client_set ON operator_oauth_client;
CREATE TRIGGER caelo_operator_oauth_client_set
  AFTER INSERT OR UPDATE ON operator_oauth_client
  FOR EACH ROW EXECUTE FUNCTION caelo_operator_oauth_track_removal();

ALTER TABLE operator_access_sync_runs
  ADD COLUMN IF NOT EXISTS unmanaged_sign_in_client text
  CHECK (unmanaged_sign_in_client IS NULL OR length(unmanaged_sign_in_client) BETWEEN 1 AND 200);

-- The sync job's role (0239): it reads the removed client and when it was
-- removed (and the key, which its DELETE names so that the primary key's
-- index serves it), deletes that record once IAP no longer holds the
-- client, and writes the new report column. Nothing else: it can neither
-- record a removal nor change one. A compromised job could only forget a removal it
-- was meant to apply, and that job already decides what IAP holds. The
-- policies are the role's own, as in 0324: the writer rule above reads
-- tables the role may not. Same guard as 0239: an install whose admin_role
-- could not create the role has no sync job and no IAP.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'operator_access_reader') THEN
    EXECUTE 'GRANT SELECT (id, client_id, removed_at), DELETE ON operator_oauth_removed_client TO operator_access_reader';
    EXECUTE 'DROP POLICY IF EXISTS operator_oauth_removed_client_operator_access_read ON operator_oauth_removed_client';
    EXECUTE 'CREATE POLICY operator_oauth_removed_client_operator_access_read ON operator_oauth_removed_client FOR SELECT TO operator_access_reader USING (true)';
    EXECUTE 'DROP POLICY IF EXISTS operator_oauth_removed_client_operator_access_applied ON operator_oauth_removed_client';
    EXECUTE 'CREATE POLICY operator_oauth_removed_client_operator_access_applied ON operator_oauth_removed_client FOR DELETE TO operator_access_reader USING (true)';
    EXECUTE 'GRANT INSERT (unmanaged_sign_in_client) ON operator_access_sync_runs TO operator_access_reader';
  END IF;
END
$$;
