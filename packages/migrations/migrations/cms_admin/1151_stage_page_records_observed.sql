-- SPDX-License-Identifier: MPL-2.0
--
-- 1151 — what the content feed was offered of a page, beside its entries
-- (epic #1872 step G, #1883; docs/dev/build-record.md).
--
-- A Stage asks the feed which kept pages it needs again before it builds a
-- page, and folds the kept pages' entries into the site files after: two
-- reads of every kept page's entries, the larger value of its row. The
-- offer moves to a column of its own, so the first read takes only it and
-- the entries are read once. NULL: no subscriber was offered the page (or a
-- row from before this column, whose entries still carry it).

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE stage_page_records ADD COLUMN IF NOT EXISTS observed jsonb NULL
  CHECK (observed IS NULL OR jsonb_typeof(observed) = 'object');

COMMIT;
