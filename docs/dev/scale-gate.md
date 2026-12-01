# The scale gate

Issue #1267. Caelo must serve 50,000 pages to 20 parallel MCP agents and 5 editors on the smallest Google Cloud install: a db-f1-micro Postgres and a 1-vCPU / 2 GiB admin. The only acceptable limit is real CPU or database capacity, never programmatic blocking. The scale gate measures that promise end to end against a running admin, so a change that makes a request read the whole site or the whole history fails before it ships.

It complements the per-op rows-read test in PR CI (which catches the same class earlier and per operation); the gate catches what only shows under concurrency: pool exhaustion, lock waits, a request that is cheap alone and slow next to nineteen others.

## When it runs

`.github/workflows/scale-gate.yml`:

- **nightly** (02:17 UTC), on `main`;
- on a **pull request with the `perf-gate` label** (and on every push to it while the label is set);
- manually (`workflow_dispatch`).

A release is blocked while the nightly run is red. The JSON report, the markdown table, the admin log and the Postgres log are uploaded as the run's artifact; the table is also in the job summary.

## Environment

| Part | Setting | Why |
|---|---|---|
| Admin | the production build (`apps/admin` `bun run build`) in `oven/bun:1.4.5`, `--cpus=1 --memory=2g` | the Cloud Run admin's size |
| Postgres | `postgres:17-alpine`, `--memory=614m`, `max_connections=100`, `shared_buffers=128MB`, `effective_cache_size=400MB`, `work_mem=4MB` | db-f1-micro (0.6 GB, 100 connections) |
| Postgres CPU | `docker update --cpus=0.2` after the fixture is seeded, before the admin starts (cgroup `cpu.max` = `20000 100000`, checked) | db-f1-micro's CPU share (#1390), see below |
| Lock waits | `deadlock_timeout=100ms`, `log_lock_waits=on` | every wait over 100 ms is logged as `still waiting for`, which the gate counts |
| `pg_stat_statements` | preloaded | so a red run can be diagnosed from the same database |
| `auto_explain` | preloaded; `log_min_duration=2s`, `log_analyze`, `log_buffers`, `log_timing=off`, `log_nested_statements`, `log_format=json` | the plan of every statement over 2 s, with actual rows and buffers per node (#1269): a statement's cost under load and in a local repro can come from different plans. Per-node timing is off because it is what makes analyze expensive on a fifth of a core |
| Postgres log | `logging_collector=on` into `pg-log/postgres.log` (`log_file_mode=0644`), read by the harness; the container's stderr (`postgres-stderr.log`) keeps only the start-up | the collector writes whole messages, so the multi-line plans of concurrent backends never interleave (they do on a plain stderr pipe once a message exceeds `PIPE_BUF`), and no `docker logs` follower lags behind the offsets the harness takes per phase |
| Plugins | every shipped plugin active (the fixture), dev-signed at boot (`NODE_ENV=development`), like the E2E suite | their change consumers, workers and render hooks are part of the load (#1390) |
| Scheduler | `CAELO_SCHEDULER_CLOCK=off`; the load calls `POST /api/internal/scheduler/tick` every 60 s with an internal token (`CAELO_INTERNAL_SECRET`) | like an install's scheduler at its shortest interval (`schedulerIntervalMinutes` 1), so every plugin worker runs during the load |

### The db-f1-micro CPU share

Cloud SQL's `db-f1-micro` is a shared-core machine type (Cloud SQL instance settings: "configured to use a shared-core CPU"). Its Compute Engine counterpart `f1-micro` has a *fractional vCPU of 0.2*, with one vCPU exposed to the guest; shared-core N1 machines may burst above their share for short periods at no extra charge, and Google documents no burst budget for them (Compute Engine, general-purpose machine families, N1 shared-core table). The gate models the **sustained** share: a CFS quota of 20 ms per 100 ms period, no burst. That is what production ran at when it stalled: on 2026-11-03 searchVIU's Cloud SQL CPU utilisation sat flat at 0.20–0.25 while 20 agents worked, and a cached index lookup took 30 ms. A model with bursts would let a short gate run pass on credit that a sustained load does not have.

The cap is applied after seeding, not at `docker run`: the fixture's bulk SQL is not measured, and seeding 50,000 pages at a fifth of a core would cost the job most of its time budget. The admin starts, the plugins' first rebuild and the load run on the capped database.

## Fixture

`scripts/scale-gate/fixture.ts`, size `SCALE_GATE_PAGES` (default 50,000). It refuses to run unless `CAELO_SCALE_GATE_THROWAWAY_DB=1`, and refuses a database that already holds pages.

Structure goes through the real operations: users and their logins, an AI provider row (Live Mode refuses to open without one; the load never calls the model), a mail transport (`email_config.set`, SMTP to a port nothing listens on: newsletter cannot be activated without one, #1332, and the load subscribes nobody), **every shipped plugin** active (`scripts/scale-gate/plugins.ts`, handed to the plugin host as an explicit activation, dependencies first; `scripts/scale-gate-workflow.test.ts` fails when a directory under `packages/plugins/` is missing there), international-site's `en` (default) and `de` (subdirectory), one form (a form module registered with forms `save_forms`), a `news` page type with a categories vocabulary, an article module, a page-query feed module, a video module embedding a third-party player (`youtube-nocookie.com`, so the consent-manager's scans and change consumer have a vendor to judge), one placeholder module per plugin component and page (the `add_plugin_to_page` shape), a mega-menu list type and list with a query node, twenty open chats on the shared draft, one chat per editor, and twenty Power-MCP tokens (`mcp_tokens.create`). Volume is bulk SQL (`generate_series`), because seeding 50,000 pages through `pages.create` would measure `pages.create`.

For N pages:

| Dimension | Amount |
|---|---|
| English pages (published, type `news`) | 0.7·N |
| German variants of the first ones, in variant groups | 0.3·N |
| Article placements, each with its own content instance | N |
| Overview pages with the shared page-query feed | every 50th English page |
| Video placements (third-party iframe), each with its own content instance | about one page in 20 |
| Plugin component placements (auth, comments, forms, newsletter, ratings) | 20 pages each, among the first pages editors open |
| Ratings (cms_public, for the ratings worker) | 3 on every 10th English page |
| Category terms, SEO rows | one per page |
| Staged snapshots of history on the draft branch | 4·N |
| Pending snapshots on the shared draft, spread over 20 chats | 0.4·N |

It writes a JSON file with the editors' session tokens and chats, the MCP tokens, the draft branch, the English pages still without a German variant (the agents' work queue) and the pages editors open. Placement content is in `content_instances` (the legacy `page_module_content` table is not written by any operation any more, so the fixture leaves it empty).

## Load

`scripts/scale-gate/run.ts`, for `--duration` seconds (default 300):

- **20 agents**, one per MCP token, each with its own work session (`POST /api/mcp/session`, `newSession: true`), translating one page at a time with the full context and no batching (#1253 decisions): `inspect_page_render` (read), `create_variant` (write), `set_page_module_content_many` on the new variant (write), all through `POST /api/mcp/tool`.
- **5 editors**, each with a session cookie: open Live Mode on a page (`GET /edit?page=…&chat=…`), preview a page on the shared draft (`GET /edit/preview-by-path/<path>?branch=<draft>`), then preview it again unchanged.

### Think times

Every client waits before each call, as a real one does (`scripts/scale-gate/think.ts`):

- **An agent** waits for its model to write the next tool call. Each wait is one of the measured steps in `scripts/scale-gate/think-times.json`, drawn by a generator seeded per agent (`--think-seed`, default 1267), so two runs of the same build wait alike. The three calls per page depend on each other (the variant needs the read, the content needs the variant), so each one is a step of its own.
- **An editor** pauses before each action, uniformly within `editorPauseSeconds` (5–20 s). That range is an assumption, not a measurement. No install has logged enough Live Edit use to measure it (caelo-cms.com: two previews in 14 days). Replace it once one has.

The agent steps are measured from real model runs: the chat transcripts the real-AI suite uploads (`e2e-livedit-transcripts-*` artifacts of `e2e-livedit.yml`). A step is the gap from its last tool result to the next assistant message of the same chat. Measured on 2026-11-23 over 13 runs and 386 steps, the median is 2.9 s, p75 5.7 s, p90 15.7 s and the mean 5.8 s, with 1.9 tool calls per step. The Power-MCP calls of caelo-cms.com's admin over 60 days (Cloud Run request log, 134 gaps between one client's calls) agree: p75 6.8 s, p90 20 s. Their median of 0.5 s comes from the calls a model sends together in one step. Refresh the file with `scripts/scale-gate/measure-think-times.ts` when the models change.

Why the pauses: without them every client fires its next call the moment the last one answers. 25 such clients need some 40–50 calls a second to stay under the targets, which the smallest install cannot give, and the run then measures how many calls a second it survives rather than the latency twenty agents and five editors see (#1685's measurements). `--no-think` still drops the pauses for a stress run, which never passes the gate (`scripts/scale-gate-workflow.test.ts` keeps it out of the workflow).

Every call has a timeout (`--call-timeout`, default 30 s), so a run against a slow build finishes and records numbers instead of hanging: a timed-out call counts as one sample at the timeout and is counted separately.

Before the load (#1390) the harness refuses to start until `list_plugins` reports every shipped plugin `running`, and (`--settle-consumers`) waits up to `--settle-timeout` (default 900 s) until every plugin change consumer has finished the first rebuild a fresh activation starts with: that rebuild is a one-off over the whole site, and the gate measures the steady state. The wait is reported; not settling in time fails the gate.

During the load it also:

- samples the Postgres container's own cgroup every `--cpu-interval` seconds (default 5) through `docker exec <--pg-container> cat /sys/fs/cgroup/cpu.stat`, and reads the share it runs under from `cpu.max` (`scripts/scale-gate/observe.ts`);
- calls the scheduler tick every `--tick-every` seconds, the first one at once (a worker the due-table has not seen is due then), and records each plugin worker's runs and failures from the tick's answer;
- resets `pg_stat_statements` at the start of the settle wait and again at the start of the load, and reports the 15 statements with the most execution time of each phase (calls, total and mean ms, rows, buffers, the normalised text; JSON `dbStatements.settle` / `.load`, the top ten in the table), so a saturated CPU share names the statements it went to;
- afterwards reads the plans `auto_explain` wrote into the Postgres log during each phase (`scripts/scale-gate/plans.ts`), groups them by statement text and reports the ten with the most logged time per phase: count, total and slowest duration, and the slowest occurrence's plan as a tree with actual rows, loops, buffers, conditions and rows removed by a filter (JSON `slowPlans.settle` / `.load`, collapsed blocks under the table). A statement counts in the phase in which it finished: auto_explain logs it then;
- afterwards reads the admin log written since the preflight for plugin failures: `[plugin-host] <slug> <phase> failed (…)` (a failed load, operation or render, `recordPluginError`), `change consumer of "<slug>" stopped`, and the host-level consumer and heartbeat failures.

## Definitions and SLOs

- **First paint**: the `/edit` HTML document received up to `</html>`, every awaited load done. SvelteKit appends the load's streamed parts (`apps/admin/src/lib/server/edit-streamed.ts`, #1268) to the same response after `</html>`, so the harness stops the clock there and drains the rest untimed.
- **Preview**: the `preview-by-path` response received in full.
- **Unchanged-page preview**: the same preview requested again with no change to that page in between.
- **MCP write / read**: one `/api/mcp/tool` call of a writing / reading tool, until its JSON answer. An agent obeys back-pressure as a real MCP client does (#1375): a 429 ("Caelo is at capacity … Wait N s") is waited out and the same call sent again, and the sample is the whole time until it ran. Each refusal is counted in the table's `refused (429)` column.

| Measurement (p95) | Target |
|---|---|
| `/edit` first paint | < 1 s |
| Preview | < 1.5 s |
| Unchanged-page preview | < 200 ms |
| MCP write | < 1 s |
| MCP read | < 500 ms |

Plus **zero pool-acquire timeouts** (a `PoolAcquireTimeoutError` in the admin log, or a call answering that the pool had no free connection), **zero lock waits over 100 ms** (`still waiting for` in the Postgres log) and, since #1390, **zero plugin failures**: no plugin failure line in the admin log (a plugin's background work failing under load, such as a change consumer whose site-sized read hit the statement timeout and stopped, is exactly what stalled production on 2026-11-03), no failed or timed-out plugin worker run, no failed tick, and the change consumers settled before the load. A failure in an agent's own plugin call is counted here as well as in its measurement. A measurement with no samples, an error, a timeout or a refusal fails too. `--baseline` records without failing (for a run on `main` before a change).

**DB CPU** is reported, not a pass/fail of its own: mean, p95 and max CPUs used over the samples next to the share, the share of samples at ≥ 95 % of it (the database was CPU-bound) and the mean fraction of scheduler periods that hit the quota. A saturated share is what the latency SLOs then fail on; the CPU line says why. The JSON report carries it as `dbCpu`, the plugin side as `plugins` (`failures` per slug, `sampleFailures`, `settleSeconds`, `ticks.workers`).

## Run it locally

Use a throwaway Postgres container, never a database with data you need: the fixture rewrites site settings and the harness writes thousands of rows. Postgres runs in Docker because the CPU share and the CPU readings come from the container's cgroup (cgroup v2; Docker Desktop has it).

```sh
mkdir -p /tmp/sg && mkdir -m 777 /tmp/sg/pg-log
docker run -d --name sg-pg -p 127.0.0.1:5563:5432 --memory=614m -v /tmp/sg/pg-log:/pg-log \
  -e POSTGRES_USER=caelo -e POSTGRES_PASSWORD=pg -e POSTGRES_DB=postgres postgres:17-alpine \
  -c logging_collector=on -c log_directory=/pg-log -c log_filename=postgres.log \
  -c log_file_mode=0644 -c log_rotation_age=0 -c log_rotation_size=0 \
  -c shared_preload_libraries=pg_stat_statements,auto_explain -c max_connections=100 \
  -c auto_explain.log_min_duration=2s -c auto_explain.log_analyze=on -c auto_explain.log_buffers=on \
  -c auto_explain.log_timing=off -c auto_explain.log_nested_statements=on -c auto_explain.log_format=json \
  -c shared_buffers=128MB -c effective_cache_size=400MB -c work_mem=4MB \
  -c maintenance_work_mem=64MB -c deadlock_timeout=100ms -c log_lock_waits=on
export PGHOST=localhost PGPORT=5563 PGPASSWORD=pg POSTGRES_USER=caelo POSTGRES_DB=postgres \
  ADMIN_ROLE_PASSWORD=a PUBLIC_ROLE_PASSWORD=p PUBLIC_STAGING_ROLE_PASSWORD=s \
  ADMIN_DATABASE_URL=postgres://admin_role:a@localhost:5563/cms_admin \
  PUBLIC_ADMIN_DATABASE_URL=postgres://admin_role:a@localhost:5563/cms_public \
  PUBLIC_DATABASE_URL=postgres://public_role:p@localhost:5563/cms_public \
  PUBLIC_STAGING_ADMIN_DATABASE_URL=postgres://admin_role:a@localhost:5563/cms_public_staging \
  PUBLIC_STAGING_DATABASE_URL=postgres://public_staging_role:s@localhost:5563/cms_public_staging \
  CAELO_SECRET_KEK=0000000000000000000000000000000000000000000000000000000000000001 \
  CAELO_INTERNAL_SECRET=scale-gate-internal-secret-0000000000000001
sh packages/migrations/src/bootstrap.sh && bun run db:migrate

CAELO_SCALE_GATE_THROWAWAY_DB=1 SCALE_GATE_PAGES=50000 \
  bun scripts/scale-gate/fixture.ts --out /tmp/sg/fixture.json
docker update --cpus=0.2 sg-pg    # the db-f1-micro share, after seeding

bun run --filter '@caelo-cms/shared' build && bun run --filter '@caelo-cms/mcp-server' build
(cd apps/admin && bun run plugins:build && ORIGIN=http://localhost:4391 bun run build)
(cd apps/admin && PORT=4391 ORIGIN=http://localhost:4391 NODE_ENV=development \
  CAELO_RELEASE_CHECK=off CAELO_UPDATE_SCHEDULER=off CAELO_SCHEDULER_CLOCK=off \
  bun run build/index.js > /tmp/sg/admin.log 2>&1 &)

bun scripts/scale-gate/run.ts --fixture /tmp/sg/fixture.json --base-url http://localhost:4391 \
  --duration 300 --admin-log /tmp/sg/admin.log --pg-log /tmp/sg/pg-log/postgres.log \
  --pg-container sg-pg --tick-every 60 --settle-consumers \
  --report /tmp/sg/report.json --baseline
```

A laptop run cannot pin the admin to one vCPU, so its numbers are better than the gate's; compare runs on the same machine only. A run leaves the variants it created, so re-seeding needs a fresh database (`docker rm -f sg-pg`, then from the top).

## The audit's plugin check at 50,000 pages (#1721)

A Stage audit's plugin check (`docs/quality-checks.md`, "Plugin contributions") makes one call plus one per fact batch, each a report from the audit's job to the admin, under the check's 5-minute ceiling. `scripts/scale-gate/audit-check.ts` measures it on the seeded fixture without the admin server: it starts a real job attempt for an audit of its own, sends every call through the reporting-job path (the token, the schemas, upload parts over 1 MB) to the admin's handler in the same process, and can add a round trip per report (`--rtt-ms`, the job → IAP → admin leg on Google Cloud). It renders the staged pages itself (header menu, hreflang of the page's language group, 40 paragraphs with 5 links, footer), since the fixture builds no Stage. Per run it prints the check's time, the calls and reports, the payload per call and, at concurrency 1, the statements per call.

```sh
CAELO_SCALE_GATE_THROWAWAY_DB=1 PG_SUPERUSER_URL=postgres://caelo:pg@localhost:5563/cms_admin \
  bun scripts/scale-gate/audit-check.ts --concurrency 1,2,4,8 --rtt-ms 0,100 --out /tmp/sg/audit.json
```

It runs every active plugin that contributes findings, one after the other as a full audit asks them (`--slugs a,b` for some), and prints per plugin its broker calls by operation, its database statements and their execution time; `--seo-mapping` maps a page type to a schema type first, so the seo plugin's structured-data rules read every batch's page types.

`--legacy-call` runs a tree from before #1721 (the before half of a comparison; copy the script into it). Measured on 2026-11-25 (M3 Pro, Bun 1.4.4, local Postgres 17 without the CPU cap, the job and the admin in one process), international-site, 50,000 pages in 15,000 language groups, 500 batches of 100:

| | before (main ad4754b5c) | after, 1 at a time | after, 4 at a time |
|---|---|---|---|
| check, no added round trip | 302.6 s | 129.6 s | 123.5 s |
| check, 100 ms per report | 450.8 s | 224.5 s | 127.4 s |
| calls / reports (upload parts) | 501 / 3,010 (2,509) | 501 / 1,507 (1,006) | 502–505 / 1,513 |
| first call payload | 3.65 MB | 3.65 MB | 3.65 MB |
| batch call payload, mean | 4.96 MB | 1.31 MB | 1.31 MB |
| sent in all | 2.77 GB | 0.75 GB | 0.75 GB |
| statements per batch call (reports included) | 233 | 193 | — |

The findings were the same in every run (15,004 before filing, one hash). A batch call's payload is now its facts (about 13 KB per page) and its own pages; the page list goes once, with the first call. With 2 at a time the check took 142 s (100 ms) and 173 s (no round trip), with 8 172 s and 179 s: past 4 the admin answered some reports busy and the job sent them again, which is why the check runs at most 4 at once (`PLUGIN_AUDIT_BATCH_CONCURRENCY`). Without a round trip one process does both sides, so concurrency gains little here; on Google Cloud the job and the admin are separate machines. Not measured: the db-f1-micro CPU share and a Cloud Run admin with one vCPU.

## Collections: the search engine at 50,000 pages (#1652)

The collection engine (`packages/collection-index`, `plugin-collections.md`) has its own harness, since it runs without the admin: `bun run packages/collection-index/bench/run.ts` (`BENCH_PAGES`, default 50,000 synthetic pages: Zipf-distributed vocabulary, 70 % English, 30 % German, log-normal page length with a median of 550 words, shared blocks). Measured on one core (M3 Pro, Bun 1.4.4), with segment format 3 (#1777, 2026-11-27):

| Measure | Value | Target |
|---|---|---|
| Full build, streamed to disk | 124 s (403 pages/s), peak heap growth 1.2 GB | inside the index job's 4 GiB |
| Index on disk | 346 MB in 10,091 files (6,878 store blocks of about 64 KiB), largest term shard 0.2 MB | — |
| Warm query, words (1,500 queries) | p50 1.7 ms, p95 7.5 ms, p99 9.9 ms | p95 < 30 ms |
| Warm query, search as you type | p50 3.1 ms, p95 15.5 ms | p95 < 30 ms |
| Cold query, object store (30 ms per file) | p50 133 ms, p95 226 ms; 18–21 files, 1.8–2.0 MB | first query < 300 ms |
| Answer, 10 hits with snippets | 4.6 KB before compression | < 10 KB |
| Delta of 1 / 100 / 1,000 changed pages | 0.31 s / 0.57 s / 2.9 s; 0 / 1.7 / 10 MB written | per Stage, seconds |
| Fully cached index in memory | 235 MB of heap | more than the gateway's 128 MiB cache: the hot part stays, the rest is read on demand |

Before format 3 the same harness measured 4,776 files, 2.2–2.4 MB per cold query, and a cache whose budget undercounted parsed store files six times (#1780).

Semantic search adds the query embedding in WebAssembly (about 10 ms on an unloaded M3 with the default model; the model's load is 0.58 s, `docs/dev/embedding-models.md`) and, for a first index, about 35 minutes of embedding on 4 vCPUs at 50,000 pages. A query the release knows (#1785) needs no embedding. Details: `packages/collection-index/bench/semantic-results.md`.

**Vector recall** (`bun run packages/collection-index/bench/partitions.ts real|synthetic`, #1783): the default model's vectors, 200 held-out queries embedded as queries, against the exhaustive int8 ranking.

| Set | Search | Recall@10 | p50 |
|---|---|---|---|
| real: this repository's Markdown and searchVIU's sections, 6,643 passages | flat, 200 candidates (before #1783) | 0.951 | 0.6 ms |
| | flat, default (15 % of the segment) | 0.999 | 2.4 ms |
| | partitioned, 16 lists, default probe (all 16) | 1.000 | 3.5 ms |
| synthetic: the bench corpus's sections, 49,800 passages | flat, 200 candidates (before #1783) | 0.592 | 1.3 ms |
| | flat, 1,000 candidates | 0.873 | 2.9 ms |
| | flat, default (5,000, the cap) | 0.987 | 10.6 ms |
| | partitioned, 49 lists, probe 8 / 16 (default) / 24 / 32 | 0.909 / 0.983 / 0.997 / 0.999 | 5.8 / 11.6 / 16.7 / 22.4 ms |

The binary codes alone are coarse: a fixed 200 candidates lost two fifths of the top 10 at 49,800 passages. Flat segments therefore rescore a share of themselves, and a segment from 32,768 vectors on is partitioned and probes a quarter of its lists (at least 16). A seeded random rotation before binarisation (the RaBitQ idea) was tried and found fewer neighbours on both sets. Not yet measured: real text at 500,000 passages (a 50,000-page site); the synthetic set's nonsense words leave neighbours with small margins, so it is the harder case of the two.

**The whole search operation** has its own PR CI guard, `packages/plugin-host/src/collection-scale-guard.test.ts` (#1779): a cold search with link texts and vectors on 4,000 pages, 12,000 link texts and 12,000 passages reads 2 files in 1 round when each collection is one pack, and 32 files (1.16 MB) in 5 rounds with segments cut into files; before #1777 it read 92 files (1.30 MB) in 6 rounds. The engine's guard `packages/collection-index/src/scale-guard.test.ts` measures `searchText` alone: on 4,000 pages 9 files and 0.48 MB at p95, against bounds of 20 files and 1 MB. A change that reads more must say why here.

On a Cloud Run gateway with one vCPU (searchviu.com, 322 pages with link texts and semantic search, 2026-11-26, before #1745's warm-up): the first search of a cold instance took 11 s (the query model's load and about 130 files read one by one from the store), each later new query 0.6–0.7 s (11–27 files it had not read yet), one fully cached 29 ms on an M3. With #1777 that index is one pack per collection, the model's load is a third of what it was, and the popular queries' vectors come with the release. The first search there is to be measured once a release ships it, and so is whether Firebase Hosting's CDN keeps the cacheable answers and release keys (`docs/dev/firebase-hosting-behaviour.md`).

## A full audit on a busy database (#1839)

`scripts/scale-gate/audit-attempts.ts` runs one whole Stage audit on the seeded fixture through its job's attempts: it stages the fixture's published pages on a local origin (`staged-site.ts` renders them as `audit-check.ts` does), queues a full audit (Lighthouse included, as every Stage outside a chat), and runs the attempts in this process through the real report handler until the audit ends: core's checks, every active plugin's check, and a Lighthouse stand-in that takes `--lighthouse-ms` and reads nothing. Every operation first waits for one of `--db-slots` shared database slots and holds it `--db-ms`, so concurrent work queues as on a fifth of a CPU, and the plugin call budget (`--budget-ms`, 60 s in production) scales to the local speed. Per attempt it prints how it ended, its time, the operations, the plugins' broker calls and the statements with their execution time.

```sh
CAELO_SCALE_GATE_THROWAWAY_DB=1 SCALE_GATE_PAGES=331 bun scripts/scale-gate/fixture.ts --out /tmp/sg/fixture.json
CAELO_SCALE_GATE_THROWAWAY_DB=1 PG_SUPERUSER_URL=postgres://caelo:pg@localhost:5563/cms_admin \
  bun scripts/scale-gate/audit-attempts.ts --db-ms 300 --budget-ms 5000 --lighthouse-ms 0 --out /tmp/sg/attempts.json
```

The script also runs on a tree from before #1839 (copy it and `staged-site.ts` there). Measured on 2026-12-01 (M3 Pro, Bun 1.4.4, local Postgres 17), 331 pages in 99 language groups, every shipped plugin active, the seo plugin mapping a page type:

| | before (main 3aa547236) | after |
|---|---|---|
| no added load: attempts, time | 1, 1.3 s | 1, 1.2 s |
| no added load: operations, plugin broker calls, statements, statement time | 224, 156, 1,597, 230 ms | 246, 156, 1,697, 290 ms |
| `--db-ms 40 --budget-ms 2000 --lighthouse-ms 3000` | errored in attempt 1, 13.1 s (`plugin "international-site" (facts batch 1) did not finish within 2000 ms`): the late answers came in before the attempt ended, so the timeouts were recorded as the audit's failure | completed in attempt 2, 18.8 s; plugin broker calls 146 + 13; Lighthouse once |
| `--db-ms 300 --budget-ms 5000 --lighthouse-ms 0` | errored after 3 attempts, each deferred on `plugin-findings`, 102 s; plugin broker calls 44 + 44 + 44, the same calls every time, never past international-site's first call | completed in attempt 3, 117 s; plugin broker calls 44 + 115 + 3, every call once |

The extra operations without load are the ledger's claim and record of each of the 11 plugin calls; the extra statement time is mostly the recorded answers. Under load the before half reproduces the production pattern: the same plugin work in every attempt, until the attempts run out.

A run leaves its audit rows; the next run's Stage supersedes them. An integration test run with `CAELO_TEST_DB_RESET=1` empties the fixture: seed it again first.


## The audit on the content feed (#1843)

`scripts/scale-gate/audit-feed.ts` measures a Stage audit with the plugins' page checks on the content feed, on the same seeded fixture, in three steps: `catch-up` (the first Stage fills the staged page store through the generator's own collector, then the subscribers' full passes deliver every page: what activation costs, once), `stage` (a Stage that changed `--changed` pages: what each later Stage's delivery costs) and `audit` (one full audit through its job, as `audit-attempts.ts` runs it). Per step it prints the operations, the audit's reports by plugin and label, the core operations each plugin called through the broker, and the statements with their execution time.

```sh
CAELO_SCALE_GATE_THROWAWAY_DB=1 SCALE_GATE_PAGES=331 bun scripts/scale-gate/fixture.ts --out /tmp/sg/fixture.json
CAELO_SCALE_GATE_THROWAWAY_DB=1 PG_SUPERUSER_URL=postgres://caelo:pg@localhost:5563/cms_admin \
  CAELO_COLLECTIONS_STAGING_STORE=file:///tmp/sg/coll/staging CAELO_COLLECTIONS_LIVE_STORE=file:///tmp/sg/coll/live \
  bun scripts/scale-gate/audit-feed.ts --changed 5 --out /tmp/sg/audit-feed.json
```

Measured on 2026-12-01 (M3 Pro, Bun 1.4.4, local Postgres 17, no added load), 331 pages in two languages, every shipped plugin active, the seo plugin mapping a page type; before = `audit-attempts.ts --lighthouse-ms 0` on main aa2e1eab4, each tree on a freshly created and seeded database:

| The audit | before (main) | after (wave 2) |
|---|---|---|
| operations, statements, statement time | 251, 1,722, 277 ms | 237, 1,644, 301 ms |
| seo: audit calls, its broker calls | 3 (`pages` + 2 fact batches), 10 | 1 (`site`) + 1 stored-findings read, 4 |
| site-search, site-assistant, forms: audit calls | 1 each (`pages`) | 1 each (`site`) |
| international-site, consent-manager (not moved yet) | 5 and 1 calls, 103 and 43 broker calls | the same |

| The feed (after only) | operations | statements, time | seo, site-search broker calls |
|---|---|---|---|
| catch-up: first Stage + full passes, 331 pages | 158 | 1,435, 874 ms | 28, 18 |
| a Stage with 5 changed pages | 35 | 238, 31 ms | 4, 5 |

The seo plugin's page checks no longer run in the audit: they run where its pages are delivered, once per changed page, and the audit reads what they found; its checks across pages are one call per audit, whatever the number of attempts (the call ledger). What still dominates the audit's plugin cost is the two plugins on the older path; waves 3 and 4 move them.
