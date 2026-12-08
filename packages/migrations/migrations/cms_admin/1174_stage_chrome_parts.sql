-- SPDX-License-Identifier: MPL-2.0
--
-- 1174 — slim delivery of page facts to plugins (epic #1872, S3 #1876;
-- docs/content-feed.md "Chrome parts"). A staged page's facts come in
-- parts: its own (its body's texts and links, everything of the page as a
-- whole) and one per stretch of its layout's chrome (each layout placement,
-- and the layout's own markup when it shows anything), keyed by the hash of
-- their facts. The store keeps a part once however many pages show it, and
-- a page's own facts again only when they changed, so a menu change writes
-- the new parts and a reference per page instead of every page's facts.
--
--   stage_pages                  the staged page store of this layout of
--                                facts: per page its own facts' hashes, its
--                                chrome parts before and after its body, its
--                                source hash and placements, and the Stage
--                                whose set holds its own facts.
--   stage_page_sets              each Stage's rows per page: its own facts,
--                                or none when the store holds them as they
--                                are (then only source, chrome, placements).
--   stage_chrome_part_sets       each Stage's new chrome parts, by hash.
--   stage_chrome_parts           the store's parts: which Stage's set holds
--                                each and how many of the store's pages name
--                                it (content_feed.check_store recounts it,
--                                content_feed.rebuild_store empties the store).
--   stage_page_store.parts_filled_run_id  the Stage that filled these tables
--                                last: a full pass waits until one did.
--
-- Expand-only, and v0.12.28 keeps working on this schema. The content feed
-- shipped in v0.12.28 (1121–1125, #1845), whose code reads and writes
-- stage_page_facts and stage_page_fact_sets with whole-page facts. This
-- release leaves both tables, their constraints and rows as they are and
-- keeps its own store in new tables, so neither version ever reads the
-- other's facts:
--   - after this migration, v0.12.28 (a rollback) runs on its own tables as
--     before; this release's code never touches them;
--   - this release starts with an empty store of its own: its first Stage
--     reads every page, and full passes wait for it
--     (parts_filled_run_id); after a rollback and a new upgrade its store
--     holds what it last committed, and a page changed meanwhile has another
--     source hash and is read again;
--   - the two versions share stage_page_store's counts and the plugins'
--     delivery records, whose meaning is the same in both: a record of the
--     other version only makes a page come again.
-- A later contract release drops stage_page_facts and stage_page_fact_sets.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE stage_pages (
  page_id       uuid PRIMARY KEY,
  -- The Stage whose set (stage_page_sets) holds the page's own facts. No
  -- foreign key, as stage_page_facts (1121): the store outlives the run's
  -- record, and an index on it would make each commit's update non-HOT.
  run_id        uuid NOT NULL,
  source_hash   text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  facts_hash    text NOT NULL CHECK (facts_hash ~ '^[0-9a-f]{64}$'),
  audit_hash    text NOT NULL CHECK (audit_hash ~ '^[0-9a-f]{64}$'),
  chrome_before text[] NOT NULL DEFAULT '{}',
  chrome_after  text[] NOT NULL DEFAULT '{}',
  placements    jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at    timestamptz NOT NULL DEFAULT now()
) WITH (fillfactor = 50);

CREATE TABLE stage_page_sets (
  run_id        uuid NOT NULL,
  page_id       uuid NOT NULL,
  source_hash   text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  -- The page's own facts' hashes always; the facts themselves, or none
  -- when the store holds them as they are.
  facts_hash    text NOT NULL CHECK (facts_hash ~ '^[0-9a-f]{64}$'),
  facts         jsonb NULL,
  audit_hash    text NOT NULL CHECK (audit_hash ~ '^[0-9a-f]{64}$'),
  audit_facts   jsonb NULL,
  chrome_before text[] NOT NULL DEFAULT '{}',
  chrome_after  text[] NOT NULL DEFAULT '{}',
  placements    jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (run_id, page_id),
  CHECK ((facts IS NULL) = (audit_facts IS NULL))
) WITH (toast_tuple_target = 8160);
-- A Stage's rows without facts, which its commit applies and drops.
CREATE INDEX stage_page_sets_kept_idx ON stage_page_sets (run_id) WHERE facts IS NULL;

CREATE TABLE stage_chrome_part_sets (
  run_id uuid NOT NULL,
  hash   text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  -- { texts, links } as the output facts carry them.
  output jsonb NOT NULL,
  -- { texts, links, headings, images } as the audit facts carry them.
  audit  jsonb NOT NULL,
  PRIMARY KEY (run_id, hash)
) WITH (toast_tuple_target = 8160);

CREATE TABLE stage_chrome_parts (
  hash   text PRIMARY KEY CHECK (hash ~ '^[0-9a-f]{64}$'),
  run_id uuid NOT NULL,
  refs   integer NOT NULL CHECK (refs > 0)
);

ALTER TABLE stage_page_store ADD COLUMN parts_filled_run_id uuid NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stage_pages', 'stage_page_sets', 'stage_chrome_part_sets', 'stage_chrome_parts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    -- The feed's bookkeeping: only the host's system operations touch it.
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      'USING (caelo_setting_is(''caelo.actor_kind'', ''system'')) '
      'WITH CHECK (caelo_setting_is(''caelo.actor_kind'', ''system''))',
      t || '_system_scope', t);
  END LOOP;
END $$;

COMMIT;
