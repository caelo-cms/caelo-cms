// SPDX-License-Identifier: MPL-2.0

import type { ExecutionContext, InstallNames, Result } from "@caelo-cms/shared";
import {
  DB_POOL_MAX_ENV,
  DB_PUBLIC_POOL_MAX_ENV,
  err,
  installNamesFromEnv,
  MIN_POOL_MAX,
  physicalDatabaseName,
} from "@caelo-cms/shared";
// `import type` is erased at compile time — never hits the bundler, so
// no stub package needed in node_modules/bun. The runtime constructor
// comes from globalThis.Bun (defined under Bun's runtime). SvelteKit's
// vite/rollup chain previously inlined a build-time stub from
// node_modules/bun, which crashed at runtime; reading from globalThis
// sidesteps the entire bundling-vs-externalize fight.
import type { SQL as SQLType } from "bun";

type SQL = SQLType;
/** Subset of `Bun.SQL.Options` we set explicitly. `max` caps the pool size. */
interface PoolOptions {
  readonly max?: number;
  /** Omitted only for the LISTEN connection, which must never idle out. */
  readonly idleTimeout?: number;
  /** Seconds a pooled connection lives ({@link POOL_MAX_LIFETIME_SECONDS}); never set on the LISTEN connection. */
  readonly maxLifetime?: number;
  /** The LISTEN connection only: tells its subscribers the stream had a gap (#1267). */
  readonly onclose?: (cause: Error | null) => void;
  readonly tls?: DatabaseTlsOptions;
  /** Run-time parameters Bun sends in the connection's startup message ({@link CONNECTION_SETTINGS}). */
  readonly connection?: Readonly<Record<string, string | number>>;
}
const SQL = (globalThis as { Bun?: { SQL: new (url: string, options?: PoolOptions) => SQLType } })
  .Bun?.SQL as unknown as new (
  url: string,
  options?: PoolOptions,
) => SQLType;

import { sql } from "drizzle-orm";
import { type BunSQLDatabase, drizzle } from "drizzle-orm/bun-sql";
import { recordAudit, SYSTEM_ACTOR_ID } from "./audit.js";
import {
  branchNotFound,
  firstInvisibleBranch,
  namedBranches,
  rememberedFirstInvisible,
} from "./branch-access.js";
import { currentCancellation, OperationCancelledError, QUERY_CANCELED } from "./cancellation.js";
import { classifyDatabaseTrouble, type DatabaseTroubleListener } from "./database-trouble.js";
import { extractPgFields, isRlsDenial, OperationAbortError, type QueryError } from "./errors.js";
import {
  type AnyOperationDefinition,
  isReadOperation,
  type OperationDefinition,
  type ReadOperationDefinition,
  type ReadScope,
  type TransactionRunner,
} from "./operation.js";
import { describePgFailure, rlsDenialMessage } from "./pg-failure.js";
import { type ProvisionOutcome, provisionPluginSchemaInTx } from "./plugin-schema-provision.js";
import {
  detachedRunner,
  exemptFromSessionTimeouts,
  type HeldTransaction,
  liftSessionTimeouts,
  NestedPoolCheckoutError,
  POOL_ACQUIRE_TIMEOUT_MS,
  POOL_BUSY_RETRY_AFTER_MS,
  PoolAcquireTimeoutError,
  PoolGuard,
  type PoolName,
} from "./pool-guard.js";
import { BUN_DEFAULT_POOL_MAX, PoolDemand, type PoolPressure } from "./pool-pressure.js";
import {
  collectPostCommitEffects,
  commitNoticeOf,
  mergeSavepointEffects,
  notifyOperationCommitted,
  type PostCommitEffect,
  type PostCommitFailure,
  runPostCommitEffects,
} from "./post-commit.js";
import { cancellableTransactionTag, transactionTag } from "./statement-tag.js";

/**
 * Two connection pools per process — one per PostgreSQL role. Application code
 * never mixes roles in a single query. The admin pool targets `cms_admin` (the
 * authoring database, connected as `admin_role`); the public pool targets
 * `cms_public` and is expected to connect as either `public_role` (API
 * Gateway runtime path) or `admin_role` (admin-side reads of plugin data for
 * moderation + migrations).
 *
 * The adapter verifies role + database identity on first use via
 * `current_user` / `current_database()` — misconfiguration (e.g. a typo that
 * swaps the two URLs) fails loudly rather than allowing the RLS model to
 * silently misbehave. The names it expects are the install's (#1689,
 * {@link AdapterConfig.names}): on a Postgres server several installs
 * share, a URL that reaches another install's database or logs in as
 * another install's role fails the same way.
 */
/**
 * TLS checks a connection makes instead of the URL's `sslrootcert` and the
 * host-name check of `sslmode=verify-full` (Bun.SQL's `tls` option).
 */
export interface DatabaseTlsOptions {
  /** The trust anchor(s), PEM: the server's chain must end in one of them. */
  readonly ca: string;
  /**
   * Called once per connection after the chain verified and before the
   * password is sent; an `Error` (returned) fails the connection. Must be
   * synchronous.
   */
  readonly checkServerIdentity: (
    hostname: string,
    cert: { readonly fingerprint: string },
  ) => Error | undefined;
}

export interface AdapterConfig {
  /**
   * The cms_admin URL, or `null` for a public-side process (the API
   * gateway, issue #635): it then holds no cms_admin pool at all, and every
   * path that would reach the authoring database throws
   * {@link AdminDatabaseUnavailableError} instead of connecting.
   */
  readonly adminDatabaseUrl: string | null;
  readonly publicDatabaseUrl: string;
  /**
   * #1329 — which public database the public pool must reach:
   * `cms_public` (the live site's, the default) or `cms_public_staging`
   * (the staging site's twin). Checked by {@link DatabaseAdapter.verifyRoles}
   * like the role, so a URL pointing at the other environment's database
   * fails loudly.
   */
  readonly publicDatabase?: PublicDatabaseName;
  /**
   * #1689 — the install's role and database names. The pools' URLs must
   * reach this install's physical databases ({@link publicDatabase} is the
   * logical name) as this install's roles. Defaults to the process's map
   * (`CAELO_INSTALL_NAMES`, today's names when unset); only a process that
   * works on several installs at once (the template copy, the shared-server
   * tests) passes one.
   */
  readonly names?: InstallNames;
  /** Disable the startup self-check. Only for tests that deliberately assert it triggers. */
  readonly skipRoleVerification?: boolean;
  /**
   * Max connections per pool — the cms_admin pool, and the cms_public pool
   * unless {@link publicPoolMax} / `CAELO_DB_PUBLIC_POOL_MAX` sizes it on its
   * own. Precedence: this option > `CAELO_DB_POOL_MAX` env > Bun's default
   * (10). Production sets the env on every service from the install's
   * connection budget (#1254, shared `pool-budget.ts`); the test preload sets
   * it to bound the suite's footprint under `max_connections`.
   */
  readonly poolMax?: number;
  /**
   * #1254 — max connections of the cms_public pool alone. Precedence: this
   * option > `CAELO_DB_PUBLIC_POOL_MAX` env > the {@link poolMax} resolution
   * above. The admin runs a small cms_public pool next to the cms_admin pool
   * that gets the budget; the gateway's only pool is its cms_public one.
   */
  readonly publicPoolMax?: number;
  /**
   * Overrides {@link POOL_IDLE_TIMEOUT_SECONDS}. Only for the tests that
   * prove a pool recovers from silently dropped connections in seconds.
   */
  readonly poolIdleTimeoutSeconds?: number;
  /**
   * Overrides {@link POOL_MAX_LIFETIME_SECONDS}. Only for the tests that
   * prove a pooled connection is replaced once its lifetime is over.
   */
  readonly poolMaxLifetimeSeconds?: number;
  /**
   * Overrides {@link POOL_ACQUIRE_TIMEOUT_MS}. Only for the tests that prove
   * an exhausted pool answers in time instead of queueing forever.
   */
  readonly poolAcquireTimeoutMs?: number;
  /**
   * The identities {@link DatabaseAdapter.verifyRoles} accepts. Defaults to
   * the install's authoring roles (`admin_role` on cms_admin; `admin_role` or
   * `public_role` on cms_public, by {@link names}). Only a process that deliberately runs with
   * a narrower role sets it — the operator-access sync job, which connects
   * as its own read-only Cloud SQL IAM user — so a misrouted URL still fails
   * loudly instead of silently running as someone else.
   */
  /**
   * #1373 — replaces the URLs' certificate checks with {@link DatabaseTlsOptions}.
   * Only the converge job sets it: it reaches the database on the
   * instance's IP before the install's TLS step has given it a DNS name,
   * and verifies the server against what the Cloud SQL Admin API lists for
   * the instance (provisioning converge-db-trust.ts). Every other process
   * relies on the URL's `sslmode=verify-full`.
   */
  readonly tls?: DatabaseTlsOptions;
  readonly expectedRoles?: {
    /** The admin pool's role; `null` exactly when `adminDatabaseUrl` is `null`. */
    readonly admin: string | null;
    readonly public: readonly string[];
  };
  /**
   * Called with the text of every statement either pool runs, and with
   * `BEGIN` / `COMMIT` for every transaction the adapter opens. Only for
   * the benchmarks that count database round-trips (issue #1212); left
   * unset everywhere else.
   */
  readonly onStatement?: (statement: string) => void;
}

/** The identities an adapter of the install `names` accepts unless told otherwise. */
function authoringRoles(names: InstallNames) {
  return { admin: names.roles.admin, public: [names.roles.admin, names.roles.public] } as const;
}

/** The public databases a public pool may reach (#1329), by their logical names. */
export type PublicDatabaseName = "cms_public" | "cms_public_staging";

/** Options of {@link DatabaseAdapter.withAdminTransaction} / `withPublicTransaction`. */
export interface TransactionOptions {
  /**
   * The name this transaction is known by in a {@link NestedPoolCheckoutError}
   * and in the guard's allowlist (pool-guard.ts). Name a transaction that
   * stays open across other work, so an error points at its caller.
   */
  readonly holder?: string;
}

