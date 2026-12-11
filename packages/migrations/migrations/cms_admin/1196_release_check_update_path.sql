-- SPDX-License-Identifier: MPL-2.0
--
-- 1196 — Settings → Updates shows the way to the newest release (#1993).
--
-- A release may apply directly only over a newer release than the install
-- runs (its signed `directFromVersion`). The update job then installs the
-- newest earlier release that applies first (a stepping stone) and the
-- newest release after it, in one run. The release check reads the same
-- rule from the release manifests and keeps the answer here, so the page
-- says before the click which releases the update installs, or why there
-- is no way.
--
-- {"via": ["0.12.28"]} — install 0.12.28 first, then the newest release
-- {"via": []}          — the newest release applies directly
-- {"blocked": "…"}     — no way; the reason names the step the Owner can take
-- NULL                 — not known (an older check, a failed one, a manifest
--                        that could not be read)
--
-- Expand only: an older admin never reads the column.

ALTER TABLE release_check_cache
  ADD COLUMN IF NOT EXISTS latest_update_path jsonb NULL
    CHECK (latest_update_path IS NULL OR jsonb_typeof(latest_update_path) = 'object');

COMMENT ON COLUMN release_check_cache.latest_update_path IS
  '#1993: the way to latest_version from the release in infra_change_from: {via: [stepping stones]} or {blocked: reason}. NULL = not known. Display only; the update job decides from the signed manifests.';
