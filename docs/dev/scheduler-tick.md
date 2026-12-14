# The scheduler tick

Issue #1140. The admin does periodic work only inside a request, so the work runs on the CPU the request is billed for and never relies on an idle instance (CLAUDE.md §11.B Tier 5). Since #1361 the admin runs on request-billed CPU (`SERVICE_CPU_IDLE.admin`): between requests it gets next to no CPU. One scheduler calls the admin every few minutes. That request runs every task that is due.

## The pieces

| Piece | Where |
|---|---|
| Entry point | `POST /api/internal/scheduler/tick` (`apps/admin/src/routes/api/internal/scheduler/tick/+server.ts`) |
| Who may call it | `authorizeSchedulerTick` (`apps/admin/src/lib/server/scheduler.ts`): the scheduler's service account through IAP (Google Cloud), or the internal token of scope `scheduler.tick` |
| The tick | `runSchedulerTick` (`packages/admin-core/src/scheduler/tick.ts`) |
| Core tasks and their cadences | `coreScheduledTasks` (`packages/admin-core/src/scheduler/core-tasks.ts`) |
| Plugin workers | `pluginWorkerTasks` (`packages/admin-core/src/scheduler/plugin-workers.ts`), over the registry in `packages/plugin-host/src/scheduler.ts` |
| Plugin change consumers | `pluginChangeConsumersTask` (same file): `core:plugin-change-consumers`, every tick |
| Draft-feed full passes | `draftFeedPassesTask` (same file): `core:draft-feed-passes`, the last task of every tick: rounds run on while a pass has work, until the tick's budget is spent; not claimed without a pass (#1998, docs/content-feed.md "Pacing") |
| Content-feed full passes | `core:content-feed` (core-tasks.ts), every tick, a slice of 90 seconds (`runContentFeedPasses`, `packages/plugin-host/src/content-feed/pass.ts`; docs/content-feed.md) |
| Plugin tables, manifest format 2 (epic #1893) | `core:plugin-collect` (every 5 minutes, a slice of 90 seconds): the publish-now backstop, the collect of every due collect or both table, the expiry of check values. `core:plugin-retention` (daily): rows past their retention, staging rows after 7 days, soft-deleted rows, old door counts (`packages/plugin-host/src/tables/tick.ts`; docs/plugin-tables.md §2.7–§2.8) |
| Due-table | `scheduled_tasks` (migration 0550), ops `scheduled_tasks.due` / `scheduled_tasks.claim` / `scheduled_tasks.finish` |
| Interval | install knob `schedulerIntervalMinutes`, 1–15, default 5 |

## How a tick runs

First `scheduled_tasks.due` says, in one statement for the whole list (one more per 2,000 tasks: no manifest limit bounds the plugin workers), which tasks can be due within the next 15 seconds; the others are skipped without a transaction each (#1853). The answer only filters: it leaves out a task that cannot be claimed for 15 seconds (due later, or leased longer), the tick asks again whenever 15 seconds have passed, and the claim below still decides what runs. So a task that turns due while a slow task ahead of it runs is claimed in the same tick. A key the due-table's rule refuses (a control or invisible character, or a `/`, in a plugin worker's name) is never asked for, never written and stops nothing: every tick reports it as a failed run, in its answer and its log. The tick checks each key with the code's rule (`SCHEDULED_TASK_KEY`) before the read, because the claim and the finish judge by that rule, while the table's `[:cntrl:]` depends on the database's locale and lets a zero-width space through under glibc; the read's own check by the table's rule stays as the backstop.

Then for each listed task, in order:

0. A task that says it has nothing to do on this instance (`ScheduledTask.idle`, #1998) is skipped like one that is not due: no claim, no run, no statement.
1. `scheduled_tasks.claim` leases it. The claim succeeds only when the task is due and no other tick holds it, so concurrent ticks on several admin instances run it once. A task the table has never seen is due at once.
2. The tick runs the task, telling it when the tick's budget ends (`run({ deadline })`, the task's lease if that comes first), so a task whose work has no natural end (the draft feed's passes) works until then and no longer. It stops waiting after the task's lease. Such a run keeps its lease until the lease expires, so no other tick starts it twice.
3. `scheduled_tasks.finish` records the outcome and the next due time. An interval task is due again `everySeconds - 60` after its start. The 60 seconds of slack keep a task with the tick's own cadence from being skipped when a tick comes early. A cron task is due at its pattern's next occurrence.

The tick stops claiming once its budget (4 minutes) is spent. A caller that waits for each tick before the next (the self-hosted clock) says when the next comes (`{"nextTickInSeconds": n}`), and the tick's budget then ends 10 seconds before it (`tickBudgetFor`, #1998), so a task that works until the tick's end (the draft feed's passes) leaves every other task its cadence. Tasks it did not reach stay unclaimed and run on the next tick. Every-tick tasks come first, because they are cheap.

A task that throws is recorded as `failed` on its row and runs again at its next due time. It never stops the tick, and the scheduler gets a 200. Neither does one task's bookkeeping: a claim that fails for one task reports that task as failed (it did not run, nothing is leased, it is due again next tick), and a finish that fails (another tick took the lease over, or the database refused) reports it as failed with "its outcome was not recorded"; the tick goes on with the next task. A failing due-read (the database) fails the tick, and the scheduler's next call retries.

## Every request starts the same way (#1361)

The tick is an ordinary request: before it runs, `hooks.server.ts` calls the plugin host's request start (`pluginHostRequestStart`, `packages/plugin-host/src/request-start.ts`), as for every admin request:

- the instance follows the plugin rows (`syncPluginHost`, throttled to one read per 2 s);
- it confirms its plugin runtime rows once they are older than 30 s (`refreshRuntimeHeartbeat`), so plugin health keeps counting a server that serves;
- it starts a change-consumer retry that came due (`resumeDueChangeConsumers`: a failed batch's backoff ended, a claim another instance held lapsed, a wake-up a tool call held for 10 s, #1853), without waiting for it.

None of this has an idle timer. On request-billed CPU a timer would not fire between requests, and an instance that serves no request does nothing a stale view could spoil. While a request is in flight (a chat turn, a Stage, the tick itself), the admin's `handle` holds the heartbeat (`holdRuntimeHeartbeat`, released when the response body ends or the client goes away: an event stream, a streamed page, a media download; at once for a page SvelteKit rendered whole; a load's own `fetch` during SSR holds nothing of its own), and the heartbeat is renewed every 30 s, so a busy server keeps counting as live for the others. Plugin health counts the server that answers a health read whatever its heartbeat says. A server that idled past the 2-minute live window counts neither as running nor as failing, so idling is never read as "not running" and never blocks Publish live (#1008).

The tick's `core:plugin-change-consumers` task drains every change consumer and waits for the drain. So a quiet site also delivers a retry, a consumer whose claim another instance held, or a wake-up the LISTEN never got. A consumer in its failure backoff still waits it out; the task's summary names it. On an instance whose boot could not start the consumer loop, the task starts it. The tick drains whatever AI tool calls on the instance hold the consumers' wake-ups at that moment (#1853, [state-and-changes.md](./state-and-changes.md) §5): it is the backstop, and it never waits for a call to end.

## Adding a task

- **Core maintenance:** add an entry to `coreScheduledTasks`, with a `core:<name>` key and a cadence. The body resolves with an optional one-line summary, or throws with a message that names the cause. Do not add a `setInterval`: `scripts/no-background-timers.test.ts` fails on any new one.
- **A plugin's periodic work:** declare it in `manifest.workers[]` with a cron pattern. It runs at that cadence, rounded up to the tick. A run must finish within its 5-minute lease, so the plugin chunks larger work (the `_run_pending_units` pattern). A worker that recomputes published rows from visitor data reads the collected rows of both environments in the admin (their `environment` column) and writes its result through `ctx.adminQuery`; the table's direction publishes it (#1333; format 1's per-database runs, `publicDatabases`, are gone with #1895). A failed run fails the task row. A runtime-installed plugin's worker runs the same way, each run a sandboxed call of the background pool with the `worker` budget (240 s, [external-plugin-brokers.md](./external-plugin-brokers.md) §4.4), and its private storage on main as the plugin actor (#1729). The validator parses the pattern with croner (`parseWorkerCron`, the scheduler's own parse) in every review and refuses one it cannot parse, naming the worker; an already-approved artifact whose pattern a newer croner refuses still loads, with only that worker off the schedule (#1720). Plugin health (`list_plugins`, `get_plugin`, Settings → Plugins) reports such a worker for as long as a live server keeps it off, from that server's `plugin_runtime` row, not only for the 7 days its `plugin_errors` entry is shown; a load with the pattern fixed clears it, and the error entry stays as history (#1728).
- **A plugin's scheduled batch:** a batch operation with the `schedule` trigger becomes the task `plugin-batch:<slug>/<operation>`, due on its cron; the task only queues a run of the batch job ([plugin-batches.md](../plugin-batches.md)). Migration 1020 added that key form to the due-table. Before it, the table's rule knew only `core:` and `plugin:` keys, the tick skipped every batch key without a line, and no scheduled batch ever ran. A batch whose operation name cannot be a key (a `/` or a control character) is logged and left out, like a worker's.
- **Long work** (minutes, a browser, a crawl) does not belong on the tick. It runs in a reporting job, a container job that reports back by request ([reporting-jobs.md](./reporting-jobs.md)); the tick only restarts one whose lease ran out (`core:reporting-jobs`).

No task may build or publish production (CLAUDE.md §2). `scripts/no-automatic-production-deploy.test.ts` pins that, and pins the plugin-data task as the one caller of `runPluginDataBuildIfDue`.

## Who calls the tick

- **Google Cloud (`gcp`, `gcp-firebase`):** one Cloud Scheduler job starts one Cloud Workflows execution per tick. The workflow signs a service-account JWT as the install's scheduler account (`caelo-<env>-scheduler`) and posts through the admin's IAP. The admin accepts the request when IAP's signed assertion names `CAELO_SCHEDULER_SERVICE_ACCOUNT`. The tick must be sent as JSON: SvelteKit answers a POST with no content type and no `Origin` with a 403 before the route runs. Cloud Scheduler's own OIDC token is not used, for two reasons. IAP accepts an OIDC ID token only with an OAuth client ID as audience, and installs on the Google-managed IAP client have none they could use. And Cloud Scheduler sends OAuth access tokens only to `*.googleapis.com`. The provisioner sets everything up, on install and on every converge (`packages/provisioning/src/scheduler-setup.ts`). The operator-access sync job keeps the scheduler account on the admin's IAP policy.
- **Self-hosted:** the `caelo-scheduler` Compose service runs `packages/admin-core/src/scheduler/clock.ts` from the admin image. It posts with a fresh internal token and its interval (`nextTickInSeconds`: it waits for each tick, so the tick ends before the next one is due). It does no work itself and reaches no database.
- **AWS / Azure:** nothing yet. The admin task itself does not exist (#749 / #750). The same shape will be an EventBridge Scheduler rule or a Container Apps job that calls the same endpoint.
- **Dev and test runs** (`NODE_ENV` other than `production`) have no scheduler. There the admin ticks itself every 5 minutes (`bootstrapDevSchedulerClock` in `hooks.server.ts`). `CAELO_SCHEDULER_CLOCK=off` turns that off.
