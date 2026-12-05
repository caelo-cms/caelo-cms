-- SPDX-License-Identifier: MPL-2.0
-- caelo:contract drops mail_delivery_caps.staging_per_hour and plugin_site_search.public_settings; the previous release's admin caps the staging outbox drain by the column and site-search 1.x projects its counting switch from the table
--
-- 1078 — epic #1893 parts B and C: state of removed paths.
--
--   - `mail_delivery_caps.staging_per_hour` capped the admin's drain of
--     the staging site's mail outbox (#1337). The outbox is gone (cms_public
--     1072): the staging gateway sends its own mail within the gateway's
--     caps, and the admin sends no staging mail. The live and per-recipient
--     caps stay.
--   - The scheduler's `core:mail-outbox` task is no task any more: its row
--     in the due-table goes, so no tick ever claims it.
--   - site-search 1.x kept its counting switch in an admin table
--     `public_settings` and projected it to the gateway. site-search 2.0
--     reads the switch from its release-scoped config and declares no such
--     table, so its loader never touches it. A fresh install has neither
--     the schema nor the table (IF EXISTS).

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE mail_delivery_caps DROP COLUMN IF EXISTS staging_per_hour;

DELETE FROM scheduled_tasks WHERE task_key = 'core:mail-outbox';

DROP TABLE IF EXISTS plugin_site_search.public_settings;

COMMIT;
