-- SPDX-License-Identifier: MPL-2.0
--
-- 1083 — the design-quality skill teaches that text fits its box.
--
-- The real-AI suite's homepage (2026-12-02) shipped feature cards whose
-- one-line command pills had `white-space: nowrap; overflow-x: auto` in
-- 302px boxes, cutting "pricing-refresh" by 19px. The AI's own review
-- missed it: a viewport screenshot that did not show the section, and on
-- mobile it judged scrolling code "acceptable". The Stage now blocks it
-- (core `layout` check, `layout/clipped-text`) and `screenshot_page` names
-- each clipped element; this teaches the rule before the AI writes the
-- CSS, and how to confirm a fix.
--
-- replace() of the seeded RESPONSIVE passage (0106), guarded on that
-- passage and on the new one: idempotent, and an Owner-edited body without
-- the passage stays as the Owner wrote it. Plugin-owned skills are not
-- touched.

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

UPDATE skills
SET body = replace(
  body,
  $old$RESPONSIVE — author module CSS mobile-first; grids collapse to one column; tap targets ≥ 44px; test copy length at 375px width mentally before shipping.$old$,
  $new$RESPONSIVE — author module CSS mobile-first; grids collapse to one column; tap targets ≥ 44px; test copy length at 375px width mentally before shipping.

TEXT FITS ITS BOX — short snippets, badges, pills, buttons and one-line code samples wrap (`white-space: normal; overflow-wrap: anywhere`) or get room at every width; never `white-space: nowrap` with `overflow: hidden | auto` on them, and no fixed `height` the wrapped text outgrows (`min-height` instead). Only a multi-line `<pre>` listing may scroll sideways. A Stage blocks text cut off in its box (layout/clipped-text), and `screenshot_page` names each clipped element. After a CSS fix, re-screenshot the changed section by `selector` at BOTH desktop and mobile, not the viewport.$new$
)
WHERE slug = 'design-quality'
  AND plugin_id IS NULL
  AND body LIKE $like$%RESPONSIVE — author module CSS mobile-first; grids collapse to one column; tap targets ≥ 44px; test copy length at 375px width mentally before shipping.%$like$
  AND body NOT LIKE $like$%TEXT FITS ITS BOX%$like$;

COMMIT;
