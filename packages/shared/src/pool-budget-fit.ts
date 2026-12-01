// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 — the largest scale-out a database server holds.
 *
 * The connection budget (pool-budget.ts) answers "does this scale-out fit?".
 * Two callers need the other question, "what is the most that fits?":
 *
 * - a stack whose operator set no instance counts deploys the most the
 *   chosen database tier holds (a db-f1-micro holds one admin instance, a
 *   larger tier the default four);
 * - `upgrade` lowers a running install's instance counts to the most its
 *   server holds, because an install that was set up before the budget, or
 *   before the budget counted memory, still runs the old counts.
 *
 * Both take the answer from {@link fitPoolBudget}, so an install does not
 * depend on which of the two last touched it (CLAUDE.md §11.C).
 *
 * The same fit, at the adapter's default ceilings, is the tier's own
 * scale-out ({@link tierScaleOut}). Its pool size bounds the pool of every
 * other scale-out on that server, so running fewer instances than the
 * server holds never turns the rest into one instance's pool.
 *
 * Pure module — no I/O.
 */

import {
  ADMIN_POOL_FLOOR,
  computePoolBudget,
  GATEWAY_ROLE_INSTANCE_LIMIT,
  largestFittingCount,
  type PoolBudget,
  type PoolBudgetInput,
  poolBudgetFits,
} from "./pool-budget.js";

/** What a fit is computed from: the server and the fixed reserves, without the instance counts. */
export type PoolBudgetBase = Omit<
  PoolBudgetInput,
  "adminMaxInstances" | "gatewayMaxInstances" | "adminPoolCeiling"
>;

/**
 * The ceilings of the tier's own scale-out: the adapter's defaults, which
 * a stack with no instance count set deploys.
 */
export interface TierCeilings {
  readonly adminMaxInstances: number;
  readonly gatewayMaxInstances: number;
  /**
   * Admin instances come in multiples of this (Azure runs three admin-side
   * apps that scale together). Default 1.
   */
  readonly adminStep?: number;
}

/** The most instances a fit may give each service, and which counts it must keep. */
export interface PoolBudgetCeilings {
  /** Most admin instances: the default, the operator's knob or the live service's value. */
  readonly adminMaxInstances: number;
  /** Most gateway instances, likewise. */
  readonly gatewayMaxInstances: number;
  /**
   * Counts the fit must not lower, because the operator set them: a set
   * count the server cannot hold is refused, never changed silently.
   */
  readonly fixed?: { readonly admin?: boolean; readonly gateway?: boolean };
  /** Admin instances come in multiples of this, unless the count is fixed. Default 1. */
  readonly adminStep?: number;
  /**
   * The tier's own scale-out ({@link tierScaleOut}). Its pool size is the
   * most any other scale-out on the same server gives an admin instance:
   * fewer instances get the same pool, not what the others would have held.
   */
  readonly tier: TierCeilings;
}

/** The scale-out a server holds with nothing set, and the pool it gives each admin instance. */
export interface TierScaleOut {
  readonly adminMaxInstances: number;
  readonly gatewayMaxInstances: number;
  readonly adminPoolMax: number;
  /** Which half of the budget sized that pool. */
  readonly limitedBy: "connections" | "memory";
}

/** A scale-out the server holds, and its budget ({@link fitPoolBudget}). */
export interface FittedPoolBudget {
  readonly adminMaxInstances: number;
  readonly gatewayMaxInstances: number;
  readonly budget: PoolBudget;
  /**
   * The tier's own scale-out, whose pool bounds this one's; `null` when the
   * server does not hold the defaults' smallest scale-out (the pool is then
   * the minimum, {@link ADMIN_POOL_FLOOR}).
   */
  readonly tier: TierScaleOut | null;
}

function integerAtLeast(value: number, name: string, min: number): void {
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`pool budget: ${name} must be an integer >= ${min} (got ${value})`);
  }
}

