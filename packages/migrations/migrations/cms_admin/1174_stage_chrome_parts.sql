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
--   stage_chrome_part_sets       each Stage's new chrome parts, by hash: the
--                                facts of a part the store did not hold.
--                                Kept like stage_page_fact_sets (in the row,
--                                no foreign key): a committed Stage's sets
--                                are the store's parts and outlive the run's
--                                record; a failed or superseded Stage's go
--                                with its discard.
--   stage_chrome_parts           the store's parts: which Stage's set holds
--                                each and how many references the store's
--                                pages hold to it. A commit counts the
--                                references it adds and drops and removes a
--                                part (and its set) no page names any more.
--                                Derived state, rebuilt by the next Stage
--                                as the store is.
--   stage_page_facts.chrome_*    a page's parts before and after its body,
--                                in document order.
--   stage_page_fact_sets         the same, per Stage; and a row may now
--                                carry no facts while naming the facts'
--                                hashes: the page's own facts read the same
--                                as the store holds them, so the commit
--                                keeps them where they are and takes the
--                                row's source, chrome and placements.
--
-- Expand-only for every released version: the content feed (1121–1125) has
-- not shipped in a release, so no running version reads or writes these
-- tables. The store is derived; its rows are dropped here (each page's
-- own facts no longer carry its chrome), and the next Stage reads every
-- page again.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

DELETE FROM stage_page_fact_sets;
DELETE FROM stage_page_facts;
DELETE FROM stage_page_store;

ALTER TABLE stage_page_facts
  ADD COLUMN chrome_before text[] NOT NULL DEFAULT '{}',
  ADD COLUMN chrome_after  text[] NOT NULL DEFAULT '{}';

ALTER TABLE stage_page_fact_sets
  ADD COLUMN chrome_before text[] NOT NULL DEFAULT '{}',
  ADD COLUMN chrome_after  text[] NOT NULL DEFAULT '{}';
-- A row names its page's own facts by their hashes always; it carries the
-- facts themselves, or none when the store holds them as they are.
ALTER TABLE stage_page_fact_sets DROP CONSTRAINT stage_page_fact_sets_check;
ALTER TABLE stage_page_fact_sets ALTER COLUMN facts_hash SET NOT NULL;
ALTER TABLE stage_page_fact_sets ALTER COLUMN audit_hash SET NOT NULL;
ALTER TABLE stage_page_fact_sets
  ADD CONSTRAINT stage_page_fact_sets_facts_whole CHECK ((facts IS NULL) = (audit_facts IS NULL));

CREATE TABLE stage_chrome_part_sets (
  -- No foreign key, as stage_page_fact_sets: a committed Stage's parts
  -- outlive the run's record.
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
  -- The Stage whose set holds the part's facts. No foreign key: see above.
  run_id uuid NOT NULL,
  refs   integer NOT NULL CHECK (refs > 0)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stage_chrome_part_sets', 'stage_chrome_parts'] LOOP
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
