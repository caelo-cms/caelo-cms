-- SPDX-License-Identifier: MPL-2.0
--
-- 0965 — the plugin calls of a running quality audit (issue #1839).
--
-- A Stage audit asks every contributing plugin for its findings: one call,
-- then one per fact batch, each a report from the audit's job to the admin
-- (admin-core quality/audit-job-kind.ts `plugin-findings`). When a call runs
-- past the job's budget the job stops waiting and gives the attempt back,
-- but the admin keeps running the call: nothing cancels a plugin operation.
-- The next attempt used to ask for every call again, so on a busy database
-- the same plugin work ran once per attempt, a second copy next to the one
-- still running, and each attempt was slower than the last (searchVIU,
-- 2026-12-01).
--
-- One row per call of an audit run, keyed by the plugin, the call's label
-- and a digest of its arguments:
--
--   - `running`: an admin process runs it now (`runner`, a per-process id)
--     and keeps `lease_until` ahead while it does. A report for the same
--     call joins it on that process, or hears "busy, ask again" on another;
--     a lease that ran out (the process died) lets the next report take the
--     call over.
--   - `answered`: the plugin's validated answer, handed to every later
--     report of the same call instead of running the plugin again.
--
-- A call that failed leaves no row: asking again runs it again.
--
-- The rows live exactly as long as their audit runs: the op that ends an
-- audit (quality_audits.record_result) and the one that supersedes it
-- delete them, and deleting the run cascades. Nothing expires on a timer.
--
-- Expand-only: one new table. Runtime bookkeeping of a running audit,
-- exempt from the change journal (packages/shared/src/change-journal.ts).
-- Written and read only by the system actor (the ops are system-only).

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

CREATE TABLE IF NOT EXISTS quality_audit_plugin_calls (
  audit_run_id uuid NOT NULL REFERENCES quality_audit_runs (id) ON DELETE CASCADE,
  plugin_slug  text NOT NULL CHECK (plugin_slug ~ '^[a-z][a-z0-9-]{0,119}$'),
  -- `<label>#<sha-256 of the arguments>` (`facts batch 2#9f…`).
  call_key     text NOT NULL CHECK (char_length(call_key) BETWEEN 1 AND 200),
  state        text NOT NULL CHECK (state IN ('running', 'answered')),
  -- The admin process that runs or ran it.
  runner       text NOT NULL CHECK (char_length(runner) BETWEEN 1 AND 200),
  lease_until  timestamptz NOT NULL,
  answer       jsonb NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  answered_at  timestamptz NULL,
  PRIMARY KEY (audit_run_id, plugin_slug, call_key),
  CONSTRAINT quality_audit_plugin_calls_answer CHECK ((state = 'answered') = (answer IS NOT NULL))
);

ALTER TABLE quality_audit_plugin_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE quality_audit_plugin_calls FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS quality_audit_plugin_calls_system ON quality_audit_plugin_calls;
CREATE POLICY quality_audit_plugin_calls_system ON quality_audit_plugin_calls
  USING (caelo_setting_is('caelo.actor_kind', 'system'))
  WITH CHECK (caelo_setting_is('caelo.actor_kind', 'system'));

COMMIT;