/**
 * Seconds a pooled connection may sit unused in the pool before Bun closes it.
 *
 * Without it (Bun's default is no limit) a connection can idle long enough
 * for the network to forget its flow without a reset — GCP drops idle TCP
 * flows after about 10 minutes. The next query handed to it then waits
 * forever. Production lost its admin that way for a day: every database
 * request hung until Cloud Run's 3600 s request timeout while the process
 * looked healthy. Five minutes keeps every pooled connection younger than
 * that, so the pool never hands out a forgotten one.
 *
 * Safe for long transactions only from Bun 1.4.4 on: before, Bun counted
 * silence on a checked-out connection too and killed a transaction that
 * waited on an advisory lock while another one published the site
 * (live-release-lock.ts, deploy.promote). {@link MIN_BUN_VERSION} guards it.
 *
 * #1772 — why not shorter, to hand an idle connection's memory back to the
 * database sooner (a warm cms_admin connection holds 26–65 MB of it). A
 * pool does not shrink to what its load needs: every transaction reserves
 * the NEXT connection of the pool, opening one until the pool is at its cap
 * (pool-guard.integration.test.ts pins it), so a pool is at its cap
 * whenever its process does anything and any trickle of work touches every
 * connection again. The idle time only decides what happens after a pause
 * longer than itself, and then each of the next transactions, one per
 * connection, opens a new one and rebuilds its caches: 5–35 ms to connect,
 * 3.5 ms for each table's first read, 0.14 ms per statement parsed again
 * (measured locally; several times that on a db-f1-micro's fifth of a
 * core). A shorter idle time would charge that at every short pause and
 * save memory only while nothing runs — when a request-billed instance has
 * no CPU to run the timer anyway. What bounds the memory is the pool's
 * size, which the connection budget sets (shared pool-budget.ts,
 * docs/dev/connection-budget.md), and the connections' lifetime
 * ({@link POOL_MAX_LIFETIME_SECONDS}).
 *
 * #1971 — while the lifetime is on, this timer never fires first. Bun's
 * lifetime closes an unused connection by itself once it is over, as this
 * timer does (pool-guard.integration.test.ts pins both), and a connection
 * that sat unused for 300 s is at least 300 s old, so its lifetime ended
 * no later than its idle time. The protection against GCP's ten-minute
 * idle drop then comes from the lifetime for the work pools; this timer is
 * what keeps it where the lifetime is off
 * (`CAELO_DB_POOL_MAX_LIFETIME_SECONDS=0`, the per-flow budget's admin)
 * and on the adapter's one-connection cancel pool, which has no lifetime.
 * Keep it, so turning the lifetime off never brings back connections the
 * network has forgotten.
 */
export const POOL_IDLE_TIMEOUT_SECONDS = 300;

/**
 * #1971 — the longest a pooled connection lives, in seconds, plus the
 * transaction running when it ends. Bun.SQL closes a connection once its
 * lifetime is over: an unused one at once, a busy one when its
 * transaction or reservation ends (it closes on release; the running work
 * is never cut short). pool-guard.integration.test.ts pins both. The next
 * checkout opens a new connection. It holds for the two work pools of
 * every {@link DatabaseAdapter} (its cms_admin pool and its public one):
 * the admin's, the gateways', the staging adapter's, the static
 * generator's and the jobs'. Not for the LISTEN connection and the
 * one-connection cancel pool (#1843), which run no work of their own and
 * keep the idle timeout. Since no work connection lives past it, it is
 * also what keeps them younger than GCP's ten-minute idle drop (see
 * {@link POOL_IDLE_TIMEOUT_SECONDS}).
 *
 * What a connection holds grows with everything it has run, and the pool
 * hands every connection every kind of work in turn: the catalog entries
 * of each table it read, a compiled copy with its plans of each trigger it
 * fired, and up to 1,024 prepared statements (about 65 MB in all). On a
 * seeded site of 362 pages, one admin's four pooled connections held 31 to
 * 34 MB after eight minutes of editor loads, previews, agent turns, ticks
 * and Stages, and kept growing; with this lifetime, at most 23 MB after any
 * flow of the same run, with the same statements and buffers
 * (docs/dev/connection-budget.md, "What a pooled connection holds at
 * work").
 *
 * The price is a cold connection once per lifetime per connection while
 * the instance works: connecting and reading the catalog again, the price
 * {@link POOL_IDLE_TIMEOUT_SECONDS} already charges after every pause. The
 * LISTEN connection has no lifetime: it must not drop its subscriptions.
 *
 * A pool's connections are replaced together: Bun adds no jitter (one
 * `maxLifetime` per pool; `onconnect` gets no connection), and a busy pool
 * opens and refills its connections within milliseconds. On a database of a
 * db-f1-micro's size (0.2 CPU) each such replacement of four cms_admin
 * connections cost about 0.8 s of its CPU, about 1.4 % of it at 300 s,
 * and slowed the next few editor page loads from 0.7 s to 1.1–2.0 s.
 * Spreading them would not save that CPU, only split the bump
 * (docs/dev/connection-budget.md, "The pool's connections are replaced
 * together").
 */
export const POOL_MAX_LIFETIME_SECONDS = 300;

/**
 * Issue #1852 — planner settings every pooled connection of an adapter
 * starts with, whatever the server's own defaults are. Bun sends them as
 * run-time parameters in the connection's startup message (`connection`
 * of `SQL`'s options), so they need no privilege (both are user-settable),
 * leave no state in the database, and hold for every statement of the
 * connection: an operation's transaction and a raw-pool query alike.
 *
 * - `jit = off`: Caelo's statements are short. Postgres compiles a plan
 *   whose estimated cost passes `jit_above_cost` (100,000), and what
 *   passes it here is a misestimate or a site-wide read of a Stage: on
 *   searchVIU (2026-12-01) the planner took the shared draft for 12,087
 *   pending snapshot headers where 52 were pending, priced the read at
 *   506,001 and compiled it with inlining at every Stage, on a fifth of a
 *   core.
 * - `max_parallel_workers_per_gather = 0`: the smallest database tier has
 *   a fifth of one core. A parallel worker is a second process with its
 *   own memory and no CPU to gain; production planned the unbounded
 *   content-instance list with one.
 *
 * A connection through a pooler that refuses startup parameters it does
 * not know (PgBouncer without `ignore_startup_parameters`) fails loudly
 * with that parameter's name. Caelo connects to Postgres directly on
 * every provider it provisions, and needs to for LISTEN
 * (docs/dev/state-and-changes.md, section 5).
 */
export const CONNECTION_SETTINGS: Readonly<Record<string, string | number>> = Object.freeze({
  jit: "off",
  max_parallel_workers_per_gather: 0,
});

/** Bun.SQL's error code when Postgres answered COMMIT on an aborted transaction with a rollback. */
const COMMIT_ROLLED_BACK = "ERR_POSTGRES_COMMIT_ROLLED_BACK";

/** The first Bun whose `idleTimeout` spares checked-out connections (see above). */
export const MIN_BUN_VERSION = "1.4.4";

/**
 * Throw unless `version` is at least {@link MIN_BUN_VERSION}. An older Bun
 * would abort legitimate transactions after {@link POOL_IDLE_TIMEOUT_SECONDS}
 * of silence, so the adapter refuses to start instead.
 */
export function assertPoolSafeBun(version: string): void {
  const parts = (v: string) => v.split("-")[0]?.split(".").map(Number) ?? [];
  const have = parts(version);
  const need = parts(MIN_BUN_VERSION);
  for (let i = 0; i < need.length; i++) {
    const h = have[i] ?? 0;
    const n = need[i] ?? 0;
    if (h > n) return;
    if (h < n) {
      throw new Error(
        `DatabaseAdapter needs Bun >= ${MIN_BUN_VERSION} (running ${version}): older Bun closes pooled connections mid-transaction after the idle timeout. Upgrade Bun.`,
      );
    }
  }
}

/**
 * Thrown by {@link DatabaseAdapter.ping} when a pool does not answer
 * its identity probe within the deadline: its connections hang (see
 * {@link POOL_IDLE_TIMEOUT_SECONDS}) or the database is overloaded.
 */
export class DatabaseUnresponsiveError extends Error {
  override readonly name = "DatabaseUnresponsiveError";
  constructor(pool: "admin" | "public", deadlineMs: number) {
    super(
      `the ${pool} database pool did not answer within ${deadlineMs} ms; its connections hang or the database is overloaded`,
    );
  }
}

/**
 * Thrown when a public-side process (constructed with
 * `adminDatabaseUrl: null`) reaches for cms_admin. The public side has no
 * path to the authoring database by design (CLAUDE.md §2, issue #635), so
 * this is always a bug in the caller, never a condition to recover from.
 */
export class AdminDatabaseUnavailableError extends Error {
  override readonly name = "AdminDatabaseUnavailableError";
  constructor(what: string) {
    super(
      `${what}: this process has no cms_admin connection by design (public side, CLAUDE.md §2). Read what the admin published into cms_public instead.`,
    );
  }
}

/**
 * Resolve the per-pool `max` connection cap. Returns `undefined` when neither
 * the explicit option nor `CAELO_DB_POOL_MAX` is set, so the caller passes no
 * `max` and inherits Bun's default of 10 (a local dev server; every
 * provisioned service sets the env from its connection budget, #1254).
 *
 * Per CLAUDE.md §2 (no silent fallbacks pre-1.0): a value that is *present* but
 * malformed or below the safe floor throws loudly rather than quietly picking a
 * default. The floor is 2 because a single-connection pool self-deadlocks any
 * path that needs a second concurrent checkout (e.g. `verifyRoles` probing while
 * an op opens a transaction, or a test firing concurrent `.begin()` calls).
 */
export function resolvePoolMax(explicit?: number): number | undefined {
  if (explicit !== undefined) return validatePoolMax(explicit, "poolMax option");
  const raw = process.env[DB_POOL_MAX_ENV];
  if (raw === undefined || raw === "") return undefined;
  return validatePoolMax(Number(raw), DB_POOL_MAX_ENV);
}

/**
 * #1971 — the env that overrides {@link POOL_MAX_LIFETIME_SECONDS}, in
 * seconds; 0 lets a pooled connection live as long as the process. No
 * provisioned service sets it: only the per-flow budget's admin does
 * (ci.yml `flow-budget`), which measures each flow on warm connections. A
 * lifetime ends at a time, not at a flow, and a fresh connection plans a
 * statement for its parameters on its first five runs, so the same code
 * measured some flows a tenth higher or lower depending on where the five
 * minutes ended (docs/dev/scale-gate.md, "Determinism").
 */
export const DB_POOL_MAX_LIFETIME_ENV = "CAELO_DB_POOL_MAX_LIFETIME_SECONDS";

