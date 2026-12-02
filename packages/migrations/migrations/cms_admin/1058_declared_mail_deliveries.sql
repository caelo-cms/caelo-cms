-- SPDX-License-Identifier: MPL-2.0
--
-- 1058 — epic #1893 part C (#1896): the admin's ledger counts declared mails.
--
-- `public_mail_deliveries` (0610) counted the outbox's mails for the
-- delivery caps. The admin now also sends a plugin's declared mails itself
-- (team mails of collected rows, mails of admin operations, campaigns,
-- test mails; docs/dev/mail.md), and counts them in the same ledger so one
-- per-recipient cap holds for every road. `kind` says who the mail went
-- to; NULL for the outbox's rows. `template` holds the declared mail's
-- name.
--
-- Expand-only.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE public_mail_deliveries ADD COLUMN IF NOT EXISTS kind text NULL;
ALTER TABLE public_mail_deliveries DROP CONSTRAINT IF EXISTS public_mail_deliveries_kind_check;
ALTER TABLE public_mail_deliveries ADD CONSTRAINT public_mail_deliveries_kind_check
  CHECK (kind IN ('team', 'field', 'request', 'recipient', 'test'));

COMMIT;
