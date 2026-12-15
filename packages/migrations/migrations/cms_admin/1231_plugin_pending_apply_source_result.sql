-- SPDX-License-Identifier: MPL-2.0
--
-- 1231 — a held result of an external source can be proposed for the
-- operator's approval (#1990, CLAUDE.md §11.A).
--
-- A source's result that would empty its table or remove more than half of
-- it is held for a person (migration 1230). The AI cannot decide on it, but
-- it asks: `plugins.propose_apply_source_result` writes a row of the new
-- kind `apply_source_result`, and `plugins.execute_proposal` applies it on
-- the operator's Approve.
--
-- Expand-only (#696): a wider CHECK. The previous release writes no row of
-- the new kind, and such a row is applied in the transaction that follows
-- its proposal, so none waits where an older server would list it.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE plugin_pending_actions DROP CONSTRAINT IF EXISTS plugin_pending_actions_kind_check;
ALTER TABLE plugin_pending_actions
  ADD CONSTRAINT plugin_pending_actions_kind_check
  CHECK (kind IN ('uninstall', 'activate', 'revoke_capability', 'approve_release', 'apply_source_result'));

COMMIT;
