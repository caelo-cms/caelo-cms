-- SPDX-License-Identifier: MPL-2.0
--
-- 1110 — the content texts the font usage scan reads, kept as they change
-- (issue #1882, step F of epic #1872).
--
-- A pinned variable font is served with the weights the site uses, so the
-- build scans every text a page can be built from for font usage
-- (`loadSiteFontUsage`, static-generator font-usage-sources.ts). Only texts
-- that mention `font` or `--` can say anything (`fontUsageRelevant`), but
-- the build runs in a fresh process, so it read every content instance of
-- every branch on every Stage to keep the few with an inline font style:
-- the whole copy of the site, the one source that grows with its pages.
-- The other sources (modules, templates, layouts, plugin source and the
-- legacy pre-v0.12 placement content) follow the site's design and stay
-- read directly.
--
-- `content_font_texts` is synchronous derived state (rule 3 of
-- docs/dev/state-and-changes.md): one row per content instance, on any
-- branch, whose values can name a font, with the label and text the scan
-- reads, maintained by statement-level triggers in the writer's own
-- transaction, so a reader at any snapshot sees exactly the relevant texts
-- of the instances that snapshot sees. A hard delete (and a truncate)
-- removes the rows through the foreign key. One definition
-- (`caelo_content_font_text`) serves the triggers, the backfill below, the
-- rebuild (`caelo_content_font_texts_rebuild`, the system op
-- themes.rebuild_content_font_texts) and the consistency check
-- (`caelo_content_font_texts_expected`, scripts/test-preload.ts after every
-- integration file).
--
-- Two triggers, not one per event and table: every trigger a connection
-- fires stays compiled in it, and the connection budget counts that memory
-- (#1772, backend-memory.integration.test.ts).
--
-- Relevant is what `fontUsageRelevant` keeps: the text matches /font|--/i.
-- The reader applies that test again, so the two cannot disagree.
--
-- Expand-only: a new table, functions and triggers. The previous image
-- never reads the table; its writes fire the triggers.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE content_font_texts (
  content_instance_id uuid PRIMARY KEY REFERENCES content_instances(id) ON DELETE CASCADE,
  label               text NOT NULL,
  text                text NOT NULL
);

ALTER TABLE content_font_texts ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_font_texts FORCE ROW LEVEL SECURITY;
-- Same scope as content_instances itself: every actor that may write an
-- instance must be able to maintain its text, and every reader of
-- instances (preview and build, under any actor) may read it.
CREATE POLICY content_font_texts_authenticated_scope ON content_font_texts
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

/**
 * The label and text the scan reads of one instance, when it can name a
 * font; no row otherwise (or for a deleted instance).
 */
CREATE FUNCTION caelo_content_font_text(r content_instances)
RETURNS TABLE (label text, text text)
LANGUAGE sql STABLE
AS $fn$
  SELECT 'content:' || COALESCE(r.slug, r.id::text), r."values"::text
  WHERE r.deleted_at IS NULL AND r."values"::text ~* 'font|--'
$fn$;

/** The rows `content_font_texts` must hold now: the consistency check and the rebuild. */
CREATE FUNCTION caelo_content_font_texts_expected()
RETURNS TABLE (content_instance_id uuid, label text, text text)
LANGUAGE sql STABLE
AS $fn$
  SELECT r.id, t.label, t.text
    FROM content_instances r CROSS JOIN LATERAL caelo_content_font_text(r) t
$fn$;

/** Trigger: add the texts of the inserted instances. */
CREATE FUNCTION caelo_content_font_texts_on_insert() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  INSERT INTO content_font_texts (content_instance_id, label, text)
  SELECT n.id, t.label, t.text FROM new_rows n CROSS JOIN LATERAL caelo_content_font_text(n) t;
  RETURN NULL;
END
$fn$;

/**
 * Trigger: re-derive the texts of the updated instances whose label or
 * text can have changed (values, slug, soft delete). Two statements, not
 * one: an insert in the same statement as the delete would still see the
 * rows it replaces.
 */
CREATE FUNCTION caelo_content_font_texts_on_update() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  DELETE FROM content_font_texts f
   USING new_rows n JOIN old_rows o ON o.id = n.id
   WHERE f.content_instance_id = n.id
     AND (n."values", n.slug, n.deleted_at) IS DISTINCT FROM (o."values", o.slug, o.deleted_at);
  INSERT INTO content_font_texts (content_instance_id, label, text)
  SELECT n.id, t.label, t.text
    FROM new_rows n
    JOIN old_rows o ON o.id = n.id
   CROSS JOIN LATERAL caelo_content_font_text(n) t
   WHERE (n."values", n.slug, n.deleted_at) IS DISTINCT FROM (o."values", o.slug, o.deleted_at);
  RETURN NULL;
END
$fn$;

CREATE TRIGGER caelo_content_font_texts_insert
  AFTER INSERT ON content_instances
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_content_font_texts_on_insert();

CREATE TRIGGER caelo_content_font_texts_update
  AFTER UPDATE ON content_instances
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_content_font_texts_on_update();

/**
 * Rebuild the whole table from content_instances (the system op
 * themes.rebuild_content_font_texts). Returns how many rows it holds after.
 */
CREATE FUNCTION caelo_content_font_texts_rebuild() RETURNS bigint
LANGUAGE plpgsql
AS $fn$
DECLARE
  n bigint;
BEGIN
  DELETE FROM content_font_texts;
  INSERT INTO content_font_texts (content_instance_id, label, text)
  SELECT * FROM caelo_content_font_texts_expected();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;

-- Backfill.
SELECT caelo_content_font_texts_rebuild();

COMMIT;
