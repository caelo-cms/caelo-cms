-- SPDX-License-Identifier: MPL-2.0
-- caelo:contract drops static_bakes and plugin_data_build_state.visitor_event_watermark and narrows plugin_data_stale_pages.last_source; the previous release's generator caches plugin bakes in static_bakes and its plugin-data build reads the gateway's op-event hints by the watermark
--
-- 1077 — epic #1893 part B (#1895): baked plugin output is gone.
--
-- A plugin's output in a page is declared page data now: the build reads
-- it with the pages and stores each region's template with the run
-- (1050); the plugin-data build re-renders exactly the regions whose rows
-- changed, from the admin's own change journal. So:
--   - the bake cache `static_bakes` has no writer and no reader;
--   - the watermark of the gateway's op-event hints is gone with the
--     hints (the events table goes in cms_public 1074);
--   - a stale-page mark comes only from page data: the marks of the old
--     bakes (`operation`, `visitor`) are deleted, they name nothing that
--     still renders, and the CHECK allows `page-data` only.

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

DROP TABLE IF EXISTS static_bakes;

ALTER TABLE plugin_data_build_state DROP COLUMN IF EXISTS visitor_event_watermark;

DELETE FROM plugin_data_stale_pages WHERE last_source <> 'page-data';
ALTER TABLE plugin_data_stale_pages DROP CONSTRAINT IF EXISTS plugin_data_stale_pages_last_source_check;
ALTER TABLE plugin_data_stale_pages ADD CONSTRAINT plugin_data_stale_pages_last_source_check
  CHECK (last_source = 'page-data');

COMMIT;
