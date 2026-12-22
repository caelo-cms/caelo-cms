-- SPDX-License-Identifier: MPL-2.0
-- caelo:contract drops gateway_plugin_op_events; the previous release's gateway records every visitor call of a plugin operation in it and its admin reads the page hints (page_id)
--
-- 1074 — epic #1893 part B (#1895): no more op events.
--
-- The gateway recorded each visitor call of a plugin operation, and the
-- admin read the `page_id` of each event as a hint which page's baked
-- plugin output went stale. Baked output is gone: a page's plugin data is
-- declared page data, and the admin learns which pages changed from its
-- own change journal. Nothing writes or reads the events any more, so the
-- table goes, not only its `page_id` column (the gateway's sweep of it
-- went with it). Runs on cms_public and, retargeted, on
-- cms_public_staging.

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

DROP TABLE IF EXISTS gateway_plugin_op_events;

COMMIT;
