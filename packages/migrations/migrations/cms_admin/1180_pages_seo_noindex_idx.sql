-- SPDX-License-Identifier: MPL-2.0
--
-- 1180 — the pages whose SEO says noindex, read by index (Fast Stage D,
-- #1880; docs/dev/build-record.md).
--
-- A page's face (what other pages' renders read of it) carries whether it
-- is noindex: a language version's hreflang names its other versions only
-- while they are indexable, so a version turning noindex reaches the pages
-- of its language group. Every Stage takes every page's face; it reads the
-- few noindex pages, not every SEO row: a partial index over exactly those
-- rows (the query index gate, #1293).

CREATE INDEX IF NOT EXISTS pages_seo_noindex_idx
  ON pages_seo (page_id)
  WHERE noindex;
