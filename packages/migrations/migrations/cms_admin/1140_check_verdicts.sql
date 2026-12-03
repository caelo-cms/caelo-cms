-- SPDX-License-Identifier: MPL-2.0
--
-- 1140 — the verdicts of the two checks a build parses for, stored by the
-- fingerprint of what they read (#1875 D2, epic #1872).
--
-- Every Stage renders every page, and two safety checks parse HTML with
-- parse5 on every page of it: a core value holding markup in element content
-- (#1748, `core-value-structure.ts`) and how a rendered module ends (#1822,
-- `renderedEndsInContent`). Both verdicts are pure functions of their
-- input: the value and its place in the template, or the rendered HTML. A
-- page's rich text and its modules' renders are the same from one Stage to
-- the next unless someone edits them, so the next Stage would parse them all
-- again for the same answers (about 1 ms per page at 3,620 pages).
--
-- Decision 4 of the epic's second round: the safety checks run once per
-- distinct value and template, remembered by fingerprint. One row per input
-- a check found clean: `checks` is the fingerprint of the checks' code (the
-- SHA-256 of their source files and the packages they import, shared
-- `verdict-store.ts`), `input_hash` the SHA-256 of the check's name, that
-- fingerprint and its whole input (`apps/static-generator/src/
-- check-verdicts.ts`). A memo keyed by the full input and the checks' code
-- cannot be stale: any change to either is another key. A problem is never
-- stored: it is worked out again, so the render failure it records is always
-- the check's own.
--
-- The build reads the keys of the current fingerprint before it composes.
-- It never writes inside its own long transaction (#1271): after it, one
-- short transaction inserts the keys it worked out, in key order, skipping
-- any another build stored meanwhile; a build of every page then deletes,
-- in key order, the stored keys it did not use once they are half of what
-- it read, and the keys of other fingerprints. Two builds lock rows in the
-- same order, so neither waits on the other's build or deadlocks. Derived
-- state: rebuilt from source by emptying it (`check_verdicts.rebuild`),
-- after which the next full build stores every verdict again; that first
-- build is the backfill.
--
-- Expand-only: one new table. Exempt from the change journal
-- (packages/shared/src/change-journal.ts): no entity state, nothing reads
-- its changes. Written and read only by the system actor (the build's
-- transaction and the rebuild op).

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS check_verdicts (
  checks     text  NOT NULL CHECK (checks ~ '^[0-9a-f]{64}$'),
  input_hash bytea NOT NULL CHECK (octet_length(input_hash) = 32),
  PRIMARY KEY (checks, input_hash)
);

ALTER TABLE check_verdicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE check_verdicts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS check_verdicts_system ON check_verdicts;
CREATE POLICY check_verdicts_system ON check_verdicts
  USING (caelo_setting_is('caelo.actor_kind', 'system'))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));

COMMIT;
