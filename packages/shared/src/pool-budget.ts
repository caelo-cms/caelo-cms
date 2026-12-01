// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1254 — the database connection budget of an install.
 *
 * Every Caelo process that talks to Postgres holds connection pools, and
 * they all draw from ONE server-wide `max_connections` (cms_admin and
 * cms_public live on the same server). Before #1254 every pool took Bun's
 * default of 10, so the admin alone asked for `adminMaxInstances × 2 × 10`
 * — exactly the 100 slots of a default install, with nothing left for the
 * gateway, the static generator, migrations or the provider's own agents.
 * Under load the last admin instance to scale up could not connect at all.
 *
 * The budget turns that around: provisioning states how many connections
 * the server has and how many instances may run, every fixed consumer is
 * named as a {@link PoolBudgetReserve}, and what is left is split across
 * the admin instances' cms_admin pools — the pool the write path uses.
 * The admin's cms_public pool is small and fixed: the admin only reads
 * plugin data there and publishes the gateway projection.
 *
 * Why not simply raise the pool: a larger pool only moves the wait from
 * the pool to the server. A pool sized past the budget fails with "too
 * many clients" at the worst moment (scale-out under load) instead of
 * waiting a bounded time for a free connection of its own pool
 * (query-api pool-guard.ts). docs/dev/connection-budget.md has the long
 * version.
 *
 * #1772 — connections are not the only thing every pool draws from. Each
 * one is a server process that keeps what it compiled and looked up for as
 * long as it lives, so a count that fits `max_connections` can still be
 * more than the server's memory holds: a db-f1-micro (614 MB) runs with 100
 * slots, and swapped until every statement timed out once a second admin
 * instance had filled its pools. The budget therefore has a memory half
 * (pool-budget-memory.ts): every reserve and every pool is also counted in
 * MB, against what the server's memory leaves after shared_buffers and a
 * headroom for the server itself, and the admin's cms_admin pool is the
 * smaller of the two splits.
 *
 * Pure module — no I/O. Used by the provisioning stacks (which set the
 * resulting env on each service), by `upgrade` (which brings an existing
 * install to it) and re-exported by `@caelo-cms/query-api`.
 */

import {
  BACKEND_MEMORY_MB,
  type BackendMemory,
  type DatabaseMemory,
  memoryForBackends,
  serverMemoryFor,
} from "./pool-budget-memory.js";

/** Env var sizing every pool of a `DatabaseAdapter` (both pools, unless the next one is set). */
export const DB_POOL_MAX_ENV = "CAELO_DB_POOL_MAX";

/**
 * Env var sizing the cms_public pool of a `DatabaseAdapter` on its own. It
 * wins over {@link DB_POOL_MAX_ENV} for that pool, so the admin can run a
 * large cms_admin pool next to a small cms_public one.
 */
export const DB_PUBLIC_POOL_MAX_ENV = "CAELO_DB_PUBLIC_POOL_MAX";

/** Smallest pool a `DatabaseAdapter` accepts: one connection self-deadlocks it. */
export const MIN_POOL_MAX = 2;

/**
 * Smallest cms_admin pool the budget hands an admin instance. Below it a
 * handful of concurrent editors and agents queue on every write; an install
 * whose server cannot afford it must get a larger tier or fewer instances,
 * so {@link computePoolBudget} refuses instead of shipping a starved pool.
 */
export const ADMIN_POOL_FLOOR = 4;

/** The admin's cms_public pool: plugin-data reads and the gateway projection. */
export const ADMIN_PUBLIC_POOL_MAX = 4;

/**
 * #1329 — the admin's cms_public_staging pool: the staging database's
 * plugin schemas and its half of the two-target projection. Fixed at the
 * minimum pool, set by the admin in code (no env var): its work is a few
 * short DDL and publish transactions, one at a time per instance.
 */
export const ADMIN_PUBLIC_STAGING_POOL_MAX = 2;

/** The gateway's only pool (public_role on cms_public), per instance. */
export const GATEWAY_POOL_MAX = 2;

/**
 * Each pool of one static-generator subprocess. A build runs in ONE
 * transaction (pool-guard.ts LONG_TRANSACTION_ALLOWLIST) and takes no
 * second checkout, so the minimum pool ({@link MIN_POOL_MAX}) is enough.
 */
export const GENERATOR_POOL_MAX = 2;

