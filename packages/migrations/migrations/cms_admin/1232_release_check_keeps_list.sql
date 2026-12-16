-- SPDX-License-Identifier: MPL-2.0
--
-- 1232 — a release check that fails keeps what the last one found (#2021).
--
-- A check that did not get an answer (GitHub's limit per address, a
-- timeout) stored NULL for the newest release and the recent list, so
-- that the page would not show a stale "Up to date". It also took away an
-- update the install already knew: Settings → Updates offered nothing and
-- refused to install, and the auto-update scheduler had no list, until a
-- later check got through. An install on v0.12.32 with three newer
-- releases out showed "Last check failed" and no update.
--
-- The list now stays, and the failure is recorded beside it:
--
--   listed_at       when the stored release and list were read (the last
--                   check that got an answer)
--   failed_at       when the last check failed; older than fetched_at once
--                   a later check got an answer
--   failed_problem  why, as a code (unreachable | rate_limited | http_error
--                   | malformed)
--   failed_message  the sentence the page shows
--
-- fetched_at stays the time of the last attempt (the "Check now" cooldown).
--
-- Expand only: four nullable columns an older admin never names. An older
-- admin's failed check still clears the list and leaves the failure
-- columns alone, and its successful check leaves an earlier failure in
-- them; a failure counts only while failed_at >= fetched_at, so neither
-- shows as a failure of the newer admin.

ALTER TABLE release_check_cache
  ADD COLUMN IF NOT EXISTS listed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS failed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS failed_problem text NULL
    CHECK (failed_problem IN ('unreachable', 'rate_limited', 'http_error', 'malformed')),
  ADD COLUMN IF NOT EXISTS failed_message text NULL
    CHECK (char_length(failed_message) BETWEEN 1 AND 500);

ALTER TABLE release_check_cache
  DROP CONSTRAINT IF EXISTS release_check_cache_failure_whole;
ALTER TABLE release_check_cache
  ADD CONSTRAINT release_check_cache_failure_whole
    CHECK ((failed_at IS NULL) = (failed_problem IS NULL)
       AND (failed_at IS NULL) = (failed_message IS NULL));

-- A stored release was read by the check that stored it.
UPDATE release_check_cache
   SET listed_at = fetched_at
 WHERE id = 1 AND latest_version IS NOT NULL AND listed_at IS NULL;

COMMENT ON COLUMN release_check_cache.listed_at IS
  '#2021: when latest_version and recent_releases were read from the release list (the last check that got an answer). NULL = none yet.';
COMMENT ON COLUMN release_check_cache.failed_at IS
  '#2021: when the last release check failed. It counts while failed_at >= fetched_at: this release clears it with the next answer, an older release''s answer stamps fetched_at alone.';
COMMENT ON COLUMN release_check_cache.failed_problem IS
  '#2021: why that check failed (RELEASE_CHECK_PROBLEMS).';
COMMENT ON COLUMN release_check_cache.failed_message IS
  '#2021: the sentence Settings → Updates shows for that failure.';
