// SPDX-License-Identifier: MPL-2.0

/**
 * #1254 — each adapter's connection budget (CLAUDE.md §11.B / §11.C): what
 * its Postgres reserves for itself, which jobs it runs, and the default
 * `max_connections` it provisions. The formula itself is shared
 * (`@caelo-cms/shared` pool-budget.ts); this file only states each
 * provider's inputs, so every stack sizes its pools the same way and a
 * stack that sets a number the formula refuses fails at `pulumi preview`,
 * not under load.
 *
 * docs/dev/connection-budget.md explains the reserves.
 */

import {
  computePoolBudget,
  type DatabaseMemory,
  DB_PUBLIC_POOL_MAX_ENV,
  DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
  fitPoolBudget,
  GATEWAY_POOL_MAX,
  type PoolBudget,
  type PoolBudgetInput,
  poolBudgetEnv,
} from "@caelo-cms/shared";

export { DEFAULT_STAGING_GATEWAY_MAX_INSTANCES };

/** The adapters that provision a Postgres server. */
export type BudgetProvider = "gcp" | "gcp-firebase" | "aws" | "azure" | "self-hosted";

/** The fixed reserves of one provider (the part of {@link PoolBudgetInput} it decides). */
export interface ProviderReserves {
  readonly maintenanceReserve: number;
  readonly migrationsReserve: number;
  readonly jobsReserve: number;
  readonly concurrentBuilds: number;
}

/**
 * Reserves per provider.
 *
 * - maintenance: Postgres keeps `superuser_reserved_connections` (3) for
 *   itself; Cloud SQL's `cloudsqladmin` and RDS's `rdsadmin` agents take
 *   about two more; Azure Flexible Server keeps 15 for replication and
 *   monitoring.
 * - migrations: one connection per database of a migration run.
 * - jobs: the GCP installs run the operator-access sync, upgrader and
 *   converge jobs (one serial query stream each, plus one spare); the other
 *   adapters run lifecycle commands from the operator's machine (backup).
 * - builds: a Stage, a Publish live and a plugin-data build can overlap.
 */
export const PROVIDER_RESERVES: Readonly<Record<BudgetProvider, ProviderReserves>> = {
  gcp: { maintenanceReserve: 5, migrationsReserve: 2, jobsReserve: 4, concurrentBuilds: 2 },
  "gcp-firebase": {
    maintenanceReserve: 5,
    migrationsReserve: 2,
    jobsReserve: 4,
    concurrentBuilds: 2,
  },
  aws: { maintenanceReserve: 5, migrationsReserve: 2, jobsReserve: 2, concurrentBuilds: 2 },
  azure: { maintenanceReserve: 15, migrationsReserve: 2, jobsReserve: 2, concurrentBuilds: 2 },
  "self-hosted": {
    maintenanceReserve: 3,
    migrationsReserve: 2,
    jobsReserve: 2,
    concurrentBuilds: 2,
  },
};

/**
 * `max_connections` each adapter provisions unless the operator sets the
 * `maxConnections` knob. Every stack sets the server parameter to this value
 * explicitly, so the budget never depends on a tier's implicit default
 * (db-f1-micro's is 25, RDS derives it from instance memory).
 */
export const DEFAULT_MAX_CONNECTIONS: Readonly<Record<BudgetProvider, number>> = {
  gcp: 100,
  "gcp-firebase": 100,
  aws: 100,
  // The default Standard_B2s server allows up to 429.
  azure: 429,
  "self-hosted": 100,
};

/**
 * Gateway instances a GCP stack lets Cloud Run start (`gatewayMaxInstances`
 * knob). Before #1254 it was a hard-coded 100, which at even the minimum
 * pool of 2 asks for twice the server's 100 slots; ten instances serve
 * 800 concurrent visitor requests at Cloud Run's default concurrency.
 */
export const DEFAULT_GATEWAY_MAX_INSTANCES = 10;

/**
 * #1463 — the most instances each gateway may run, for what `upgrade` applies
 * to an existing install. An upgrade reads no stack config, so this is a
 * ceiling, not a target: the live value is lowered to it and never raised
 * (app-roll.ts), which keeps a smaller `gatewayMaxInstances` an operator set.
 * Above it the database refuses the gateway's connections (`public_role`'s
 * CONNECTION LIMIT, pool-budget.ts). A server with little memory holds
 * fewer ({@link liveScaleOut}, #1772).
 */
export const GATEWAY_MAX_INSTANCES_CEILING = {
  gateway: DEFAULT_GATEWAY_MAX_INSTANCES,
  "staging-gateway": DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
} as const;

/**
 * #1463 — the pool env of one gateway instance, live or staging: what the
 * stacks set from {@link stackPoolBudget} and `upgrade` sets on an install
 * that has none. It does not depend on the scale-out, so a roll that cannot
 * see stack config still sets the right value.
 */
