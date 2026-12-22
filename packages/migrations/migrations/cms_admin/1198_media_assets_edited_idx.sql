-- SPDX-License-Identifier: MPL-2.0
-- caelo:no-transaction
--
-- 1198 — the images a build dates pages by (review of #2001).
--
-- `readSiteContentTimes` (static-generator `content-times.ts`, #1972) reads
-- once per build every live image with a date (`updated_at`, migration
-- 1193): `deleted_at IS NULL AND updated_at IS NOT NULL`. No index had that
-- predicate. So the planner walked one of the partial live-row indexes and
-- applied the date as a filter, or read it as a bitmap with that filter,
-- depending on the statistics the earlier statements left. The query index
-- gate refuses the second (`enable_seqscan=off`), so it passed or failed
-- with the order of a shard's files. This index holds exactly those rows,
-- so the read takes them with no filter. It leads with the date, the
-- column the filter names: on a near-empty table, where the planner may
-- still walk another index, the gate reads the plan as a cost tie, not as
-- a missing index (`scripts/query-index-gate/analyze.ts`).
--
-- Built CONCURRENTLY outside a transaction (`caelo:no-transaction`, as in
-- 1173): every upload and every alt text edit writes media_assets. Dropped
-- first, because an interrupted CONCURRENTLY build leaves an INVALID index
-- that `IF NOT EXISTS` would keep.
--
-- Expand-only: an index. v0.12.33 runs the same statement and may use it.

DROP INDEX CONCURRENTLY IF EXISTS media_assets_edited_idx;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY media_assets_edited_idx
  ON media_assets (updated_at) WHERE deleted_at IS NULL AND updated_at IS NOT NULL;