/**
 * #1267 — the dedicated connection each admin instance keeps open for
 * `LISTEN` on the change journal's wake-up channel. A LISTEN connection is
 * held for the instance's lifetime and can never serve a query of the pool,
 * so it is budgeted outside the pools, one per admin instance.
 */
export const LISTEN_CONNECTIONS_PER_ADMIN_INSTANCE = 1;

/**
 * The connection each gateway instance keeps open for `LISTEN
 * caelo_gateway_settings` on cms_public (api-gateway server.ts): outside the
 * gateway's pool, held for the instance's lifetime.
 */
export const LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE = 1;

/**
 * #1338 — public_role's `CONNECTION LIMIT` (cms_admin migration 0500,
 * bootstrap.sh; the role audit's `PUBLIC_ROLE_LIMITS` pins the same value):
 * the gateway's share at ten instances, `10 × (GATEWAY_POOL_MAX +
 * LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE)`. The database refuses the
 * gateway's connections beyond it, so {@link computePoolBudget} refuses a
 * scale-out that would need more instead of letting instances fail to
 * connect under load.
 */
export const GATEWAY_ROLE_CONNECTION_LIMIT = 30;

/**
 * #1329 — public_staging_role's `CONNECTION LIMIT` (cms_admin migration
 * 0530, bootstrap.sh): the same bound as the live gateway's login. The
 * database refuses the staging gateway's connections beyond it.
 */
export const STAGING_GATEWAY_ROLE_CONNECTION_LIMIT = 30;

/**
 * #1329 — staging gateway instances the stacks let start. Staging serves
 * the team, the audit and the crawlers the Owner admits, never the public,
 * so one instance (Cloud Run: 80 concurrent requests) carries it, and the
 * budget leaves the admin its cms_admin pool on the default server
 * (docs/dev/connection-budget.md has the numbers).
 */
export const DEFAULT_STAGING_GATEWAY_MAX_INSTANCES = 1;

/** What the budget is computed from: the server and the scale-out limits. */
export interface PoolBudgetInput {
  /** The server's `max_connections`, as provisioning sets it. */
  readonly maxConnections: number;
  /**
   * #1772 — the server's memory. `null` only where the adapter does not
   * size the machine Postgres runs on (self-hosted Compose: one container
   * on the operator's host); the budget then bounds connections alone.
   */
  readonly database: DatabaseMemory | null;
  /** Most admin instances that may run at once (Cloud Run `maxInstanceCount`, …). */
  readonly adminMaxInstances: number;
  /** Most gateway instances that may run at once. */
  readonly gatewayMaxInstances: number;
  /**
   * #1329 — most staging gateway instances that may run at once (the same
   * image on cms_public_staging, its own pool and LISTEN connection each).
   */
  readonly stagingGatewayMaxInstances: number;
  /**
   * Static-generator subprocesses that may run at once across the install
   * (a Stage, a Publish live and a plugin-data build can overlap).
   */
  readonly concurrentBuilds: number;
  /**
   * Connections the server keeps for itself and the provider's agents:
   * `superuser_reserved_connections`, Cloud SQL's `cloudsqladmin`, RDS's
   * `rdsadmin`, Azure's replication and monitoring slots.
   */
  readonly maintenanceReserve: number;
  /** Connections a migration run opens (one per database). */
  readonly migrationsReserve: number;
  /**
   * Connections of the install's other jobs (operator-access sync,
   * upgrader, converge). They run one query at a time.
   */
  readonly jobsReserve: number;
  /**
   * #1772 — the most connections one admin instance's cms_admin pool may
   * get, whatever the splits leave. A pool is at its cap whenever its
   * instance works (docs/dev/connection-budget.md), so an install that runs
   * fewer instances than its server holds must not hand one instance all
   * the rest: on a 3.75 GB server that is 43 connections on one instance.
   * The callers pass the pool of the tier's own scale-out
   * (pool-budget-fit.ts) or, for a pool an operator set, that value. Absent:
   * the splits alone size the pool.
   */
  readonly adminPoolCeiling?: number;
}

/** The named consumers the budget sets aside before it sizes the admin's cms_admin pool. */
export type PoolBudgetReserveName =
  | "maintenance"
  | "migrations"
  | "jobs"
  | "generator"
  | "gateway"
  /** #1267 — one LISTEN connection per admin instance ({@link LISTEN_CONNECTIONS_PER_ADMIN_INSTANCE}). */
  | "listen"
  /** The gateway's settings LISTEN, one per gateway instance ({@link LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE}). */
  | "gateway-listen"
  | "admin-public"
  /** #1329 — the staging gateway's pool + LISTEN, per staging gateway instance. */
  | "staging-gateway"
  /** #1329 — the admin's cms_public_staging pool ({@link ADMIN_PUBLIC_STAGING_POOL_MAX}), per admin instance. */
  | "admin-public-staging";

