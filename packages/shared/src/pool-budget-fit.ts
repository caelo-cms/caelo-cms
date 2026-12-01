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
 * Pure module — no I/O.
 */

import {
  computePoolBudget,
  GATEWAY_ROLE_INSTANCE_LIMIT,
  largestFittingCount,
  type PoolBudget,
  type PoolBudgetInput,
  poolBudgetFits,
} from "./pool-budget.js";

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
  /**
   * Admin instances come in multiples of this (Azure runs three admin-side
   * apps that scale together). Default 1.
   */
  readonly adminStep?: number;
}

/** A scale-out the server holds, and its budget ({@link fitPoolBudget}). */
export interface FittedPoolBudget {
  readonly adminMaxInstances: number;
  readonly gatewayMaxInstances: number;
  readonly budget: PoolBudget;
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

/**
 * The largest scale-out within `ceilings` that the server's connections
 * and memory hold. Two steps, in this order:
 *
 * 1. gateway instances: the most that still leave the smallest admin
 *    scale-out its minimum pool. Visitors keep their scale-out before the
 *    admin gets a second instance;
 * 2. admin instances: the most that fit next to those gateways.
 *
 * Each step is a binary search (`largestFittingCount`), so a ceiling of
 * any size is answered at once.
 *
 * @throws Error ({@link computePoolBudget}'s, for the smallest admin
 *   scale-out next to the gateways asked for) when nothing fits: it names
 *   the connections or the memory needed.
 *
 * @example
 *   // db-f1-micro: 614 MB hold one admin instance next to the gateways.
 *   fitPoolBudget({ maxConnections: 100, database: { memoryMb: 614, sharedBuffersMb: 128 },
 *     stagingGatewayMaxInstances: 1, concurrentBuilds: 2, maintenanceReserve: 5,
 *     migrationsReserve: 2, jobsReserve: 4 },
 *     { adminMaxInstances: 4, gatewayMaxInstances: 10 }).adminMaxInstances // → 1
 */
export function fitPoolBudget(
  base: Omit<PoolBudgetInput, "adminMaxInstances" | "gatewayMaxInstances">,
  ceilings: PoolBudgetCeilings,
): FittedPoolBudget {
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
  // Nothing fits: refuse the scale-out that was asked for, so the message
  // counts what the caller knows and names the step that makes it fit.
  if (gateway === null) throw refusalOf(at(smallestAdmin, mostGateway));

  const admin = ceilings.fixed?.admin
    ? ceilings.adminMaxInstances
    : largestFittingCount(
        ceilings.adminMaxInstances,
        (n) => poolBudgetFits(at(n, gateway)),
        adminStep,
      );
  if (admin === null) throw refusalOf(at(smallestAdmin, gateway));
  return {
    adminMaxInstances: admin,
    gatewayMaxInstances: gateway,
    budget: computePoolBudget(at(admin, gateway)),
  };
}
