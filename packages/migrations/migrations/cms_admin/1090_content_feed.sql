-- SPDX-License-Identifier: MPL-2.0
--
-- 1090 — the content feed (#1843, docs/content-feed.md "Content
-- feed"): Caelo reads once and hands every plugin what it subscribed to.
-- It generalises the page-output observer (0721).
--
--   plugin_feed_states            per subscribing plugin: the digest it has
--                                 received every item under, and its full
--                                 pass ("all pages again"): the digest the
--                                 pass delivers under, why it runs, its
--                                 cursor and progress. A pass interrupted
--                                 goes on from its cursor.
--   plugin_feed_deliveries        per plugin and item, what it last
--                                 received: the item's source hash, the
--                                 plugin's item hash (source + its page
--                                 settings + module steps), the hash of
--                                 what it received, the digest. Derived
--                                 state: losing it only re-sends items.
--   plugin_feed_delivery_pending  what a running Stage delivered; committed
--                                 by collections.finish_stage, dropped when
--                                 the Stage fails, so a failed build never
--                                 marks an item as received.
--   stage_page_facts              per page, what the last Stage that read
--                                 it built (the staged page store): its
--                                 source and facts hashes and placements,
--                                 and the Stage whose facts set holds its
--                                 output facts (stage_page_fact_sets,
--                                 1093): what a full pass and a handler's
--                                 `needs` read. Derived state: a Stage
--                                 reads what is missing.
--   stage_page_store              one row: whether a Stage filled the store
--                                 (a pass waits until one did), its page
--                                 count and module placement counts.
--
-- The observer's tables (plugin_page_observations, plugin_page_observers
-- and their pending twins) are no longer read or written; a contract
-- release drops them.
--
-- Expand-only: new tables the previous release does not read.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE plugin_feed_states (
  plugin_id         uuid PRIMARY KEY REFERENCES plugins(id) ON DELETE CASCADE,
  digest            text NULL CHECK (digest IS NULL OR digest ~ '^[0-9a-f]{64}$'),
  -- The plugin version and artifact `digest` was taken under: a pass that
  -- starts says whether a new version or new settings caused it.
  version           text NULL,
  pass_digest       text NULL CHECK (pass_digest IS NULL OR pass_digest ~ '^[0-9a-f]{64}$'),
  pass_version      text NULL,
  pass_reason       text NULL CHECK (pass_reason IN ('new', 'version', 'settings', 'request')),
  -- `walk` goes through the store in page-id order; `sweep` delivers what
  -- a Stage changed after the walk passed it, then the final call.
  pass_phase        text NULL CHECK (pass_phase IN ('walk', 'sweep')),
  pass_cursor       uuid NULL,
  pass_done         integer NOT NULL DEFAULT 0 CHECK (pass_done >= 0),
  pass_total        integer NOT NULL DEFAULT 0 CHECK (pass_total >= 0),
  pass_started_at   timestamptz NULL,
  pass_updated_at   timestamptz NULL,
  pass_error        text NULL,
  pass_requested_at timestamptz NULL,
  passed_at         timestamptz NULL,
  CHECK ((pass_digest IS NULL) = (pass_reason IS NULL)),
  CHECK ((pass_digest IS NULL) = (pass_phase IS NULL))
);

CREATE TABLE plugin_feed_deliveries (
  plugin_id     uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  item_kind     text NOT NULL CHECK (item_kind IN ('page')),
  -- No foreign key: a deleted item's row is what tells the plugin it is gone.
  item_id       uuid NOT NULL,
  source_hash   text NOT NULL,
  item_hash     text NOT NULL,
  received_hash text NOT NULL,
  digest        text NOT NULL,
  PRIMARY KEY (plugin_id, item_kind, item_id)
);

CREATE TABLE plugin_feed_delivery_pending (
  run_id        uuid NOT NULL REFERENCES deploy_runs(id) ON DELETE CASCADE,
  plugin_id     uuid NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
  item_kind     text NOT NULL CHECK (item_kind IN ('page')),
  item_id       uuid NOT NULL,
  source_hash   text NULL,
  item_hash     text NULL,
  received_hash text NULL,
  digest        text NULL,
  -- True: the item left the build; the commit deletes its delivery.
  removed       boolean NOT NULL DEFAULT false,
  PRIMARY KEY (run_id, plugin_id, item_kind, item_id),
  CHECK (removed OR (source_hash IS NOT NULL AND item_hash IS NOT NULL
                     AND received_hash IS NOT NULL AND digest IS NOT NULL))
);
CREATE INDEX plugin_feed_delivery_pending_plugin_idx ON plugin_feed_delivery_pending (plugin_id);

CREATE TABLE stage_page_facts (
  -- No foreign key: a Stage removes a page it no longer builds itself.
  page_id     uuid PRIMARY KEY,
  -- The Stage whose facts set of this page holds its facts
  -- (stage_page_fact_sets, 1093): the facts stay where that Stage wrote
  -- them, so a commit moves no facts (#1845's flow budget). No foreign
  -- key: its index would change with every commit and make each row's
  -- update a non-HOT one (two index inserts per page of a Stage after a
  -- change to a module on every page); the store outlives the run's
  -- record. A read of a row whose set is gone fails loudly.
  run_id      uuid NOT NULL,
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  facts_hash  text NOT NULL CHECK (facts_hash ~ '^[0-9a-f]{64}$'),
  -- The page's placements as the build counted them ([placement key,
  -- pages with the same content]): a pass computes a plugin's module steps
  -- from them exactly as the Stage does.
  placements  jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now()
-- Room on each page for a row's next version: a commit updates every
-- page it read in place (HOT), its primary key untouched.
) WITH (fillfactor = 50);

CREATE TABLE stage_page_store (
  id            boolean PRIMARY KEY DEFAULT true CHECK (id),
  filled_run_id uuid NULL REFERENCES deploy_runs(id) ON DELETE SET NULL,
  page_count    integer NOT NULL DEFAULT 0 CHECK (page_count >= 0),
  -- Module id -> on how many of the store's pages it sits.
  module_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stage_page_store_run_idx ON stage_page_store (filled_run_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'plugin_feed_states', 'plugin_feed_deliveries', 'plugin_feed_delivery_pending',
    'stage_page_facts', 'stage_page_store'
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

-- Where each plugin stands is no secret to the people and the AI running the
-- site (content_feed.status, get_plugin): they read the state and whether a
-- Stage filled the store, never write them.
CREATE POLICY plugin_feed_states_operator_read ON plugin_feed_states FOR SELECT
  USING (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'ai']));
CREATE POLICY stage_page_store_operator_read ON stage_page_store FOR SELECT
  USING (caelo_setting_in('caelo.actor_kind', ARRAY['human', 'ai']));

-- A plugin asks for its own full pass (ctx.feed.requestFullPass): it may
-- read and write only its own state row, and the op stamps only
-- pass_requested_at.
CREATE POLICY plugin_feed_states_own_plugin ON plugin_feed_states
  USING (caelo_setting_is('caelo.actor_kind', 'plugin') AND (plugin_id)::text = current_setting('caelo.plugin_id', true))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'plugin') AND (plugin_id)::text = current_setting('caelo.plugin_id', true));

COMMIT;
