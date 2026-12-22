-- SPDX-License-Identifier: MPL-2.0
--
-- 1080 — which formula made a page's fingerprints (#1900,
-- docs/dev/search-engine-feed.md).
--
-- A page's live date moves when its fingerprint moves. Version 2 of the
-- formula fingerprints the `<title>` search results show instead of the page
-- title, and leaves navigation and dates out of the body: on searchVIU one
-- Publish live dated 248 of 329 pages because a breadcrumb label and the
-- page titles changed while the `<title>` stayed the same.
--
-- A new formula must never date a page on its own. So every row says which
-- formula made it, and a build compares a page with the formula of its
-- live row: the same content under the old formula is recorded once more
-- with the new one, keeping its date, as `rehashed` (never announced).
--
-- Expand only: existing rows and the rows of a release before this one are
-- version 1, which is what the default gives them.

ALTER TABLE live_page_versions
  ADD COLUMN IF NOT EXISTS fingerprint_version smallint NOT NULL DEFAULT 1
    CHECK (fingerprint_version >= 1);

ALTER TABLE staged_page_changes
  ADD COLUMN IF NOT EXISTS fingerprint_version smallint NOT NULL DEFAULT 1
    CHECK (fingerprint_version >= 1);

ALTER TABLE live_page_versions DROP CONSTRAINT IF EXISTS live_page_versions_kind_check;
ALTER TABLE live_page_versions ADD CONSTRAINT live_page_versions_kind_check
  CHECK (kind IN ('baseline', 'added', 'changed', 'moved', 'removed', 'restored', 'redated', 'rehashed'));

ALTER TABLE staged_page_changes DROP CONSTRAINT IF EXISTS staged_page_changes_kind_check;
ALTER TABLE staged_page_changes ADD CONSTRAINT staged_page_changes_kind_check
  CHECK (kind IN ('baseline', 'added', 'changed', 'moved', 'removed', 'rehashed'));
