#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
#
# Epic #1872 — start the admin under test for stage-time.yml's scenarios:
# the production build in mirror.gcr.io/oven/bun:1.4.5 (the generator runs as its child
# in the same container), self-hosted, with local output and collection
# stores on disk. Its log is appended to stage-time/admin.log, and the
# script returns once the admin answers.
#
#   scripts/scale-gate/stage-time-admin.sh <container> [docker run options…]
#
# The options carry the caps (`--cpus=1 --memory=2g`). BUN_OPTIONS passes
# through when it is exported (a CPU profile: Bun reads it in the admin
# and in every generator it spawns); unset, `-e` passes nothing.
# STAGE_TIME_ADMIN_BUILD names the admin's build directory under
# apps/admin (default `build`). Run from the root of the checkout whose
# admin it starts (stage-time.yml `baseline`: the baseline's worktree, with
# stage-time/ bound into it) with the job's environment.

set -eu
name=$1
shift
mkdir -p stage-time
docker run -d --name "$name" --network host "$@" -e BUN_OPTIONS \
  -v "$PWD":/workspace -w /workspace/apps/admin \
  -e ADMIN_DATABASE_URL -e PUBLIC_ADMIN_DATABASE_URL -e PUBLIC_DATABASE_URL \
  -e PUBLIC_STAGING_ADMIN_DATABASE_URL \
  -e CAELO_SECRET_KEK -e CAELO_INTERNAL_SECRET -e ORIGIN -e PORT=4391 -e NODE_ENV=development \
  -e CAELO_PROVIDER=self-hosted -e CAELO_OUTPUT_ROOT=/workspace/stage-time/site \
  -e CAELO_SKIP_STAGING_SERVE_CHECK=1 \
  -e CAELO_COLLECTIONS_STAGING_STORE=file:///workspace/stage-time/collections/staging \
  -e CAELO_COLLECTIONS_LIVE_STORE=file:///workspace/stage-time/collections/live \
  -e CAELO_RELEASE_CHECK=off -e CAELO_UPDATE_SCHEDULER=off -e CAELO_SCHEDULER_CLOCK=off \
  -e CAELO_SEARCH_NOTIFY=off \
  mirror.gcr.io/oven/bun:1.4.5 bun run "${STAGE_TIME_ADMIN_BUILD:-build}/index.js"
docker logs -f "$name" >> stage-time/admin.log 2>&1 &
# Booting on the capped database takes longer: up to five minutes.
i=0
while [ "$i" -lt 300 ]; do
  curl -sf -o /dev/null "$ORIGIN/login" && break
  i=$((i + 1))
  sleep 1
done
curl -sf -o /dev/null "$ORIGIN/login"
