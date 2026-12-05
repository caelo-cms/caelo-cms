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
-- distinct value and template, remembered by fingerprint. A row holds a
-- sorted run of the inputs a check found clean: `checks` is the fingerprint
-- of the checks' code (the SHA-256 of their source files and the packages
-- they import, shared `verdict-store.ts`), `keys` the SHA-256 of each
-- input's check name, that fingerprint and its whole input, 32 bytes each,
-- back to back (`apps/static-generator/src/check-verdicts.ts`). A memo keyed
-- by the full input and the checks' code cannot be stale: any change to
-- either is another key. A problem is never stored: it is worked out again,
-- so the render failure it records is always the check's own.
--
-- Runs, not a row per key: the build only reads the memo whole, by
-- fingerprint, and a row per key cost a B-tree insert each (about six
-- buffers a key; a first Stage of 3,620 pages stores some 18,000 keys). One
-- row per write holds them in a few hundred buffers. `keys` is stored
-- uncompressed out of line (`STORAGE EXTERNAL`): hashes do not compress.
--
-- The build reads the runs of the current fingerprint before it composes.
-- It never writes inside its own long transaction (#1271): after it, one
-- short transaction inserts the keys it worked out as a run of their own; a
-- build of every page that left half of what it read unused, or a build
-- that read 16 runs, replaces the runs it read with one merged run (each
-- key once), skipping a row another transaction holds; a build of every
-- page then deletes the rows of other fingerprints, skipping what another
-- holds. No writer waits on another, so none deadlocks. Derived state:
-- rebuilt from source by emptying it (`check_verdicts.rebuild`), after
-- which the next full build stores every verdict again; that first build is
-- the backfill.
--
-- Expand-only: one new table. Exempt from the change journal
-- (packages/shared/src/change-journal.ts): no entity state, nothing reads
-- its changes. Written and read only by the system actor (the build and the
-- rebuild op).

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS check_verdicts (
  id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  checks text  NOT NULL CHECK (checks ~ '^[0-9a-f]{64}$'),
  keys   bytea NOT NULL CHECK (octet_length(keys) > 0 AND octet_length(keys) % 32 = 0)
);
ALTER TABLE check_verdicts ALTER COLUMN keys SET STORAGE EXTERNAL;
CREATE INDEX IF NOT EXISTS check_verdicts_checks ON check_verdicts (checks);

ALTER TABLE check_verdicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE check_verdicts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS check_verdicts_system ON check_verdicts;
CREATE POLICY check_verdicts_system ON check_verdicts
  USING (caelo_setting_is('caelo.actor_kind', 'system'))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));

COMMIT;
