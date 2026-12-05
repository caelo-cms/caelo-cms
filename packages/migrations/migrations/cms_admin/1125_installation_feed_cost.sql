-- SPDX-License-Identifier: MPL-2.0
--
-- 1125 — the measurement before activation of a runtime-installed plugin,
-- stored with its submission (#1845, review of #1843; decision 5).
--
--   plugin_installation_versions.feed_cost  what the submitted artifact's
--                                 content-feed handlers cost per page on
--                                 the generated sites of 50 and 5,000
--                                 pages, measured in the sandbox when the
--                                 package was submitted (or submitted
--                                 again), before any approval: its handlers,
--                                 why it may not run (a cost per page that
--                                 grows, a broken feed rule) or why the
--                                 measurement could not finish (try again),
--                                 and when it was measured. Bound to the
--                                 artifact: the row IS one artifact digest,
--                                 and the artifact columns stay immutable.
--                                 NULL: not measured (an artifact without a
--                                 content feed has nothing to measure).
--                                 Approval refuses an artifact with a
--                                 content feed until a finished measurement
--                                 says it may run; activation measures
--                                 nothing again.
--
-- Expand-only: one nullable column, no backfill (the column is new with
-- the content feed, which is unreleased).

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE plugin_installation_versions ADD COLUMN IF NOT EXISTS feed_cost jsonb;

COMMENT ON COLUMN plugin_installation_versions.feed_cost IS
  '#1845 — the submitted artifact''s measurement before activation (plugin-host cost-measure); NULL: not measured';

COMMIT;