/** One consumer of the server's connections the budget sets aside. */
export interface PoolBudgetReserve {
  readonly name: PoolBudgetReserveName;
  readonly connections: number;
  /** #1772 — MB of server memory those connections hold (`BACKEND_MEMORY_MB`). */
  readonly memoryMb: number;
}

/** #1772 — where the server's memory goes (the memory half of a {@link PoolBudget}). */
export interface PoolBudgetMemory extends BackendMemory {
  /** What the reserves hold (the sum of their `memoryMb`). */
  readonly reservedMb: number;
  /** What the admin instances' cms_admin pools hold when every one is full and warm. */
  readonly adminPoolsMb: number;
  /** `backendsMb − reservedMb − adminPoolsMb`. */
  readonly unassignedMb: number;
}

/** The computed budget: pool sizes per process, and where every connection goes. */
export interface PoolBudget {
  /** cms_admin pool of each admin instance ({@link DB_POOL_MAX_ENV} on the admin). */
  readonly adminPoolMax: number;
  /** cms_public pool of each admin instance ({@link DB_PUBLIC_POOL_MAX_ENV} on the admin). */
  readonly adminPublicPoolMax: number;
  /** The gateway's cms_public pool ({@link DB_PUBLIC_POOL_MAX_ENV} on the gateway). */
  readonly gatewayPoolMax: number;
  /** #1329 — the admin's cms_public_staging pool (fixed, {@link ADMIN_PUBLIC_STAGING_POOL_MAX}). */
  readonly adminPublicStagingPoolMax: number;
  /** Each pool of a generator subprocess (the admin sets it on the child). */
  readonly generatorPoolMax: number;
  readonly reserves: readonly PoolBudgetReserve[];
  /** Connections no pool may use (the remainder of the per-instance split). */
  readonly unassigned: number;
  /**
   * #1772 — what sized {@link adminPoolMax}: the server's
   * `max_connections`, its memory, or the caller's
   * {@link PoolBudgetInput.adminPoolCeiling} when that is below both.
   */
  readonly limitedBy: "connections" | "memory" | "ceiling";
  /** #1772 — the memory half; `null` when the input states no server memory. */
  readonly memory: PoolBudgetMemory | null;
}

function positiveInteger(value: number, name: string, min: number): void {
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`pool budget: ${name} must be an integer >= ${min} (got ${value})`);
  }
}

/** Connections of one gateway instance: its pool and its LISTEN connection. */
const GATEWAY_INSTANCE_CONNECTIONS = GATEWAY_POOL_MAX + LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE;

/**
 * #1338 — the most gateway instances `public_role`'s CONNECTION LIMIT has
 * room for ({@link GATEWAY_ROLE_CONNECTION_LIMIT}).
 */
export const GATEWAY_ROLE_INSTANCE_LIMIT = Math.floor(
  GATEWAY_ROLE_CONNECTION_LIMIT / GATEWAY_INSTANCE_CONNECTIONS,
);

