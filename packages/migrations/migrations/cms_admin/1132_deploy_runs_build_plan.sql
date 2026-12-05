-- SPDX-License-Identifier: MPL-2.0
--
-- 1132 — how a Stage was planned, on its run (review of #1927;
-- docs/dev/build-record.md).
--
-- A Stage builds only the pages its changes reach, or every page with a
-- named cause (no record yet, a release, a kind the Stage does not follow
-- page by page, a request to build everything again). The run keeps that
-- plan, so the Publish live review and Settings → Deployments can say why
-- every page was built. Null: a build that is no Stage, or one from before.

ALTER TABLE deploy_runs ADD COLUMN IF NOT EXISTS build_plan jsonb NULL
  CHECK (build_plan IS NULL OR jsonb_typeof(build_plan) = 'object');
