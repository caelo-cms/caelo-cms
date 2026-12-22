-- SPDX-License-Identifier: MPL-2.0
--
-- 1199 — the pace of a draft-feed pass, over its recent progress (#1998).
--
-- The Stage audit's wait, get_plugin and Settings → Plugins say when a
-- plugin's pass over the draft is expected to end. Estimated from the
-- whole pass (`pass_started_at`), a pass that an upgrade sped up (from a
-- chunk per wake-up to the tick's time) kept the old pace for hours. The
-- pace is now read from a window of its recent progress: `pace_at` /
-- `pace_done` start the window, `pace_next_*` is the mark that becomes its
-- start once it is half an hour old (content_feed.draft_step), so the
-- window spans 30 to 60 minutes: at least two ticks at every interval, so
-- the time between them counts.
--
-- No backfill: a pass under way when this migrates sets its marks at its
-- next chunk; marks older than the pass's start are not read.
--
-- Expand-only (#696): four nullable columns. The releases before this one
-- (v0.12.28 to v0.12.32) never name them; their chunks leave the marks as
-- they are, and a pass they begin starts after the marks, which are then
-- not read until this release sets them again.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE plugin_draft_feed_states
  ADD COLUMN IF NOT EXISTS pace_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS pace_done integer NULL,
  ADD COLUMN IF NOT EXISTS pace_next_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS pace_next_done integer NULL;

COMMIT;