/** Every consumer the budget sets aside, in connections and in MB. */
function reservesOf(input: PoolBudgetInput): PoolBudgetReserve[] {
  const mb = BACKEND_MEMORY_MB;
  const reserve = (
    name: PoolBudgetReserveName,
    connections: number,
    memoryMb: number,
  ): PoolBudgetReserve => ({ name, connections, memoryMb });
  return [
    reserve("maintenance", input.maintenanceReserve, input.maintenanceReserve * mb.idle),
    reserve("migrations", input.migrationsReserve, input.migrationsReserve * mb.schemaWork),
    reserve("jobs", input.jobsReserve, input.jobsReserve * mb.small),
    // The slots are each pool's cap. The memory is what a build opens: its
    // one transaction on cms_admin and one connection on cms_public
    // (GENERATOR_POOL_MAX is the smallest pool an adapter accepts, not what
    // a build uses).
    reserve(
      "generator",
      input.concurrentBuilds * 2 * GENERATOR_POOL_MAX,
      input.concurrentBuilds * (mb.schemaWork + mb.small),
    ),
    reserve(
      "gateway",
      input.gatewayMaxInstances * GATEWAY_POOL_MAX,
      input.gatewayMaxInstances * GATEWAY_POOL_MAX * mb.small,
    ),
    reserve(
      "listen",
      input.adminMaxInstances * LISTEN_CONNECTIONS_PER_ADMIN_INSTANCE,
      input.adminMaxInstances * LISTEN_CONNECTIONS_PER_ADMIN_INSTANCE * mb.idle,
    ),
    reserve(
      "gateway-listen",
      input.gatewayMaxInstances * LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE,
      input.gatewayMaxInstances * LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE * mb.idle,
    ),
    reserve(
      "admin-public",
      input.adminMaxInstances * ADMIN_PUBLIC_POOL_MAX,
      input.adminMaxInstances * ADMIN_PUBLIC_POOL_MAX * mb.small,
    ),
    reserve(
      "staging-gateway",
      input.stagingGatewayMaxInstances * GATEWAY_INSTANCE_CONNECTIONS,
      input.stagingGatewayMaxInstances *
        (GATEWAY_POOL_MAX * mb.small + LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE * mb.idle),
    ),
    reserve(
      "admin-public-staging",
      input.adminMaxInstances * ADMIN_PUBLIC_STAGING_POOL_MAX,
      input.adminMaxInstances * ADMIN_PUBLIC_STAGING_POOL_MAX * mb.small,
    ),
  ];
}

/** One evaluation of the formula: the budget, or which half refused it. */
type Evaluation =
  | { readonly ok: true; readonly budget: PoolBudget }
  | {
      readonly ok: false;
      readonly half: "connections" | "memory";
      readonly reserves: readonly PoolBudgetReserve[];
      readonly memory: BackendMemory | null;
    };

/** The formula without its input checks and messages (see {@link computePoolBudget}). */
function evaluate(input: PoolBudgetInput): Evaluation {
  const reserves = reservesOf(input);
  const reserved = reserves.reduce((sum, r) => sum + r.connections, 0);
  const forAdmin = input.maxConnections - reserved;
  const byConnections = Math.floor(forAdmin / input.adminMaxInstances);
  const memory = input.database === null ? null : memoryForBackends(input.database);
  const reservedMb = reserves.reduce((sum, r) => sum + r.memoryMb, 0);
  const byMemory =
    memory === null
      ? Number.POSITIVE_INFINITY
      : Math.floor(
          (memory.backendsMb - reservedMb) /
            (input.adminMaxInstances * BACKEND_MEMORY_MB.adminPool),
        );
  if (byConnections < ADMIN_POOL_FLOOR) return { ok: false, half: "connections", reserves, memory };
  if (byMemory < ADMIN_POOL_FLOOR) return { ok: false, half: "memory", reserves, memory };
  const bySplits = Math.min(byConnections, byMemory);
  const adminPoolMax = Math.min(bySplits, input.adminPoolCeiling ?? bySplits);
  const adminPoolsMb = input.adminMaxInstances * adminPoolMax * BACKEND_MEMORY_MB.adminPool;
  return {
    ok: true,
    budget: {
      adminPoolMax,
      adminPublicPoolMax: ADMIN_PUBLIC_POOL_MAX,
      gatewayPoolMax: GATEWAY_POOL_MAX,
      adminPublicStagingPoolMax: ADMIN_PUBLIC_STAGING_POOL_MAX,
      generatorPoolMax: GENERATOR_POOL_MAX,
      reserves,
      unassigned: forAdmin - adminPoolMax * input.adminMaxInstances,
      limitedBy:
        adminPoolMax < bySplits ? "ceiling" : byMemory < byConnections ? "memory" : "connections",
      memory:
        memory === null
          ? null
          : {
              ...memory,
              reservedMb,
              adminPoolsMb,
              unassignedMb: memory.backendsMb - reservedMb - adminPoolsMb,
            },
    },
  };
}

/**
 * #1772 — whether the server holds `input`'s scale-out: every admin
 * instance gets at least {@link ADMIN_POOL_FLOOR} cms_admin connections
 * within both `max_connections` and the server's memory, and no gateway
 * login exceeds its CONNECTION LIMIT. The check {@link computePoolBudget}
 * makes, without its message; for a caller that tries several scale-outs
 * (pool-budget-fit.ts).
 */
