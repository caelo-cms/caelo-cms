-- SPDX-License-Identifier: MPL-2.0
--
-- 1179 — epic #1893 part C (#1896): the site's mail frame.
--
-- Every mail a plugin declares is rendered inside the active theme's frame:
-- logo, colours and footer around the mail's body, at its one
-- `{{content}}` (plugin-host mail/render.ts, docs/dev/mail.md). The frame is
-- site content like the rest of the theme, so it lives on the theme row:
-- theme snapshots give it undo, a chat's write is draft state, and a Stage
-- freezes it into the release (`published_mail_frame`), which reaches the
-- staging gateway with the Stage and the live gateway with Publish live.
--
-- NULL: the theme has no frame, and mails use the neutral one. The HTML
-- rules (shared mail-html.ts) are checked by the op that writes it; the
-- column only bounds the size (100 KB, MAIL_HTML_MAX_BYTES).
--
-- Expand-only.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE themes ADD COLUMN IF NOT EXISTS mail_frame text NULL;
ALTER TABLE themes DROP CONSTRAINT IF EXISTS themes_mail_frame_size;
ALTER TABLE themes ADD CONSTRAINT themes_mail_frame_size
  CHECK (mail_frame IS NULL OR octet_length(mail_frame) <= 102400);

COMMIT;
