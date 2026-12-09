-- SPDX-License-Identifier: MPL-2.0
--
-- 1182 — epic #1893 part C (#1896, #1735): the daily mail cap of each
-- plugin.
--
-- Every plugin that declares mails says how many it may send from the
-- admin in any 24 hours (`capabilityConstraints.email.maxDailySends`): a
-- runtime-installed plugin's `email` receipt keeps it, a shipped plugin's
-- approved manifest carries it. The admin's ledger counts the plugin's
-- declared mails of the last 24 hours against it before each send
-- (admin-core ops/mail/deliveries.ts), so it counts by plugin and time.
--
-- Expand-only.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE INDEX IF NOT EXISTS public_mail_deliveries_plugin_created_idx
  ON public_mail_deliveries (plugin_id, created_at);

COMMIT;