export function poolBudgetFits(input: PoolBudgetInput): boolean {
  if (input.gatewayMaxInstances > GATEWAY_ROLE_INSTANCE_LIMIT) return false;
  if (
    input.stagingGatewayMaxInstances * GATEWAY_INSTANCE_CONNECTIONS >
    STAGING_GATEWAY_ROLE_CONNECTION_LIMIT
  ) {
    return false;
  }
  return evaluate(input).ok;
}

/**
 * #1772 — the largest count up to `most`, in multiples of `step`, for which
 * `fits` holds, or null when not even one `step` does.
 *
 * `fits` must be monotone: once a count does not fit, no larger one does.
 * Instance counts are (every instance only adds connections and memory),
 * so this is a binary search: a ceiling of any size, a live service's
 * unlimited maximum or a mistyped knob, costs a few dozen evaluations.
 */
export function largestFittingCount(
  most: number,
  fits: (count: number) => boolean,
  step = 1,
): number | null {
  let low = 1;
  let high = Math.floor(most / step);
  if (high < 1 || !fits(step)) return null;
  // `low` steps always fit; the answer lies in [low, high].
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle * step)) low = middle;
    else high = middle - 1;
  }
  return low * step;
}

/**
 * #1772 — the formula's refusal of a scale-out the server cannot hold.
 *
 * Its `message` is worded for a stack (it names the stack's knobs, and is
 * what `pulumi preview` prints). A caller with no knobs to offer, an update
 * that reads a running server, words its own from the fields
 * (provisioning `upgrade/budget-refusal.ts`).
 */
export class PoolBudgetRefusal extends Error {
  /** Which half the scale-out does not fit: the server's connections or its memory. */
  readonly half: "connections" | "memory";
  /** The scale-out that was refused. */
  readonly input: PoolBudgetInput;
  readonly reserves: readonly PoolBudgetReserve[];
  /** `max_connections` this scale-out needs (reserves plus the minimum pools). */
  readonly neededConnections: number;
  /** The memory half's numbers; `null` when the input states no server memory. */
  readonly memory: BackendMemory | null;
  /** MB the scale-out's connections hold (reserves plus the minimum pools). */
  readonly neededBackendsMb: number;

  constructor(
    message: string,
    facts: Pick<
      PoolBudgetRefusal,
      "half" | "input" | "reserves" | "neededConnections" | "memory" | "neededBackendsMb"
    >,
  ) {
    super(message);
    this.name = "PoolBudgetRefusal";
    this.half = facts.half;
    this.input = facts.input;
    this.reserves = facts.reserves;
    this.neededConnections = facts.neededConnections;
    this.memory = facts.memory;
    this.neededBackendsMb = facts.neededBackendsMb;
  }
}

/** What a refused scale-out needs, in connections and in MB. */
function neededFor(input: PoolBudgetInput, reserves: readonly PoolBudgetReserve[]) {
  const pools = ADMIN_POOL_FLOOR * input.adminMaxInstances;
  return {
    neededConnections: reserves.reduce((sum, r) => sum + r.connections, 0) + pools,
    neededBackendsMb:
      reserves.reduce((sum, r) => sum + r.memoryMb, 0) + pools * BACKEND_MEMORY_MB.adminPool,
  };
}

