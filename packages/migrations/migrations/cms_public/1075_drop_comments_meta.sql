-- SPDX-License-Identifier: MPL-2.0
-- caelo:contract drops plugin_comments.comment_meta; the previous release's comments plugin (1.x) reads and writes it
--
-- 1075 — epic #1893 part B (#1895): an orphan of the comments plugin.
--
-- Comments 1.x kept per-page counts in a public table of its own. Comments
-- 2.0 (manifest format 2) declares no such table, so its loader never
-- touches it and it would stay forever. A fresh install has neither the
-- schema nor the table (IF EXISTS). Runs on cms_public and, retargeted,
-- on cms_public_staging.

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

DROP TABLE IF EXISTS plugin_comments.comment_meta;

COMMIT;