/**
 * The lifetime of the adapter's pooled connections in seconds: `explicit`
 * > {@link DB_POOL_MAX_LIFETIME_ENV} > {@link POOL_MAX_LIFETIME_SECONDS}.
 * A present but malformed value throws, as the pool caps do.
 */
export function resolvePoolMaxLifetime(explicit?: number): number {
  const raw = explicit ?? process.env[DB_POOL_MAX_LIFETIME_ENV];
  if (raw === undefined || raw === "") return POOL_MAX_LIFETIME_SECONDS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `${explicit === undefined ? DB_POOL_MAX_LIFETIME_ENV : "poolMaxLifetimeSeconds option"} must be a whole number of seconds, 0 for no lifetime (got ${JSON.stringify(raw)})`,
    );
  }
  return value;
}

/**
 * #1254 — the cms_public pool's cap: `explicitPublic` > the
 * `CAELO_DB_PUBLIC_POOL_MAX` env > whatever {@link resolvePoolMax} gives
 * every pool (`explicitAll`, then `CAELO_DB_POOL_MAX`). A present but
 * malformed value throws, as there.
 */
export function resolvePublicPoolMax(
  explicitPublic?: number,
  explicitAll?: number,
): number | undefined {
  if (explicitPublic !== undefined) return validatePoolMax(explicitPublic, "publicPoolMax option");
  const raw = process.env[DB_PUBLIC_POOL_MAX_ENV];
  if (raw !== undefined && raw !== "") return validatePoolMax(Number(raw), DB_PUBLIC_POOL_MAX_ENV);
  return resolvePoolMax(explicitAll);
}

function validatePoolMax(value: number, source: string): number {
  if (!Number.isInteger(value) || value < MIN_POOL_MAX) {
    throw new Error(
      `${source} must be an integer >= 2 (got ${value}); ` +
        `1 self-deadlocks the pool. Leave it unset for the Bun default of 10.`,
    );
  }
  return value;
}

/** Settle with `work`, or reject with `onMissed()` once `signal` aborts first. */
function withDeadline<T>(
  work: PromiseLike<T>,
  signal: AbortSignal,
  onMissed: () => Error,
): Promise<T> {
  if (signal.aborted) return Promise.reject(onMissed());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(onMissed());
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(work).then(
      (v) => {
        signal.removeEventListener("abort", abort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(e);
      },
    );
  });
}

interface ConnectionIdentity {
  readonly user: string;
  readonly database: string;
}

/**
 * The error text for effects that failed after their commit: the write is
 * saved (repeating it would apply it twice), only its in-process follow-up
 * did not happen.
 */
function postCommitFailureMessage(failures: ReadonlyArray<PostCommitFailure>): string {
  const list = failures.map((f) => `${f.effect.label} (${f.message})`).join("; ");
  return `The change is saved, but its follow-up in the running server failed: ${list}. Do not repeat the change. Restart the admin server so the running state is rebuilt from the saved data; the failure is in the audit log.`;
}

/**
 * Issue #1267 — the connections one adapter holds OUTSIDE its pools: the
 * dedicated LISTEN connection ({@link DatabaseAdapter.listen}), opened on the
 * first subscription. A pool budget (#1254) counts it per instance.
 */
export const LISTEN_CONNECTIONS_PER_INSTANCE = 1;

/** A LISTEN subscription of {@link DatabaseAdapter.listen}. */
export interface ListenHandle {
  unlisten(): Promise<void>;
}

/** The callbacks of one LISTEN subscription ({@link DatabaseAdapter.listen}). */
export interface ListenCallbacks {
  /** A notification arrived (a wake-up, never the truth). */
  readonly onNotify: (payload: string) => void;
  /** The subscription was acknowledged: at first, and after every reconnect. */
  readonly onListen: () => void;
  /**
   * The connection carrying the subscription was lost. Until the next
   * `onListen`, no notification arrives: whatever the subscription keeps
   * current (a cache) is unknown, and must be read through or dropped.
   */
  readonly onLost: (cause: unknown) => void;
}

/** What provisioning a plugin's public schema did, in which database (#1146, #1329). */
export interface PluginSchemaProvisionOutcome {
  readonly database: PublicDatabaseName;
  readonly schemaName: string;
  /** `<table>.<column>` entries the plugin no longer declares, dropped with their data. */
  readonly droppedColumns: readonly string[];
}

/** How a reserved connection goes back to its pool or is dropped. */
const ENDS_A_RESERVATION: ReadonlySet<string | symbol> = new Set([
  "release",
  "close",
  // `using reserved = await sql.reserve()` releases through these.
  Symbol.dispose,
  Symbol.asyncDispose,
]);

/**
 * #1772 — a connection reserved from the raw pool, with `endHold` called
 * once when it goes back (`release()`, or leaving a `using` block) or is
 * dropped (`close()`), so the pool's in-use count covers it for exactly as
 * long as it is held.
 */
function countedReservation<T extends object>(reserved: T, endHold: () => void): T {
  let held = true;
  const end = () => {
    if (!held) return;
    held = false;
    endHold();
  };
  return new Proxy(reserved, {
    get(target, property) {
      // Read on the connection itself, never on the proxy: an accessor of
      // the driver's object must see its own state.
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (!ENDS_A_RESERVATION.has(property)) return value.bind(target);
      return (...args: unknown[]) => {
        end();
        return value.apply(target, args);
      };
    },
  });
}

export class DatabaseAdapter {
  readonly #admin: BunSQLDatabase | null;
  readonly #public: BunSQLDatabase;
  readonly #adminRaw: SQL | null;
  readonly #publicRaw: SQL;
  readonly #adminUrl: string | null;
  readonly #tls: DatabaseTlsOptions | null;
  readonly #publicUrl: string;
  /** Issue #1267 — the dedicated LISTEN connection per pool, opened lazily. */
  readonly #listeners = new Map<PoolName, SQL>();
  /** The `onLost` callbacks of each pool's LISTEN subscriptions. */
  readonly #listenLost = new Map<PoolName, Set<(cause: unknown) => void>>();
  #listenersClosing = false;
  readonly #skipVerify: boolean;
  readonly #roles: { readonly admin: string | null; readonly public: readonly string[] };
  readonly #publicDatabase: PublicDatabaseName;
  readonly #names: InstallNames;
  readonly #acquireTimeoutMs: number;
  /** Issue #1210 — which call chains hold a transaction of which pool. */
  readonly #guard = new PoolGuard();
  /** Issue #1375 — who waits for and who holds each pool's connections. */
  readonly #demand: Record<PoolName, PoolDemand>;
  /** Issue #1595 — told of every transaction that failed on database trouble. */
  readonly #troubleListeners = new Set<DatabaseTroubleListener>();
  #verifyPromise: Promise<void> | null = null;
  #projectionPublisher: (() => Promise<unknown>) | null = null;
  readonly #onStatement: ((statement: string) => void) | null;
  /** The statement logger (onStatement) every drizzle handle of this adapter carries. */
  readonly #drizzleOptions: { logger?: { logQuery: (query: string) => void } };

  constructor(config: AdapterConfig) {
    this.#names = config.names ?? installNamesFromEnv();
    this.#roles = config.expectedRoles ?? authoringRoles(this.#names);
    this.#publicDatabase = config.publicDatabase ?? "cms_public";
    if ((config.adminDatabaseUrl === null) !== (this.#roles.admin === null)) {
      throw new Error(
        "DatabaseAdapter: a public-only adapter (adminDatabaseUrl: null) must expect no admin role, and an adapter with an admin URL must expect one",
      );
    }
    assertPoolSafeBun(globalThis.Bun?.version ?? "0");
    // No pool cap configured (the production case) keeps Bun's default of 10.
    const poolMax = resolvePoolMax(config.poolMax);
    const publicPoolMax = resolvePublicPoolMax(config.publicPoolMax, config.poolMax);
    const idleTimeout = config.poolIdleTimeoutSeconds ?? POOL_IDLE_TIMEOUT_SECONDS;
    const maxLifetime = resolvePoolMaxLifetime(config.poolMaxLifetimeSeconds);
    this.#tls = config.tls ?? null;
    const tls = this.#tls ? { tls: this.#tls } : {};
    const connection = { ...CONNECTION_SETTINGS };
    const open = (url: string, max: number | undefined): SQL =>
      new SQL(
        url,
        max === undefined
          ? { idleTimeout, maxLifetime, connection, ...tls }
          : { max, idleTimeout, maxLifetime, connection, ...tls },
      );
    this.#adminRaw =
      config.adminDatabaseUrl === null ? null : open(config.adminDatabaseUrl, poolMax);
    this.#publicRaw = open(config.publicDatabaseUrl, publicPoolMax);
    this.#adminUrl = config.adminDatabaseUrl;
    this.#publicUrl = config.publicDatabaseUrl;
    this.#onStatement = config.onStatement ?? null;
    const observe = this.#onStatement;
    this.#drizzleOptions = observe
      ? { logger: { logQuery: (query: string) => observe(query) } }
      : {};
    this.#admin = this.#adminRaw === null ? null : drizzle(this.#adminRaw, this.#drizzleOptions);
    this.#public = drizzle(this.#publicRaw, this.#drizzleOptions);
    this.#skipVerify = config.skipRoleVerification === true;
    this.#acquireTimeoutMs = config.poolAcquireTimeoutMs ?? POOL_ACQUIRE_TIMEOUT_MS;
    this.#demand = {
      admin: new PoolDemand("admin", poolMax ?? BUN_DEFAULT_POOL_MAX),
      public: new PoolDemand("public", publicPoolMax ?? BUN_DEFAULT_POOL_MAX),
    };
  }

  /**
   * Issue #1375 — how busy `pool` is right now: connections in use, callers
   * waiting and for how long, and who holds the connections. A snapshot for
   * back-pressure and diagnostics; it changes nothing.
   */
  poolPressure(pool: PoolName): PoolPressure {
    return this.#demand[pool].snapshot();
  }

