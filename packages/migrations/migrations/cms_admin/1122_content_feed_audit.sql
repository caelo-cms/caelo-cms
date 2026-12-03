-- SPDX-License-Identifier: MPL-2.0
--
-- 1122 — the Stage audit on the content feed (#1843, wave 2;
-- docs/content-feed.md "Content feed", "The Stage audit").
--
--   plugin_feed_findings          per feed subscriber and staged page, the
--                                 audit findings its handler answered for
--                                 the page: replaced when the page comes
--                                 again, kept while it does not, gone with
--                                 the page. The Stage audit reads them and
--                                 calls no plugin for its page checks.
--                                 Derived state: losing it only makes the
--                                 audit wait for a full pass.
--   stage_page_facts.audit_hash   the hash of each page's audit facts
--                                 (head signals, headings, images, JSON-LD,
--                                 social meta, alternates, links, texts),
--                                 the feed's `audit` detail; the facts
--                                 themselves are in its facts set (1124).
--   plugin_feed_states.stage_error the error a subscriber's handler failed
--                                 with on a Stage, and which Stage: the
--                                 audit of that Stage names it.
--   quality_audit_runs.feed_wait  the feed plugins a queued audit waits for
--                                 (their full pass runs), with progress:
--                                 what the editor, the AI and Publish live
--                                 say while it waits.
--
-- Expand-only. The store's rows of the previous wave lack audit facts; the
-- store is derived (the next Stage reads every page again), so they go.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

DELETE FROM stage_page_facts;
DELETE FROM stage_page_store;
ALTER TABLE stage_page_facts
  ADD COLUMN audit_hash text NOT NULL CHECK (audit_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE plugin_feed_states
  ADD COLUMN stage_error        text NULL,
  ADD COLUMN stage_error_run_id uuid NULL REFERENCES deploy_runs(id) ON DELETE SET NULL;
CREATE INDEX plugin_feed_states_stage_error_run_idx ON plugin_feed_states (stage_error_run_id);

CREATE TABLE plugin_feed_findings (
  plugin_id  uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  -- No foreign key: a page the Stage no longer builds loses its row with
  -- the Stage's commit, as its delivery does.
  page_id    uuid NOT NULL,
  -- [{rule, severity, message, fix?}], never empty: a page without
  -- findings has no row.
  findings   jsonb NOT NULL CHECK (jsonb_typeof(findings) = 'array' AND jsonb_array_length(findings) > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plugin_id, page_id)
);
ALTER TABLE plugin_feed_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE plugin_feed_findings FORCE ROW LEVEL SECURITY;
-- The feed's bookkeeping: only the host's system operations touch it.
CREATE POLICY plugin_feed_findings_system_scope ON plugin_feed_findings
  USING (caelo_setting_is('caelo.actor_kind', 'system'))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));

ALTER TABLE quality_audit_runs ADD COLUMN feed_wait jsonb NULL;

COMMIT;
