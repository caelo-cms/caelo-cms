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

Structure goes through the real operations: users and their logins, an AI provider row (Live Mode refuses to open without one; the load never calls the model), a mail transport (`email_config.set`, SMTP to a port nothing listens on: newsletter cannot be activated without one, #1332, and the load subscribes nobody), **every shipped plugin** active (`scripts/scale-gate/plugins.ts`, handed to the plugin host as an explicit activation, dependencies first; `scripts/scale-gate-workflow.test.ts` fails when a directory under `packages/plugins/` is missing there), international-site's `en` (default) and `de` (subdirectory), one form (a form module registered with forms `save_forms`), a `news` page type with a categories vocabulary, an article module, a page-query feed module, a video module embedding a third-party player (`youtube-nocookie.com`, so the consent-manager's scans and change consumer have a vendor to judge), one placeholder module per plugin component and page, a mega-menu list type and list with a query node, twenty open chats on the shared draft, one chat per editor, and twenty Power-MCP tokens (`mcp_tokens.create`). Volume is bulk SQL (`generate_series`), because seeding 50,000 pages through `pages.create` would measure `pages.create`.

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

`--history searchviu` seeds a real install's content and history instead of the last two rows (below, "A real install's history").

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

## A real install's history (#1852)

The fixture's own history is page snapshots on the shared draft. A real site's history is made of other things, and on 2026-12-01 they stalled searchVIU's db-f1-micro twice at 362 pages: every query slowed until the 60 s statement timeout hit previews and sign-in. `fixture.ts --history searchviu` seeds that site's shape instead (`packages/admin-core/src/__tests__/rows-read/history-shape.ts`), scaled by the page count and by `--history-factor` (1 = searchVIU's history per page):

| Per page | searchVIU, 362 pages |
|---|---|
| Content instances (four sections of eight cards besides the article) | 37 |
| Snapshot headers | 143 (51,927) |
| of them main-line plugin writes, which no Stage ever closes | 51 (18,377) |
| of them main-line Stage merges, each recording about 125 content-instance states | 1.2 (418) |
| of them the shared draft's staged history, mostly content-instance edits | 82 (29,517) |
| of them pending on the shared draft | 0.15 (52) |
| of them pending plugin rows on an isolated branch, written outside any chat | 6.5 (2,362) |
| Content-instance states | 167 (60,569) |
| Plugin row states (two thirds one report of 204 rows, rewritten at every Stage) | 93 (33,809) |

```sh
CAELO_SCALE_GATE_THROWAWAY_DB=1 SCALE_GATE_PAGES=362 \
  bun scripts/scale-gate/fixture.ts --out /tmp/sg/fixture.json --history searchviu --history-factor 1
```

Two scripts measure the database work on it, per call and per flow, from `pg_stat_statements` (reset right before): statements, rows returned, buffers touched, temp bytes written and execution time. A flow's buffers are the blocks of the site's tables it touched instead ("What a flow's buffers count" below). Neither needs the CPU cap: on a laptop they compare counts, not time.

- `scripts/scale-gate/profile-ops.ts` runs the call shapes of the rows-read test's registry in this process. Seed the same site with a short and a long history (`--history-factor 0.1` and `1`), keep the first run's `--out` and pass it to the second as `--baseline`: an operation whose numbers follow the factor reads the history.
- `scripts/scale-gate/profile-flows.ts` drives a running admin one flow at a time: an editor's page load, a preview, an agent's reads, an edit turn, a translation step (`create_variant`), the scheduler tick and a Stage (merge, staging build, finish). Per flow it also lists the statements with the most buffers, the tables read sequentially and the statements planned above `jit_above_cost` (from `EXPLAIN (GENERIC_PLAN)`). Start the admin as in "Run it locally", with `CAELO_OUTPUT_ROOT` on a scratch directory and `CAELO_SKIP_STAGING_SERVE_CHECK=1` so the Stage builds locally.

```sh
bun scripts/scale-gate/profile-flows.ts --fixture /tmp/sg/fixture.json \
  --base-url http://localhost:4391 --out /tmp/sg/flows.json [--baseline /tmp/sg/flows-before.json]
```

Measured on 2026-12-01 (M3 Pro, Bun 1.4.4, local Postgres 17 with shared_buffers 128 MB, work_mem 4 MB, random_page_cost 4, no CPU cap, the admin's production build). Each flow ran alone; "database ms" is execution time on a shared laptop and only says which flow is heavy. Counts repeat within about 10 % between runs: a write wakes the plugins' change consumers, and their statements are counted in the flow they fall into. The Stage is the first one after seeding, so every observer writes a row per page.

362 pages, 51,900 snapshot headers (searchVIU's shape), before → after #1852:

| Flow | statements | rows | buffers | database ms |
|---|---|---|---|---|
| editor page load (3 pages) | 1,086 → 1,080 | 2,950 → 2,659 | 10,472 → 7,716 | 244 → 125 |
| notifications and open changes (the editor's side panels) | 43 → 43 | 50 → 50 | 106 → 106 | 4 → 4 |
| preview on the draft (3 pages, first render) | 1,377 → 1,377 | 1,874 → 1,874 | 3,334 → 3,465 | 66 → 40 |
| preview on the draft (the same 3 pages again) | 1,323 → 1,323 | 871 → 871 | 1,786 → 1,796 | 28 → 17 |
| agent reads (context, page list, one page) | 719 → 704 | 17,719 → 17,629 | 16,588 → 3,623 | 210 → 180 |
| agent edit turn (3 content writes, 1 page write) | 811 → 809 | 611 → 598 | 5,327 → 4,782 | 114 → 119 |
| agent translation step (create_variant + content) | 4,500 → 4,020 | 5,768 → 5,466 | 48,100 → 46,642 | 574 → 531 |
| scheduler tick | 782 → 782 | 526 → 526 | 1,529 → 1,537 | 49 → 33 |
| Stage (merge, staging build, finish) | 7,165 → 7,195 | 64,373 → 64,743 | 124,587 → 108,377 | 1,351 → 1,243 |

3,620 pages, 519,000 snapshot headers (the same history per page), before → after #1852:

| Flow | statements | rows | buffers | database ms |
|---|---|---|---|---|
| editor page load (3 pages) | 1,086 → 1,080 | 2,932 → 2,659 | 13,367 → 10,055 | 92 → 44 |
| notifications and open changes (the editor's side panels) | 43 → 43 | 50 → 50 | 108 → 105 | 4 → 7 |
| preview on the draft (3 pages, first render) | 1,397 → 1,397 | 10,447 → 10,447 | 19,000 → 18,772 | 68 → 54 |
| preview on the draft (the same 3 pages again) | 1,323 → 1,323 | 871 → 871 | 4,075 → 3,689 | 14 → 15 |
| agent reads (context, page list, one page) | 727 → 727 | 168,503 → 168,567 | 164,548 → 35,980 | 2,517 → 2,428 |
| agent edit turn (3 content writes, 1 page write) | 874 → 874 | 1,211 → 1,211 | 8,198 → 7,886 | 244 → 234 |
| agent translation step (create_variant + content) | 5,037 → 4,013 | 6,443 → 5,641 | 74,119 → 68,389 | 934 → 564 |
| scheduler tick | 1,694 → 1,694 | 1,666 → 1,666 | 2,547 → 2,517 | 102 → 50 |
| Stage (merge, staging build, finish) | 47,241 → 47,173 | 611,848 → 613,149 | 1,177,983 → 1,002,117 | 10,524 → 7,404 |

After #1852 by size, and a straight line through the two sizes to 50,000 pages (an extrapolation, not a measurement):

| Flow | statements at 362 / 3,620 / 50,000 | buffers at 362 / 3,620 / 50,000 |
|---|---|---|
| editor page load (3 pages) | 1,080 / 1,080 / 1,080 | 7,716 / 10,055 / 43,352 |
| notifications and open changes (the editor's side panels) | 43 / 43 / 43 | 106 / 105 / 91 |
| preview on the draft (3 pages, first render) | 1,377 / 1,397 / 1,682 | 3,465 / 18,772 / 236,678 |
| preview on the draft (the same 3 pages again) | 1,323 / 1,323 / 1,323 | 1,796 / 3,689 / 30,637 |
| agent reads (context, page list, one page) | 704 / 727 / 1,054 | 3,623 / 35,980 / 496,605 |
| agent edit turn (3 content writes, 1 page write) | 809 / 874 / 1,799 | 4,782 / 7,886 / 52,074 |
| agent translation step (create_variant + content) | 4,020 / 4,013 / 3,913 | 46,642 / 68,389 / 377,973 |
| scheduler tick | 782 / 1,694 / 14,677 | 1,537 / 2,517 / 16,468 |
| Stage (merge, staging build, finish) | 7,195 / 47,173 / 616,289 | 108,377 / 1,002,117 / 13,725,156 |

What the tables say:

- **The history is not the largest cost.** With a tenth of the history (`--history-factor 0.1`) the same 362 pages cost 82 to 96 % of the buffers per flow, and the same statements. What a fifth of a core cannot carry is the work per flow: a Stage is 7,200 statements at 362 pages, one `create_variant` with one content write 4,000 to 5,000.
- **A Stage grows with the site**, by design (a full rebuild): 12 statements and 270 buffers per page here. The pending changes grow with the site in this fixture too (0.15 pending headers per page, 6.5 pending plugin rows per page on the isolated branch), which is what the request flows' buffers follow.
- **Rows returned by "agent reads"** were `content_instances.list` without a limit (the AI tool `list_content_instances`): every instance of the site in one answer (#1269). Since #1853 the tool pages it off an index (`order: "shared-first"`, migration 1172: named instances first) and counts each row's pages up to a cap, so a call reads what it returns; at 3,620 pages the unbounded call had failed on the transaction's idle timeout.
- 50,000 pages with this history per page are 7 million snapshot headers and about 26 GB; the largest size measured is 3,620 pages (1.5 GB).

Since #1852 Caelo's own connections run with `jit = off` and `max_parallel_workers_per_gather = 0` whatever the server's defaults are (`CONNECTION_SETTINGS`, the Query API's adapter), so a plan above `jit_above_cost` (100,000) is no longer compiled. What the count in the flow profile says is which statements a server default of `jit = on` compiled before: at 362 pages no statement of these flows is planned above the threshold after #1852; at 3,620 pages the Stage's site-wide content read is (583,000, two calls). Before #1852 the Stage's read of the pending headers was too: 304,000 as a generic plan at 3,620 pages locally, 506,001 on production at 362 pages with the draft's id, where the planner takes the shared draft for 12,087 pending headers (52 were pending).

## The per-flow budget (#1853)

PR CI job `flow-budget` ("Database work per flow"). It builds the admin, seeds the site above at 362 and at 3,620 pages (`--history searchviu --history-factor 1`), runs `profile-flows.ts` against each, and compares the two profiles with the recorded budgets (`scripts/scale-gate/flow-budget.ts`, `scripts/scale-gate/flow-budgets.json`). It fails when

1. a flow sends more statements or touches more buffers at 362 pages than its budget, beyond the noise measured for that flow (`noise`, `bufferNoise`). There is no other allowance;
2. a flow reads a table whole that its budget does not name (`wholeReads`, per size: at least a table's worth of rows through sequential scans, or one scan of one of its indexes that read 90 % of its entries or more, for tables of 1,000 rows or more). The failure names the table. A table listed by decision rather than by the first recording carries its reason and what ends it in `wholeReadsWhy` (kept by `--record`); a reason for a table no longer listed fails. `--record` refuses a whole read new to a flow at a size without such a reason, so a recording never lets one in silently;
3. a flow that must not follow the site (`growth: "flat"`: an editor's page load, a preview, an agent's edit turn, the idle tick, an undo) sends more statements at 3,620 pages than at 362, or touches more than a quarter more buffers (the same lookups walk deeper indexes; measured up to 19 %); or a flow that rebuilds pages (`growth: "pages"`: the first Stage, a Stage after a shared module changed, the first tick's backfills) costs more than at 362 pages plus its recorded growth per added page, or far less (a Stage that did a fraction of its work is not a pass);
4. a flow listed as not flat yet (`notFlat: "FIXME(#n) …"`) adds more per page than recorded or is clearly flat now, or a flow is well below its budget: both must be recorded, so the list and the budgets only shrink. "Clearly flat" is flat with half the allowance to spare, so the same numbers can never ask for an entry's removal in one run and fail as growing in the next;
5. a flat flow (one not listed as not flat yet: a Stage that still rebuilds every page is held to its growth instead) ran an operation whose transaction wrote nothing and that is not declared `readOnly` (below), unless the operation writes on other calls and is named with why in `WRITES_ON_OTHER_CALLS` (`flow-budget.ts`). The admin of the job runs with `CAELO_UNDECLARED_READS_FILE`, and `profile-flows.ts --undeclared-reads` records the names per flow (`undeclaredReads`).

**Declared reads.** An operation that only reads declares `readOnly: true` (`packages/query-api/src/operation.ts`). Its own transaction then opens read-only (`set_config('transaction_read_only', 'on', true)` in the identity statement, so no statement more; Postgres refuses any write in it, so a wrong declaration fails loudly) and skips the projection-dirty check, one statement of every call. A call joined to a held transaction (#1254) runs as its savepoint and leaves the holder's mode alone. The dirty check of every undeclared operation also says whether its transaction wrote (`pg_current_xact_id_if_assigned()`), which is how rule 5 learns of an operation that could be declared, at no statement more.

**Composed reads.** Where a loader runs a fixed chain of reads, one operation runs the chain in one transaction (CLAUDE.md §11) and calls each operation with `callWithin` (`packages/query-api/src/composed-read.ts`): the checks `execute()` makes (actor scope, the input schema, the branch gate), then the handler on the composed operation's connection. The editor's loads: `admin_shell.read` (the authenticated layout), `editor.read_open` (Live Edit's first paint: the page in main's and in the chat's view, the overlay preference, the operator's chats, the chat to open, its newest transcript page, the AI mode, the workflow chips) and `editor.read_parts` (what streams in after first paint, raw; the loader derives each part as before). Each has a parity test against the reads it replaces, on a site with a chat on the shared draft holding pending changes (`editor-reads.integration.test.ts`). A failed statement in a composed read fails all of its parts, where separate transactions failed one: the reads it holds are bounded (#1856, #1860).

**What it does not hold.** Growth with the pending work: both sizes are seeded with the same open changes (`--pending-pages 362`), so a read that follows the number of pending changes is flat here; the rows-read gate's history phases and `pending-headers-history.integration.test.ts` hold that. The search index: the job configures no store for plugin collections, so a Stage in it builds none (the plugin's step fails loudly in the admin's log and the Stage goes on). Wall time and CPU: it counts statements and buffers.

**Determinism.** A flow's count must not depend on the clock or on what happened to run before it:

- The draft feed's first full passes end before the first flow (#1843). The fixture activates the shipped plugins, and a draft-feed subscriber (consent-manager, international-site) passes every module, instance, list and page of main once after activation, 2 seconds in each wake-up's round (#1998; the tick runs a pass on in its spare time). The profiler wakes the drains itself (NOTIFY on the journal's channel, as a write does; never the tick, so the tick flows keep their due tasks) until every `feed:` consumer has ended its pass. Without that the edit turn measured 80 chunks of consent-manager's pass (6,041 statements, its own work about 855). The boot's writes and those passes end before the profiler's first request too, which fills the admin's caches: a cached read is checked against the journal rows written since it was filled and those of the transactions running then, so caches filled while the boot still wrote made the editor's page load fetch 1,456 to 2,430 journal rows in its 51 checks on the same code, and none once the boot ended first.
- Each flow runs alone. Before and after it the profiler waits until the admin has sent no statement for 11 seconds, so the change consumers a write wakes are counted in that write's flow, and every table read is counted in the flow that made it. Postgres counts statements (`pg_stat_statements`) at each statement's end, but a backend sends its table counters (`pg_stat_user_tables`, where the whole reads come from) at most once a second, and what it counted after its last send only once it has been idle for 10 s. With a shorter wait a Stage's last whole reads were counted in the undo after it. Changes a later Stage ships are written outside the measured flow. Only the admin's statements count; the profiler's own (another role) do not.
- The plugin host confirms its runtime rows at a request's start once they are 30 s old (7 statements). Before each flow the profiler makes sure that heartbeat stays younger than 30 s for the next 10 s (else it waits until it is due, lets an unmeasured request renew it and lets that request's table counters arrive), so a flow shorter than 10 s holds none. A Stage of the large site runs longer and holds one or two: its own time, inside its noise.
- Each flow starts on new database connections. After the vacuum the profiler closes the admin's pooled connections in every site database (`pg_terminate_backend`; not its LISTEN connection, whose subscribers would be told the stream had a gap), and the pool opens new ones at the flow's first statement; their settings travel in the startup message, so that adds no statement. A connection keeps state that a flow's blocks count: the first time it plans a table it reads the metapage of each of the table's B-tree indexes (`_bt_getrootheight`) and keeps it until that index's cache entry is invalidated, which the vacuum before each flow and the compaction before the first do; and it plans a prepared statement for its parameters on its first five runs. Bun's pool hands each transaction the connection idle the longest, so a flow's transactions go round all ten connections, and which of them already knew a table came from everything that ran before the flow. On main the same code measured the first preview at 4,482 to 4,529 blocks (six runs, budget 4,438 with 2 % allowed) and the editor's side panels at 340 to 358; profiled table by table, two runs differed by one block on every index of one table at a time (all six of `page_variants`', all four of `page_type_snapshots`'). New connections at each flow's start are the same in every run. It is also what production runs on after each pool lifetime and after every pause past the idle time (#1971). Within a flow the pool keeps its connections (`CAELO_DB_POOL_MAX_LIFETIME_SECONDS=0`; installs replace them after `POOL_MAX_LIFETIME_SECONDS`, five minutes): a lifetime ends at a time, not at a flow, and with the five-minute lifetime the same code measured the first preview at 3,620 pages at 6,646 buffers instead of about 5,950, and the idle tick at 273 instead of 246 to 252 (PR #1975).
- The profiler's requests start at least 2.5 seconds apart. A request's start reads the plugin rows (`syncPluginHost`, five statements) unless one did within the last two seconds (`CHECK_INTERVAL_MS`), so whether a request paid the read followed how long the one before it took: on new connections the agent reads measured 562 or 567 statements on the same code. Spaced, every request reads them once.
- Two things an MCP request does once a minute, which fell into whichever agent flow started a minute after the previous calls: it renews its token's `last_used_at` once that is a minute old (`LAST_USED_STALE_SECONDS`, a transaction of five statements), and it reads the AI provider's key again once the admin's cached provider is a minute old (`TTL_MS` in `provider-resolver.ts`, four statements). The link check measured 128, 132 or 133 statements on the same code. Before each flow the profiler marks the fixture's tokens used (before the vacuum, so the old row version is gone), so no flow shorter than a minute renews one; `mcp_tokens` is outside the change journal, so that write wakes nothing. And no flow starts within 61 seconds of the last tool call, so every flow that makes MCP calls reads the provider once, at its first call. The provider cache is a time-to-live cache, which §2 of CLAUDE.md rules out; the wait holds the count still until it follows the journal.
- The scheduler clock is off and the tick is a flow of its own. For the idle tick the profiler fixes the due set in the due-table: the tasks that ran on three ticks in a row are due, every other task is an hour off. Without that a per-minute plugin worker coming due between the last unmeasured tick and the measured one cost 57 statements more, about once in nine runs.
- The edit turn waits for the admin to be quiet between its four writes: how many drain rounds the consumers share across quick writes is timing (six to eight rounds, 65 statements apart). The translation step waits between `create_variant` and its content write too, but not inside `create_variant` (its 72 plugin row writes are one tool call), which is why its noise is the largest.
- Every run of a size seeds the same site: which pages embed the video, each page's category and ratings, and which pages, content instances, modules and lists carry history and pending edits follow their slugs and content, not their random ids. Before that, the three previewed pages had a module more in one run than in another, and a "read flow" differed by 15 statements between runs of the same code.
- What still varies between runs, and is each flow's measured `noise`: the translation step's statements (one more drain round of the change consumers inside `create_variant`'s 72 transactions is 336 statements; 4,199 to 4,919 over seven runs), a Stage's by up to 1 %, and buffers by up to about 1 %. What moves the buffers, profiled table by table: how many of the new connections plan a table within the flow (one block per B-tree index of the table each; which connection a transaction gets follows the order the ones before it ended in); a lookup of a set of ids (`id = ANY(…)`), which descends once per leaf page its ids fall on, and the fixture's ids are random (the first preview's `content_instances` lookups took 84 to 93 descents); the planner's look at an index's end when a value falls in the first or last bucket of a column's histogram, which random ids decide too; and the journal rows each freshness check reads since its cache was filled (`entity_changes`).
- **What a flow's buffers count (#1853).** The blocks of the site's own tables, with their indexes and TOAST, that the flow read or wrote, in all three databases (`pg_statio_user_tables`, reset before the flow and read after it). This is not the statements' buffers (`pg_stat_statements`, kept in the profile as `statementBuffers`): those also count the system catalog a connection reads when it first opens a table or runs a function, and which pooled connection serves a call is chance. The first `caelo_branch_visible` of a cold connection read about 200 buffers and of a warm one 64, so the same code measured up to 24 % apart. The flow's own data work includes reads outside a statement's execution (the planner's index probes), so it can be larger than the statements' count. And every database is vacuumed right before each flow: after the heartbeat's unmeasured request, and once no other backend holds a snapshot, since a row version a snapshot can still see is not removed. It is a VACUUM, not an ANALYZE, so the column statistics stay the seeded ones; but VACUUM rewrites each table's `relpages`, `reltuples` and `relallvisible`, so the planner sees the tables as they now are, and a plan can change with it. That is the state a production database is in, where autovacuum keeps those numbers current, so the gate measures the plans production runs. An unvacuumed run measured the plans of a freshly seeded table instead. Autovacuum is off in the job, so the dead row versions earlier flows and the plugin heartbeats left behind would otherwise make a later flow read more pages: one block more per read of `plugins` in one run of five, of `site_snapshots` in a Stage. Before the first flow every table under 128 pages is rewritten compactly (`VACUUM (FULL)`): how many times the boot rewrote a small table's rows (each plugin load updates its `plugins` row) decided how many pages and index levels a lookup walks, and one run in seven read `plugins` at 4 blocks a lookup where the others read 2. A flow's profile also counts a table read whole through one of its indexes (`whole-reads.ts`): with every page all-visible the planner reads a partial live-row index, not the table. An index is judged per scan, by the mean entries per scan (`idx_tup_read / idx_scan`), not by the flow's sum: the translation step looks up a branch's pending rows 72 times as the branch grows, 2,418 entries in all, more than the index holds, and no scan read it whole (a cost of its own, #1965). The bar is the index's entries counted once before the flows (the rows that meet its predicate), not `pg_class.reltuples`: VACUUM leaves that at ANALYZE's sample estimate when it skips vacuuming an index, which can sit above the live count. The statistics give no per-scan maximum, so one whole read of an index that the same flow also uses for many lookups averages below the bar (#1966). The profile names each index that showed a whole read (`wholeReadIndexes`). A flow's profile names every table it touched with its blocks, the most first (`bufferTables`), so two runs can be compared table by table: the eight largest alone did not show what moved the first preview.
- A Stage counts when its build order is done and its run succeeded with every page; a Stage that fails, builds fewer pages or does not finish in 20 minutes fails the profile. A step that fails fails its flow and the profile: nothing is skipped quietly.

**After a deliberate change** record the new numbers from the job's own profiles (the artifact below; a laptop's buffers differ), from five runs or more of the same commit (re-run the job), and review the diff like code. Per flow it records the highest counts and the whole reads of every run, and measures the flow's `noise` and `bufferNoise` as the spread between the runs (at least 1 % and 2 %), so a flow that repeats exactly is held exactly and the bar is the highest count seen plus the whole spread seen:

```sh
bun scripts/scale-gate/flow-budget.ts --pages 362,3620 --record \
  --small run1/flows-362.json,run2/flows-362.json,… --large run1/flows-3620.json,run2/flows-3620.json,…
```

The job uploads both profiles as an artifact (`flow-budget-<run>`); each holds, per flow, the breakdown of its statements (transactions, per-transaction settings, access checks, audit, journal checks, repeats of a statement text, distinct texts, and the statements nested in triggers and functions), the thirty statement texts sent most often and the eight with the most buffers, and per table the flow read whole, the five statements naming it with the most rows (`wholeReadStatements`: a cheap scan of a small table is never among the eight). That is where to look when a flow is over budget.

**Which statements read a table whole.** `pg_stat_user_tables` counts whole scans but cannot say who made them. Run Postgres with `auto_explain` logging every plan (`auto_explain.log_min_duration = 0`, `log_nested_statements = on`, text format, `log_line_prefix = '@@%a@@ '`), run `profile-flows.ts`, then

```sh
bun scripts/scale-gate/plan-scans.ts --log postgres.log --tables content_instance_snapshots,plugin_row_snapshots,content_instances
```

lists each statement whose plan scans one of the tables sequentially: per flow, how often, under which operation tags, and whether a nested loop or a subplan repeats the scan per row. Another install's planner may choose differently for the same statement; take the statement text there and ask for `EXPLAIN`.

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

### Wave 5: a busy database, fewer plugins, and main side by side

`audit-feed.ts --db-ms N --budget-ms M` gives the audit a database of fixed capacity (every operation of the audit waits for one slot and holds it N ms), as `audit-attempts.ts` did before #1843 (removed with the plugins' page calls): a plugin call can then outlast its budget and the audit takes another attempt, each attempt reported. `--plugins a,b` activates only those shipped plugins.

Measured on 2026-12-02 (M3 Pro, Bun 1.4.4, local Postgres 17), 331 pages in two languages, the seo plugin mapping a page type, each run on a freshly created and seeded database; before = `audit-attempts.ts --lighthouse-ms 0` on origin/main 404a9564e, after = this branch:

| One full audit | before (main) | after (#1843) |
|---|---|---|
| no added load: operations, statements | 251, 1,722 | 110, 954 |
| plugins' broker calls in the audit | 158 (international-site 103, consent-manager 43, seo 10, forms 2) | 53 (international-site 38, consent-manager 9, seo 4, forms 2): one whole-site call each |
| plugin page calls in the audit | 7 (seo 3, international-site 4 fact batches) | 0: page findings are read, 1 read per feed plugin |
| busy (25 ms per operation, 1.5 s call budget): attempts | 2 (the first deferred on 4 international-site batches and seo's call) | 2 (the first deferred on a whole-site call) |
| busy: operations, statements, all attempts | 302, 1,974 | 158, 1,203 |
| busy: the second attempt's plugin calls | international-site 3, seo 8 broker calls (the batches again) | none: the ledger answers, the stored findings are read again (3 reads) |

| The feed (after only) | all 10 shipped plugins (3 stage-feed subscribers) | seo and site-search only |
|---|---|---|
| catch-up (first Stage + full passes): operations, statements | 200, 2,212 | 158, 1,440 |
| a Stage with 5 changed pages: operations, statements | 44, 307 | 35, 243 |
| the audit: operations, statements | 110, 954 | 44, 582 |

The core's reads per chunk do not depend on how many plugins subscribe (one read of the staged pages, one of every subscriber's delivery state, one write of the deliveries, one progress step: wave 1's 4.67 statements per chunk with 1, 2 and 4 subscribers). What the third subscriber adds is its own: international-site's rows keyed to the chunk's pages and groups, and its whole-site call. A retry adds no plugin work.