  /**
   * Open a transaction on its own reserved connection of `pool`, with the
   * call chain marked as holding it (pool-guard.ts). The connection is
   * reserved with a deadline because Bun.SQL's own `begin()` waits for a
   * free connection forever.
   *
   * @throws NestedPoolCheckoutError when the chain already holds `pool`.
   * @throws PoolAcquireTimeoutError when no connection frees up in time.
   */
  async #transaction<T>(
    pool: PoolName,
    holder: string,
    fn: (tx: TransactionRunner, joined: boolean) => Promise<T>,
  ): Promise<T> {
    const raw = pool === "admin" ? this.#adminRaw : this.#publicRaw;
    if (raw === null) throw new AdminDatabaseUnavailableError(holder);
    const plan = this.#guard.plan(pool, holder);
    const startedAt = Date.now();
    try {
      // A joined call reports its own failure: the op that ran it turns the
      // error into a Result, so the holder's transaction may never throw.
      return plan.kind === "join"
        ? await this.#joinHeld(pool, plan.outer, plan.marker, fn)
        : await this.#ownTransaction(pool, raw, holder, plan.marker, fn);
    } catch (thrown) {
      this.#reportTrouble(pool, holder, thrown, startedAt);
      throw thrown;
    }
  }

  /**
   * Issue #1595 — subscribe to the transactions of this adapter that fail on
   * database trouble (database-trouble.ts). For the admin's incident
   * capture; the listener runs synchronously and must not throw.
   *
   * @returns a function that unsubscribes.
   */
  onDatabaseTrouble(listener: DatabaseTroubleListener): () => void {
    this.#troubleListeners.add(listener);
    return () => {
      this.#troubleListeners.delete(listener);
    };
  }

  /** Errors already handed to the trouble listeners (an error crosses both pools' transactions). */
  readonly #reportedTrouble = new WeakSet<object>();

  #reportTrouble(pool: PoolName, holder: string, thrown: unknown, startedAt: number): void {
    if (this.#troubleListeners.size === 0) return;
    if (typeof thrown === "object" && thrown !== null) {
      if (this.#reportedTrouble.has(thrown)) return;
      this.#reportedTrouble.add(thrown);
    }
    const kind = classifyDatabaseTrouble(thrown);
    if (kind === null) return;
    const trouble = { kind, pool, holder, elapsedMs: Date.now() - startedAt };
    for (const listener of this.#troubleListeners) {
      try {
        listener(trouble);
      } catch (e) {
        console.error("[query-api] a database-trouble listener failed", e);
      }
    }
  }

  /** {@link #transaction} on a connection of its own (not joined). */
  async #ownTransaction<T>(
    pool: PoolName,
    raw: SQL,
    holder: string,
    marker: HeldTransaction,
    fn: (tx: TransactionRunner, joined: boolean) => Promise<T>,
  ): Promise<T> {
    // #1843 — work of a caller that stopped waiting takes no connection.
    const cancel = currentCancellation();
    if (cancel?.aborted) throw new OperationCancelledError(holder, cancel.reason);
    const reserved = await this.#reserve(pool, raw, holder);
    // The caller may have stopped waiting while the checkout waited: an
    // abort before the listener below exists would not reach it.
    if (cancel?.aborted) {
      reserved.release();
      throw new OperationCancelledError(holder, cancel.reason);
    }
    const endHold = this.#demand[pool].beginHold(holder);
    // A cancellable transaction names itself, so an abort cancels exactly
    // its backend's statement (cancellation.ts).
    let onAbort: (() => void) | null = null;
    const tag = cancel ? cancellableTransactionTag(holder) : null;
    if (tag !== null) marker.cancelTag = tag;
    try {
      // drizzle's transaction() is `client.begin()`, which on a reserved
      // connection runs on exactly that connection.
      const db = drizzle({ client: reserved as unknown as SQL, ...this.#drizzleOptions });
      this.#onStatement?.("BEGIN");
      const out = await db.transaction((tx) =>
        this.#guard.run(pool, marker, async () => {
          marker.tx = tx;
          if (cancel && tag !== null) {
            // #1843 review (X15) — the tag reaches the backend BEFORE the
            // abort listener exists: an abort from then on finds the
            // backend by it (an earlier one would have matched nothing and
            // let the whole transaction run), and one that came first is
            // seen here.
            await tx.execute(sql`SELECT set_config('application_name', ${tag}, true)`);
            onAbort = () => void this.#cancelBackend(pool, tag);
            cancel.addEventListener("abort", onAbort, { once: true });
            if (cancel.aborted) throw new OperationCancelledError(holder, cancel.reason);
          }
          if (exemptFromSessionTimeouts(holder)) await liftSessionTimeouts(tx);
          return fn(tx, false);
        }),
      );
      this.#onStatement?.("COMMIT");
      return out;
    } catch (thrown) {
      if (cancel?.aborted && extractPgFields(thrown)?.code === QUERY_CANCELED) {
        throw new OperationCancelledError(holder, cancel.reason);
      }
      throw thrown;
    } finally {
      // Before the connection goes back: a late abort must not reach the
      // next transaction on it.
      if (onAbort) cancel?.removeEventListener("abort", onAbort);
      marker.cancelTag = null;
      reserved.release();
      endHold();
      await this.#runAfterEnd(marker);
    }
  }

  /** #1843 — one connection per pool for cancels only, opened on the first cancel. */
  readonly #cancellers: Partial<Record<PoolName, SQL>> = {};

  /**
   * #1843 — cancel the statement of the transaction tagged `tag`, from a
   * connection of its own outside the work pool (the same role may cancel
   * its own backends): a saturated pool, its connections held by the very
   * statements to cancel, must not make the cancel wait for one of them.
   * Matches nothing once the transaction ended: its tag was LOCAL. A
   * failure is logged; the caller has stopped waiting already.
   */
  async #cancelBackend(pool: PoolName, tag: string): Promise<void> {
    try {
      const url = pool === "admin" ? this.#adminUrl : this.#publicUrl;
      if (url === null) return;
      this.#cancellers[pool] ??= new SQL(url, {
        max: 1,
        idleTimeout: POOL_IDLE_TIMEOUT_SECONDS,
        ...(this.#tls ? { tls: this.#tls } : {}),
      });
      const canceller = this.#cancellers[pool] as SQL;
      await canceller`SELECT pg_cancel_backend(pid) FROM pg_stat_activity
                       WHERE application_name = ${tag} AND pid <> pg_backend_pid()`;
    } catch (thrown) {
      console.error("[query-api] could not cancel an abandoned statement", {
        tag,
        error: thrown instanceof Error ? thrown.message : String(thrown),
      });
    }
  }

  /**
   * #1254 — run `fn` as a SAVEPOINT of the transaction `outer` this call
   * chain holds (see `joinHeldTransaction`), instead of on a second
   * connection. Joined calls directly under one transaction run one at a
   * time (one connection, one savepoint stack). `fn` sets its own identity
   * like any transaction of the adapter; the holder's is restored when the
   * savepoint is released (a rolled-back savepoint reverts it by itself).
   * Its post-commit effects wait for the holder's commit, and are dropped
   * when the savepoint rolls back.
   */
  #joinHeld<T>(
    pool: PoolName,
    outer: HeldTransaction,
    marker: HeldTransaction,
    fn: (tx: TransactionRunner, joined: boolean) => Promise<T>,
  ): Promise<T> {
    return outer.joined.run(async () => {
      const outerTx = outer.tx;
      if (outerTx === null || !outer.active) {
        throw new NestedPoolCheckoutError(pool, outer.holder, marker.holder);
      }
      let effects: PostCommitEffect[] = [];
      const out = await outerTx.transaction((savepoint) =>
        this.#guard.run(pool, marker, async () => {
          marker.tx = savepoint;
          effects = collectPostCommitEffects(savepoint);
          return fn(savepoint, true);
        }),
      );
      // Released: its effects ride on the transaction it joined.
      mergeSavepointEffects(effects, outerTx);
      // The full identity: a superset of what either pool's transactions
      // set, and an extra custom setting is harmless.
      if (outer.identity !== null) {
        await this.#setIdentity(outerTx, outer.identity, outer.identityOpName);
      }
      return out;
    });
  }

  /** The work a transaction deferred until it ended ({@link deferUntilHeldTransactionEnds}). */
  async #runAfterEnd(marker: HeldTransaction): Promise<void> {
    for (const work of marker.afterEnd.splice(0)) {
      try {
        await work();
      } catch (thrown) {
        console.error("[query-api] work deferred until a transaction ended failed", {
          holder: marker.holder,
          error: thrown instanceof Error ? thrown.message : String(thrown),
        });
      }
    }
  }

  /**
   * #1254 — run `work` once the transaction this call chain holds on the
   * admin pool has ended and released its connection (committed or rolled
   * back), or right away when it holds none. For a record that must not
   * ride on — and roll back with — the holder's transaction, such as a
   * plugin failure noticed inside a joined render call. A failure of
   * deferred work is logged; there is no caller left to hand it to.
   *
   * @returns true when `work` was deferred.
   */
  deferUntilHeldTransactionEnds(work: () => Promise<void>): Promise<boolean> {
    return this.#guard.deferUntilEnd("admin", work);
  }

  /**
   * Whether this call chain holds an open transaction of `pool`. A Tier-2
   * plugin call must not run while one does (#1254): its sandbox round trip
   * would keep the holder idle in transaction.
   */
  holdsTransaction(pool: PoolName): boolean {
    return this.#guard.held(pool) !== null;
  }

  /** Reserve one connection of `raw`, waiting at most the acquire deadline. */
  async #reserve(
    pool: PoolName,
    raw: SQL,
    requester: string,
  ): Promise<Awaited<ReturnType<SQL["reserve"]>>> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.#acquireTimeoutMs);
    const endWait = this.#demand[pool].beginWait();
    try {
      return await raw.reserve({ signal: deadline.signal });
    } catch (e) {
      if (deadline.signal.aborted) {
        // #1772 — taken while this caller still counts as waiting: what the
        // pool looked like when its wait ran out.
        throw new PoolAcquireTimeoutError(
          pool,
          requester,
          this.#acquireTimeoutMs,
          this.#demand[pool].snapshot(),
        );
      }
      throw e;
    } finally {
      endWait();
      clearTimeout(timer);
    }
  }

  /**
   * Whether this process holds a cms_admin pool. False for the public-side
   * API gateway (issue #635): its plugin host then reads the projection the
   * admin publishes into cms_public instead of authoring state.
   */
  get hasAdminDatabase(): boolean {
    return this.#admin !== null;
  }

  /**
   * Issue #635 — register the publisher of the gateway projection. After
   * any cms_admin transaction of this adapter commits a change to
   * published state (cms_admin 0281's triggers mark it with
   * `caelo.projection_dirty`), the adapter runs `publish` and waits for it
   * BEFORE the op or transaction returns. A revoked grant, a deactivated
   * plugin, an unapproved comment, a rotated cookie secret or a closed
   * staging gate is therefore live on the public side when the admin call
   * returns — not whenever an interval timer next gets CPU (Cloud Run
   * throttles CPU outside requests, and scales to zero). The scheduler
   * tick's backstop and the boot/migration publish remain as crash
   * recovery (#1140, #1361: a drain that failed here is retried by the
   * next write's drain or the next tick, never by a timer).
   */
  setProjectionPublisher(publish: (() => Promise<unknown>) | null): void {
    this.#projectionPublisher = publish;
  }

  /**
   * #1853 — subscribe to operations whose transaction wrote nothing and
   * that are not declared `readOnly`: each could open read-only and skip
   * the dirty check below. The flow budget's profile collects them
   * (docs/dev/scale-gate.md). Known only where the dirty check runs (an
   * admin with the projection publisher). The listener runs synchronously
   * and must not throw.
   *
   * @returns a function that unsubscribes.
   */
  onUndeclaredRead(listener: (operation: string) => void): () => void {
    this.#undeclaredReadListeners.add(listener);
    return () => {
      this.#undeclaredReadListeners.delete(listener);
    };
  }

  readonly #undeclaredReadListeners = new Set<(operation: string) => void>();

  /**
   * Whether this transaction changed published state (see
   * {@link setProjectionPublisher}). The same statement says whether the
   * transaction wrote at all (it has a transaction id once it did), for
   * {@link onUndeclaredRead}: no statement more.
   */
  async #projectionDirty(tx: TransactionRunner, operation?: string): Promise<boolean> {
    if (this.#projectionPublisher === null) return false;
    const found = (await tx.execute(
      sql`SELECT current_setting('caelo.projection_dirty', true) AS v,
                 pg_current_xact_id_if_assigned() IS NULL AS wrote_nothing`,
    )) as unknown as { v: string | null; wrote_nothing: boolean }[];
    if (operation !== undefined && found[0]?.wrote_nothing === true) {
      for (const listener of this.#undeclaredReadListeners) {
        try {
          listener(operation);
        } catch (e) {
          console.error("[query-api] an undeclared-read listener failed", e);
        }
      }
    }
    return found[0]?.v === "on";
  }

  async #publishAfterCommit(): Promise<void> {
    const publish = this.#projectionPublisher;
    if (publish !== null) await publish();
  }

  #adminDb(what: string): BunSQLDatabase {
    if (this.#admin === null) throw new AdminDatabaseUnavailableError(what);
    return this.#admin;
  }

  /**
   * #1689 — the install's role and database names this adapter checks its
   * pools against. Whatever else writes a role name for this install (the
   * plugin schema DDL its plugins provision) takes it from here, so it can
   * only grant to the roles of the install the adapter belongs to.
   */
  get installNames(): InstallNames {
    return this.#names;
  }

  /**
   * One-shot startup self-check. Asserts that (in the install's names, #1689):
   *   - the admin pool connects as `admin_role` to `cms_admin`
   *   - the public pool connects to `cms_public` as `admin_role` or `public_role`
   *
   * Memoised — runs once and remembers. Exposed as a public method so callers
   * can fail-fast on startup instead of at first op. Also runs automatically
   * before the first `runOperation()` unless `skipRoleVerification` is set.
   */
  verifyRoles(): Promise<void> {
    // Not `async` on purpose — we return the cached Promise *reference* so a
    // second call === the first; `async` would wrap it in a fresh Promise and
    // break that identity.
    if (this.#verifyPromise !== null) return this.#verifyPromise;
    // Only a success is remembered. A failure (the database is still being
    // migrated, a role has no password yet) is retried by the next caller,
    // so a long-running process — the API gateway on a fresh install —
    // recovers once the database is ready instead of failing every call
    // until it restarts. A wrong identity keeps failing loudly each time.
    this.#verifyPromise = this.#verifyRolesOnce().catch((e: unknown) => {
      this.#verifyPromise = null;
      throw e;
    });
    return this.#verifyPromise;
  }

  async #verifyRolesOnce(): Promise<void> {
    if (this.#adminRaw !== null) {
      this.#assertIdentity("admin", await this.#countedProbe("admin", this.#adminRaw));
    }
    this.#assertIdentity("public", await this.#countedProbe("public", this.#publicRaw));
  }

  /**
   * #1772 — the identity probe on a connection of `pool`, counted in
   * {@link poolPressure} like every other checkout the adapter makes, so an
   * exhausted pool's error can say how many connections were really in use.
   */
  async #countedProbe(pool: PoolName, raw: SQL): Promise<ConnectionIdentity> {
    const endHold = this.#demand[pool].beginHold("verifyRoles");
    try {
      return await this.#identity(raw);
    } finally {
      endHold();
    }
  }

  #assertIdentity(pool: "admin" | "public", id: ConnectionIdentity): void {
    if (pool === "admin") {
      const database = this.#names.databases.admin;
      if (id.user !== this.#roles.admin || id.database !== database) {
        throw new Error(
          `DatabaseAdapter admin pool expected (${this.#roles.admin}, ${database}) but connected as (${id.user}, ${id.database}). Check ADMIN_DATABASE_URL${database === "cms_admin" ? "" : " and CAELO_INSTALL_NAMES"}.`,
        );
      }
      return;
    }
    const database = physicalDatabaseName(this.#names, this.#publicDatabase);
    if (id.database !== database) {
      throw new Error(
        `DatabaseAdapter public pool expected database ${database} but connected to ${id.database}. Check ${this.#publicDatabase === "cms_public" ? "PUBLIC_DATABASE_URL / PUBLIC_ADMIN_DATABASE_URL" : "PUBLIC_DATABASE_URL / PUBLIC_STAGING_ADMIN_DATABASE_URL"}${database === this.#publicDatabase ? "" : " and CAELO_INSTALL_NAMES"}.`,
      );
    }
    if (!this.#roles.public.includes(id.user)) {
      throw new Error(
        `DatabaseAdapter public pool expected user ${this.#roles.public.join(" or ")}, got ${id.user}.`,
      );
    }
  }

  /**
   * Prove that every pool answers right now as its expected role, bounded
   * by `deadlineMs`: the identity probe of {@link verifyRoles} on a
   * connection reserved from each pool. Unlike `verifyRoles` it is never
   * remembered and never waits on a remembered probe, so a health check
   * built on it notices a pool whose connections started hanging after the
   * first success, and answers in time even when the first probe hangs.
   *
   * When the deadline wins, the reserved connection is closed rather than
   * returned: an abandoned query must not keep holding a pool slot, or
   * repeated health probes during an outage would fill the pool with them.
   *
   * @throws DatabaseUnresponsiveError naming a pool that missed the deadline.
   */
  async ping(deadlineMs: number): Promise<void> {
    const deadline = AbortSignal.timeout(deadlineMs);
    const pools: ["admin" | "public", SQL][] = [["public", this.#publicRaw]];
    if (this.#adminRaw !== null) pools.unshift(["admin", this.#adminRaw]);
    await Promise.all(
      pools.map(async ([name, pool]) => {
        const unresponsive = () => new DatabaseUnresponsiveError(name, deadlineMs);
        // #1772 — a probe is a checkout like any other: counted, so the
        // pool's in-use number is the whole truth during an outage, when
        // health probes are the calls that keep coming.
        const endWait = this.#demand[name].beginWait();
        let reserved: Awaited<ReturnType<SQL["reserve"]>>;
        try {
          reserved = await pool.reserve({ signal: deadline });
        } catch (e) {
          if (deadline.aborted) throw unresponsive();
          throw e;
        } finally {
          endWait();
        }
        const endHold = this.#demand[name].beginHold("ping");
        let identity: ConnectionIdentity;
        try {
          identity = await withDeadline(this.#identity(reserved), deadline, unresponsive);
        } catch (e) {
          await reserved.close().catch(() => undefined);
          throw e;
        } finally {
          endHold();
        }
        reserved.release();
        this.#assertIdentity(name, identity);
      }),
    );
  }

  async #identity(pool: SQL): Promise<ConnectionIdentity> {
    const rows =
      (await pool`SELECT current_user::text AS user, current_database()::text AS database`) as unknown as ConnectionIdentity[];
    const row = rows[0];
    if (!row) throw new Error("connection identity probe returned no row");
    return row;
  }

  /**
   * Execute an operation inside a transaction scoped to the caller's identity.
   * Session vars are set via `set_config(name, value, true)` (parameterised) so
   * there is no string interpolation at the SQL boundary.
   */
  async runOperation<I, O>(
    op: AnyOperationDefinition<I, O>,
    ctx: ExecutionContext,
    validatedInput: I,
  ): Promise<Result<O, QueryError>> {
    const pool: PoolName = op.database === "cms_admin" ? "admin" : "public";
    this.#guard.assertMayCheckout(pool, op.name);
    if (op.database === "cms_admin") this.#adminDb(`operation ${op.name}`);
    if (!this.#skipVerify) await this.verifyRoles();
    if (isReadOperation(op)) return this.#runReadOperation(op, ctx, validatedInput);
    if (op.transaction === "none") return this.#runDetached(op, ctx, validatedInput);

    let publishAfterCommit = false;
    // Filled by handlers via `afterCommit(tx, …)`; only read once the
    // transaction below committed (a throw skips it along with the tx).
    let postCommit: PostCommitEffect[] = [];
    const readOnly = op.readOnly === true;

    let result: Result<O, QueryError>;
    // The handler's own error Result, kept for the COMMIT_ROLLED_BACK case below.
    let handlerError: Result<O, QueryError> | null = null;
    // #1254 — joined to the transaction the call chain holds: it commits
    // with that one, so the projection and change hints are the holder's.
    let joinedHolder = false;
    try {
      result = await this.#transaction(pool, op.name, async (tx, joined) => {
        joinedHolder = joined;
        if (!joined) postCommit = collectPostCommitEffects(tx);
        // #1853 — a joined call is a savepoint of the holder's
        // transaction: setting read-only there would outlive the savepoint.
        await this.#setIdentity(tx, ctx, op.name, readOnly && !joined);

        // Issue #569 — a branch the caller may not see is answered as
        // "not found" before the handler runs, so no op can read or write
        // another editor's unpublished work by naming its branch. Branches
        // (and the visibility rule) live in cms_admin only.
        if (op.database === "cms_admin") {
          const denied = await firstInvisibleBranch(tx, namedBranches(ctx, validatedInput), ctx);
          if (denied !== null) return err(branchNotFound(op.name, denied));
        }

        const out = await op.handler(ctx, validatedInput, tx);
        if (!out.ok) handlerError = out;
        // A read-only operation changed nothing: no projection to publish,
        // no change to announce.
        if (out.ok && op.database === "cms_admin" && !readOnly) {
          if (!joined) publishAfterCommit = await this.#projectionDirty(tx, op.name);
          // #1267 — other instances hear the op's live topics when (and
          // only if) this transaction commits. A joined call's NOTIFY
          // waits for the holder's commit; a rolled-back savepoint drops it.
          const notice = commitNoticeOf(op.name);
          if (notice !== null) {
            await tx.execute(sql`SELECT pg_notify(${notice.channel}, ${notice.payload})`);
          }
        }
        return out;
      });
    } catch (thrown) {
      // Issue #1210 — a nested checkout is a bug in the code, not an
      // outcome: an error Result would let the outer handler swallow it.
      if (thrown instanceof NestedPoolCheckoutError) throw thrown;
      // Run #9 R8 — handler-requested abort: the throw already rolled the
      // transaction back; hand the structured error to the caller as a
      // plain Result. See OperationAbortError for when handlers use this.
      if (thrown instanceof OperationAbortError) {
        return err(thrown.queryError);
      }
      // v0.5.17 — extract Postgres structured fields from the throw
      // before the message is the only thing the caller sees. Bun.SQL
      // puts SQL text in `.message` and the actual reason (SQLSTATE,
      // constraint, detail) on `.cause`.
      const pgDetail = extractPgFields(thrown);
      // A handler that caught a failed statement (a duplicate pending
      // proposal's unique violation) and answered with its own error leaves
      // an aborted transaction; Postgres turns the COMMIT into a rollback,
      // which Bun >= 1.4.4 reports as a throw. Nothing was written, so the
      // handler's error is the answer. A handler that answered ok on an
      // aborted transaction gets no such pass: its writes are lost, loudly.
      if (pgDetail?.code === COMMIT_ROLLED_BACK && handlerError !== null) {
        return handlerError;
      }
      if (thrown instanceof OperationCancelledError) {
        return err({ kind: "HandlerError", operation: op.name, message: thrown.message });
      }
      return err(thrownToQueryError(op.name, thrown, "write"));
    }
    // #585 — the commit happened, so both follow-ups run whatever the
    // other's outcome: deferred in-process effects, then the projection.
    const effectFailures = await this.#settlePostCommit(op.name, ctx, postCommit);
    let publishFailure: string | null = null;
    if (publishAfterCommit) {
      try {
        await this.#publishAfterCommit();
      } catch (thrown) {
        publishFailure = `The change is saved, but the public site does not serve it yet: publishing it failed (${thrown instanceof Error ? thrown.message : String(thrown)}). Do not repeat the change; it is published automatically with the next change, or on the next scheduler tick, once the public database answers.`;
      }
    }
    // #1215 — change hints (the editor's live refresh) hear a handler that
    // answered ok: its change is committed even when a follow-up below
    // failed. A handler's own error left nothing a reader should re-read.
    if (result.ok && !joinedHolder && !readOnly) notifyOperationCommitted(op.name);
    if (effectFailures.length > 0) {
      const effects = postCommitFailureMessage(effectFailures);
      return err({
        kind: "HandlerError",
        operation: op.name,
        message: publishFailure === null ? effects : `${effects} ${publishFailure}`,
      });
    }
    if (publishFailure !== null) {
      return err({ kind: "HandlerError", operation: op.name, message: publishFailure });
    }
    return result;
  }

  /**
   * Issue #1210 — run a `transaction: "none"` op: the branch-visibility gate
   * in its own short transaction, then the handler with no transaction held
   * (operation.ts). Errors map to Results exactly as in {@link runOperation}.
   */
  async #runDetached<I, O>(
    op: OperationDefinition<I, O>,
    ctx: ExecutionContext,
    validatedInput: I,
  ): Promise<Result<O, QueryError>> {
    try {
      const branches = op.database === "cms_admin" ? namedBranches(ctx, validatedInput) : [];
      if (branches.length > 0) {
        const remembered = await rememberedFirstInvisible(ctx, branches);
        const denied =
          remembered !== undefined
            ? remembered
            : await this.#transaction("admin", op.name, async (tx) => {
                await this.#setIdentity(tx, ctx);
                return firstInvisibleBranch(tx, branches, ctx);
              });
        if (denied !== null) return err(branchNotFound(op.name, denied));
      }
      const options = { holder: op.name };
      const runner = detachedRunner(op.name, (fn) =>
        op.database === "cms_admin"
          ? this.withAdminTransaction(ctx, fn, options)
          : this.withPublicTransaction(ctx, fn, options),
      );
      return await op.handler(ctx, validatedInput, runner);
    } catch (thrown) {
      if (thrown instanceof NestedPoolCheckoutError) throw thrown;
      if (thrown instanceof OperationAbortError) return err(thrown.queryError);
      if (thrown instanceof OperationCancelledError) {
        return err({ kind: "HandlerError", operation: op.name, message: thrown.message });
      }
      return err(thrownToQueryError(op.name, thrown, "write"));
    }
  }

  /**
   * Session identity every transaction of this adapter runs under (RLS
   * reads it). One statement, not one per setting: every transaction pays
   * it, and a round-trip per setting made it five (#1212).
   */
  async #setIdentity(
    tx: TransactionRunner,
    ctx: ExecutionContext,
    opName: string | null = null,
    readOnly = false,
  ): Promise<void> {
    // P5: the chat-branch / chat-task identity is optional. Snapshot
    // writes read these via ctx.chatBranchId / ctx.chatTaskId; the
    // session vars exist for read-side queries that scope by branch
    // without an extra parameter. #1267: the change journal's triggers
    // attribute every row they write to the chat and the operation from
    // the same settings (the owner chat is resolved from the task there).
    await tx.execute(sql`SELECT
      set_config('caelo.actor_id', ${ctx.actorId}, true),
      set_config('caelo.actor_kind', ${ctx.actorKind}, true),
      set_config('caelo.plugin_id', ${ctx.pluginId ?? ""}, true),
      set_config('caelo.chat_branch_id', ${ctx.chatBranchId ?? ""}, true),
      set_config('caelo.chat_task_id', ${ctx.chatTaskId ?? ""}, true),
      set_config('caelo.op_name', ${opName ?? ""}, true),
      set_config('application_name', ${this.#tagOf(tx)}, true)${
        // #1853 — `SET TRANSACTION READ ONLY` in the same statement: going
        // read-only is allowed at any point of a transaction, and it ends
        // with the transaction.
        readOnly ? sql`, set_config('transaction_read_only', 'on', true)` : sql``
      }`);
    this.#recordIdentity(tx, ctx, opName);
  }

  /** The cms_public twin of {@link #setIdentity} (no branches there). */
  async #setPublicIdentity(tx: TransactionRunner, ctx: ExecutionContext): Promise<void> {
    await tx.execute(sql`SELECT
      set_config('caelo.actor_id', ${ctx.actorId}, true),
      set_config('caelo.actor_kind', ${ctx.actorKind}, true),
      set_config('caelo.plugin_id', ${ctx.pluginId ?? ""}, true),
      set_config('application_name', ${this.#tagOf(tx)}, true)`);
    this.#recordIdentity(tx, ctx, null);
  }

  /**
   * Issue #1293 — the `application_name` tag of `tx`: its holder, from the
   * marker the transaction left on this call chain (statement-tag.ts). Every
   * identity is set inside a transaction of this adapter, so the marker is
   * there; `adapter` only labels a transaction that somehow bypassed it.
   */
  #tagOf(tx: TransactionRunner): string {
    for (const pool of ["admin", "public"] as const) {
      const marker = this.#guard.held(pool);
      if (marker !== null && marker.tx === tx) {
        // #1843 — a cancellable transaction keeps its own tag, also while a
        // joined savepoint runs on its connection.
        return (marker.root ?? marker).cancelTag ?? transactionTag(marker.holder);
      }
    }
    return transactionTag("adapter");
  }

  /** Remember `tx`'s identity on its marker, so a joined call can restore it (#1254). */
  #recordIdentity(tx: TransactionRunner, ctx: ExecutionContext, opName: string | null): void {
    for (const pool of ["admin", "public"] as const) {
      const marker = this.#guard.held(pool);
      if (marker !== null && marker.tx === tx) {
        marker.identity = ctx;
        marker.identityOpName = opName;
      }
    }
  }

  /**
   * Issue #1267 — subscribe to a Postgres NOTIFY channel of `pool`'s
   * database. All subscriptions of one pool share ONE dedicated connection
   * outside the pool ({@link LISTEN_CONNECTIONS_PER_INSTANCE}); Bun
   * reconnects it with backoff and re-subscribes, calling `onListen` again
   * each time. A notification is only a wake-up: `onListen` must re-read
   * whatever it guards, because notifications sent while the connection
   * was down are lost. `onLost` fires when that connection drops, so a
   * subscriber that serves cached state stops trusting it during the gap.
   *
   * A pooled provider in transaction mode (PgBouncer) breaks LISTEN; the
   * URL must reach Postgres directly (docs/dev/state-and-changes.md).
   *
   * @example
   *   const sub = await adapter.listen("admin", "caelo_entity_changes", {
   *     onNotify: () => wake(),
   *     onListen: () => wake(),
   *     onLost: () => dropCache(),
   *   });
   *   await sub.unlisten();
   */
  async listen(pool: PoolName, channel: string, callbacks: ListenCallbacks): Promise<ListenHandle> {
    const url = pool === "admin" ? this.#adminUrl : this.#publicUrl;
    if (url === null) throw new AdminDatabaseUnavailableError(`listen(${channel})`);
    let lost = this.#listenLost.get(pool);
    if (!lost) {
      lost = new Set();
      this.#listenLost.set(pool, lost);
    }
    const lostSet = lost;
    let conn = this.#listeners.get(pool);
    if (!conn) {
      // No CONNECTION_SETTINGS here: this connection only LISTENs, it
      // plans no query.
      conn = new SQL(url, {
        max: LISTEN_CONNECTIONS_PER_INSTANCE,
        ...(this.#tls ? { tls: this.#tls } : {}),
        // Bun reconnects and re-subscribes on its own; the subscribers
        // only learn that the stream had a gap.
        onclose: (cause: Error | null) => {
          if (this.#listenersClosing) return;
          for (const onLost of lostSet) {
            try {
              onLost(cause);
            } catch (thrown) {
              console.error(`[query-api] a LISTEN onLost callback failed`, thrown);
            }
          }
        },
      });
      this.#listeners.set(pool, conn);
    }
    const onLost = callbacks.onLost;
    lostSet.add(onLost);
    const handle = await conn.listen(channel, callbacks.onNotify, callbacks.onListen);
    return {
      unlisten: async () => {
        lostSet.delete(onLost);
        await handle.unlisten();
      },
    };
  }

  /** Issue #1267 — send one NOTIFY outside any transaction (a step-wise op's topics). */
  async notify(channel: string, payload: string): Promise<void> {
    await this.#transaction("admin", "notify", async (tx) => {
      await tx.execute(sql`SELECT pg_notify(${channel}, ${payload})`);
    });
  }

  /**
   * Issue #1212 — run a {@link ReadOperationDefinition}: the branch gate
   * (#569) in a short transaction of its own (only when the call names a
   * branch), then the handler, whose every `reads.read` is one more short
   * transaction. No connection is held while the handler does anything
   * else (plugin calls, font I/O, composing).
   */
  async #runReadOperation<I, O>(
    op: ReadOperationDefinition<I, O>,
    ctx: ExecutionContext,
    validatedInput: I,
  ): Promise<Result<O, QueryError>> {
    try {
      const branches = namedBranches(ctx, validatedInput);
      if (branches.length > 0) {
        // A verdict this request already has opens no transaction at all.
        const remembered = await rememberedFirstInvisible(ctx, branches);
        const denied =
          remembered !== undefined
            ? remembered
            : await this.#shortRead(ctx, op.name, (tx) => firstInvisibleBranch(tx, branches, ctx));
        if (denied !== null) return err(branchNotFound(op.name, denied));
      }
      return await op.handler(ctx, validatedInput, this.readScope(ctx, op.name));
    } catch (thrown) {
      // #1210 — a nested checkout is a bug in the code, not an outcome.
      if (thrown instanceof NestedPoolCheckoutError) throw thrown;
      if (thrown instanceof OperationAbortError) return err(thrown.queryError);
      if (thrown instanceof OperationCancelledError) {
        return err({ kind: "HandlerError", operation: op.name, message: thrown.message });
      }
      return err(thrownToQueryError(op.name, thrown, "read"));
    }
  }

  /**
   * Issue #1212 — a {@link ReadScope} acting as `ctx`: each read is one
   * short cms_admin transaction under the caller's identity. It does not
   * run the branch gate; a read operation passes it once before its
   * handler receives the scope. Like every transaction of the adapter, a
   * read refuses to run inside a transaction its own call chain holds
   * (#1210).
   *
   * @param holder - names the reader in pool-guard errors.
   */
  readScope(ctx: ExecutionContext, holder = "reads.read"): ReadScope {
    return { read: (fn) => this.#shortRead(ctx, holder, fn) };
  }

  #shortRead<T>(
    ctx: ExecutionContext,
    holder: string,
    fn: (tx: TransactionRunner) => Promise<T>,
  ): Promise<T> {
    return this.#transaction("admin", holder, async (tx) => {
      await this.#setIdentity(tx, ctx);
      return fn(tx);
    });
  }

  /**
   * Issue #585 — run the effects a committed transaction deferred with
   * `afterCommit`. A failure is loud on three channels: an error log, a
   * failed audit row (`<operation>.post_commit`) and the returned list,
   * which the caller turns into an error result.
   */
  async #settlePostCommit(
    operation: string,
    ctx: ExecutionContext,
    effects: ReadonlyArray<PostCommitEffect>,
  ): Promise<PostCommitFailure[]> {
    if (effects.length === 0) return [];
    const failures = await runPostCommitEffects(effects);
    for (const failure of failures) {
      // The operation name stays out of the console line: it is in the
      // audit row, found by `requestId`, and the effect label already says
      // what failed. Logging values derived from the op object would also
      // carry the credential ops' (password, OAuth client) data flow into
      // the log sink, which CodeQL flags as clear-text logging.
      console.error("[query-api] post-commit effect failed", {
        effect: failure.effect.label,
        entityId: failure.effect.entityId ?? null,
        requestId: ctx.requestId,
        error: failure.message,
      });
      if (this.#admin === null) continue;
      try {
        await this.#transaction("admin", `${operation}.post_commit`, async (tx) => {
          await this.#setIdentity(tx, ctx);
          await recordAudit(tx, {
            actorId: ctx.actorId,
            requestId: ctx.requestId,
            operation: `${operation}.post_commit`,
            input: { effect: failure.effect.label },
            succeeded: false,
            entityId: failure.effect.entityId ?? null,
            resultSummary: `${failure.effect.label}: ${failure.message}`.slice(0, 500),
          });
        });
      } catch (thrown) {
        console.error("[query-api] could not audit the failed post-commit effect", {
          effect: failure.effect.label,
          requestId: ctx.requestId,
          error: thrown instanceof Error ? thrown.message : String(thrown),
        });
      }
    }
    return failures;
  }

  async close(): Promise<void> {
    this.#listenersClosing = true;
    const listeners = [...this.#listeners.values()];
    this.#listeners.clear();
    await Promise.all([
      this.#adminRaw?.end(),
      this.#publicRaw.end(),
      this.#cancellers.admin?.end(),
      this.#cancellers.public?.end(),
      ...listeners.map((l) => l.close()),
    ]);
  }

  /**
   * Open an admin-DB transaction with the caller's identity set via
   * session vars and run an arbitrary callback. Used by tooling that
   * needs the same RLS-correct read view as the Query API ops but is
   * not itself an op (e.g. the static generator subprocess in P6.2).
   *
   * Throws on RLS denial and any handler error — callers handle their
   * own error shape since they don't pass through the op result type.
   * A `ctx.chatBranchId` the caller may not see throws an
   * `OperationAbortError` carrying `BranchNotFound` (issue #569).
   */
  async withAdminTransaction<T>(
    ctx: ExecutionContext,
    fn: (tx: TransactionRunner) => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    const holder = options.holder ?? "withAdminTransaction";
    this.#guard.assertMayCheckout("admin", holder);
    this.#adminDb(holder);
    if (!this.#skipVerify) await this.verifyRoles();
    let publishAfterCommit = false;
    let postCommit: PostCommitEffect[] = [];
    const out = await this.#transaction("admin", holder, async (tx, joined) => {
      if (!joined) postCommit = collectPostCommitEffects(tx);
      await this.#setIdentity(tx, ctx, options.holder ?? null);
      // Issue #569 — same branch-visibility gate as runOperation.
      const denied = await firstInvisibleBranch(tx, namedBranches(ctx, undefined), ctx);
      if (denied !== null) {
        throw new OperationAbortError(branchNotFound("withAdminTransaction", denied));
      }
      const result = await fn(tx);
      if (!joined) publishAfterCommit = await this.#projectionDirty(tx);
      return result;
    });
    // #585 — deferred in-process effects, after the commit only.
    const effectFailures = await this.#settlePostCommit(holder, ctx, postCommit);
    // #635 — published state changed: live on the public side before
    // returning. Runs even when an effect failed: the change is committed.
    if (publishAfterCommit) await this.#publishAfterCommit();
    if (effectFailures.length > 0) throw new Error(postCommitFailureMessage(effectFailures));
    return out;
  }

  /**
   * Open a cms_public transaction with the caller's identity set via
   * session vars and run an arbitrary callback — the cms_public twin of
   * {@link withAdminTransaction}. cms_public has no chat branches (its rows
   * are live visitor data), so no branch identity is set or checked.
   */
  async withPublicTransaction<T>(
    ctx: ExecutionContext,
    fn: (tx: TransactionRunner) => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    const holder = options.holder ?? "withPublicTransaction";
    this.#guard.assertMayCheckout("public", holder);
    if (!this.#skipVerify) await this.verifyRoles();
    let postCommit: PostCommitEffect[] = [];
    const out = await this.#transaction("public", holder, async (tx, joined) => {
      if (!joined) postCommit = collectPostCommitEffects(tx);
      await this.#setPublicIdentity(tx, ctx);
      return await fn(tx);
    });
    const effectFailures = await this.#settlePostCommit(holder, ctx, postCommit);
    if (effectFailures.length > 0) throw new Error(postCommitFailureMessage(effectFailures));
    return out;
  }

  /**
   * Raw access for fixture setup, adversarial direct queries and the few
   * workers that open their own transaction. Refused from inside a
   * transaction of the same pool (issue #1210): a query on the raw pool
   * there is a second checkout.
   */
  rawAdmin(): SQL {
    if (this.#adminRaw === null) throw new AdminDatabaseUnavailableError("rawAdmin");
    this.#guard.assertNoHeldTransaction("admin", "rawAdmin()");
    return this.#trackedRaw("admin", this.#adminRaw);
  }
  rawPublic(): SQL {
    this.#guard.assertNoHeldTransaction("public", "rawPublic()");
    return this.#trackedRaw("public", this.#publicRaw);
  }

  /**
   * #1375 — the raw pool with its checkouts counted in {@link poolPressure}:
   * `begin()` (a waiter until the transaction starts, then a holder named
   * `raw.begin` until it ends) and, #1772, `reserve()` (`raw.reserve` until
   * the connection is released or closed). Workers that open their own
   * transaction on the raw pool (rate limiter, provider resolver, GC
   * workers) therefore show up in the back-pressure decision, its log and
   * an exhausted pool's error. A query sent straight to the handle holds a
   * connection for that one statement and is not counted: it is for
   * fixtures and one-off probes, and `scripts/raw-pool-counted.test.ts`
   * fails on a production caller that does it.
   */
  #trackedRaw(pool: PoolName, raw: SQL): SQL {
    const demand = this.#demand[pool];
    return new Proxy(raw, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        if (property === "begin") {
          return (...args: unknown[]) => {
            const last = args.length - 1;
            const fn = args[last];
            if (typeof fn !== "function") return value.apply(target, args);
            const endWait = demand.beginWait();
            const counted = async (tx: unknown) => {
              endWait();
              const endHold = demand.beginHold("raw.begin");
              try {
                return await (fn as (tx: unknown) => unknown)(tx);
              } finally {
                endHold();
              }
            };
            const out = value.apply(target, [...args.slice(0, last), counted]) as Promise<unknown>;
            return out.finally(endWait);
          };
        }
        if (property === "reserve") {
          return async (...args: unknown[]) => {
            const endWait = demand.beginWait();
            let reserved: object;
            try {
              reserved = (await value.apply(target, args)) as object;
            } finally {
              endWait();
            }
            return countedReservation(reserved, demand.beginHold("raw.reserve"));
          };
        }
        return value.bind(target);
      },
    });
  }

  /**
   * Provision a plugin's schema in a public database (the outside twins of
   * its tables) by running emitted DDL (CREATE SCHEMA / CREATE TABLE / RLS)
   * inside one transaction. The SQL is produced by
   * `@caelo-cms/plugin-sandbox/tables-schema.outsideTablesFromSpec`, which
   * is itself fed from the plugin's validated manifest.
   *
   * Runs as `system` actor so RLS doesn't gate DDL grants. Idempotent
   * (every CREATE uses IF NOT EXISTS); safe to retry on partial failure.
   * Used by the activate path: provision FIRST, then commit the
   * cms_admin status flip in the activate op. If provisioning fails,
   * the activate path returns the error before any cms_admin mutation.
   * Safe to call from several instances at once — see
   * {@link provisionPluginSchemaInTx}.
   */
  async provisionPluginPublicSchema(opts: {
    pluginId: string;
    sql: string;
  }): Promise<PluginSchemaProvisionOutcome> {
    if (!/^[0-9a-f-]{36}$/i.test(opts.pluginId)) {
      throw new Error(`provisionPluginPublicSchema: pluginId "${opts.pluginId}" is not a UUID`);
    }
    if (!this.#skipVerify) await this.verifyRoles();
    const outcome = await this.#transaction("public", "provisionPluginPublicSchema", async (tx) => {
      // The emitted SQL is constructed entirely from validated identifiers
      // (slug regex `^[a-z][a-z0-9-]*$`, table names regex `^[a-z_][a-z0-9_]*$`)
      // and the plugin id is a UUID column from cms_admin.plugins, never user-provided
      // text. `quoteIdent` in plugin-sandbox/src/schema.ts throws on any
      // identifier that doesn't match the safe pattern.
      return provisionPluginSchemaInTx(tx, "provisionPluginPublicSchema", opts);
    });
    const result = {
      database: this.#publicDatabase,
      schemaName: outcome.schemaName,
      droppedColumns: outcome.droppedColumns,
    };
    // cms_public has no audit log; the drop is recorded on the admin side.
    // A public-only adapter (the staging database's, #1329) has no admin
    // side: its caller records the drop (auditPluginSchemaDrop).
    if (outcome.droppedColumns.length > 0 && this.#adminRaw !== null) {
      await this.auditPluginSchemaDrop(opts.pluginId, result);
    }
    return result;
  }

  /**
   * #1146 / #1329 — record in cms_admin's audit log that provisioning a
   * plugin's public schema dropped columns. {@link provisionPluginPublicSchema}
   * does it for its own database; the admin calls this for the drop the
   * staging database's public-only adapter handed back.
   */
  async auditPluginSchemaDrop(
    pluginId: string,
    outcome: PluginSchemaProvisionOutcome,
  ): Promise<void> {
    if (outcome.droppedColumns.length === 0) return;
    await this.#transaction("admin", "provisionPluginPublicSchema", async (tx) => {
      await tx.execute(sql.raw("SELECT set_config('caelo.actor_kind', 'system', true)"));
      await auditDroppedColumns(tx, outcome.database, pluginId, outcome);
    });
  }

  /**
   * Roll back a previously provisioned plugin schema. Called by the
   * activate orchestration when the cms_admin commit fails AFTER
   * cms_public DDL succeeded — without this, the cms_public side
   * would leak (`plugin_<slug>` schema exists with no owning row).
   *
   * Validates the schemaName against the same regex the emitters use — accepts only `plugin_<slug>` shapes (lowercase + underscores)
   * to keep the DROP boundary watertight.
   */
  /**
   * #389 — provision a plugin's OWN cms_admin schema (`plugin_<slug>`)
   * from DDL emitted by `plugin-sandbox` (`hostTablesFromSpec`, then
   * `adminTablesFromSpec`). Same trust reasoning as
   * the cms_public variant above: identifiers are regex-validated at
   * emission, the plugin id is a cms_admin UUID, all statements are
   * IF-NOT-EXISTS/ADD-IF-NOT-EXISTS guarded (idempotent + additive
   * evolution on version bumps). Runs as `system` actor on the ADMIN
   * pool.
   */
  async provisionPluginAdminSchema(opts: { pluginId: string; sql: string }): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(opts.pluginId)) {
      throw new Error(`provisionPluginAdminSchema: pluginId "${opts.pluginId}" is not a UUID`);
    }
    this.#adminDb("provisionPluginAdminSchema");
    if (!this.#skipVerify) await this.verifyRoles();
    await this.#transaction("admin", "provisionPluginAdminSchema", async (tx) => {
      const outcome = await provisionPluginSchemaInTx(tx, "provisionPluginAdminSchema", {
        ...opts,
        journal: true,
      });
      if (outcome.droppedColumns.length > 0) {
        await auditDroppedColumns(tx, "cms_admin", opts.pluginId, outcome);
      }
    });
  }

  /**
   * #389 — drop a plugin's cms_admin schema (uninstall path, #393).
   * Same watertight name gate as the cms_public variant.
   */
  async dropPluginAdminSchema(opts: { schemaName: string }): Promise<void> {
    this.#adminDb("dropPluginAdminSchema");
    if (!this.#skipVerify) await this.verifyRoles();
    if (!/^plugin_[a-z][a-z0-9_]*$/.test(opts.schemaName)) {
      throw new Error(
        `dropPluginAdminSchema: refusing to drop schema "${opts.schemaName}" — name doesn't match plugin_<slug> pattern`,
      );
    }
    await this.#transaction("admin", "dropPluginAdminSchema", async (tx) => {
      await tx.execute(sql.raw("SELECT set_config('caelo.actor_kind', 'system', true)"));
      await tx.execute(sql.raw(`DROP SCHEMA IF EXISTS "${opts.schemaName}" CASCADE`));
      await tx.execute(
        sql`DELETE FROM plugin_schema_provisions WHERE schema_name = ${opts.schemaName}`,
      );
    });
  }

  async dropPluginPublicSchema(opts: { schemaName: string }): Promise<void> {
    if (!this.#skipVerify) await this.verifyRoles();
    if (!/^plugin_[a-z][a-z0-9_]*$/.test(opts.schemaName)) {
      throw new Error(
        `dropPluginPublicSchema: refusing to drop schema "${opts.schemaName}" — name doesn't match plugin_<slug> pattern`,
      );
    }
    await this.#transaction("public", "dropPluginPublicSchema", async (tx) => {
      await tx.execute(sql.raw("SELECT set_config('caelo.actor_kind', 'system', true)"));
      await tx.execute(sql.raw(`DROP SCHEMA IF EXISTS "${opts.schemaName}" CASCADE`));
      await tx.execute(
        sql`DELETE FROM plugin_schema_provisions WHERE schema_name = ${opts.schemaName}`,
      );
    });
  }

  /** The drizzle pool handles; refused inside a transaction of the same pool (see {@link rawAdmin}). */
  get admin(): BunSQLDatabase {
    const db = this.#adminDb("admin pool");
    this.#guard.assertNoHeldTransaction("admin", "adapter.admin");
    return db;
  }
  get public(): BunSQLDatabase {
    this.#guard.assertNoHeldTransaction("public", "adapter.public");
    return this.#public;
  }
}