export const GATEWAY_POOL_ENV: readonly { readonly name: string; readonly value: string }[] = [
  { name: DB_PUBLIC_POOL_MAX_ENV, value: String(GATEWAY_POOL_MAX) },
];

/**
 * The most admin instances a GCP or AWS stack lets start unless the
 * operator sets the `adminMaxInstances` knob. Five before #1329; the
 * staging database added the admin's cms_public_staging pool and the
 * staging gateway to the budget, and on the default server (100
 * connections) five instances no longer get the minimum cms_admin pool.
 * Raising `max_connections` instead was ruled out for db-f1-micro
 * (docs/dev/connection-budget.md, "#1329").
 *
 * #1772 — a ceiling, not the count: a stack deploys the most its database
 * tier's memory holds below it ({@link stackScaleOut}), which on the default
 * db-f1-micro is one.
 */
export const DEFAULT_ADMIN_MAX_INSTANCES = 4;

/**
 * Cloud Run's own limit for a service that sets no maximum: what a live
 * service without the annotation may scale to.
 */
export const CLOUD_RUN_DEFAULT_MAX_INSTANCES = 100;

/** The server and scale-out a stack sizes its pools for. */
export interface StackScale {
  readonly maxConnections: number;
  /**
   * #1772 — the database tier's memory (database-memory.ts); `null` only
   * for self-hosted, whose Postgres runs on a machine the operator sizes.
   */
  readonly database: DatabaseMemory | null;
  /** Every instance that opens the admin's pools (admin-side services included). */
  readonly adminMaxInstances: number;
  readonly gatewayMaxInstances: number;
  /** #1329 — the staging gateway's scale-out ({@link DEFAULT_STAGING_GATEWAY_MAX_INSTANCES}). */
  readonly stagingGatewayMaxInstances: number;
}

/** A stack's budget plus the env each service sets from it. */
export interface StackPoolBudget {
  readonly budget: PoolBudget;
  readonly env: {
    readonly admin: { readonly name: string; readonly value: string }[];
    readonly gateway: { readonly name: string; readonly value: string }[];
  };
}

function withEnv(budget: PoolBudget): StackPoolBudget {
  return {
    budget,
    env: { admin: poolBudgetEnv(budget, "admin"), gateway: poolBudgetEnv(budget, "gateway") },
  };
}

/**
 * The budget of a `provider` install at `scale`.
 *
 * @throws Error (from the shared formula) naming the connections or the
 *   memory needed when the server is too small for the configured scale-out.
 */
export function stackPoolBudget(provider: BudgetProvider, scale: StackScale): StackPoolBudget {
  return withEnv(computePoolBudget({ ...PROVIDER_RESERVES[provider], ...scale }));
}

/** A scale-out the database server holds, its budget and the env it sets. */
export interface StackScaleOut extends StackPoolBudget {
  readonly adminMaxInstances: number;
  readonly gatewayMaxInstances: number;
  readonly stagingGatewayMaxInstances: number;
}

/**
 * An instance-count knob as a stack read it from its config: the number,
 * or undefined when the operator set none (the default then applies).
 * Anything that is not a number stays what it is, for the formula to
 * refuse by name.
 */
export function configuredInstanceCount(raw: string | undefined): number | undefined {
  return raw === undefined || raw.trim() === "" ? undefined : Number(raw);
}

/** What a stack knows when it sizes its services ({@link stackScaleOut}). */
export interface StackScaleOutRequest {
  readonly maxConnections: number;
  /** The database tier's memory (database-memory.ts); `null` for self-hosted. */
  readonly database: DatabaseMemory | null;
  /** The `adminMaxInstances` knob when the operator set it; else the default applies. */
  readonly adminMaxInstances?: number | undefined;
  /** The `gatewayMaxInstances` knob when the operator set it; else the default applies. */
  readonly gatewayMaxInstances?: number | undefined;
  readonly stagingGatewayMaxInstances: number;
  /**
   * The default's ceiling and step, for an adapter whose admin-side
   * instances are not the admin service alone (Azure: three apps that
   * scale together). Defaults to {@link DEFAULT_ADMIN_MAX_INSTANCES}, step 1.
   */
  readonly adminDefault?: { readonly ceiling: number; readonly step: number };
}

/**
 * #1772 — the scale-out a stack deploys. A count the operator set is kept
 * and must fit (the formula's refusal names what to change, at `pulumi
 * preview`); a count left to the default is the most the database tier's
 * connections and memory hold below the default's ceiling
 * (`@caelo-cms/shared` pool-budget-fit.ts).
 *
 * @example
 *   // The default GCP install: db-f1-micro holds one admin instance.
 *   stackScaleOut("gcp", { maxConnections: 100,
 *     database: { memoryMb: 614, sharedBuffersMb: 128 },
 *     stagingGatewayMaxInstances: 1 }).adminMaxInstances // → 1
 */
