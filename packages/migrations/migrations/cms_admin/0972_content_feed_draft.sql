-- SPDX-License-Identifier: MPL-2.0
--
-- 0972 — the content feed, wave 3 (#1843; docs/plugin-page-output.md
-- "Content feed"): a Stage's index waits for a catching-up plugin, a
-- Stage counts only what it committed, and the draft feed's state.
--
--   collection_releases.state 'waiting'  a Stage's release of a plugin that
--                                 was re-reading every page (its full pass)
--                                 when the Stage was built: it waits for the
--                                 pass, whose collection writes it takes in,
--                                 then becomes pending (or carried). While a
--                                 run has one, its index job does not start
--                                 and Publish live says whom it waits for. A
--                                 newer Stage supersedes it.
--   plugin_feed_states.pass_reason 'stage'  a pass that delivers only what
--                                 a Stage changed while the plugin caught up
--                                 (it finished during that Stage's build).
--   stage_page_facts.committed_hash  the source hash of the page as the
--                                 last committed Stage built it. A Stage
--                                 writes facts while it builds; the audit
--                                 of an older Stage compares deliveries with
--                                 what was committed, so a newer Stage that
--                                 fails meanwhile changes nothing it reads.
--   stage_page_store_pending      a running Stage's end of the store (its
--                                 page and placement counts, the pages it
--                                 no longer builds): applied when the Stage
--                                 commits, dropped when it fails.
--   plugin_feed_findings_pending  a running Stage's findings per plugin and
--                                 page (an empty list: the page has none
--                                 now), committed or dropped with the run.
--   plugin_draft_feed_states      per draft-feed subscriber: the digest it
--                                 received every draft item under and its
--                                 full pass's reason and progress (the walk
--                                 position is its journal consumer's
--                                 rebuild cursor).
--
-- Expand-only: new columns, values and tables the previous release does not
-- read; a row of the old states keeps its meaning.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE collection_releases DROP CONSTRAINT collection_releases_state_check;
ALTER TABLE collection_releases ADD CONSTRAINT collection_releases_state_check
  CHECK (state IN ('pending', 'ready', 'failed', 'waiting'));

ALTER TABLE plugin_feed_states DROP CONSTRAINT plugin_feed_states_pass_reason_check;
ALTER TABLE plugin_feed_states ADD CONSTRAINT plugin_feed_states_pass_reason_check
  CHECK (pass_reason IN ('new', 'version', 'settings', 'request', 'stage'));

ALTER TABLE stage_page_facts
  ADD COLUMN committed_hash text NULL CHECK (committed_hash IS NULL OR committed_hash ~ '^[0-9a-f]{64}$');
-- The rows of the previous waves were committed with their Stage.
UPDATE stage_page_facts SET committed_hash = source_hash;

CREATE TABLE stage_page_store_pending (
  run_id        uuid PRIMARY KEY REFERENCES deploy_runs(id) ON DELETE CASCADE,
  page_count    integer NOT NULL CHECK (page_count >= 0),
  module_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Page ids the Stage no longer builds: they leave the store at its commit.
  leaving       jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(leaving) = 'array')
);

CREATE TABLE plugin_feed_findings_pending (
  run_id     uuid NOT NULL REFERENCES deploy_runs(id) ON DELETE CASCADE,
  plugin_id  uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  page_id    uuid NOT NULL,
  -- [{rule, severity, message, fix?}]; empty: the page has no findings now.
  findings   jsonb NOT NULL CHECK (jsonb_typeof(findings) = 'array'),
  PRIMARY KEY (run_id, plugin_id, page_id)
);
CREATE INDEX plugin_feed_findings_pending_plugin_idx ON plugin_feed_findings_pending (plugin_id);

CREATE TABLE plugin_draft_feed_states (
  plugin_id         uuid PRIMARY KEY REFERENCES plugins(id) ON DELETE CASCADE,
  digest            text NULL CHECK (digest IS NULL OR digest ~ '^[0-9a-f]{64}$'),
  version           text NULL,
  pass_digest       text NULL CHECK (pass_digest IS NULL OR pass_digest ~ '^[0-9a-f]{64}$'),
  pass_version      text NULL,
  pass_reason       text NULL CHECK (pass_reason IN ('new', 'version', 'settings', 'request')),
  pass_done         integer NOT NULL DEFAULT 0 CHECK (pass_done >= 0),
  pass_total        integer NOT NULL DEFAULT 0 CHECK (pass_total >= 0),
  pass_started_at   timestamptz NULL,
  pass_updated_at   timestamptz NULL,
  pass_error        text NULL,
  pass_requested_at timestamptz NULL,
  passed_at         timestamptz NULL,
  CHECK ((pass_digest IS NULL) = (pass_reason IS NULL))
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'stage_page_store_pending', 'plugin_feed_findings_pending', 'plugin_draft_feed_states'
  ] LOOP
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

-- Where each plugin stands is no secret to the people and the AI running
-- the site (get_plugin); a plugin asks for its own pass (request_pass).
CREATE POLICY plugin_draft_feed_states_operator_read ON plugin_draft_feed_states FOR SELECT
  USING (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'ai']));
CREATE POLICY plugin_draft_feed_states_own_plugin ON plugin_draft_feed_states
  USING (caelo_setting_is('caelo.actor_kind', 'plugin') AND (plugin_id)::text = current_setting('caelo.plugin_id', true))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'plugin') AND (plugin_id)::text = current_setting('caelo.plugin_id', true));

COMMIT;
