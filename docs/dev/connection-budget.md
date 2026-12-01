# Database connection budget

Issues #1254 and #1772. Every Caelo process that talks to Postgres holds connection pools, and all of them draw from one server: one `max_connections` and one machine's memory, because `cms_admin` and `cms_public` live on the same server. This page explains how each pool's size and each service's maximum instances are derived, how an existing install gets them, and why the answer to "the pool is full" is not a bigger pool.

## The problem it fixes

Before #1254 every pool took Bun's default of 10. A default GCP install runs up to 5 admin instances with two pools each, so the admin alone asked for 5 × 2 × 10 = 100 connections, exactly the server's `max_connections`. The gateway (up to 100 instances, one pool each), the static generator, migrations, the jobs and Cloud SQL's own agents had nothing left. Under load, the last instance to scale up could not connect at all, and it failed with "too many clients" at the worst moment.

## The formula

`@caelo-cms/shared` `pool-budget.ts` (`computePoolBudget`, re-exported by `@caelo-cms/query-api`) names every fixed consumer as a reserve, then splits what is left across the admin instances' `cms_admin` pools, the pools the write path uses. It splits twice, once in connections and once in memory, and the pool is the smaller result:

```
by connections = floor((maxConnections − Σ reserves) / adminMaxInstances)
by memory      = floor((memory − shared_buffers − headroom − Σ reserves' MB)
                       / (adminMaxInstances × 32 MB))
adminPoolMax   = min(by connections, by memory)
```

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

Measured on PostgreSQL 17.11 with the schema at migration 0950, as the sum of the backend's memory contexts (`pg_backend_memory_contexts`) once its transaction is over. Two shapes: the core schema alone (210 tables, 333 triggers), and the core schema with every shipped plugin's tables provisioned (238 tables, 445 triggers), the largest schema a release has. `BACKEND_MEMORY_MB` in `pool-budget-memory.ts` rounds each up, for what a process holds outside its memory contexts.

| Connection | Core schema | With every shipped plugin | Budget (`BACKEND_MEMORY_MB`) |
|---|---|---|---|
| ran nothing of its own (LISTEN, a provider agent) | 1.3 MB | 1.3 MB | `idle` 2 |
| a gateway's, `public_role` on `cms_public`: read every table it may | 2.0 MB | 3.1 MB | `small` 4 |
| the admin's on `cms_public`: read every table | 3.1 MB | 3.2 MB | `small` 4 |
| `admin_role` on `cms_admin`: read every table once | 11.7 MB | 12.0 MB | `schemaWork` 13 |
| … and fired every trigger once | 25.7 MB | 30.3 MB | `adminPool` 32 |
| … and prepared the 1,024 statements the integration suite ran most | | up to 28.6 MB more: about 59 MB | |
| a pooled `cms_admin` connection in production, on average | | 30–33 MB | |

The last two rows need explaining.

- **Prepared statements.** Bun.SQL prepares every parameterised statement by name and keeps up to 1,024 per connection (measured: the 1,025th distinct statement is no longer prepared). The integration suite's first 40 files alone ran 1,237 distinct statements as `admin_role`, so a connection that lives long enough fills the cache. Preparing 977 of the 1,024 most-run ones cost 20.7 MB (21.5 kB each), and the 251 generic plans Postgres kept after six runs another 7.9 MB.
- **The production average.** Cloud SQL's swap and backend counts on 2026-12-01 (17–26 backends with 170–200 MB of swap when idle, 44 backends with 776 MB at the peak) put a pooled `cms_admin` connection at about 30–33 MB. That is an estimate: the lighter connections are taken at the numbers above, and the server itself at 130–250 MB.