export function stackScaleOut(
  provider: BudgetProvider,
  request: StackScaleOutRequest,
): StackScaleOut {
  const adminDefault = request.adminDefault ?? { ceiling: DEFAULT_ADMIN_MAX_INSTANCES, step: 1 };
  const fitted = fitPoolBudget(
    {
      ...PROVIDER_RESERVES[provider],
      maxConnections: request.maxConnections,
      database: request.database,
      stagingGatewayMaxInstances: request.stagingGatewayMaxInstances,
    },
    {
      adminMaxInstances: request.adminMaxInstances ?? adminDefault.ceiling,
      gatewayMaxInstances: request.gatewayMaxInstances ?? DEFAULT_GATEWAY_MAX_INSTANCES,
      fixed: {
        admin: request.adminMaxInstances !== undefined,
        gateway: request.gatewayMaxInstances !== undefined,
      },
      adminStep: request.adminMaxInstances === undefined ? adminDefault.step : 1,
    },
  );
  return {
    ...withEnv(fitted.budget),
    adminMaxInstances: fitted.adminMaxInstances,
    gatewayMaxInstances: fitted.gatewayMaxInstances,
    stagingGatewayMaxInstances: request.stagingGatewayMaxInstances,
  };
}

/**
 * #1772 — refuse instances kept warm beyond what a service may start.
 * Cloud Run takes no maximum below the minimum, and it says so only when
 * the service is deployed; a stack says it at `pulumi preview`, with what
 * to change. The maximum can be 1 without anyone having set it: it is what
 * the default database tier holds.
 *
 * @param knob the minimum's config key, e.g. `adminMinInstances`.
 */
export function assertMinInstancesFit(
  knob: "adminMinInstances" | "gatewayMinInstances",
  minInstances: number,
  maxInstances: number,
): void {
  if (minInstances <= maxInstances) return;
  const service = knob === "adminMinInstances" ? "admin" : "gateway";
  throw new Error(
    `pool budget: ${knob} is ${minInstances}, but the ${service} may start at most ${maxInstances} instance${maxInstances === 1 ? "" : "s"}: that is what the database tier's connections and memory hold (docs/dev/connection-budget.md). ` +
      `Lower ${knob} to at most ${maxInstances}, or choose a larger database tier.`,
  );
}

/** A running install as `upgrade` reads it ({@link liveScaleOut}). */
export interface LiveScale {
  /** The server's `max_connections` flag. */
  readonly maxConnections: number;
  /** The server's memory, from its tier (database-memory.ts). */
  readonly database: DatabaseMemory;
  /** Each service's maximum instances now; `null` without one (Cloud Run's default). */
  readonly adminMaxInstances: number | null;
  readonly gatewayMaxInstances: number | null;
  readonly stagingGatewayMaxInstances: number | null;
}

/**
 * #1772 — the scale-out `upgrade` brings a running install to: the most its
 * database server holds, never more than each service may start now. An
 * upgrade reads no stack config, so the live counts are ceilings: they are
 * lowered and never raised (app-roll.ts), which keeps a smaller count an
 * operator set. The gateways' ceilings are #1463's
 * ({@link GATEWAY_MAX_INSTANCES_CEILING}).
 *
 * @throws Error (the formula's) when the server holds not even one admin
 *   instance next to one gateway instance.
 */
export function liveScaleOut(provider: "gcp" | "gcp-firebase", live: LiveScale): StackScaleOut {
  const ceiling = (now: number | null, most: number) =>
    Math.min(now ?? CLOUD_RUN_DEFAULT_MAX_INSTANCES, most);
  const stagingGatewayMaxInstances = ceiling(
    live.stagingGatewayMaxInstances,
    GATEWAY_MAX_INSTANCES_CEILING["staging-gateway"],
  );
  const fitted = fitPoolBudget(
    {
      ...PROVIDER_RESERVES[provider],
      maxConnections: live.maxConnections,
      database: live.database,
      stagingGatewayMaxInstances,
    },
    {
      adminMaxInstances: live.adminMaxInstances ?? CLOUD_RUN_DEFAULT_MAX_INSTANCES,
      gatewayMaxInstances: ceiling(live.gatewayMaxInstances, GATEWAY_MAX_INSTANCES_CEILING.gateway),
    },
  );
  return {
    ...withEnv(fitted.budget),
    adminMaxInstances: fitted.adminMaxInstances,
    gatewayMaxInstances: fitted.gatewayMaxInstances,
    stagingGatewayMaxInstances,
  };
}
