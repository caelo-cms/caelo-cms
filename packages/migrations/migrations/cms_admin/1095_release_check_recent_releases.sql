-- SPDX-License-Identifier: MPL-2.0
--
-- 1095 — automatic updates install the newest release whose soak period is
-- over, not only the newest release (#1910).
--
-- The release check read GitHub's "latest release" only, so the auto-update
-- scheduler knew one release and counted the soak period from it: every new
-- release pushed back an update that was due. The check now reads the list
-- of releases and keeps the stable ones (version and publish date) here; the
-- scheduler weighs each one that is newer than the running release.
--
-- Expand only: NULL (a check from before this release, or a failed one)
-- leaves the scheduler with the newest release alone, as before.

ALTER TABLE release_check_cache
  ADD COLUMN IF NOT EXISTS recent_releases jsonb NULL
    CHECK (recent_releases IS NULL OR jsonb_typeof(recent_releases) = 'array');

COMMENT ON COLUMN release_check_cache.recent_releases IS
  '#1910: the stable releases the last release check listed, newest first ({version, publishedAt}). NULL = not read (older check, or it failed).';