`adminPool` is the schema's share at its largest, not the 59 MB a connection reaches once it has also run every statement. Production agrees with it: a pooled connection there holds part of the schema's share and part of the statement cache, about 32 MB together. With the ceiling instead, the default db-f1-micro could not hold the smallest install (one admin instance with the minimum pool of 4 next to one gateway instance would need 368 MB of the 332 MB it has for connections), so the default tier would have to change. What stands against that risk on a db-f1-micro: the pool of 4 can exceed its budget by 4 × (59 − 32) = 108 MB, and the headroom is 154 MB.

`packages/admin-core/src/__tests__/backend-memory.integration.test.ts` repeats the schema's rows on every run, for both shapes, and fails when one outgrows its constant. A migration or a shipped plugin that adds tables or triggers moves these numbers; the test says which constant to raise, and the pool-budget tests then show what the smallest tier still holds.

### What the server leaves for connections

```
for connections = memory − shared_buffers − headroom
```

- **memory**: the tier's, from its name (provisioning `database-memory.ts`). Cloud SQL: db-f1-micro 614 MB, db-g1-small 1,740 MB, `db-custom-<vCPU>-<MB>` as named, `db-perf-optimized-N-<vCPU>` 8 GiB per vCPU. RDS: the `db.t3` / `db.t4g` sizes, 4 GiB per vCPU for `db.m*`, 8 for `db.r*`. Azure: the burstable SKUs by name, 4 GiB per vCore for the D series, 8 for the E series. A tier the file does not know is refused with the ones it does: a guessed memory would size pools the server cannot hold.
- **shared_buffers**: the server's setting where it is known. A db-f1-micro reports 128 MB (`SHOW shared_buffers` in production), RDS sets a quarter of the class's memory, and an instance's own `shared_buffers` flag is read by `upgrade`. Otherwise the budget sets aside a third of the memory (`sharedBuffersAllowanceMb`), the largest default among the managed providers, so an unstated setting never over-commits the rest.
- **headroom**: a quarter of the memory (`SERVER_MEMORY_HEADROOM_SHARE`), given to no connection: the operating system and the provider's agents, Postgres's own processes and its shared memory beyond shared_buffers, the working memory of running queries (`work_mem` per sort or hash) and autovacuum.

A db-f1-micro: 614 − 128 − 154 = 332 MB for connections. The reserves of the default install hold 202 MB of it (eight gateway instances 80, two overlapping builds 34, a migration run 26, the jobs 16, the provider's agents 10, the staging gateway 10, and the one admin instance's LISTEN and public pools 26). The remaining 130 MB are four `cms_admin` connections. All ten gateway instances would leave room for three, below the minimum pool, so the gateways' ceiling on this tier is eight.

### The scale-out follows from it

How many instances a service may start is part of the budget, because every instance opens its pools (see "A pool is always at its cap" below). `fitPoolBudget` (`pool-budget-fit.ts`) finds the most a server holds below given ceilings, in two steps: the gateway instances that still leave one admin instance its minimum pool (visitors keep their scale-out before the admin gets a second instance), then the admin instances that fit next to them.

| Tier | Admin instances | `cms_admin` pool each | Gateway instances | Sized by |
|---|---|---|---|---|
| db-f1-micro (614 MB), the default | 1 | 4 | 8 | memory |
| db-g1-small (1.7 GB) | 3 | 4 | 10 | memory |
| db-custom-1-3840 and larger | 4 | 5 | 10 | connections (100) |

A count the operator sets is never changed. One the server cannot hold is refused:

```
pool budget: a database server with 614 MB of memory cannot hold 4 admin instances with the
minimum of 4 cms_admin connections each. After shared_buffers (128 MB) and the headroom for
the server itself (154 MB), 332 MB are left for connections; the reserved ones hold 300 MB
(maintenance 10, migrations 26, …), and 4 × 4 cms_admin connections hold 512 MB (32 MB
each): 812 MB in all. Lower adminMaxInstances to 1 and gatewayMaxInstances to 8, or choose a
database tier with at least 1950 MB of memory.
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
| `gcp`, `gcp-firebase` [db-f1-micro] | 100 (`maxConnections`, Cloud SQL flag) | 1, the most the tier holds up to 4 (`adminMaxInstances`; 4 before #1772, 5 before #1329) | 8, the most the tier holds up to 10 (`gatewayMaxInstances`; 10 before #1772, a fixed 100 before #1254), staging 1 | 4 (5 from db-custom-1-3840 up) |
| `aws` [db.t4g.small] | 100 (`maxConnections`, RDS parameter group) | 4 (5 before #1329) | 10, staging 1 | 5, exported as `poolBudgetEnvOut` with `scaleOutOut` until the task definitions exist (#749) |
| `azure` [Standard_B2s] | 429 (`maxConnections`, server parameter; the Standard_B2s limit) | 9: the admin, orchestrator and runner apps at 3 replicas each (10 each before #1772) | 10, staging 1 | 4 |
| `self-hosted` | 100 (Compose `command`) | 1 | 1, staging 1 | 72 (77 before #1329) |

`adminMaxInstances` and `gatewayMaxInstances` are empty by default in each `Pulumi.yaml`. Empty means "the most the tier holds"; a number is the operator's and is kept or refused.

Self-hosted has no memory half. Postgres is one container on a machine the operator sizes, so there is no tier to read, and the Compose budget bounds connections alone. The numbers above say what that machine needs: with the admin's pool of 72 in use, about 2.3 GB for the `cms_admin` connections (up to 4.2 GB at their ceiling).

### #1329: the staging database, and why `max_connections` stayed at 100

The staging database added two reserves: the staging gateway (3 connections at one instance) and the admin's `cms_public_staging` pool (2 per admin instance). On the default GCP server the five admin instances before then no longer got the minimum `cms_admin` pool (5 × 2 + 3 more reserved leaves 10 for 5 instances, below `ADMIN_POOL_FLOOR`). Two ways out were weighed:

- **Raise `max_connections` to about 150.** Not taken for the default `db-f1-micro` (shared core, 614 MB). Cloud SQL's own default for that memory is 25 connections, and the stack already runs it at 100. #1772 measured what that memory holds: far fewer than 100 (see "The memory half").
- **Lower the instance counts.** Taken: the GCP and AWS stacks start at most four admin instances (`DEFAULT_ADMIN_MAX_INSTANCES`), and the staging gateway at most one (`DEFAULT_STAGING_GATEWAY_MAX_INSTANCES`, staging serves the team, the audit and admitted crawlers, never the public). On a server with the memory for it, each admin instance keeps its five `cms_admin` connections and the 100 slots are fully assigned (0 left over).

An install whose operator set `adminMaxInstances` to 5 explicitly gets the formula's refusal at the next `pulumi preview`, naming the connections it needs.

## What an update brings an existing install to

`upgrade` runs no `pulumi up`, so nothing a stack computes reaches an install that already exists. The app-roll therefore applies the budget in the revision that rolls each image (provisioning `upgrade/app-roll.ts`), both from Settings → Updates (the upgrader job, and the converge job for a cloud-setup release) and from `cms-provision upgrade`. An install must not depend on which of the two last touched it (CLAUDE.md §11.C).

**The gateways (#1463).** An install from before the budget kept 100 gateway instances and no pool env against `public_role`'s limit of 30, and bursts failed with `too many connections for role "public_role"`. Their pool size depends on nothing else, so the roll sets `CAELO_DB_PUBLIC_POOL_MAX=2` (`GATEWAY_POOL_ENV`) and lowers their max instances to at most 10, staging 1 (`GATEWAY_MAX_INSTANCES_CEILING`).

**The admin (#1772).** An install from before #1254 ran its admin with no pool env at all, which is Bun's 10 connections per pool, and with the max instances of its day. The admin's pools depend on the server, so the roll reads the server: the Cloud SQL instance's tier and `max_connections` flag (`upgrade/live-database.ts`, one `gcloud sql instances describe`), and each service's maximum instances as it runs. From those it takes the same fit a stack takes (`liveScaleOut`) and sets `CAELO_DB_POOL_MAX`, `CAELO_DB_PUBLIC_POOL_MAX` and `--max-instances` on the admin. On a db-f1-micro with 100 connections that is one instance with pools of 4 and 4, and the gateways' maximum comes down from 10 to 8.

Rules both follow:

- **Lowered, never raised.** A roll cannot see the stack's knobs, so the live maximum instances are ceilings. A smaller count an operator set stays, and the pools are sized for it.
- **The same answer as a fresh install.** `stackScaleOut` and `liveScaleOut` call the same fit with the same reserves; a test pins that an old install, after its update, and a new one of the same tier get the same pools and counts.
- **Read-only on the database server.** The roll changes no flag and no tier. A server whose settings cannot size the pools (no `max_connections` flag, a tier whose memory is unknown) or that holds not even one admin instance next to one gateway instance stops the update before anything changes, with the step: which setting of which Cloud SQL instance to change.
- **No new grant.** The upgrader's backup role has held `cloudsql.instances.get` and `.list` since contract 2, so reading the instance needs no converge. Since #1029 the upgrader job runs the target release's code, so this reaches an install with its next update of any kind, without an infrastructure-contract bump. (Contract 21 was the bump that carried #1463 to installs whose job still ran old code.)

Self-hosted needs no such step: its `upgrade` rewrites the Compose file, pool env included, from the release it installs. AWS and Azure have no in-cloud update yet (#749, #750); their stacks deploy the budget, and the admin refuses an update there with what to run instead.

## A pool is always at its cap

Measured on Bun 1.4.4 (the adapter's minimum): a pool does not grow with its load. Every transaction the adapter opens reserves a connection, and `reserve()` hands out the next connection of the pool in turn, opening a new one each time until the pool is at its cap. Twelve transactions one after the other on a pool of 4 open four connections; plain statements outside a transaction would reuse one. `pool-guard.integration.test.ts` pins this and the cap of 1,024 prepared statements, so a Bun release that changes either fails a test instead of silently changing what the budget stands on.

Three consequences:

- **Every instance that does anything holds its whole pools**, however little it does. Without the pool env an admin instance held 10 `cms_admin` and up to 10 `cms_public` connections, a staging pool of 2 and a LISTEN connection, and an install from before #1254 could start five such instances. That is how 32 `cms_admin` backends came to be open at once. "Every pool full" is the normal state, not the worst case, which is why the budget counts every pool at its cap and why the number of instances matters as much as the pool size.
- **All connections of a pool age alike.** Each one gets every n-th transaction, so over an instance's life each sees every table, trigger and statement. That is the route to the 59 MB above.
- **The idle time does not shrink a pool while its instance works.** Any trickle of transactions touches every connection again, the scheduler's tick included.

### Why the idle time stays at 300 seconds

`POOL_IDLE_TIMEOUT_SECONDS` (query-api `adapter.ts`) is 300 because the network forgets an idle connection after about ten minutes. #1772 asked whether a request-billed admin on a small database should close idle connections sooner, to give their memory back. Measured:

| | |
|---|---|
| held by an idle, warm `cms_admin` connection | 26–59 MB of the database server's memory |
| opening a new connection (SCRAM, loopback, no TLS) | 5–35 ms |
| first read of a table on a new connection | 3.5 ms per table (816 ms for all 224, 23 ms the second time) |
| parsing a statement again | 0.14 ms each (54 ms for the 400 most-run ones) |
| a new connection after its first 50 / 200 / 400 statements | holds 4.4 / 7.7 / 14.2 MB |

A shorter idle time would not lower the memory an instance holds while it works (see above). It would only act after a pause longer than itself, and then each of the next transactions, one per connection of the pool, opens a new connection and rebuilds its caches: about 50 to 150 ms per connection for a typical request (10–30 tables, 20–50 statements) on the machine that measured it, several times that on a db-f1-micro's fifth of a core, at the start of every burst of work. And on request-billed CPU the timer that closes an idle connection only runs while a request is open, so during the pauses it is meant for it does not run at all. The memory is bounded by the pool's size, which the budget sets, so the idle time stays.

One follow-up remains open: a connection lifetime. Bun.SQL's `maxLifetime` replaces a connection between two uses (a 4 s transaction survived a 2 s lifetime; the next statement ran on a new connection), which would keep long-lived pools from filling their statement caches. How much it saves depends on how fast a production connection grows, which only production can say.

## Why the pool is not just raised

A pool larger than its share does not create connections the server does not have. It only moves the wait from the pool, where it is bounded (`POOL_ACQUIRE_TIMEOUT_MS`) and says which caller waited, to the server, where it fails with "too many clients" for whichever process connects last, often a migration or a fresh instance. A pool that is full while the database idles is a code problem: a transaction holding a connection while it waits for a second one, or for the network. The pool guard (query-api `pool-guard.ts`) and #1254's render-hook and redirect-sync work fix those. The budget only makes sure that when the pools are full, the server really is.

## When the pool is full anyway: MCP back-pressure (#1375)

The adapter counts its own checkouts (`DatabaseAdapter.poolPressure`, query-api `pool-pressure.ts`): connections in use and by which holder, callers waiting and for how long. Bun.SQL keeps no such count. While callers wait for an admin connection and the oldest has waited a second (or as many wait as the pool has connections), every request under `/api/mcp/*` is answered at once with `429` and `Retry-After` (admin-core `mcp-back-pressure.ts`, called first in the admin's `hooks.server.ts`), before it touches the database. The remote endpoints answer with a JSON-RPC error, the stdio bridge turns the 429 into a tool error, and both tell the agent to wait the named seconds and send the same call again unchanged. The editor, the chat and the workers are not refused; they keep the bounded acquire wait. An op whose own checkout runs into the acquire deadline fails with `HandlerError.busy` (not `internal`: load is not a defect) and the MCP routes answer it with the same 429.

Why only MCP: external agents are the traffic that grows without bound (every parallel session adds a stream of calls) and the only callers that can wait and retry. On 2026-11-03 up to ten sessions ran against one admin; each new call waited the 10 s deadline, failed with a 500 and was sent again, so the queue never drained. The first refusal per 30 s window is logged with the pool's longest holders, which names what kept the connections.

Back-pressure does not replace fixing what holds the pool. In that incident it was reads that walked the shared draft's whole pending history (every pending content-instance snapshot, sorted, per `content_instances.get`); they now read the draft head (`draft_pending_entities`) instead.

### What the error says (#1772)

A caller whose wait runs out gets `PoolAcquireTimeoutError`. Its message reports the pool as the adapter counted it at that moment (`describeAcquireTimeout`, query-api `pool-guard.ts`), because the two things it can mean need different next steps:

- `all 4 of its connections are in use (longest: pages.build_page for 14.0 s, …); 2 other callers are waiting too`: the admin is the limit, and the holders name the requests.
- `0 of its 4 connections are in use, so the pool is not full: a new connection to the database did not open in time`: the database server is the limit (out of CPU or memory, or at its connection limit), or the instance had no CPU for the handshake. Until #1772 this case also read "every connection is busy"; on 2026-11-26 an instance that held no connection at all said so while the database swapped.

The count covers every checkout production code makes: the adapter's transactions, `begin()` and `reserve()` on the raw handles (the rate limiter, the provider resolver and the GC workers use `begin()`; counted since #1375), the health probe (`ping`) and the identity probe. `scripts/raw-pool-counted.test.ts` fails on a production caller that sends a statement straight to a raw handle, which the count would miss.
