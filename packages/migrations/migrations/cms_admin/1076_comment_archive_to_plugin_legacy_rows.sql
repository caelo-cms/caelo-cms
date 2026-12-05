-- SPDX-License-Identifier: MPL-2.0
-- caelo:contract drops comment_archive, its data-import pointer trigger and the projection's comments section; the previous release's admin archives approved comments into it and publishes them from it
--
-- 1076 — epic #1893 part B (#1895): no core path for one plugin.
--
-- Core kept every moderated comment in `comment_archive` and published the
-- approved ones for the gateway. Comments 2.0 (manifest format 2) keeps
-- its comments in its own table, `plugin_comments.comments`, which the
-- loader creates. So every archived comment is handed over once through
-- `plugin_legacy_rows` (1043): when comments 2.0 loads, its legacy step
-- validates each row against the table's declaration like collected data,
-- inserts it into the table by its id, keeps its data import, and deletes
-- it here (plugin-host `tables/legacy.ts`).
--
-- The row values are the declared columns plus the row's time:
--   page_id, author_name, content, status (approved, rejected or spam),
--   submitted_at, parent_id (imported replies only), created_at (the time
--   the visitor wrote it, as a collected row's), caelo_import_id (the
--   data import that brought it, from data_import_id), and for a team
--   post (#1329: an admin user's own comment, `posted_by` set) team_post
--   = true and posted_by, the actor who posted it, so the page shows it
--   with the team badge as before.
-- The archive row's id stays the comment's id.
--
-- Before the table goes: the trigger on `projection_release_pointers`
-- that queued imported comments for the projection (0950) and the
-- projection's `comments` outbox rows go too; the outbox CHECK no longer
-- names the section. Re-running inserts nothing twice (ON CONFLICT).

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

INSERT INTO plugin_legacy_rows (id, plugin_slug, table_name, row_values)
SELECT ca.id, 'comments', 'comments',
       jsonb_strip_nulls(jsonb_build_object(
         'page_id', ca.page_id::text,
         'author_name', ca.author_name,
         'content', ca.content,
         'status', ca.status,
         'submitted_at', to_char(ca.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'parent_id', ca.parent_id::text,
         'created_at', to_char(ca.submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
         'caelo_import_id', ca.data_import_id::text,
         'team_post', CASE WHEN ca.posted_by IS NOT NULL THEN true END,
         'posted_by', ca.posted_by::text))
FROM comment_archive ca
ON CONFLICT (id) DO NOTHING;

DROP TRIGGER IF EXISTS caelo_data_import_pointer_moved ON projection_release_pointers;
DROP FUNCTION IF EXISTS caelo_data_import_pointer_moved();

DROP TABLE comment_archive;

DELETE FROM public_projection_outbox WHERE section = 'comments';
ALTER TABLE public_projection_outbox DROP CONSTRAINT IF EXISTS public_projection_outbox_section_check;
ALTER TABLE public_projection_outbox ADD CONSTRAINT public_projection_outbox_section_check
  CHECK (section ~ '^(settings|staging|rate_limits|plugins|redirects|plugin:[0-9a-f-]{36})$');

COMMIT;
