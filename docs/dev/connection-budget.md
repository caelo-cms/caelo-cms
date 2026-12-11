# Database connection budget

Issues #1254 and #1772. Every Caelo process that talks to Postgres holds connection pools, and all of them draw from one server: one `max_connections` and one machine's memory, because `cms_admin` and `cms_public` live on the same server. This page explains how each pool's size and each service's maximum instances are derived, how an existing install gets them, and why the answer to "the pool is full" is not a bigger pool.

## The problem it fixes

Before #1254 every pool took Bun's default of 10. A default GCP install runs up to 5 admin instances with two pools each, so the admin alone asked for 5 × 2 × 10 = 100 connections, exactly the server's `max_connections`. The gateway (up to 100 instances, one pool each), the static generator, migrations, the jobs and Cloud SQL's own agents had nothing left. Under load, the last instance to scale up could not connect at all, and it failed with "too many clients" at the worst moment.

## The formula

`@caelo-cms/shared` `pool-budget.ts` (`computePoolBudget`, re-exported by `@caelo-cms/query-api`) names every fixed consumer as a reserve, then splits what is left across the admin instances' `cms_admin` pools, the pools the write path uses. It splits twice, once in connections and once in memory, and the pool is the smaller result:

```
by connections = floor((maxConnections − Σ reserves) / adminMaxInstances)
by memory      = floor((memory − shared_buffers − headroom − Σ reserves' MB)
                       / (adminMaxInstances × 37 MB))
adminPoolMax   = min(by connections, by memory, the tier's pool)
```

The third term (`adminPoolCeiling`) keeps one instance from getting what several would have shared; "An instance's pool is never all the rest" below explains it.

| Reserve | Connections | MB each | What it covers |
|---|---|---|---|
| `maintenance` | per provider: 5 (Cloud SQL, RDS), 15 (Azure), 3 (self-hosted) | 2 | `superuser_reserved_connections`, plus the provider's own agents (`cloudsqladmin`, `rdsadmin`, Azure replication and monitoring) |
| `migrations` | 2 | 13 | one connection per database during a migration run |
| `jobs` | 4 (GCP), 2 (others) | 4 | operator-access sync, upgrader and converge jobs, or the operator's lifecycle commands |
| `generator` | `concurrentBuilds` (2) × 2 pools × `GENERATOR_POOL_MAX` (2) | 13 + 4 per build | static-generator subprocesses: a Stage, a Publish live and a plugin-data build can overlap. A build runs in one transaction, so the admin sets the minimum pool on the child (`generatorEnv`, admin-core `deploy/generator-subprocess.ts`). The slots are the pools' caps; the memory is what a build opens, one connection per database |
| `gateway` | `gatewayMaxInstances` × `GATEWAY_POOL_MAX` (2) | 4 | the gateway's only pool (`public_role` on `cms_public`). The database caps `public_role` at `GATEWAY_ROLE_CONNECTION_LIMIT` (30) connections, pool and LISTEN together (#1338, [gateway-hardening.md](./gateway-hardening.md)), so `computePoolBudget` refuses more than 10 gateway instances |
| `listen` | `adminMaxInstances` × 1 | 2 | the change journal's `LISTEN` connection, one per admin instance (#1267, `LISTEN_CONNECTIONS_PER_ADMIN_INSTANCE`). A LISTEN connection stays open for the instance's lifetime and never serves a pool query, so it is budgeted outside the pools |
| `gateway-listen` | `gatewayMaxInstances` × 1 | 2 | the gateway's `LISTEN caelo_gateway_settings` connection on `cms_public` (`LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE`), held outside its pool |
| `admin-public` | `adminMaxInstances` × `ADMIN_PUBLIC_POOL_MAX` (4) | 4 | the admin's `cms_public` pool: plugin-data reads and the gateway projection |
| `staging-gateway` | `stagingGatewayMaxInstances` (1) × (`GATEWAY_POOL_MAX` + 1 LISTEN) | 4 and 2 | the staging gateway (#1329, served from #1330): the same image on `cms_public_staging` as `public_staging_role`, capped by that role's `CONNECTION LIMIT` of 30 like the live one (`STAGING_GATEWAY_ROLE_CONNECTION_LIMIT`) |
| `admin-public-staging` | `adminMaxInstances` × `ADMIN_PUBLIC_STAGING_POOL_MAX` (2) | 4 | the admin's `cms_public_staging` pool (#1329): the staging database's plugin tables and its half of the projection. Fixed in code at the minimum pool, no env var |

If either split cannot give every admin instance at least `ADMIN_POOL_FLOOR` (4) connections, the formula throws. The message names the breakdown and what is needed: the `max_connections`, or the admin instances the server's memory does hold and the memory a larger tier needs. A stack therefore fails at `pulumi preview`, and an update before it changes anything, never under load.

Adding a consumer (a new job, a second LISTEN connection) means adding a reserve entry here, with its memory, not raising a pool.

## The memory half

Issue #1772. A count that fits `max_connections` can still be more than the server's memory holds. A db-f1-micro has 614 MB and runs with 100 slots. On 2026-11-26 and twice on 2026-12-01 a production install on that tier (searchVIU) swapped until every statement, sign-in included, ran into the 60 s statement timeout. On 2026-12-01, 40 to 44 backends were open, 32 of them on `cms_admin`, and swap rose to 776 MB.

A Postgres backend is a process that keeps what it looked up and compiled until its connection closes: the relation and catalog cache entries of every table it touched, a compiled body and its plans for every trigger it fired (#1749), and every prepared statement. What a connection holds therefore follows the schema and what the connection is for, not the query it is running.

### What a connection holds

Measured on PostgreSQL 17.12 with the schema at migration 1188 (2026-12-10), from the backend's memory contexts (`pg_backend_memory_contexts`) once its transaction is over, on a seeded site whose tables are analyzed (see "What the memory test measures" below). Two shapes: the core schema alone (247 tables), and the core schema with every shipped plugin active as the plugin-host loader provisions it (305 tables, 571 triggers), the largest schema a release has. Each row gives `held`, what the budget counts (every context's total, the catalog cache by what it uses), and in brackets the plain sum of the contexts' totals. `BACKEND_MEMORY_MB` in `pool-budget-memory.ts` rounds each up, for what a process holds outside its memory contexts.

Every adapter deploys PostgreSQL 16, and the release gate runs it; PR CI and the dev stack run 17. The same test on both (GitHub Actions, 16.16 and 17.12, 2026-12-01) agrees within half a MB on every row: 1.28 / 1.29, 11.91 / 11.94 and 30.10 / 30.58 MB for the three `cms_admin` rows with every shipped plugin, 3.12 / 3.13 and 3.21 / 3.23 MB for the two on `cms_public`. `MEASURED_POSTGRES_MAJORS` lists the two. Those runs had the plugins' tables before manifest format 2. With format 2, migration 1188 and the method of #1971 both majors were measured again on 2026-12-10, `postgres:17-alpine` (the PR CI image) and `postgres:16` (the release gate's): 16.16 reads 0.2 MB or less below 17.12 on every row, the trigger row 33.85 MB held (34.02) against 34.01 MB (34.33), and 36.01 MB (36.19) against 36.57 MB (36.88) before 1188. The table gives the 17.12 numbers. The test refuses to pass on another major, and `scripts/backend-memory-majors.test.ts` fails the pull request that moves a workflow or an adapter to one, so an unmeasured major is found there and not at a release cut.