/** The refusal for a server whose memory cannot hold the scale-out, with the next step. */
function memoryRefusal(
  input: PoolBudgetInput,
  reserves: readonly PoolBudgetReserve[],
  memory: BackendMemory,
): PoolBudgetRefusal {
  const perInstanceMb = ADMIN_POOL_FLOOR * BACKEND_MEMORY_MB.adminPool;
  const reservedMb = reserves.reduce((sum, r) => sum + r.memoryMb, 0);
  const poolsMb = input.adminMaxInstances * perInstanceMb;
  const neededMb = reservedMb + poolsMb;
  const breakdown = reserves.map((r) => `${r.name} ${r.memoryMb}`).join(", ");
  const fewerAdmin = largestFittingCount(input.adminMaxInstances - 1, (n) =>
    poolBudgetFits({ ...input, adminMaxInstances: n }),
  );
  const fewerGateway =
    fewerAdmin === null
      ? largestFittingCount(
          Math.min(input.gatewayMaxInstances - 1, GATEWAY_ROLE_INSTANCE_LIMIT),
          (n) => poolBudgetFits({ ...input, adminMaxInstances: 1, gatewayMaxInstances: n }),
        )
      : null;
  const tier = `a database tier with at least ${serverMemoryFor(neededMb)} MB of memory`;
  // The gateway's count may not be the operator's: a stack lowers one that
  // is not set by itself. So the step names the count the server holds, not
  // a knob to lower.
  const gateways = (n: number) =>
    `at most ${n} gateway instance${n === 1 ? "" : "s"} (gatewayMaxInstances; a count that is not set comes down by itself)`;
  const nextStep =
    fewerAdmin !== null
      ? `Lower adminMaxInstances to ${fewerAdmin}, or choose ${tier}.`
      : fewerGateway !== null
        ? input.adminMaxInstances === 1
          ? `One admin instance fits next to ${gateways(fewerGateway)}. Or choose ${tier}.`
          : `Lower adminMaxInstances to 1; the server then holds ${gateways(fewerGateway)} next to it. Or choose ${tier}.`
        : `Choose ${tier}.`;
  const instances = `${input.adminMaxInstances} admin instance${input.adminMaxInstances === 1 ? "" : "s"}`;
  return new PoolBudgetRefusal(
    `pool budget: a database server with ${memory.serverMb} MB of memory cannot hold ${instances} with the minimum of ${ADMIN_POOL_FLOOR} cms_admin connections each. ` +
      `After shared_buffers (${memory.sharedBuffersMb} MB) and the headroom for the server itself (${memory.headroomMb} MB), ${memory.backendsMb} MB are left for connections; ` +
      `the reserved ones hold ${reservedMb} MB (${breakdown}), and ${input.adminMaxInstances} × ${ADMIN_POOL_FLOOR} cms_admin connections hold ${poolsMb} MB (${BACKEND_MEMORY_MB.adminPool} MB each): ${neededMb} MB in all. ` +
      nextStep,
    { half: "memory", input, reserves, memory, ...neededFor(input, reserves) },
  );
}

/**
 * Split the server's connections and its memory across every process of
 * the install.
 *
 * `adminPoolMax` is the smaller of two splits:
 *
 * - connections: `floor((maxConnections − Σ reserves) / adminMaxInstances)`,
 *   where the reserves are the fixed consumers of {@link PoolBudgetInput}
 *   plus `gateway = gatewayMaxInstances × GATEWAY_POOL_MAX`,
 *   `generator = concurrentBuilds × 2 × GENERATOR_POOL_MAX`,
 *   `listen = adminMaxInstances × LISTEN_CONNECTIONS_PER_ADMIN_INSTANCE`,
 *   `gateway-listen = gatewayMaxInstances × LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE`,
 *   `admin-public = adminMaxInstances × ADMIN_PUBLIC_POOL_MAX`,
 *   `staging-gateway = stagingGatewayMaxInstances × (GATEWAY_POOL_MAX +
 *   LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE)` and
 *   `admin-public-staging = adminMaxInstances × ADMIN_PUBLIC_STAGING_POOL_MAX` (#1329);
 * - memory (#1772, when the input states the server's memory):
 *   `floor((memoryMb − sharedBuffersMb − headroomMb − Σ reserves' MB) /
 *   (adminMaxInstances × BACKEND_MEMORY_MB.adminPool))`, every reserve
 *   counted at what its connections hold (pool-budget-memory.ts).
 *
 * A caller's {@link PoolBudgetInput.adminPoolCeiling} bounds the result: the
 * pool is the smaller of the two splits and the ceiling.
 *
 * @throws PoolBudgetRefusal naming what to change when the server cannot
 *   give every admin instance at least {@link ADMIN_POOL_FLOOR} cms_admin
 *   connections: the connections needed, or the admin instances its memory
 *   holds and the memory a larger tier needs.
 *
 * @example
 *   computePoolBudget({ maxConnections: 100, database: { memoryMb: 3840 },
 *     adminMaxInstances: 4, gatewayMaxInstances: 10, stagingGatewayMaxInstances: 1,
 *     concurrentBuilds: 2, maintenanceReserve: 5, migrationsReserve: 2,
 *     jobsReserve: 4 }).adminPoolMax // → 5
 */
