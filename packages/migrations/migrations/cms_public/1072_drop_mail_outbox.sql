-- SPDX-License-Identifier: MPL-2.0
-- caelo:contract drops mail_outbox; the previous release's gateway queues visitor mail into it and its admin drains it (#1337)
--
-- 1072 — epic #1893 part C (#1896): the public mail outbox goes.
--
-- Visitor-triggered mail is sent by the gateway itself now, inside the
-- visitor's request, with its own per-environment key (docs/dev/mail.md);
-- no plugin can queue a mail and no admin task drains one. A row still
-- waiting here was a format-1 template mail (a sign-up or opt-in link of
-- the release before): it goes with the table, and the visitor asks again.
-- Runs on cms_public and, retargeted, on cms_public_staging.

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

DROP TABLE IF EXISTS mail_outbox;

COMMIT;