| Connection | Core schema | With every shipped plugin | Budget (`BACKEND_MEMORY_MB`) |
|---|---|---|---|
| ran nothing of its own (LISTEN, a provider agent) | 1.26 MB (1.31) | 1.26 MB (1.31) | `idle` 2 |
| a gateway's, `public_role` on `cms_public` or `public_staging_role` on `cms_public_staging`: read every table it may | | 2.06 MB (3.02) | `small` 4 |
| the admin's on `cms_public` or `cms_public_staging`: read every table | | 2.44 MB (3.20) | `small` 4 |
| `admin_role` on `cms_admin`: read every table once | 9.65 MB (11.93) | 11.54 MB (12.72) | `schemaWork` 13 |
| … and fired every trigger once | | 34.0 MB (34.3); 36.6 MB (36.9) before migration 1188 | `adminPool` 37 |
| … and prepared the 1,024 statements the integration suite ran most | | up to 28.6 MB more: about 65 MB | |
| a pooled `cms_admin` connection in production, on average (2026-12-01, before format 2) | | 30–33 MB | |
| a pooled `cms_admin` connection after eight minutes of every flow of a working day | | 31–34 MB when it lives as long as the instance; at most 23 MB with the five-minute lifetime | |

Before #1971 the table gave the plain sums on an empty schema (36.27 MB for the trigger row in PR CI at 293 tables, 2026-12-05). The last three rows need explaining.

- **Prepared statements.** Bun.SQL prepares every parameterised statement by name and keeps up to 1,024 per connection (measured: the 1,025th distinct statement is no longer prepared). The integration suite's first 40 files alone ran 1,237 distinct statements as `admin_role`, so a connection that lives long enough fills the cache. Preparing 977 of the 1,024 most-run ones cost 20.7 MB (21.5 kB each), and the 251 generic plans Postgres kept after six runs another 7.9 MB.
- **The production average.** Cloud SQL's swap and backend counts on 2026-12-01 (17–26 backends with 170–200 MB of swap when idle, 44 backends with 776 MB at the peak) put a pooled `cms_admin` connection at about 30–33 MB. That is an estimate: the lighter connections are taken at the numbers above, and the server itself at 130–250 MB.
- **Under load.** After ten minutes of the load run below ("What the default install's pools carry"), each of the admin's four pooled connections held 37.5–39.7 MB of memory contexts, and 40–50 MB as the kernel counts a process's own memory. That is above `adminPool`, after ten minutes of two kinds of calls, with connections that lived as long as the instance (before #1971).
- **At work.** See "What a pooled connection holds at work" below: the real admin on a seeded site of 362 pages, every flow of a working day one after the other.

`adminPool` is the schema's share at its largest, not the 65 MB a connection reaches once it has also run every statement. A pooled connection holds part of the schema's share and part of the statement cache: about 32 MB together by production's average, 38–40 MB in the load run, both before format 2. With the ceiling instead, the default db-f1-micro could not hold the smallest install (one admin instance with the minimum pool of 4 next to one gateway instance would need 392 MB of the 332 MB it has for connections), so the default tier would have to change. Since #1971 a pooled connection lives at most `POOL_MAX_LIFETIME_SECONDS` (300 s; query-api `adapter.ts`), so its statement cache and its share of the schema are what it gathered in that time, not over the instance's life. The estimate is 37 MB: the schema's share rounded up (maintainer rule of 2026-12-04, "adminPool = the measured value, rounded up"; 36.27 MB measured in PR CI at 293 tables, 2026-12-05). Measured honestly in #1971, with a site's statistics, the share was 36.6 MB; migration 1188 brought it to 34.0 MB, so 37 holds with 3 MB to spare. It was 36 MB at 286 tables, and 32 MB by the decision of 2026-12-01, when the plugins' tables brought the share to 30.3 MB. The headroom carries the difference to what a connection really holds. On a db-f1-micro's pool of 4 that difference is 4 × (39.7 − 37) = 11 MB at what the load run measured and 4 × (65 − 37) = 112 MB at the ceiling a connection no longer reaches in its lifetime; the headroom is 154 MB. In the load run the database's own memory peaked at 215–236 MB of its 614, it never reached its limit and never swapped.

`packages/admin-core/src/__tests__/backend-memory.integration.test.ts` repeats the schema's rows on every run, for both shapes, and fails when one outgrows its constant. It activates every shipped plugin through the plugin-host loader, as an install does, so the plugin shape is the one production holds: the admin twins with their journal triggers and declared sources' indexes, the host's `caelo_*` configuration tables, and the outside twins in `cms_public` and `cms_public_staging` (whose two connections it measures as well). A migration or a shipped plugin that adds tables or triggers moves these numbers; the test says which constant to raise, and the pool-budget tests then show what the smallest tier still holds.

### What the memory test measures (#1971)

The test failed in PR CI at 44.2 MB on one shard order and passed at 36.3 MB on another, with the same schema. Three things besides the schema decide the reading, and the test fixes each:

- **Statistics.** Planning a statement reads the statistics (`pg_statistic`) of the columns it filters on, and the connection keeps each in its catalog cache. The per-file test reset truncates every table but keeps `pg_statistic`, and a truncated table counts as never analyzed (`reltuples` −1). For such a table the planner estimates the row count from the row width, and to get the width it reads the statistics of every column (`get_rel_data_width`). So an earlier file's statistics on truncated tables made the read of every table load every column's statistics: 0.42 MB more in the catalog cache. Analyzing the empty tables alone (`reltuples` 0, the same stale statistics) brought the reading from 44.31 back to 36.27 MB. Production does not reach that state: a table with statistics has been analyzed, and its statistics are read only for the columns a statement filters on. Only `content_feed.rebuild_store`'s `TRUNCATE` of the four Stage store tables leaves such tables, until autovacuum analyzes them.
- **Rows.** An UPDATE of one row fires the row-level triggers and their foreign-key checks only where the table has a row.
- **The catalog cache's newest block.** `CacheMemoryContext` grows in blocks that double up to 8 MB, and in this test it sits near 8 MB. Once it passes the 8 MB of its first blocks, its next block adds 8 MB to the context's total, of which the cache uses what it grew by. The 0.42 MB of statistics above moved the plain sum by 8 MB (36.3 → 44.3), the cache's used bytes by 0.42 MB, and the process's anonymous memory, as the kernel counts it (`/proc/<pid>/smaps_rollup`), by 2.1 MB.

So the test now deletes the statistics the measured schemas have, seeds a site shaped like a real one (the rich fixture's 200 pages of real-sized content with searchVIU's nested sections, a twentieth of searchVIU's edit history per page on two draft chats and an experiment, `fixtures/rich-site.ts` and `rows-read/history-shape.ts`) and analyzes every measured table, in each of the three databases. Its reading is `held`: every context's total, `CacheMemoryContext` by its used bytes. It reads 34.01 MB alone and 34.05 MB right after the plugin oracle (`incremental-stage-plugins.integration.test.ts`), whose statistics on truncated tables made the old reading 44.2 MB; before migration 1188 it read 36.57 MB, three times in a row.

How close the seed is to a real site: the scale gate's fixture (362 pages in two languages, every shipped plugin active with its data, searchVIU's whole history per page, users, chats and MCP tokens; `scripts/scale-gate/fixture.ts`), analyzed, read 36.80 MB held (37.04 MB plain sum) before 1188 and 34.50 MB (34.74) after it, 0.2 to 0.5 MB above the test's seed. A schema with no statistics at all reads 0.5 MB below it.

### Where a connection's memory goes

The read-every-table-and-fire-every-trigger connection on the scale gate's site, by memory context, before migration 1188:

| Context | MB | Contexts | What it is |
|---|---|---|---|
| `CacheMemoryContext` | 8.10 (7.86 used) | 1 | relation and catalog caches, statistics among them |
| `PL/pgSQL function` | 7.21 | 414 | a compiled copy per trigger fired; `caelo_journal_rows` alone 308 copies, 4.81 MB |
| `CachedPlanQuery`, `CachedPlan`, `CachedPlanSource`, `SPI Plan` | 4.99, 4.88, 4.19, 1.47 | 1,503 each | the cached plan of every expression a trigger copy ran, about 10 kB each |
| `index info` | 1.83 | 1,059 | the relation cache's index entries |
| `TopMemoryContext` | 1.06 | 1 | |
| `row security descriptor` | 0.76 | 305 | the row-level security policies of every table read |
| everything else | 1.6 | | |

The trigger copies and their plans are 22.7 MB of the 37. Of the 1,503 expressions, 440 were a `RETURN NULL`: PL/pgSQL plans the `NULL` and keeps the plan in every copy. Migration 1188 makes the journal's and the draft head's triggers `RETURN NEW` (a variable: no plan; the result of a statement-level trigger is ignored), which removed 336 of them: 37.04 → 34.74 MB, and 2.6 MB of the process as the kernel counts it.

The largest lever left is the journal's four triggers per table (insert, update, delete, truncate): each compiles its own copy. One trigger for insert, update and delete would compile one copy where three are compiled now, about two thirds of the journal's 15 MB here. That changes `caelo_journal_attach` and every journaled table, so it is a change of its own.

### What a pooled connection holds at work

One admin instance with pools of 4 and 4 (`CAELO_DB_POOL_MAX`, as the budget sizes a db-f1-micro) on the scale gate's site at 362 pages, analyzed, every flow of the per-flow profile one after the other (`scripts/scale-gate/profile-flows.ts`: editor page loads, the side panels, previews, agent reads, an agent's edit turn and translation step, two scheduler ticks, three Stages, an undo, a link check; about eight minutes), on PostgreSQL 17.12 and Bun 1.4.4 on a laptop. After each flow, each pooled backend's memory contexts (`pg_log_backend_memory_contexts`) and its anonymous memory as the kernel counts it (`Pss_Anon` of `/proc/<pid>/smaps_rollup`, read with `pg_read_file`). The four pooled connections after the last flow:

| | memory contexts | kernel (`Pss_Anon`) | flows' statements and wall time |
|---|---|---|---|
| connections live as long as the instance (before #1971) | 30.9–34.1 MB, still growing | 32.3–36.1 MB | |
| lifetime 120 s | 4.3–16.1 MB after every flow | 4.4–18.4 MB | unchanged |
| `plan_cache_mode = force_custom_plan` | 28.5–33.9 MB | 29.5–35.7 MB | the Stage after a shared module changed: 7.9 s and 673 ms in the database instead of 3.9 s and 357 ms |
| lifetime 300 s and migration 1188 (now) | 15.2–20.3 MB; at most 23.0 MB after any flow, just before a connection's five minutes were over | 17.3–21.4 MB; at most 26.2 MB | unchanged |

Without a lifetime a connection grew by 7 to 10 MB with each Stage and did not stop: after the editor's load it held 14–16 MB, after the ticks 21–23 MB, after the three Stages 31–34 MB. The kernel counted 1.3 to 2.4 MB more than the contexts for each. These connections stay below the schema's share because a real flow touches about half the tables; what they gather over hours is the statement cache, up to 1,024 prepared statements (the 65 MB ceiling above).

The candidates, measured:

- **A lifetime (chosen, 300 s).** Bun.SQL's `maxLifetime` closes a connection once its lifetime is over: an unused one at once, a busy one when its transaction or reservation ends, never in the middle of it (`pool-guard.integration.test.ts` pins both). The next checkout opens a new one. So a connection lives 300 s plus the transaction running when they end. It holds for the two work pools of every `DatabaseAdapter`, not only the admin's `cms_admin` pool: the admin's `cms_public` pool, the gateways' public pools, the staging adapter, the static generator and the jobs. The LISTEN connection and the adapter's one-connection cancel pool (#1843) have no lifetime; they run no work of their own and keep the idle timeout. The flows ran the same statements with the same buffers; the price is one cold connection per lifetime per connection while the instance works, the price the 300 s idle time already charges after every pause (see "Why the idle time stays at 300 seconds"). 300 s keeps that price to one cold start per connection every five minutes and bounds what a connection gathers to what five minutes of work bring it. `CAELO_DB_POOL_MAX_LIFETIME_SECONDS` overrides it (0: no lifetime); only the per-flow budget's admin sets it, so each flow is measured on warm connections (docs/dev/scale-gate.md, "Determinism"). The rows-read test's measured pool and `scripts/scale-gate/profile-ops.ts` pass `poolMaxLifetimeSeconds: 0` for the same reason.
- **The pool's connections are replaced together.** Bun adds no jitter (`maxLifetime` is one number per pool, and `onconnect` gets no connection to retire on its own), and a pool under steady work opens its connections within milliseconds of each other and refills them as fast: in a run with four connections, a 3 s lifetime and a transaction every 10 ms, all four were replaced within 60 ms of each other, every 3 s. What that costs on a database of a db-f1-micro's size (`postgres:17-alpine` limited to 0.2 CPU and 614 MB, `shared_buffers` 128 MB, the scale gate's site of 362 pages, the admin's production build with pools of 4 and 4, two clients loading editor pages back to back, the database at its CPU limit throughout): opening four connections at once took 130–190 ms. With a 30 s lifetime, five replacements in 150 s, the clients finished 385 page loads instead of 447; each replacement cost about 0.8 s of the database's CPU, and the six to eight page loads right after it took 1.1–2.0 s instead of about 0.7 s (0.82 s at the 90th percentile without a lifetime). At 300 s that is about 1.4 % of a db-f1-micro's CPU while it works without a pause, and a few seconds of slower page loads every five minutes. Spreading the replacements would not lower that CPU (each connection warms up once per lifetime either way), only split the bump into four smaller ones, and the same four-at-once rebuild already follows every pause longer than the 300 s idle time. So the replacements stay together.
- **Recycling after heavy operations.** Bun can close a reserved connection instead of returning it (`ReservedSQL.close()`), but a Stage, an audit or a pass is many transactions, and the pool hands them to every connection in turn: closing after each would reopen the whole pool once per Stage, and closing after the last would leave the others as they were. The lifetime does the same without the adapter having to know which work is heavy.
- **`plan_cache_mode = force_custom_plan`.** Saves the generic plans of prepared statements (1 to 2 MB a connection here) and plans every statement on every run; the Stage after a shared module changed took twice as long. Not taken; plan quality and CPU on a fifth of a core matter more.
- **Prepared statements off** (`prepare: false`). Measured in #1772 (see below): 17–18 MB instead of 38–40 MB a connection, MCP calls five times slower on a database with a fifth of a core. Not taken.
- **Trigger bodies without a `RETURN NULL` plan (chosen, migration 1188).** See "Where a connection's memory goes".

### What the server leaves for connections

```
for connections = memory − shared_buffers − headroom
```

- **memory**: the tier's, from its name (provisioning `database-memory.ts`). Cloud SQL: db-f1-micro 614 MB, db-g1-small 1,740 MB, `db-custom-<vCPU>-<MB>` and `db-custom-N4-<vCPU>-<MB>` as named, `db-perf-optimized-N-<vCPU>` and `db-c4a-highmem-<vCPU>` 8 GiB per vCPU (the 128-vCPU N2 machine: 864 GiB), as Google's machine-series page for Cloud SQL for PostgreSQL lists them. RDS: the `db.t3` / `db.t4g` sizes, 4 GiB per vCPU for `db.m*`, 8 for `db.r*`. Azure: the burstable SKUs by name, 4 GiB per vCore for the D series, 8 for the E series. A tier the file does not know is refused, because a guessed memory would size pools the server cannot hold. A stack names the tiers it knows; an update says that the tier is unknown to this release, not wrong, and where to report it. The C4 and C4D series of Cloud SQL Enterprise Plus are not in the table: their tier names could not be confirmed.
- **shared_buffers**: the server's setting where it is known. A db-f1-micro reports 128 MB (`SHOW shared_buffers` in production), RDS sets a quarter of the class's memory, and an instance's own `shared_buffers` flag is read by `upgrade`. Otherwise the budget sets aside a third of the memory (`sharedBuffersAllowanceMb`), the largest default among the managed providers, so an unstated setting never over-commits the rest.
- **headroom**: a quarter of the memory (`SERVER_MEMORY_HEADROOM_SHARE`), given to no connection: the operating system and the provider's agents, Postgres's own processes and its shared memory beyond shared_buffers, the working memory of running queries (`work_mem` per sort or hash) and autovacuum.

A db-f1-micro: 614 − 128 − 154 = 332 MB for connections. The reserves of the default install hold 182 MB of it (six gateway instances 60, two overlapping builds 34, a migration run 26, the jobs 16, the provider's agents 10, the staging gateway 10, and the one admin instance's LISTEN and public pools 26). The remaining 150 MB hold four `cms_admin` connections (148 MB), with 2 MB left. A seventh gateway instance would leave room for three, below the minimum pool, so the gateways' ceiling on this tier is six, at 37 MB as at 36. It was eight while `adminPool` was 32 MB.

### The scale-out follows from it

How many instances a service may start is part of the budget, because every instance opens its pools (see "A pool is always at its cap" below). `fitPoolBudget` (`pool-budget-fit.ts`) finds the most a server holds below given ceilings, in two steps: the gateway instances that still leave one admin instance its minimum pool (visitors keep their scale-out before the admin gets a second instance), then the admin instances that fit next to them.

| Tier | Admin instances | `cms_admin` pool each | Gateway instances | Sized by |
|---|---|---|---|---|
| db-f1-micro (614 MB), the default | 1 | 4 | 6 | memory |
| db-g1-small (1.7 GB) | 3 | 4 | 10 | memory |
| db-custom-1-3840 and larger | 4 | 5 | 10 | connections (100) |

### An instance's pool is never all the rest

The two splits divide what the server has by the number of admin instances. Run fewer instances than the server holds, and the splits alone hand each one more: on a db-custom-1-3840 with 100 connections, one instance instead of four would get a pool of 37 (what its memory holds; its connections alone would give 41). Because a pool is at its cap whenever its instance works (see "A pool is always at its cap"), that is 37 backends at up to 65 MB each, about 2.4 GB on a server with 2.6 GB outside shared_buffers.

So the pool has a ceiling: what the tier's own scale-out gives an instance (`tierScaleOut`: the fit at the adapter's default ceilings, four admin and ten gateway instances on GCP and AWS). One instance on that server gets 5, like each of four. Fewer gateway instances do not enlarge it either. More instances than the tier's own get what the splits leave, when that is less. A server that does not hold the defaults' smallest scale-out gives the minimum pool of 4.