/**
 * #1146 — one audit row per provisioning that dropped columns a new plugin
 * version no longer declares (the data in them is gone for good).
 */
async function auditDroppedColumns(
  tx: TransactionRunner,
  database: "cms_admin" | PublicDatabaseName,
  pluginId: string,
  outcome: Pick<ProvisionOutcome, "schemaName" | "droppedColumns">,
): Promise<void> {
  await recordAudit(tx, {
    actorId: SYSTEM_ACTOR_ID,
    operation: "plugins.schema_drop_columns",
    input: { database, schema: outcome.schemaName, columns: outcome.droppedColumns },
    succeeded: true,
    entityId: pluginId,
    resultSummary: `${database}.${outcome.schemaName}: dropped ${outcome.droppedColumns.join(", ")}`,
  });
}

/**
 * Issue #1277 — the Result for an error a handler THREW (as opposed to
 * returned). Nothing raw reaches the caller: an RLS denial becomes an
 * actionable sentence, a constraint violation a sentence about the
 * caller's value (`describePgFailure`), and any other throw is marked
 * `internal` — a defect no change to the call fixes. The raw driver
 * message is logged here and kept on `pgDetail` for the audit surface.
 */
export function thrownToQueryError(
  operation: string,
  thrown: unknown,
  access: "read" | "write",
): QueryError {
  const raw = thrown instanceof Error ? thrown.message : String(thrown);
  // #1375 — an exhausted pool is load, not a defect: no bug report, and the
  // caller is told when to send the same call again.
  if (thrown instanceof PoolAcquireTimeoutError) {
    return {
      kind: "HandlerError",
      operation,
      message: raw,
      busy: { retryAfterMs: POOL_BUSY_RETRY_AFTER_MS, pressure: thrown.pressure },
    };
  }
  if (isRlsDenial(thrown)) {
    console.warn(`[query-api] ${operation}: RLS denied the ${access}: ${raw}`);
    return { kind: "RLSDenied", operation, detail: rlsDenialMessage(operation, access) };
  }
  const pgDetail = extractPgFields(thrown);
  if (pgDetail?.code) {
    const described = describePgFailure(pgDetail);
    if (described.internal) console.error(`[query-api] ${operation} failed: ${raw}`, pgDetail);
    return {
      kind: "HandlerError",
      operation,
      message: described.message,
      pgDetail,
      ...(described.internal ? { internal: true as const } : {}),
    };
  }
  // A plain throw (TypeError, a helper's `throw new Error`): its message is
  // ours, not Postgres', and stays readable — but no input change can be
  // assumed to fix it, so it is a defect.
  return {
    kind: "HandlerError",
    operation,
    message: raw,
    internal: true,
    ...(pgDetail ? { pgDetail } : {}),
  };
}
