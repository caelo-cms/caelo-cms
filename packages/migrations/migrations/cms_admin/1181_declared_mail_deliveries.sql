-- SPDX-License-Identifier: MPL-2.0
--
-- 1181 — epic #1893 part C (#1896): the admin's ledger counts declared mails.
--
-- `public_mail_deliveries` (0610) counted the outbox's mails for the
-- delivery caps. The admin now also sends a plugin's declared mails itself
-- (team mails of collected rows, mails of admin operations, campaigns,
-- test mails; docs/dev/mail.md), and counts them in the same ledger so one
-- per-recipient cap holds for every road. `kind` says who the mail went
-- to; NULL for the outbox's rows. `template` holds the declared mail's
-- name.
--
-- A team message goes to several addresses and is one row without a
-- recipient hash (the team is not a visitor: no per-recipient cap). A mail
-- that could not be sent because no transport is set up is recorded as
-- `not-set-up`, so Settings → Email can say mails are being missed; `error`
-- keeps the reason of a failed or skipped one (no address in it).
--
-- Expand-only.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE public_mail_deliveries ADD COLUMN IF NOT EXISTS kind text NULL;
ALTER TABLE public_mail_deliveries DROP CONSTRAINT IF EXISTS public_mail_deliveries_kind_check;
ALTER TABLE public_mail_deliveries ADD CONSTRAINT public_mail_deliveries_kind_check
  CHECK (kind IN ('team', 'field', 'request', 'recipient', 'test'));

ALTER TABLE public_mail_deliveries ALTER COLUMN recipient_hash DROP NOT NULL;
ALTER TABLE public_mail_deliveries DROP CONSTRAINT IF EXISTS public_mail_deliveries_hash_or_team;
ALTER TABLE public_mail_deliveries ADD CONSTRAINT public_mail_deliveries_hash_or_team
  CHECK (recipient_hash IS NOT NULL OR kind = 'team');

ALTER TABLE public_mail_deliveries ADD COLUMN IF NOT EXISTS error text NULL;
ALTER TABLE public_mail_deliveries DROP CONSTRAINT IF EXISTS public_mail_deliveries_error_check;
ALTER TABLE public_mail_deliveries ADD CONSTRAINT public_mail_deliveries_error_check
  CHECK (char_length(error) <= 500);

ALTER TABLE public_mail_deliveries DROP CONSTRAINT IF EXISTS public_mail_deliveries_outcome_check;
ALTER TABLE public_mail_deliveries ADD CONSTRAINT public_mail_deliveries_outcome_check
  CHECK (outcome IN ('reserved', 'sent', 'failed', 'not-set-up'));

COMMIT;