A count the operator sets is never changed. One the server cannot hold is refused:

```
pool budget: a database server with 614 MB of memory cannot hold 4 admin instances with the
minimum of 4 cms_admin connections each. After shared_buffers (128 MB) and the headroom for
the server itself (154 MB), 332 MB are left for connections; the reserved ones hold 300 MB
(maintenance 10, migrations 26, …), and 4 × 4 cms_admin connections hold 592 MB (37 MB
each): 892 MB in all. Lower adminMaxInstances to 1; the server then holds at most 6 gateway
instances (gatewayMaxInstances; a count that is not set comes down by itself) next to it. Or
choose a database tier with at least 2142 MB of memory.
```

## Where the numbers are set

The pools read two env vars (query-api `adapter.ts`):

- `CAELO_DB_POOL_MAX` sizes every pool of the process;
- `CAELO_DB_PUBLIC_POOL_MAX` sizes the `cms_public` pool alone and wins over the first for it.

Both fail loudly on a malformed value or a value below 2. With neither set (a local dev server), Bun's default of 10 applies.

Each adapter computes the budget from its own inputs (provisioning `src/pool-budget-stack.ts`, `stackScaleOut`) and sets the env and the maximum instances on its services. Each adapter also sets `max_connections` on the server explicitly, so the budget never depends on a tier's implicit default (db-f1-micro allows 25; RDS derives the value from instance memory).

