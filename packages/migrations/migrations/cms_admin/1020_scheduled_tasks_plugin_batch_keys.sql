-- SPDX-License-Identifier: MPL-2.0
--
-- 1020 — scheduled plugin batches get a due-table key.
--
-- A batch a plugin declares with a `schedule` trigger is a tick task keyed
-- `plugin-batch:<slug>/<operation>` (admin-core plugin-batches/triggers.ts).
-- 0550's CHECK only knew `core:` and `plugin:` keys, and the tick checks
-- every key against the same rule before it claims one, so no scheduled
-- batch ever ran: site-search's `learn` and site-assistant's `gaps` ran
-- only when someone started them by hand.
--
-- The batch key keeps its own prefix instead of borrowing `plugin:`: a
-- worker may be called anything a batch operation may, so
-- `plugin:<slug>/<operation>` could be a worker's key too, and the two
-- would share one row and one cadence. The operation part follows the
-- worker name's rule (no `/`, no control character, at most 120).
--
-- Constraint-only change on a small table of runtime bookkeeping (one row
-- per task), exempt from the change journal like 0550.

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

-- No IF EXISTS: 0550's inline CHECK carries Postgres' generated name, and
-- if it did not, the old rule would stay beside the new one and keep
-- refusing batch keys. Failing here is the loud way to find that.
ALTER TABLE scheduled_tasks DROP CONSTRAINT scheduled_tasks_task_key_check;
ALTER TABLE scheduled_tasks
  ADD CONSTRAINT scheduled_tasks_task_key_check
  CHECK (task_key ~ '^(core:[a-z0-9_-]{1,80}|plugin(-batch)?:[a-z][a-z0-9-]{0,119}/[^[:cntrl:]/]{1,120})$');

COMMIT;
