-- SPDX-License-Identifier: MPL-2.0
-- caelo:contract drops published_comments and published_comment_generations; the previous release's admin publishes approved comments into them and its gateway reads them (comment-thread)
--
-- 1073 — epic #1893 part B (#1895): no core path for one plugin.
--
-- Core published every approved comment into each public database for the
-- gateway's `comment-thread` block. The comments plugin keeps its comments
-- in its own table now and shows the approved ones as page data in the
-- built pages; nothing publishes or reads comments here any more. The
-- projection's `comments` unit goes with them: its section and generation
-- rows are deleted and neither CHECK names it again.
-- Runs on cms_public and, retargeted, on cms_public_staging.

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

DROP TABLE IF EXISTS published_comments;
DROP TABLE IF EXISTS published_comment_generations;

DELETE FROM published_projection_sections WHERE section = 'comments';
ALTER TABLE published_projection_sections
  DROP CONSTRAINT IF EXISTS published_projection_sections_section_check;
ALTER TABLE published_projection_sections
  ADD CONSTRAINT published_projection_sections_section_check
  CHECK (section ~ '^(settings|staging|staging_site|rate_limits|plugins|redirects|plugin:[0-9a-f-]{36})$');

DELETE FROM published_projection_generations WHERE unit = 'comments';
ALTER TABLE published_projection_generations
  DROP CONSTRAINT IF EXISTS published_projection_generations_unit_check;
ALTER TABLE published_projection_generations
  ADD CONSTRAINT published_projection_generations_unit_check
  CHECK (unit IN ('settings', 'staging', 'staging_site', 'rate_limits', 'redirects', 'plugins'));

COMMIT;
