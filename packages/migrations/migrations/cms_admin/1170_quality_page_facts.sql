-- SPDX-License-Identifier: MPL-2.0
--
-- 1170 — the facts the quality audit's checks took of each staged page,
-- kept by the page's bytes (#1885, epic #1872 step I;
-- docs/quality-checks.md "Per-page facts").
--
-- Every core findings check takes what it needs of a page in a pure step:
-- a function of the page's HTML, its address and the module templates it
-- noted, nothing else. An audit reads only the pages whose facts it does
-- not hold; the build record names each page's file by its hash
-- (stage_page_records.files), so a page whose file is the one its facts
-- were taken from, by the same Caelo and checks (`facts_key`), with every
-- noted template unchanged (`deps`), is not read again. The checks then
-- judge every page from its facts.
--
-- One row per staging target and page, replaced when the page's facts are
-- taken again. `facts` is the gzip of the facts' JSON as the audit's job
-- wrote it: the admin stores and returns it without reading it (only the
-- job's checks read facts), and gzip leaves nothing for TOAST to compress
-- (`STORAGE EXTERNAL`). A row follows the build record's row of its page:
-- when a Stage drops a page from the record, its facts go with it.
--
-- Derived state (CLAUDE.md §2): an audit without a row takes the page's
-- facts again, which is the rebuild from source; `quality_audits.rebuild_page_facts`
-- empties the table, after which the next audit reads every page. No
-- backfill: the first audit after this migration reads every page, as
-- every audit did before it. Expand-only: a previous image never reads it.
-- Exempt from the change journal (packages/shared/src/change-journal.ts):
-- no entity state; the audit's job alone reads it, through the admin.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS quality_page_facts (
  target_id  uuid NOT NULL,
  page_id    uuid NOT NULL,
  -- SHA-256 (hex) of what the facts are a function of besides their deps:
  -- the release and facts epoch, the checks, the file's hash, the page's
  -- path and URL path, whether it is the 404 page.
  facts_key  text NOT NULL CHECK (facts_key ~ '^[0-9a-f]{64}$'),
  -- `<checkId>/<dependency>` → its digest when the facts were taken.
  deps       jsonb NOT NULL CHECK (jsonb_typeof(deps) = 'object'),
  facts      bytea NOT NULL CHECK (octet_length(facts) BETWEEN 1 AND 4194304),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (target_id, page_id),
  FOREIGN KEY (target_id, page_id)
    REFERENCES stage_page_records (target_id, page_id) ON DELETE CASCADE
);
ALTER TABLE quality_page_facts ALTER COLUMN facts SET STORAGE EXTERNAL;

ALTER TABLE quality_page_facts ENABLE ROW LEVEL SECURITY;
ALTER TABLE quality_page_facts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS quality_page_facts_system ON quality_page_facts;
CREATE POLICY quality_page_facts_system ON quality_page_facts
  USING (caelo_setting_is('caelo.actor_kind', 'system'))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));

COMMIT;
