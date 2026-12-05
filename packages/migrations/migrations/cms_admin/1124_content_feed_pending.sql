-- SPDX-License-Identifier: MPL-2.0
--
-- 1124 — the content feed's review fix round (#1843, PR #1845;
-- docs/content-feed.md "A Stage counts only what it committed"): nothing a
-- running Stage writes for the feed reaches what an audit, a full pass or
-- another Stage reads before the Stage commits.
--
--   stage_page_fact_sets       each Stage's facts per page: the pages it
--                              read (facts set), and the pages whose
--                              placement counts changed while their HTML
--                              did not (facts NULL: only `placements`).
--                              At the commit stage_page_facts names the
--                              Stage's sets as the pages' facts (they stay
--                              here, nothing is copied) and the sets they
--                              replace go; dropped when the Stage fails or
--                              is superseded. A set no stage_page_facts row
--                              names is a running Stage's own, so the store
--                              shows only what a committed Stage built.
--                              Kept in the row (toast_tuple_target): a set
--                              is written once and read whole, and an
--                              out-of-line value cost three times the
--                              buffers to write and to delete (#1845's
--                              flow budget).
--   plugin_feed_rows_pending   the own rows a Stage's feed answers write
--                              (upserts and deletes per table, in answer
--                              order): applied as the plugin inside the
--                              commit, dropped with the run.
--   plugin_feed_run_plugins    per Stage, the plugins it delivered to as
--                              they were when it opened (digest, the end
--                              of their last full pass) and whether one of
--                              its answers asked for every page again. At
--                              the commit a plugin whose digest moved, or
--                              whose full pass started, was asked for or
--                              ended meanwhile, records nothing of the run:
--                              its pass delivers those pages.
--   plugin_feed_states.pass_inputs_hash  the run inputs (glossary, lists,
--                              own tables) the running full pass judges
--                              by: when a later tick of the pass reads
--                              others, one more pass follows it, so no
--                              page keeps findings of older inputs.
--   plugin_feed_states.passes_asked_in_row  how many full passes in a row
--                              the plugin asked for itself: a plugin that
--                              keeps asking holds the audit, and the hold
--                              says so with the next step.
--   plugin_draft_feed_states.delivery_error  why the subscriber's last
--                              draft delivery failed (NULL once it
--                              delivers again): the Stage audit fails the
--                              plugin's check instead of reading state the
--                              draft feed never brought up to date.
--   collection_releases_waiting_idx  the releases that wait for a
--                              plugin's full pass, by plugin.
--   quality_audit_runs.journal_mark  the change journal's position when the
--                              audit was queued (after its Stage merged):
--                              the audit holds until every draft-feed
--                              subscriber of a plugin with a whole-site
--                              check has processed the journal up to it.
--
-- Expand-only: new tables and nullable or defaulted columns the previous
-- release does not read.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE stage_page_fact_sets (
  -- No foreign key: a committed Stage's sets are the store's facts and
  -- outlive the run's record; a failed or superseded Stage's sets go with
  -- its discard (content_feed.discard_run).
  run_id      uuid NOT NULL,
  page_id     uuid NOT NULL,
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  facts_hash  text NULL CHECK (facts_hash IS NULL OR facts_hash ~ '^[0-9a-f]{64}$'),
  facts       jsonb NULL,
  audit_hash  text NULL CHECK (audit_hash IS NULL OR audit_hash ~ '^[0-9a-f]{64}$'),
  audit_facts jsonb NULL,
  placements  jsonb NOT NULL DEFAULT '[]'::jsonb,
  PRIMARY KEY (run_id, page_id),
  -- A row carries the page's facts whole, or none (only its placements).
  CHECK ((facts IS NULL) = (facts_hash IS NULL)
     AND (facts IS NULL) = (audit_facts IS NULL)
     AND (facts IS NULL) = (audit_hash IS NULL))
) WITH (toast_tuple_target = 8160);
-- A Stage's placements-only rows, which its commit merges into the store
-- and drops without reading every set it wrote.
CREATE INDEX stage_page_fact_sets_counts_idx ON stage_page_fact_sets (run_id) WHERE facts IS NULL;

CREATE TABLE plugin_feed_rows_pending (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id     uuid NOT NULL REFERENCES deploy_runs(id) ON DELETE CASCADE,
  plugin_id  uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  table_name text NOT NULL CHECK (table_name ~ '^[a-z][a-z0-9_]{0,62}$'),
  -- { upsert: [{ key, values }], delete: [key] }, as the answer named them.
  writes     jsonb NOT NULL CHECK (jsonb_typeof(writes) = 'object')
);
-- The commit reads a run's rows plugin by plugin, in bounded parts.
CREATE INDEX plugin_feed_rows_pending_run_idx ON plugin_feed_rows_pending (run_id, plugin_id, id);
CREATE INDEX plugin_feed_rows_pending_plugin_idx ON plugin_feed_rows_pending (plugin_id);

CREATE TABLE plugin_feed_run_plugins (
  run_id      uuid NOT NULL REFERENCES deploy_runs(id) ON DELETE CASCADE,
  plugin_id   uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  digest      text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  passed_at   timestamptz NULL,
  pass_wanted boolean NOT NULL DEFAULT false,
  PRIMARY KEY (run_id, plugin_id)
);
CREATE INDEX plugin_feed_run_plugins_plugin_idx ON plugin_feed_run_plugins (plugin_id);

ALTER TABLE plugin_feed_states
  ADD COLUMN passes_asked_in_row integer NOT NULL DEFAULT 0 CHECK (passes_asked_in_row >= 0),
  ADD COLUMN pass_inputs_hash text NULL CHECK (pass_inputs_hash IS NULL OR pass_inputs_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE plugin_draft_feed_states ADD COLUMN delivery_error text NULL;

-- The waiting releases: the tick ends those of a plugin that no longer
-- runs, so its Stage's other indexes are built.
CREATE INDEX collection_releases_waiting_idx ON collection_releases (plugin_id) WHERE state = 'waiting';

-- The snapshot of the inserting transaction: every change journaled
-- before the audit was queued, its Stage's merge among them. Rows queued
-- before this migration have none and wait for no draft subscriber.
ALTER TABLE quality_audit_runs ADD COLUMN journal_mark pg_snapshot NULL;
ALTER TABLE quality_audit_runs ALTER COLUMN journal_mark SET DEFAULT pg_current_snapshot();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'stage_page_fact_sets', 'plugin_feed_rows_pending', 'plugin_feed_run_plugins'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I '
      'USING (caelo_setting_is(''caelo.actor_kind'', ''system'')) '
      'WITH CHECK (caelo_setting_is(''caelo.actor_kind'', ''system''))',
      t || '_system_scope', t);
  END LOOP;
END $$;

COMMIT;
