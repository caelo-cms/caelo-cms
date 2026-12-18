-- SPDX-License-Identifier: MPL-2.0
--
-- 1243 — epic #1872: the capacity ledger books a Stage's render tasks.
--
-- A Stage that renders enough pages runs them in the tasks of one execution
-- of the render job (provisioning render-job-setup.ts, admin-core
-- stage/pipeline/cloud-run-shard-launcher.ts). Like every execution Caelo
-- starts, it books its vCPU in the ledger first (#1776, migration 0920):
-- one booking per run with as many tasks as the run has shards, class
-- `immediate`, with a lease the launcher renews while it waits for the
-- tasks. It is none of the roles the ledger had: not a reporting job's
-- lead (no `reporting_jobs` row ends it), not a helper, not a Lighthouse
-- batch (it books nothing out of a quality check's share) and not a capture
-- (one task, counted together as screenshots). So `role` takes one more
-- value, `render`.
--
-- Expand-only: the CHECK admits a value more. A previous release writes
-- none and reads a `render` row as vCPU in use until its lease passes and
-- the sweep takes it (job_capacity.sweep deletes by lease, whatever the
-- role).

BEGIN;

SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE job_capacity_bookings
  DROP CONSTRAINT IF EXISTS job_capacity_bookings_role_check;
ALTER TABLE job_capacity_bookings
  ADD CONSTRAINT job_capacity_bookings_role_check
  CHECK (role IN ('lead', 'helper', 'lighthouse', 'capture', 'render'));

COMMIT;