/** The error {@link computePoolBudget} throws for `input`, which does not fit. */
function refusalOf(input: PoolBudgetInput): Error {
  try {
    computePoolBudget(input);
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
  return new Error("pool budget: no scale-out within the ceilings fits the server");
}

/** The counts a fit settles on ({@link fitCounts}). */
interface FittedCounts {
  readonly admin: number;
  readonly gateway: number;
}

/**
 * The largest counts within the ceilings that the server holds. Two steps,
 * in this order:
 *
 * 1. gateway instances: the most that still leave the smallest admin
 *    scale-out its minimum pool. Visitors keep their scale-out before the
 *    admin gets a second instance;
 * 2. admin instances: the most that fit next to those gateways.
 *
 * Each step is a binary search (`largestFittingCount`), so a ceiling of
 * any size is answered at once.
 *
 * @throws PoolBudgetRefusal when nothing fits: for the scale-out asked for
 *   when a count is fixed, else for the smallest one, whose numbers are the
 *   least the server must offer.
 */
function fitCounts(base: PoolBudgetBase, ceilings: Omit<PoolBudgetCeilings, "tier">): FittedCounts {
  const adminStep = ceilings.adminStep ?? 1;
  integerAtLeast(adminStep, "adminStep", 1);
  integerAtLeast(ceilings.adminMaxInstances, "adminMaxInstances", adminStep);
  integerAtLeast(ceilings.gatewayMaxInstances, "gatewayMaxInstances", 0);
  const at = (admin: number, gateway: number): PoolBudgetInput => ({
    ...base,
    adminMaxInstances: admin,
    gatewayMaxInstances: gateway,
  });

  const smallestAdmin = ceilings.fixed?.admin ? ceilings.adminMaxInstances : adminStep;
  // What the gateways may run at most: a ceiling of 0 is an install without
  // a gateway (nothing to lower), and no fit starts above the login's limit.
  const mostGateway = ceilings.fixed?.gateway
    ? ceilings.gatewayMaxInstances
    : Math.min(ceilings.gatewayMaxInstances, GATEWAY_ROLE_INSTANCE_LIMIT);
  const fitGateway = (): number | null => {
    if (ceilings.fixed?.gateway) return mostGateway;
    if (mostGateway === 0) return poolBudgetFits(at(smallestAdmin, 0)) ? 0 : null;
    return largestFittingCount(mostGateway, (n) => poolBudgetFits(at(smallestAdmin, n)));
  };
  const gateway = fitGateway();
  // Nothing fits. With a count the operator set, refuse what was asked for:
  // the message then counts what they know and names the tier that holds
  // it next to the default's gateways. With nothing set, refuse the smallest
  // scale-out (one gateway instance), so the numbers are the least the
  // server must offer, not what ten gateway instances would need.
  if (gateway === null) {
    const asked = ceilings.fixed?.admin || ceilings.fixed?.gateway;
    throw refusalOf(at(smallestAdmin, asked ? mostGateway : Math.min(mostGateway, 1)));
  }

  const admin = ceilings.fixed?.admin
    ? ceilings.adminMaxInstances
    : largestFittingCount(
        ceilings.adminMaxInstances,
        (n) => poolBudgetFits(at(n, gateway)),
        adminStep,
      );
  if (admin === null) throw refusalOf(at(smallestAdmin, gateway));
  // A fixed admin count next to a fixed gateway count was never checked.
  if (!poolBudgetFits(at(admin, gateway))) throw refusalOf(at(admin, gateway));
  return { admin, gateway };
}

/**
 * The scale-out the server holds with nothing set: the most instances
 * within the adapter's default ceilings, and the pool the budget's two
 * splits give each admin instance there. `null` when the server does not
 * hold even the smallest such scale-out.
 *
 * @example
 *   // A 3.75 GB server with 100 connections: four admin instances, pools of 5.
 *   tierScaleOut({ maxConnections: 100, database: { memoryMb: 3840 },
 *     stagingGatewayMaxInstances: 1, concurrentBuilds: 2, maintenanceReserve: 5,
 *     migrationsReserve: 2, jobsReserve: 4 },
 *     { adminMaxInstances: 4, gatewayMaxInstances: 10 })?.adminPoolMax // → 5
 */
export function tierScaleOut(base: PoolBudgetBase, tier: TierCeilings): TierScaleOut | null {
  let counts: FittedCounts;
  try {
    counts = fitCounts(base, tier);
  } catch {
    return null;
  }
  const budget = computePoolBudget({
    ...base,
    adminMaxInstances: counts.admin,
    gatewayMaxInstances: counts.gateway,
  });
  return {
    adminMaxInstances: counts.admin,
    gatewayMaxInstances: counts.gateway,
    adminPoolMax: budget.adminPoolMax,
    // No ceiling was passed, so one of the two halves sized it.
    limitedBy: budget.limitedBy === "memory" ? "memory" : "connections",
  };
}

/**
 * The largest scale-out within `ceilings` that the server's connections
 * and memory hold ({@link fitCounts} has the order), with the budget of
 * that scale-out.
 *
 * An admin instance's pool is never more than the tier's own scale-out
 * gives one ({@link tierScaleOut}): a pool is at its cap whenever its
 * instance works, so an install that runs one instance where the server
 * holds four gets the pool of four, not the connections of all four.
 *
 * @throws PoolBudgetRefusal when nothing fits: it names the connections or
 *   the memory the smallest scale-out needs.
 *
 * @example
 *   // db-f1-micro: 614 MB hold one admin instance next to the gateways.
 *   fitPoolBudget({ maxConnections: 100, database: { memoryMb: 614, sharedBuffersMb: 128 },
 *     stagingGatewayMaxInstances: 1, concurrentBuilds: 2, maintenanceReserve: 5,
 *     migrationsReserve: 2, jobsReserve: 4 },
 *     { adminMaxInstances: 4, gatewayMaxInstances: 10,
 *       tier: { adminMaxInstances: 4, gatewayMaxInstances: 10 } }).adminMaxInstances // → 1
 */
export function fitPoolBudget(
  base: PoolBudgetBase,
  ceilings: PoolBudgetCeilings,
): FittedPoolBudget {
  const counts = fitCounts(base, ceilings);
  const tier = tierScaleOut(base, ceilings.tier);
  return {
    adminMaxInstances: counts.admin,
    gatewayMaxInstances: counts.gateway,
    budget: computePoolBudget({
      ...base,
      adminMaxInstances: counts.admin,
      gatewayMaxInstances: counts.gateway,
      adminPoolCeiling: tier?.adminPoolMax ?? ADMIN_POOL_FLOOR,
    }),
    tier,
  };
}
