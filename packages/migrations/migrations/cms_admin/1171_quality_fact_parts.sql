-- SPDX-License-Identifier: MPL-2.0
--
-- 1171 — the audit's kept facts as parts, each kept once per staging target
-- (#1885, docs/quality-checks.md "Per-page facts").
--
-- Most of a page's facts come from markup every page carries: the header's
-- and the footer's links, module roots and listings. Kept whole per page
-- (1170), they made every audit read the same bytes once per page, about
-- 20 KB of JSON a page, and hold them all at once. Now the arrays a check
-- names as shared are cut into runs of one module each
-- (quality/checks/page-facts-parts.ts), and each run is a part:
--
--   quality_fact_parts         per target and digest (128 bits of the
--                              SHA-256 of the run's JSON, base64url): the
--                              gzip of the run as the audit's
--                              job wrote it. Stored once, whatever the
--                              number of pages carrying it.
--   quality_page_facts.parts   the digests a page's record names, for the
--                              sweep: once a day it finds, per target, the
--                              parts no reference names (one hash join),
--                              then deletes them in batches, each part
--                              checked again by the GIN index, so a record
--                              committed in between keeps its parts.
--
-- Both digest columns are COLLATE "C" (as 0658's hash columns): a digest
-- is compared byte for byte, never by the database's language rules.
--
-- A page's record holds, in place of each shared array, its runs' digests
-- in order, so joining them gives the array back item for item. A part no
-- record names goes with the daily sweep (`quality_audits.gc_fact_parts`);
-- the rebuild op empties both tables. Derived state like 1170: an audit
-- without the record or a part reads the page again.
--
-- Expand only. Exempt from the change journal: no entity state.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE quality_page_facts ADD COLUMN IF NOT EXISTS parts text[] COLLATE "C" NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS quality_page_facts_parts_idx ON quality_page_facts USING gin (parts);

CREATE TABLE IF NOT EXISTS quality_fact_parts (
  target_id  uuid NOT NULL REFERENCES deploy_targets(id) ON DELETE CASCADE,
  digest     text COLLATE "C" NOT NULL CHECK (digest ~ '^[A-Za-z0-9_-]{22}$'),
  items      bytea NOT NULL CHECK (octet_length(items) BETWEEN 1 AND 4194304),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (target_id, digest)
);
ALTER TABLE quality_fact_parts ALTER COLUMN items SET STORAGE EXTERNAL;

ALTER TABLE quality_fact_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE quality_fact_parts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS quality_fact_parts_system ON quality_fact_parts;
CREATE POLICY quality_fact_parts_system ON quality_fact_parts
  USING (caelo_setting_is('caelo.actor_kind', 'system'))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));

COMMIT;
