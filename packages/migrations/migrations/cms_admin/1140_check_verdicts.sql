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
-- One row per input the check found clean, keyed by the SHA-256 of the
-- check's name, its version and the input (`apps/static-generator/src/
-- check-verdicts.ts`). A problem is never stored: it is worked out again,
-- so the render failure it records is always the check's own. The row says
-- nothing about any page or value, only that this input passes this check,
-- so it never goes stale; a new check version is a new key.
--
-- The build is the only reader and writer: it loads the keys of the
-- current version before it composes, stores the keys it worked out after,
-- and a build of every page prunes the keys it did not use once they are
-- half the table. Derived state: rebuilt from source by emptying it
-- (`check_verdicts.rebuild`), after which the next full build stores every
-- verdict again; that first build is the backfill.
--
-- Expand-only: one new table. Exempt from the change journal
-- (packages/shared/src/change-journal.ts): no entity state, nothing reads
-- its changes. Written and read only by the system actor (the build's
-- transaction and the rebuild op).

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS check_verdicts (
  version    integer NOT NULL CHECK (version >= 1),
  input_hash bytea   NOT NULL CHECK (octet_length(input_hash) = 32),
  PRIMARY KEY (version, input_hash)
);

ALTER TABLE check_verdicts ENABLE ROW LEVEL SECURITY;
ALTER TABLE check_verdicts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS check_verdicts_system ON check_verdicts;
CREATE POLICY check_verdicts_system ON check_verdicts
  USING (caelo_setting_is('caelo.actor_kind', 'system'))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));

COMMIT;