export function computePoolBudget(input: PoolBudgetInput): PoolBudget {
  positiveInteger(input.maxConnections, "maxConnections", 1);
  positiveInteger(input.adminMaxInstances, "adminMaxInstances", 1);
  positiveInteger(input.gatewayMaxInstances, "gatewayMaxInstances", 0);
  positiveInteger(input.stagingGatewayMaxInstances, "stagingGatewayMaxInstances", 0);
  positiveInteger(input.concurrentBuilds, "concurrentBuilds", 0);
  positiveInteger(input.maintenanceReserve, "maintenanceReserve", 0);
  positiveInteger(input.migrationsReserve, "migrationsReserve", 0);
  positiveInteger(input.jobsReserve, "jobsReserve", 0);
  if (input.adminPoolCeiling !== undefined) {
    positiveInteger(input.adminPoolCeiling, "adminPoolCeiling", MIN_POOL_MAX);
  }
  if (input.database !== null) {
    positiveInteger(input.database.memoryMb, "database.memoryMb", 1);
    if (input.database.sharedBuffersMb !== undefined) {
      positiveInteger(input.database.sharedBuffersMb, "database.sharedBuffersMb", 1);
    }
  }
  const gatewayConnections = input.gatewayMaxInstances * GATEWAY_INSTANCE_CONNECTIONS;
  if (gatewayConnections > GATEWAY_ROLE_CONNECTION_LIMIT) {
    throw new Error(
      `pool budget: ${input.gatewayMaxInstances} gateway instances need ${gatewayConnections} connections, but the database lets the gateway's login (public_role) hold at most ${GATEWAY_ROLE_CONNECTION_LIMIT} (CONNECTION LIMIT, #1338). ` +
        `Lower gatewayMaxInstances to at most ${GATEWAY_ROLE_INSTANCE_LIMIT}.`,
    );
  }
  const stagingGatewayConnections = input.stagingGatewayMaxInstances * GATEWAY_INSTANCE_CONNECTIONS;
  if (stagingGatewayConnections > STAGING_GATEWAY_ROLE_CONNECTION_LIMIT) {
    throw new Error(
      `pool budget: ${input.stagingGatewayMaxInstances} staging gateway instances need ${stagingGatewayConnections} connections, but the database lets the staging gateway's login (public_staging_role) hold at most ${STAGING_GATEWAY_ROLE_CONNECTION_LIMIT} (CONNECTION LIMIT, #1329). ` +
        `Lower stagingGatewayMaxInstances to at most ${Math.floor(STAGING_GATEWAY_ROLE_CONNECTION_LIMIT / GATEWAY_INSTANCE_CONNECTIONS)}.`,
    );
  }

  const result = evaluate(input);
  if (result.ok) return result.budget;
  if (result.half === "memory" && result.memory !== null) {
    throw memoryRefusal(input, result.reserves, result.memory);
  }
  const needed = neededFor(input, result.reserves);
  const breakdown = result.reserves.map((r) => `${r.name} ${r.connections}`).join(", ");
  // The smallest scale-out has nothing left to lower.
  const smallest = input.adminMaxInstances === 1 && input.gatewayMaxInstances <= 1;
  throw new PoolBudgetRefusal(
    `pool budget: max_connections ${input.maxConnections} cannot give each of ${input.adminMaxInstances} admin instance${input.adminMaxInstances === 1 ? "" : "s"} the minimum of ${ADMIN_POOL_FLOOR} cms_admin connections ` +
      `(reserved: ${breakdown}; ${needed.neededConnections} needed). Raise maxConnections to at least ${needed.neededConnections} (a larger database tier may be required)` +
      (smallest
        ? "."
        : ", or lower adminMaxInstances / gatewayMaxInstances / stagingGatewayMaxInstances."),
    { half: "connections", input, reserves: result.reserves, memory: result.memory, ...needed },
  );
}

/** Which service's pool env {@link poolBudgetEnv} returns. */
export type PoolBudgetService = "admin" | "gateway";

/**
 * The env that sizes `service`'s pools from `budget`, for the stacks to set.
 * The admin gets both pools (its cms_public_staging pool is fixed in code,
 * #1329); a gateway, live or staging, whose only pool is its public
 * database's, gets just that one.
 */
export function poolBudgetEnv(
  budget: PoolBudget,
  service: PoolBudgetService,
): { readonly name: string; readonly value: string }[] {
  if (service === "gateway") {
    return [{ name: DB_PUBLIC_POOL_MAX_ENV, value: String(budget.gatewayPoolMax) }];
  }
  return [
    { name: DB_POOL_MAX_ENV, value: String(budget.adminPoolMax) },
    { name: DB_PUBLIC_POOL_MAX_ENV, value: String(budget.adminPublicPoolMax) },
  ];
}
