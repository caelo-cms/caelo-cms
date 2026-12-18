#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
#
# perf/stage-cloud-bounds — the stage-time fixture as dumps, for a scratch
# install's Cloud SQL: seeding it in place took 11 h 16 min on db-f1-micro
# (2026-12-17), a restore of these takes minutes
# (docs/dev/stage-pipeline.md, section 14, "A seed by dump and restore").
#
#   scripts/scale-gate/seed-dump.sh <out dir> [pages, default 50000]
#
# Run it from a checkout of the release the scratch install runs: its
# migrations make the schema the dumps hold, and a restore refuses a
# release whose migrations differ (the dump's __drizzle_migrations names
# them). The database is Postgres 16 in a container of its own (Cloud
# SQL's version, so the dumps restore with its pg_restore), seeded with
# the stage-time measurement's fixture (searchVIU's history shape and
# chrome, 14 KB articles, no plugin), vacuumed, then dumped:
# <out>/cms_admin.dump, cms_public.dump, cms_public_staging.dump (custom
# format) and <out>/fixture.json (the MCP tokens and pages the scenarios
# drive; its tokens are the fixture's, valid on the install the dumps go
# to). Needs Docker, Bun and the repository's dependencies; writes nothing
# else and removes its container at the end.

set -eu
out=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
pages=${2:-50000}
name=caelo-seed-dump-$$
port=$((50000 + $$ % 10000))
mkdir -p "$out"

export POSTGRES_USER=caelo POSTGRES_PASSWORD=seed_dump_superuser POSTGRES_DB=postgres
export PGHOST=127.0.0.1 PGPORT=$port PGPASSWORD=$POSTGRES_PASSWORD PGUSER=$POSTGRES_USER
export ADMIN_ROLE_PASSWORD=seed_admin PUBLIC_ROLE_PASSWORD=seed_public PUBLIC_STAGING_ROLE_PASSWORD=seed_public_staging
export ADMIN_DATABASE_URL="postgres://admin_role:seed_admin@127.0.0.1:$port/cms_admin"
export PUBLIC_ADMIN_DATABASE_URL="postgres://admin_role:seed_admin@127.0.0.1:$port/cms_public"
export PUBLIC_DATABASE_URL="postgres://public_role:seed_public@127.0.0.1:$port/cms_public"
export PUBLIC_STAGING_ADMIN_DATABASE_URL="postgres://admin_role:seed_admin@127.0.0.1:$port/cms_public_staging"
export PUBLIC_STAGING_DATABASE_URL="postgres://public_staging_role:seed_public_staging@127.0.0.1:$port/cms_public_staging"
export PG_SUPERUSER_URL="postgres://caelo:seed_dump_superuser@127.0.0.1:$port/cms_admin"
# The fixture seals its AI provider and mail transport with this key; the
# install has its own, so those two rows stay sealed there (a Stage reads
# neither). Never an install's key.
export CAELO_SECRET_KEK=0000000000000000000000000000000000000000000000000000000000000001
export CAELO_SCALE_GATE_THROWAWAY_DB=1 SCALE_GATE_PAGES=$pages

docker run -d --name "$name" -p "127.0.0.1:$port:5432" --shm-size=256m \
  -e POSTGRES_USER -e POSTGRES_PASSWORD -e POSTGRES_DB \
  mirror.gcr.io/library/postgres:16-alpine \
  -c shared_buffers=512MB -c maintenance_work_mem=256MB -c max_wal_size=8GB >/dev/null
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
i=0
until docker exec "$name" pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -lt 90 ] || { echo "seed-dump: Postgres did not start"; exit 1; }
  sleep 1
done
sh packages/migrations/src/bootstrap.sh >/dev/null
bun run db:migrate >/dev/null
bun scripts/scale-gate/fixture.ts --out "$out/fixture.json" \
  --history searchviu --history-factor 0.1 --plugins none --header-menu --article-kb 14
for db in cms_admin cms_public cms_public_staging; do
  docker exec "$name" psql -X -q -U "$POSTGRES_USER" -d "$db" -c "VACUUM (ANALYZE)"
  docker exec "$name" pg_dump -U "$POSTGRES_USER" -Fc -Z 6 -d "$db" > "$out/$db.dump"
done
# What the target install's cms_admin must hold before the restore: the same.
docker exec "$name" psql -X -At -U "$POSTGRES_USER" -d cms_admin \
  -c "SELECT 'migrations applied: ' || count(*) FROM __drizzle_migrations"
ls -l "$out"
