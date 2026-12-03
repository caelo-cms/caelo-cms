-- SPDX-License-Identifier: MPL-2.0
--
-- 1110 — the texts the font usage scan reads, kept as they change (issue
-- #1882, step F of epic #1872).
--
-- A pinned variable font is served with the weights the site uses, so the
-- build scans every text a page can be built from for font usage
-- (`loadSiteFontUsage`, static-generator font-usage-sources.ts): every
-- module, template and layout, every content instance's values, every
-- placement content row and every installed plugin's source, on every
-- branch. Only texts that mention `font` or `--` can say anything
-- (`fontUsageRelevant`), but the build ran in a fresh process each time, so
-- it read all of them on every Stage — every content instance of the site,
-- to keep the few with an inline font style.
--
-- `font_usage_sources` is synchronous derived state (rule 3 of
-- docs/dev/state-and-changes.md): one row per source row whose text is
-- relevant, with the label and text the scan reads, maintained by
-- statement-level triggers in the writer's own transaction. A reader at any
-- snapshot sees exactly the relevant texts of the source rows it sees, so
-- the build reads these rows instead of the six tables. One definition per
-- source table (`caelo_font_usage_text_*`) serves the triggers, the
-- backfill below, the rebuild (`caelo_font_usage_sources_rebuild`, the
-- system op themes.rebuild_font_usage_sources) and the consistency check
-- (`caelo_font_usage_sources_expected`, scripts/test-preload.ts after every
-- integration file).
--
-- Relevant is what `fontUsageRelevant` keeps: the text matches /font|--/i.
-- The reader applies that test again, so the two cannot disagree.
--
-- Expand-only: a new table, functions and triggers. The previous image
-- never reads the table; its writes fire the triggers.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE font_usage_sources (
  source_table text NOT NULL CHECK (source_table IN (
    'modules', 'templates', 'layouts', 'content_instances', 'page_module_content', 'plugins')),
  row_id       uuid NOT NULL,
  label        text NOT NULL,
  text         text NOT NULL,
  PRIMARY KEY (source_table, row_id)
);

ALTER TABLE font_usage_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE font_usage_sources FORCE ROW LEVEL SECURITY;
-- Same scope as the source tables: every actor that may write one of them
-- must be able to maintain the texts, and every reader of them (preview and
-- build, under any actor) may read the texts.
CREATE POLICY font_usage_sources_authenticated_scope ON font_usage_sources
  USING (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL)
  WITH CHECK (NULLIF(current_setting('caelo.actor_kind', true), '') IS NOT NULL);

/** Whether the scan can draw anything from a text (`fontUsageRelevant`). */
CREATE FUNCTION caelo_font_usage_relevant(t text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $fn$ SELECT t IS NOT NULL AND t ~* 'font|--' $fn$;

-- The label and text the scan reads per source row; no row for a row the
-- scan leaves out (deleted, or a plugin without source).
CREATE FUNCTION caelo_font_usage_text_modules(r modules)
RETURNS TABLE (label text, text text) LANGUAGE sql STABLE
AS $fn$
  SELECT 'module:' || r.slug, r.html || E'\n' || r.css || E'\n' || r.js || E'\n' || r.fields::text
  WHERE r.deleted_at IS NULL
$fn$;
CREATE FUNCTION caelo_font_usage_text_templates(r templates)
RETURNS TABLE (label text, text text) LANGUAGE sql STABLE
AS $fn$ SELECT 'template:' || r.slug, r.html || E'\n' || r.css WHERE r.deleted_at IS NULL $fn$;
CREATE FUNCTION caelo_font_usage_text_layouts(r layouts)
RETURNS TABLE (label text, text text) LANGUAGE sql STABLE
AS $fn$ SELECT 'layout:' || r.slug, r.html || E'\n' || r.css WHERE r.deleted_at IS NULL $fn$;
CREATE FUNCTION caelo_font_usage_text_content_instances(r content_instances)
RETURNS TABLE (label text, text text) LANGUAGE sql STABLE
AS $fn$
  SELECT 'content:' || COALESCE(r.slug, r.id::text), r."values"::text WHERE r.deleted_at IS NULL
$fn$;
CREATE FUNCTION caelo_font_usage_text_page_module_content(r page_module_content)
RETURNS TABLE (label text, text text) LANGUAGE sql STABLE
AS $fn$ SELECT 'placement:' || r.id::text, r.content_values::text $fn$;
CREATE FUNCTION caelo_font_usage_text_plugins(r plugins)
RETURNS TABLE (label text, text text) LANGUAGE sql STABLE
AS $fn$ SELECT 'plugin:' || r.slug, r.source_code WHERE r.source_code IS NOT NULL $fn$;

/** The rows `font_usage_sources` must hold now: the consistency check and the rebuild. */
CREATE FUNCTION caelo_font_usage_sources_expected()
RETURNS TABLE (source_table text, row_id uuid, label text, text text)
LANGUAGE sql STABLE
AS $fn$
  SELECT s.* FROM (
    SELECT 'modules'::text, r.id, t.label, t.text
      FROM modules r CROSS JOIN LATERAL caelo_font_usage_text_modules(r) t
    UNION ALL
    SELECT 'templates', r.id, t.label, t.text
      FROM templates r CROSS JOIN LATERAL caelo_font_usage_text_templates(r) t
    UNION ALL
    SELECT 'layouts', r.id, t.label, t.text
      FROM layouts r CROSS JOIN LATERAL caelo_font_usage_text_layouts(r) t
    UNION ALL
    SELECT 'content_instances', r.id, t.label, t.text
      FROM content_instances r CROSS JOIN LATERAL caelo_font_usage_text_content_instances(r) t
    UNION ALL
    SELECT 'page_module_content', r.id, t.label, t.text
      FROM page_module_content r CROSS JOIN LATERAL caelo_font_usage_text_page_module_content(r) t
    UNION ALL
    SELECT 'plugins', r.id, t.label, t.text
      FROM plugins r CROSS JOIN LATERAL caelo_font_usage_text_plugins(r) t
  ) s (source_table, row_id, label, text)
  WHERE caelo_font_usage_relevant(s.text)
$fn$;

/**
 * Trigger: keep the texts of the written rows. An update or delete drops the
 * rows' texts, an insert or update adds the relevant ones back; two
 * statements, not one: an insert in the same statement as the delete would
 * still see the rows it replaces.
 */
CREATE FUNCTION caelo_font_usage_sources_sync() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    DELETE FROM font_usage_sources f
     USING old_rows o
     WHERE f.source_table = TG_TABLE_NAME AND f.row_id = o.id;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF TG_TABLE_NAME = 'modules' THEN
      INSERT INTO font_usage_sources (source_table, row_id, label, text)
      SELECT 'modules', n.id, t.label, t.text
        FROM new_rows n CROSS JOIN LATERAL caelo_font_usage_text_modules(n) t
       WHERE caelo_font_usage_relevant(t.text);
    ELSIF TG_TABLE_NAME = 'templates' THEN
      INSERT INTO font_usage_sources (source_table, row_id, label, text)
      SELECT 'templates', n.id, t.label, t.text
        FROM new_rows n CROSS JOIN LATERAL caelo_font_usage_text_templates(n) t
       WHERE caelo_font_usage_relevant(t.text);
    ELSIF TG_TABLE_NAME = 'layouts' THEN
      INSERT INTO font_usage_sources (source_table, row_id, label, text)
      SELECT 'layouts', n.id, t.label, t.text
        FROM new_rows n CROSS JOIN LATERAL caelo_font_usage_text_layouts(n) t
       WHERE caelo_font_usage_relevant(t.text);
    ELSIF TG_TABLE_NAME = 'content_instances' THEN
      INSERT INTO font_usage_sources (source_table, row_id, label, text)
      SELECT 'content_instances', n.id, t.label, t.text
        FROM new_rows n CROSS JOIN LATERAL caelo_font_usage_text_content_instances(n) t
       WHERE caelo_font_usage_relevant(t.text);
    ELSIF TG_TABLE_NAME = 'page_module_content' THEN
      INSERT INTO font_usage_sources (source_table, row_id, label, text)
      SELECT 'page_module_content', n.id, t.label, t.text
        FROM new_rows n CROSS JOIN LATERAL caelo_font_usage_text_page_module_content(n) t
       WHERE caelo_font_usage_relevant(t.text);
    ELSIF TG_TABLE_NAME = 'plugins' THEN
      INSERT INTO font_usage_sources (source_table, row_id, label, text)
      SELECT 'plugins', n.id, t.label, t.text
        FROM new_rows n CROSS JOIN LATERAL caelo_font_usage_text_plugins(n) t
       WHERE caelo_font_usage_relevant(t.text);
    END IF;
  END IF;
  RETURN NULL;
END
$fn$;

/** Trigger: a truncate empties the table's texts. */
CREATE FUNCTION caelo_font_usage_sources_on_truncate() RETURNS trigger
LANGUAGE plpgsql
AS $fn$
BEGIN
  DELETE FROM font_usage_sources WHERE source_table = TG_TABLE_NAME;
  RETURN NULL;
END
$fn$;

-- A trigger with transition tables serves one event, so four per table,
-- and it cannot name columns: an update of a plugin's status re-derives
-- its text too (a few rows, rarely).
CREATE TRIGGER caelo_font_usage_sources_insert AFTER INSERT ON modules
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_update AFTER UPDATE ON modules
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_delete AFTER DELETE ON modules
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_truncate AFTER TRUNCATE ON modules
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_on_truncate();

CREATE TRIGGER caelo_font_usage_sources_insert AFTER INSERT ON templates
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_update AFTER UPDATE ON templates
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_delete AFTER DELETE ON templates
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_truncate AFTER TRUNCATE ON templates
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_on_truncate();

CREATE TRIGGER caelo_font_usage_sources_insert AFTER INSERT ON layouts
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_update AFTER UPDATE ON layouts
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_delete AFTER DELETE ON layouts
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_truncate AFTER TRUNCATE ON layouts
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_on_truncate();

CREATE TRIGGER caelo_font_usage_sources_insert AFTER INSERT ON content_instances
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_update AFTER UPDATE ON content_instances
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_delete AFTER DELETE ON content_instances
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_truncate AFTER TRUNCATE ON content_instances
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_on_truncate();

CREATE TRIGGER caelo_font_usage_sources_insert AFTER INSERT ON page_module_content
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_update AFTER UPDATE ON page_module_content
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_delete AFTER DELETE ON page_module_content
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_truncate AFTER TRUNCATE ON page_module_content
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_on_truncate();

CREATE TRIGGER caelo_font_usage_sources_insert AFTER INSERT ON plugins
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_update AFTER UPDATE ON plugins
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_delete AFTER DELETE ON plugins
  REFERENCING OLD TABLE AS old_rows
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_sync();
CREATE TRIGGER caelo_font_usage_sources_truncate AFTER TRUNCATE ON plugins
  FOR EACH STATEMENT EXECUTE FUNCTION caelo_font_usage_sources_on_truncate();

/**
 * Rebuild the whole table from its sources (the system op
 * themes.rebuild_font_usage_sources). Returns how many rows it holds after.
 */
CREATE FUNCTION caelo_font_usage_sources_rebuild() RETURNS bigint
LANGUAGE plpgsql
AS $fn$
DECLARE
  n bigint;
BEGIN
  DELETE FROM font_usage_sources;
  INSERT INTO font_usage_sources (source_table, row_id, label, text)
  SELECT * FROM caelo_font_usage_sources_expected();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;

-- Backfill.
SELECT caelo_font_usage_sources_rebuild();

COMMIT;