What each stack deploys with no knob set (the default tier in brackets):

| Adapter | `max_connections` | Admin-side instances | Gateway instances | cms_admin pool per admin instance |
|---|---|---|---|---|
| `gcp`, `gcp-firebase` [db-f1-micro] | 100 (`maxConnections`, Cloud SQL flag) | 1, the most the tier holds up to 4 (`adminMaxInstances`; 4 before #1772, 5 before #1329) | 6, the most the tier holds up to 10 (`gatewayMaxInstances`; 8 before 2026-12-04, 10 before #1772, a fixed 100 before #1254), staging 1 | 4 (5 from db-custom-1-3840 up) |
| `aws` [db.t4g.small] | 100 (`maxConnections`, RDS parameter group) | 4 (5 before #1329) | 10, staging 1 | 4 (5 before 2026-12-05, when `adminPool` became 37 MB and the class's memory, not its connections, set it), exported as `poolBudgetEnvOut` with `scaleOutOut` until the task definitions exist (#749) |
| `azure` [Standard_B2s] | 429 (`maxConnections`, server parameter; the Standard_B2s limit) | 6: the admin, orchestrator and runner apps at 2 replicas each (3 each before 2026-12-04, 10 each before #1772) | 10, staging 1 | 6 (4 before 2026-12-04) |
| `self-hosted` | 100 (Compose `command`) | 1 | 1, staging 1 | 72 (77 before #1329) |

`adminMaxInstances` and `gatewayMaxInstances` are empty by default in each `Pulumi.yaml`. Empty means "the most the tier holds"; a number is the operator's and is kept or refused. A lower number does not enlarge the admin's pool, which stays the tier's.

Self-hosted has no memory half, and its one admin instance still gets all the rest: Postgres is one container on a machine the operator sizes, so there is no tier to read, and the Compose budget bounds connections alone. With the admin's pool of 72 in use that is about 2.6 GB for the `cms_admin` connections, up to 4.6 GB at their ceiling. #1858 tracks bounding it.

There is no supported way yet to move an installed Google Cloud site to a larger database tier: the installer writes `cloudSqlTier: db-f1-micro` into the stack config on every run, so a tier changed in the Google Cloud console survives every update (which reads the live server) but is reverted by the next installer run (#1859).

### #1329: the staging database, and why `max_connections` stayed at 100

The staging database added two reserves: the staging gateway (3 connections at one instance) and the admin's `cms_public_staging` pool (2 per admin instance). On the default GCP server the five admin instances before then no longer got the minimum `cms_admin` pool (5 × 2 + 3 more reserved leaves 10 for 5 instances, below `ADMIN_POOL_FLOOR`). Two ways out were weighed:

- **Raise `max_connections` to about 150.** Not taken for the default `db-f1-micro` (shared core, 614 MB). Cloud SQL's own default for that memory is 25 connections, and the stack already runs it at 100. #1772 measured what that memory holds: far fewer than 100 (see "The memory half").
- **Lower the instance counts.** Taken: the GCP and AWS stacks start at most four admin instances (`DEFAULT_ADMIN_MAX_INSTANCES`), and the staging gateway at most one (`DEFAULT_STAGING_GATEWAY_MAX_INSTANCES`, staging serves the team, the audit and admitted crawlers, never the public). On a server with the memory for it, each admin instance keeps its five `cms_admin` connections and the 100 slots are fully assigned (0 left over).

An install whose operator set `adminMaxInstances` to 5 explicitly gets the formula's refusal at the next `pulumi preview`, naming the connections it needs.

## What an update brings an existing install to

`upgrade` runs no `pulumi up`, so nothing a stack computes reaches an install that already exists. The app-roll therefore applies the budget in the revision that rolls each image (provisioning `upgrade/app-roll.ts`), both from Settings → Updates (the upgrader job, and the converge job for a cloud-setup release) and from `cms-provision upgrade`. An install must not depend on which of the two last touched it (CLAUDE.md §11.C).

**The gateways (#1463).** An install from before the budget kept 100 gateway instances and no pool env against `public_role`'s limit of 30, and bursts failed with `too many connections for role "public_role"`. Their pool size depends on nothing else, so the roll sets `CAELO_DB_PUBLIC_POOL_MAX=2` (`GATEWAY_POOL_ENV`). The staging gateway's maximum is lowered to 1 and never raised (`GATEWAY_MAX_INSTANCES_CEILING`).

**The admin and the live gateway (#1772).** An install from before #1254 ran its admin with no pool env at all, which is Bun's 10 connections per pool, and with the max instances of its day. What these services may run depends on the server, so the roll reads the server: the Cloud SQL instance's tier, its `max_connections` flag and a `shared_buffers` flag if it sets one (`upgrade/live-database.ts`, one `gcloud sql instances describe`). From those it takes the same fit a stack takes (`liveScaleOut`) and sets `CAELO_DB_POOL_MAX`, `CAELO_DB_PUBLIC_POOL_MAX` and `--max-instances` on the admin, and `--max-instances` on the gateway. On a db-f1-micro with 100 connections that is one admin instance with pools of 4 and 4, and six gateway instances. An install an earlier update left at eight gateway instances there (recorded as Caelo's) comes down to six at its next update.

### Whose value it is

A roll reads no stack config. On its own it cannot tell a maximum of one instance that an earlier update set, because the database held no more, from one the operator chose. The first must rise again when the database grows; the second must stay. So whoever sets one of these four values from the server's size records it on the service, in the same revision, as a label (`BUDGET_RECORD_LABELS`):

| Label | On | Records |
|---|---|---|
| `caelo-budget-max-instances` | admin, gateway | the service's maximum instances |
| `caelo-budget-pool` | admin | `CAELO_DB_POOL_MAX` |
| `caelo-budget-public-pool` | admin | `CAELO_DB_PUBLIC_POOL_MAX` |

A stack writes the number it deployed, or `operator` for a count that came from a knob. A roll writes the number it set, or `operator` for a value it kept. At the next roll:

- **The value still equals its record: it is Caelo's**, and becomes what the server holds now, up or down. An install an update lowered to one instance on a db-f1-micro goes to four on a db-custom-1-3840 at its next update, with no step beyond the tier change, and to one again if the tier shrinks.
- **The value differs from its record, or the record says `operator`: it is the operator's.** It stays while the server holds it: a lower count, a smaller pool, a larger pool that still fits. The roll records it as `operator`.
- **The operator's value is more than the server holds:** it is replaced by Caelo's and recorded as Caelo's, and the update's note in Settings → Updates says so ("was set outside Caelo to 12, more than the database server holds: now 5").
- **No record at all** (every install on its first update with this release): an unset value is set. A pool env is Caelo's, because only a stack ever wrote one, from the formula of its day. An instance count is kept when the server holds it next to the gateway's, because a stack knob or the console may have set it; one that is exactly what Caelo would set is recorded as Caelo's, and one the server does not hold follows the server.

Counts are settled before pools, the gateway's before the admin's: an admin count that does not fit beside the gateway's gives way, never the other way round. The pool is then the tier's (see "An instance's pool is never all the rest"), unless the operator's own is kept. For the `cms_public` pool "what the server holds" is the 4 connections per instance the budget reserves.

To hand a value back to Caelo, set its label to the value the service has now; the next update moves it.

All of this is about the revision's maximum (`--max-instances`, what the stacks set and the console shows on a revision). Cloud Run also has a service-level maximum (`--max`, the console's service scaling), which the roll neither reads nor writes. Cloud Run applies the smaller of the two, so a service-level value set by hand only lowers what runs; the budget is sized for the revision's count and is never exceeded, and the pool does not grow with fewer instances.

Other rules:

- **The same answer as a fresh install.** `stackScaleOut` and `liveScaleOut` call the same fit with the same reserves; tests pin that an old install after its update and a new one of the same tier get the same counts, pools and labels.
- **A revision's minimum above the new maximum comes down with it** (`--min-instances`). The API refuses a revision whose maximum is below its minimum (an Error 400, `max_instance_count` must be greater than or equal to `min_instance_count`, reported in hashicorp/terraform-provider-google#18969; Google's pages have no line for it). The service-level minimum (`--min`) is left alone: "If service min is 10 but revision max is 5, the revision is strictly capped at 5 instances" (Cloud Run, "Set minimum instances for services"), and a lowered one would stay lowered after the database grew again.
- **Read-only on the database server.** The roll changes no flag and no tier.
- **Refused before anything changes.** `cms-provision upgrade` and the converge job read the server before they set up the first account or secret; the upgrader job plans read-only. Every refusal names the setting that is the cause and a step in the Google Cloud console, because Settings → Updates has no stack knobs (`upgrade/budget-refusal.ts`): no `max_connections` flag (the `gcp` stack has set it since v0.2.49, `gcp-firebase` since its first release), a flag too low for the smallest install (36 connections: one admin instance next to one gateway instance), a `shared_buffers` flag that takes the connections' memory, a machine type too small, or one this release does not know (reported, not changed). A text that suggests a larger machine type also says what #1859 means for it: the change stays through every update, and a later run of the installer would plan the move back. Several Cloud SQL instances can carry the install's name prefix: a read replica (`<primary>-replica`), a clone, a restore test. The install's own is the one the admin connects to: a replica never is, and of the rest it is the one whose IP address or DNS name is the host of the admin's `ADMIN_DATABASE_URL`. Only when that still names no single instance is the update refused, with each instance's addresses and how to tell which one is live. (The backup still takes the first one listed; so does every other lookup by that prefix.) The release being installed is the one that decides: the upgrader job and the converge job hand over to the target release's own image before the server is read (#1029; `planAppRoll` runs in stage 2 only), and a terminal upgrade runs the target's CLI. So an install whose machine type one release did not know takes a later release that does.
- **No new grant.** The upgrader's backup role has held `cloudsql.instances.get` and `.list` since contract 2, and labels are part of the service a roll already updates. gcloud copies a service's labels onto the revision template, which the stacks do not set, so `template.labels` is on the stacks' ignore list (`CLOUD_RUN_IGNORE_CHANGES`): without it an installer run after a roll would plan a new revision of the admin and the gateway only to drop the copies. Since #1029 the upgrader job runs the target release's code, so this reaches an install with its next update of any kind, without an infrastructure-contract bump. (Contract 21 was the bump that carried #1463 to installs whose job still ran old code.)

Self-hosted needs no such step: its `upgrade` rewrites the Compose file, pool env included, from the release it installs. AWS and Azure have no in-cloud update yet (#749, #750); their stacks deploy the budget, and the admin refuses an update there with what to run instead.

### What schema growth costs the default tier

Every table and trigger a migration or a shipped plugin adds raises what a `cms_admin` connection holds, about 0.16 MB per table with its triggers (the shipped plugins' 58 tables and 236 triggers add 9.1 MB). When the memory test fails, a constant goes up, and the default tier's fit comes down with the next update of every install on it:

| `adminPool` | db-f1-micro | db-g1-small |
|---|---|---|
| 32 MB (until 2026-12-04, 30.3 measured) | 1 × 4, 8 gateway instances | 3 × 4, 10 |
| 33–35 MB | 1 × 4, 7 | 3 × 4, 10 |
| 36 MB (2026-12-04, 35.6 measured at 286 tables) | 1 × 4, 6 | 3 × 4, 10 |
| 37 MB (today: 34.0 measured honestly at 305 tables with migration 1188, 2026-12-10; 36.27 at 293 tables, 2026-12-05) | 1 × 4, 6 | 3 × 4, 10 |
| 38–39 MB | 1 × 4, 5 | 2 × 6, 10 |
| 40 MB | 1 × 4, 5 | 2 × 5, 10 |
| 41–42 MB | 1 × 4, 4 | 2 × 5, 10 |
| 43–45 MB | 1 × 4, 3 | 2 × 5, 10 |
| 46–47 MB | 1 × 4, 2 | 2 × 5, 10 |
| 48–50 MB | 1 × 4, 1 | 2 × 4, 10 |
| 51 MB | refused: not even the smallest install fits | 2 × 4, 10 |

The measured 36.27 MB rounded up to the next whole MB was 37, so the default tier still holds six gateway instances, with 2 MB left (6 MB at 36). #1971 measured the share with a site's statistics (36.6 MB) and migration 1188 brought it to 34.0 MB, so 37 MB now holds with 3 MB to spare. With `schemaWork` growing alongside (it is part of the reserves), a db-f1-micro is refused after about 95 more tables. The gateway's ceiling there drops first: to 5 once the share passes 37 MB, after about 19 more tables, to 4 after about 37.

## A pool is always at its cap

Measured on Bun 1.4.4 (the adapter's minimum): a pool does not grow with its load. Every transaction the adapter opens reserves a connection, and `reserve()` hands out the next connection of the pool in turn, opening a new one each time until the pool is at its cap. Twelve transactions one after the other on a pool of 4 open four connections; plain statements outside a transaction would reuse one. `pool-guard.integration.test.ts` pins this and the cap of 1,024 prepared statements, so a Bun release that changes either fails a test instead of silently changing what the budget stands on.

Three consequences:

- **Every instance that does anything holds its whole pools**, however little it does. Without the pool env an admin instance held 10 `cms_admin` and up to 10 `cms_public` connections, a staging pool of 2 and a LISTEN connection, and an install from before #1254 could start five such instances. That is how 32 `cms_admin` backends came to be open at once. "Every pool full" is the normal state, not the worst case, which is why the budget counts every pool at its cap and why the number of instances matters as much as the pool size.
- **All connections of a pool age alike.** Each one gets every n-th transaction, so over an instance's life each sees every table, trigger and statement. That is the route to the 65 MB above.
- **The idle time does not shrink a pool while its instance works.** Any trickle of transactions touches every connection again, the scheduler's tick included.
- **A roll overlaps two revisions.** A service's maximum instances are per revision, so while an update rolls the admin, the old revision's instance lives on until its open requests end (a chat stream, a build's carrier), next to the new one's. For that time the admin holds two instances' pools. On a db-f1-micro the second one's connections hold 174 MB (the pool's 148, its `cms_public` pools' 24, its LISTEN 2): the headroom's 154 MB, the 2 MB the budget leaves unassigned there, and 18 MB beyond both. The 49 connections the budget leaves unassigned there cover its 11.

### Why the idle time stays at 300 seconds

`POOL_IDLE_TIMEOUT_SECONDS` (query-api `adapter.ts`) is 300 because the network forgets an idle connection after about ten minutes. #1772 asked whether a request-billed admin on a small database should close idle connections sooner, to give their memory back. Measured:

| | |
|---|---|
| held by an idle, warm `cms_admin` connection | 26–65 MB of the database server's memory |
| opening a new connection (SCRAM, loopback, no TLS) | 5–35 ms |
| first read of a table on a new connection | 3.5 ms per table (816 ms for all 224, 23 ms the second time) |
| parsing a statement again | 0.14 ms each (54 ms for the 400 most-run ones) |
| a new connection after its first 50 / 200 / 400 statements | holds 4.4 / 7.7 / 14.2 MB |

A shorter idle time would not lower the memory an instance holds while it works (see above). It would only act after a pause longer than itself, and then each of the next transactions, one per connection of the pool, opens a new connection and rebuilds its caches: about 50 to 150 ms per connection for a typical request (10–30 tables, 20–50 statements) on the machine that measured it, several times that on a db-f1-micro's fifth of a core, at the start of every burst of work. And on request-billed CPU the timer that closes an idle connection only runs while a request is open, so during the pauses it is meant for it does not run at all. The memory is bounded by the pool's size, which the budget sets, so the idle time stays.

Since #1971 the lifetime (`POOL_MAX_LIFETIME_SECONDS`, also 300 s) closes every work connection no later than this timer would. Bun closes an unused connection by itself when its lifetime is over, as it does when its idle time is (`pool-guard.integration.test.ts` pins both: a 2 s lifetime closed an unused connection after 2 s with a 300 s idle time), and a connection that sat unused for 300 s is at least 300 s old. So while the lifetime is on, the protection against the ten-minute idle drop comes from it for the work pools, and this timer is what keeps it where the lifetime is off (`CAELO_DB_POOL_MAX_LIFETIME_SECONDS=0`, the per-flow budget's admin) and on the one-connection cancel pool.

Two follow-ups were left open, both about the statement cache:

- **A connection lifetime.** Decided in #1971: `POOL_MAX_LIFETIME_SECONDS` is 300. Bun.SQL's `maxLifetime` closes a connection once its lifetime is over, a busy one after its transaction (a 4 s transaction survived a 2 s lifetime; the next statement ran on a new connection), which keeps long-lived pools from filling their statement caches. On a seeded site a connection grew to 31–34 MB in eight minutes of every flow and kept growing; see "What a pooled connection holds at work".
- **Prepared statements off.** Still open, and not taken by #1971. `new SQL({ prepare: false })` exists in Bun 1.4.4 and does what it says: after 1,100 distinct statements run six times each, the connection held 1,024 prepared statements and 40 MB for them with the default, and none and 0 MB with it off. That makes the schema's share (about 37 MB) the hard bound of a pooled connection instead of about 65 MB. The price is a parse and a plan for every statement: 0.09–0.10 ms instead of 0.04–0.05 ms for a statement the connection had seen before, on an idle loopback server. On a database with a fifth of a core the price is the larger part: in the load run below a pooled connection held 17–18 MB instead of 38–40, and an MCP call took 5.2–5.6 s at the median instead of 0.9–1.4 s, with half as many Stages finished and the database at its CPU share in 95 % of the samples instead of 50–69 %.

## What the default install's pools carry

One admin instance with pools of 4 and 4 is the whole write capacity of a default install, so #1772 measured it under the load that stalled production: the scale gate's harness (`scripts/scale-gate`) on GitHub Actions, a site of 362 pages in two languages with six plugins active, 15 MCP agents reading and writing in parallel, one editor, and Stages one after the other for ten minutes. The database was a container with 614 MB, a fifth of a core and 100 connections, the admin one process with 1 vCPU. The same code ran in each shape; only the pool env differed.

| | Pools 4 / 4 (5 runs) | No pool env, 10 / 10 (2 runs) | 50 / 50 in one process, the connections five old instances could open (1 run) |
|---|---|---|---|
| pool-acquire errors | 0 | 0 | 0 |
| deep health probes (every 5 s) that were not 200 | 0 of 608 | 0 of 244 | 0 of 122 |
| MCP calls that ran | 1,110–1,210 | 828–980 | 480, 12 timed out |
| MCP call, p50 / p95 | 0.9–1.4 s / 4.8–7.3 s | 2.5–3.9 s / 7.3–11.0 s | 11.0 s / 24.2 s |
| editor preview, p50 | 1.7–2.3 s | 4.6–5.0 s | 15.0 s |
| Stages finished | 31–40, all that were asked | 10–16, all | 0 of 7 |
| a Stage after the first, median | 13.1–13.6 s | 24.7–36.7 s | none |
| Postgres backends, peak | 15 | 27 | 97 |
| times the database hit its memory limit / swap | 0 / 0 | 126–278 / 0 | 8,027 / 566 MB |

The small pools carried more work than the large ones, because the database's fifth of a core, not the pool, is what the load waits for: with 10 connections per pool it sat at its CPU share in 89–98 % of the samples, with 4 in 50–72 %. The third column is production's failure reproduced: two more attempts at 50 / 50 did not get past boot (`remaining connection slots are reserved`).

Two things this run changed. The MCP gate refused 101–162 calls per run on a pool of 4 for the length of the queue alone, with the queue's head waiting under 0.3 s every time; with the limit of "When the pool is full anyway" below it refused 1 and 2, and the 95th percentile of an MCP write fell from 5.4–6.2 s to 2.0–2.2 s. The editor's slowest preview of thirteen rose from 3.3–3.7 s to 4.8 s with it, its median did not move. And the longest holder of a pooled connection during a Stage is the build's own plugin answers (`static-generator.plugin-call`, 5.6 to 6.2 s at the longest on that database): one of the four connections, by design (#1254).

What the run is not: the site is synthetic, the Stage path writes local files and its audit runs no Lighthouse, and the 50 / 50 shape has one process's CPU, not five. No number here is from production.

## Why the pool is not just raised

A pool larger than its share does not create connections the server does not have. It only moves the wait from the pool, where it is bounded (`POOL_ACQUIRE_TIMEOUT_MS`) and says which caller waited, to the server, where it fails with "too many clients" for whichever process connects last, often a migration or a fresh instance. A pool that is full while the database idles is a code problem: a transaction holding a connection while it waits for a second one, or for the network. The pool guard (query-api `pool-guard.ts`) and #1254's render-hook and redirect-sync work fix those. The budget only makes sure that when the pools are full, the server really is.

## When the pool is full anyway: MCP back-pressure (#1375)

The adapter counts its own checkouts (`DatabaseAdapter.poolPressure`, query-api `pool-pressure.ts`): connections in use and by which holder, callers waiting and for how long. Bun.SQL keeps no such count. While callers wait for an admin connection and the oldest has waited a second (or the queue is longer than a burst of parallel agents makes it, see below), every request under `/api/mcp/*` is answered at once with `429` and `Retry-After` (admin-core `mcp-back-pressure.ts`, called first in the admin's `hooks.server.ts`), before it touches the database. The remote endpoints answer with a JSON-RPC error, the stdio bridge turns the 429 into a tool error, and both tell the agent to wait the named seconds and send the same call again unchanged. The editor, the chat and the workers are not refused; they keep the bounded acquire wait. An op whose own checkout runs into the acquire deadline fails with `HandlerError.busy` (not `internal`: load is not a defect) and the MCP routes answer it with the same 429.

Why only MCP: external agents are the traffic that grows without bound (every parallel session adds a stream of calls) and the only callers that can wait and retry. On 2026-11-03 up to ten sessions ran against one admin; each new call waited the 10 s deadline, failed with a 500 and was sent again, so the queue never drained. The first refusal per 30 s window is logged with the pool's longest holders, which names what kept the connections.

The queue's length alone refuses a call only beyond a burst: an instance takes 20 calls at once, holding a connection or waiting for one (`MCP_BURST_CALLS`, the parallel agent sessions the scale gate drives), and never fewer waiters than its pool has connections (`mcpQueueLimit`). By pool size the limit is 18 waiters on a pool of 2, 16 on 4, 15 on 5, 11 on 9, 10 on 10 and the pool's own size above that (72 on self-hosted's 72). So it changed for every pool below 10, the larger GCP tiers' pool of 5 included (5 before, 15 now), and AWS's pool of 4 (16). Only the pool of 4 was measured, with 15 agents, which never puts 16 callers in the queue. With 20 or more calls arriving at once the last one admitted waits for about four rounds of the pool (about 6 s at the load run's pace), and so does an editor request or a health probe that arrives behind it. Until #1772 the limit was the pool's size. That fitted pools of 5 to 10; on the default install's pool of 4, fifteen agents sending their first call in the same moment had the ninth and every later one turned away for 5 s, on a pool that serves the burst in a fraction of a second. How long the queue's head has waited is what says whether the pool moves, and that test is unchanged.

Back-pressure does not replace fixing what holds the pool. In that incident it was reads that walked the shared draft's whole pending history (every pending content-instance snapshot, sorted, per `content_instances.get`); they now read the draft head (`draft_pending_entities`) instead.

### What the error says (#1772)

A caller whose wait runs out gets `PoolAcquireTimeoutError`. Its message reports the pool as the adapter counted it at that moment (`describeAcquireTimeout`, query-api `pool-guard.ts`), because the two things it can mean need different next steps:

- `all 4 of its connections are in use (longest: pages.build_page for 14.0 s, …); 2 other callers are waiting too`: the admin is the limit, and the holders name the requests.
- `0 of its 4 connections are in use, so the pool is not full: a new connection to the database did not open in time`: the limit is not the pool's size. The database server is slow to accept connections (out of CPU or memory, or at its connection limit), or the admin instance had no CPU left for the handshake; the message names both and says to check the database server's load first. Until #1772 this case also read "every connection is busy"; on 2026-11-26 an instance that held no connection at all said so while the database swapped.

MCP callers read the same truth. The 429 of the gate, and the 429 of a call whose own wait ran out (`HandlerError.busy` carries the pool's count), say one of three things, each with its own advice (`mcpBusyMessage`):

- "all 4 database connections of this admin instance are in use and 3 calls wait for one": fewer parallel calls help.
- "this admin instance is still opening its database connections (0 of 4 are open) and 16 calls wait for one": the gate's answer when the pool is not full and nobody has waited a second yet. A caller counts as waiting until its connection is there, so an instance that just started looks like this under a burst of first calls. Nothing is slow, and it passes by itself.
- "a new database connection did not open in time (0 of this admin instance's 4 are in use)": someone has waited a second or more for a connection the pool had room for. Fewer parallel calls do nothing for a database that is slow to accept connections. The local bridge reads at most 500 characters of a 429, so the text stays below that, and a test pins it.

The not-full message is only honest while the driver gives a slot back when a wait is abandoned. It does: a wait that runs out while its connection is still opening leaves no slot taken when the database answers later, and the late connection joins the pool (`pool-guard.integration.test.ts`, through a proxy that delays the handshake).

The count covers every checkout production code makes: the adapter's transactions, `begin()` and `reserve()` on the raw handles (the rate limiter, the provider resolver and the GC workers use `begin()`; counted since #1375), the health probe (`ping`) and the identity probe. A reservation's hold ends when it is released, closed, or left through a `using` block. `scripts/raw-pool-counted.test.ts` counts every production use of a pool handle that the count would miss, a statement sent straight to a raw handle or anything sent through the adapter's drizzle handles, and fails on one more than the reviewed list has, in any file.

### The health probe on a pool of 4

`/_caelo/health` reserves a connection of each pool with a 5 s deadline, and an update rolls back when twelve such probes, 5 s apart, all fail. The probe is a waiter like any other, served in its turn: with eight callers keeping a pool of 4 busy with 200 ms transactions (four holding, four waiting), it waited 0.2 to 0.4 s (`pool-guard.integration.test.ts`), and in the load run (15 agents, Stages back to back) none of 608 probes failed and the slowest took 1.0 s. Nothing in the admin holds a pooled connection for long: the one transaction that outlasts the role timeouts, a build's, runs in the generator subprocess on a pool of its own (`LONG_TRANSACTION_ALLOWLIST`). What bounds the probe's wait is the queue ahead of it, and the MCP gate lets that grow to 16 callers on a pool of 4. That was not measured: 20 or more agents calling in the same moment can put a probe behind a queue of about 6 s, and that probe then misses its deadline. An update is rolled back only when twelve in a row do, which needs the queue to stay that long for a minute, by which time the gate's 1 s rule refuses every new MCP call.
