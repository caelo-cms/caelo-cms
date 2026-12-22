// SPDX-License-Identifier: MPL-2.0

/**
 * #1772 — what an update says when the install's database server cannot
 * hold its connection pools.
 *
 * The formula's own refusal (`@caelo-cms/shared` pool-budget.ts) is worded
 * for a stack: it names `maxConnections`, `adminMaxInstances` and the other
 * knobs, which someone at `pulumi preview` can change. The Owner who reads
 * a refused update in Settings → Updates has no knobs. What they can change
 * is the Cloud SQL instance, in the Google Cloud console, so this names the
 * setting that is the cause (the `max_connections` flag, the
 * `shared_buffers` flag or the machine type) and where to change it.
 *
 * The numbers are those of the smallest install, one admin instance next to
 * one visitor gateway instance: the fit lowers every count by itself before
 * it refuses, so what it could not fit is the least the server must offer.
 */

import {
  ADMIN_POOL_FLOOR,
  BACKEND_MEMORY_MB,
  type PoolBudgetInput,
  PoolBudgetRefusal,
  poolBudgetFits,
  serverMemoryFor,
} from "@caelo-cms/shared";
import { DEFAULT_MAX_CONNECTIONS } from "../pool-budget-stack.js";
import { flagsStep, type LiveDatabase, TIER_CHANGE_CAVEAT } from "./live-database.js";

const AGAIN = "Then start the update again.";

/** The connections half: the `max_connections` flag is too low. */
function connectionsRefusal(database: LiveDatabase, refusal: PoolBudgetRefusal): string {
  const { instance } = database;
  const breakdown = refusal.reserves
    .filter((r) => r.connections > 0)
    .map((r) => `${r.name} ${r.connections}`)
    .join(", ");
  // Caelo's installer sets 100; name it unless this install needs more.
  const target = Math.max(refusal.neededConnections, DEFAULT_MAX_CONNECTIONS.gcp);
  const whyTarget =
    target === DEFAULT_MAX_CONNECTIONS.gcp ? ", the value Caelo's installer sets" : "";
  return (
    `the Cloud SQL instance ${instance} (${database.tier}) allows ${database.maxConnections} connections (its max_connections flag), and the smallest Caelo install, one admin instance next to one visitor gateway instance, needs ${refusal.neededConnections}: ` +
    `${ADMIN_POOL_FLOOR} for the admin's pool and ${refusal.neededConnections - ADMIN_POOL_FLOOR} set aside (${breakdown}). ` +
    `Set the flag max_connections to ${target}${whyTarget}: ${flagsStep(instance)}. ${AGAIN}`
  );
}

/** The memory half: a `shared_buffers` flag that is too large, or a tier that is too small. */
function memoryRefusal(database: LiveDatabase, refusal: PoolBudgetRefusal): string {
  const { instance } = database;
  const memory = refusal.memory;
  if (memory === null) return refusal.message.replace(/^pool budget: /, "");
  const left =
    `After shared_buffers (${memory.sharedBuffersMb} MB) and the headroom for the server itself (${memory.headroomMb} MB), ${memory.backendsMb} MB are left for connections, ` +
    `and those of the smallest Caelo install, one admin instance next to one visitor gateway instance, hold ${refusal.neededBackendsMb} MB (${BACKEND_MEMORY_MB.adminPool} MB for each of the admin's ${ADMIN_POOL_FLOOR} pooled connections).`;
  // The same scale-out with Cloud SQL's own shared_buffers: when that fits,
  // the flag is the cause, and removing it is the step.
  const withoutFlag = database.memoryWithoutFlag;
  if (withoutFlag !== null) {
    const input: PoolBudgetInput = { ...refusal.input, database: withoutFlag };
    if (poolBudgetFits(input)) {
      return (
        `the Cloud SQL instance ${instance} (${database.tier}, ${memory.serverMb} MB) sets its shared_buffers flag to ${memory.sharedBuffersMb} MB. ${left} ` +
        `With the value Cloud SQL picks for this machine type by itself the install fits: remove the shared_buffers flag. ${flagsStep(instance)}. ${AGAIN}`
      );
    }
  }
  return (
    `the Cloud SQL instance ${instance} (${database.tier}) has ${memory.serverMb} MB of memory. ${left} ` +
    `Move the instance to a machine type with at least ${serverMemoryFor(refusal.neededBackendsMb)} MB of memory: Google Cloud console → SQL → ${instance} → Edit → Machine configuration. Saving restarts the database, so the admin and the site's forms do not answer until it is back. ${TIER_CHANGE_CAVEAT} ${AGAIN}`
  );
}

/**
 * The refusal of an update whose database server cannot hold the install's
 * connection pools, with the step an Owner can take.
 *
 * @param thrown what the fit threw for the server as it runs
 */
export function budgetRefusal(database: LiveDatabase, thrown: unknown): string {
  if (thrown instanceof PoolBudgetRefusal) {
    return thrown.half === "connections"
      ? connectionsRefusal(database, thrown)
      : memoryRefusal(database, thrown);
  }
  const reason = (thrown instanceof Error ? thrown.message : String(thrown)).replace(
    /^pool budget: /,
    "",
  );
  return `the database server ${database.instance} (${database.tier}, max_connections ${database.maxConnections}) cannot hold this install's connection pools: ${reason}`;
}
