-- SPDX-License-Identifier: MPL-2.0
--
-- 1131 — the pages with a canonical override, read by index (epic #1872,
-- #1878; docs/dev/build-record.md).
--
-- Every Stage takes each page's face, and a page's face includes the
-- canonical URL its links render when the page overrides it. The build reads
-- the few overrides, not every SEO row: a partial index over exactly the
-- rows with one (the query index gate, #1293).

CREATE INDEX IF NOT EXISTS pages_seo_canonical_override_idx
  ON pages_seo (page_id)
  WHERE canonical_url IS NOT NULL AND canonical_url <> '';
