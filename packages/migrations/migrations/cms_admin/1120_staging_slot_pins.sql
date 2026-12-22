-- SPDX-License-Identifier: MPL-2.0
--
-- 1120 — a Publish live pins only the staging slot it copies (#1877).
--
-- On gcp a Publish live copies the staged build out of the staging slot it
-- was staged in (`_slots/a` or `_slots/b` of the staging bucket). Until now
-- it held the `staging-publication` lease while it copied, so it waited for
-- any running Stage and every Stage waited for it, although a Stage fills
-- the slot staging does NOT serve and only rarely the one being copied.
-- Each slot gets a lease of its own instead:
--
--   deploy_leases 'staging-slot-a' / 'staging-slot-b' — which run is
--     writing or reading that slot right now. A Stage that fills a slot
--     holds its lease from before its upload opens until its run is
--     recorded; a Publish live holds the lease of the slot it copies. A
--     Stage into the other slot never waits for a Publish live.
--
-- Expand-only: a wider CHECK and two new rows. The previous release never
-- reads them; its Stages, which take no slot lease, keep ordering
-- themselves by the staging-publication lease, and a copy whose object
-- changed underneath fails on its CRC32C check (static-publisher-gcs.ts).

BEGIN;
SET LOCAL caelo.actor_kind = 'system';

ALTER TABLE deploy_leases DROP CONSTRAINT IF EXISTS deploy_leases_name_check;
ALTER TABLE deploy_leases
  ADD CONSTRAINT deploy_leases_name_check
  CHECK (name IN ('staging-publication', 'live-release', 'staging-slot-a', 'staging-slot-b'));

INSERT INTO deploy_leases (name) VALUES ('staging-slot-a'), ('staging-slot-b')
  ON CONFLICT (name) DO NOTHING;

COMMIT;
