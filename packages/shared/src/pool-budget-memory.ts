// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 — the memory half of the connection budget (pool-budget.ts).
 *
 * Every connection is a server process that keeps what it looked up and
 * compiled for as long as it lives, so a count that fits `max_connections`
 * can still be more than the server's memory holds. A db-f1-micro (614 MB)
 * runs with 100 slots; it swapped until every statement timed out on
 * 2026-11-26, once a second admin instance had opened its pools, and again
 * on 2026-12-01 with 32 cms_admin connections open.
 *
 * This file states what one connection of each kind holds
 * ({@link BACKEND_MEMORY_MB}) and what a server's memory leaves for
 * connections ({@link memoryForBackends}). The formula in pool-budget.ts
 * counts every reserve and every pool against it.
 *
 * Pure module — no I/O.
 */

/**
 * MB of server memory one connection holds, by what the connection is for.
 * A Postgres backend keeps its catalog and relation caches, every compiled
 * trigger body and every prepared statement until it closes, so the cost
 * follows the schema it works on and how long it lives, not the query it is
 * running.
 *
 * Measured on PostgreSQL 16 and 17 ({@link MEASURED_POSTGRES_MAJORS}) with
 * the migrated schema and every shipped plugin's tables, as the sum of the
 * backend's memory contexts and rounded up for what a process holds outside
 * them (the method and every number: docs/dev/connection-budget.md, "The
 * memory half"). The comments below give the PostgreSQL 17 numbers; 16
 * measures within half a MB of each. admin-core's
 * `backend-memory.integration.test.ts` measures the schema's share again
 * on every run and fails when it outgrows these.
 */
export const BACKEND_MEMORY_MB = {
  /**
   * A pooled cms_admin connection of the admin: one that has read every
   * table and fired every trigger of the largest schema a release has, the
   * core schema with every shipped plugin's tables (30.3 MB; the core
   * schema alone 25.7 MB). Not its ceiling: the driver's cache of prepared
   * statements (Bun.SQL keeps up to 1,024 per connection) adds up to
   * 28.6 MB for a connection that has run everything, about 59 MB in all.
   * A connection holds part of each. Production puts the average of a
   * pooled connection at 30–33 MB (searchVIU, 2026-12-01: swap against
   * backend count). A load run measured more: 37.5–39.7 MB in each of the
   * four pooled connections after ten minutes of 15 MCP agents, an editor
   * and Stages in a row (docs/dev/connection-budget.md, "What the default
   * install's pools carry").
   *
   * The estimate stays at 32 (maintainer decision, 2026-12-01). The
   * headroom (`SERVER_MEMORY_HEADROOM_SHARE`) is what carries the
   * difference: on the default db-f1-micro's pool of 4 that is 31 MB at
   * the load run's 39.7 MB and 108 MB at the ceiling, of 154 MB. In that
   * run the database never reached its memory limit and never swapped.
   */
  adminPool: 32,
  /**
   * A short-lived cms_admin connection that walks the schema once and
   * closes: a migration run, a static-generator build. Reading every table
   * once: 12.0 MB with every shipped plugin's tables.
   */
  schemaWork: 13,
  /**
   * A connection that works on a few tables: every connection on
   * cms_public or cms_public_staging (the admin's and the gateways'), and a
   * job's serial query stream. Reading every table of cms_public with
   * every shipped plugin's tables: 3.2 MB as the admin, 3.1 MB as the
   * gateway's login.
   */
  small: 4,
  /**
   * A connection that runs no queries of its own: LISTEN, the provider's
   * agents. 1.3 MB.
   */
  idle: 2,
} as const;

/**
 * The PostgreSQL majors {@link BACKEND_MEMORY_MB} was measured on: 16,
 * which every adapter deploys and the release gate runs, and 17, which PR
 * CI and the dev stack run (2026-12-01: 16.16 and 17.12 agree within
 * 0.5 MB on every number).
 *
 * What a backend keeps per table and per trigger is the server's own
 * bookkeeping, so another major has to be measured before the constants
 * may be trusted on it. The memory test refuses to pass on a major that is
 * not listed, and `scripts/backend-memory-majors.test.ts` fails the pull
 * request that moves a workflow or an adapter to one, long before a
 * release is cut on it.
 */
export const MEASURED_POSTGRES_MAJORS: readonly number[] = [16, 17];

/**
 * The share of the server's memory the budget gives to no connection: the
 * operating system and the provider's agents, Postgres's own processes and
 * its shared memory beyond shared_buffers, the working memory of running
 * queries (`work_mem` per sort or hash) and autovacuum.
 */
export const SERVER_MEMORY_HEADROOM_SHARE = 0.25;

/**
 * shared_buffers the budget sets aside when the adapter does not state the
 * server's setting: a third of its memory, the largest default among the
 * managed providers (RDS and Azure Flexible Server take a quarter), so an
 * unstated setting never over-commits the rest.
 */
export function sharedBuffersAllowanceMb(memoryMb: number): number {
  return Math.ceil(memoryMb / 3);
}

/** The database server's memory, as its adapter states it. */
export interface DatabaseMemory {
  /** The server's memory in MB (its tier's). */
  readonly memoryMb: number;
  /**
   * `shared_buffers` in MB where the server's setting is known (a flag the
   * install sets, a tier measured in production); otherwise the budget sets
   * aside {@link sharedBuffersAllowanceMb}.
   */
  readonly sharedBuffersMb?: number;
}

/** What a server's memory is set aside for before any connection is counted. */
export interface BackendMemory {
  /** The server's memory. */
  readonly serverMb: number;
  /** Set aside for shared_buffers (stated, or {@link sharedBuffersAllowanceMb}). */
  readonly sharedBuffersMb: number;
  /** Set aside for the server itself ({@link SERVER_MEMORY_HEADROOM_SHARE}). */
  readonly headroomMb: number;
  /** What is left for connections: `serverMb − sharedBuffersMb − headroomMb`. */
  readonly backendsMb: number;
}

/**
 * What `database`'s memory leaves for connections.
 *
 * @example
 *   memoryForBackends({ memoryMb: 614, sharedBuffersMb: 128 }).backendsMb // → 332
 */
export function memoryForBackends(database: DatabaseMemory): BackendMemory {
  const serverMb = database.memoryMb;
  const sharedBuffersMb = database.sharedBuffersMb ?? sharedBuffersAllowanceMb(serverMb);
  const headroomMb = Math.ceil(serverMb * SERVER_MEMORY_HEADROOM_SHARE);
  return {
    serverMb,
    sharedBuffersMb,
    headroomMb,
    backendsMb: serverMb - sharedBuffersMb - headroomMb,
  };
}

/**
 * The smallest server memory (MB) that leaves `neededMb` for connections,
 * at the allowance for shared_buffers: a larger tier brings its own
 * setting, so the one stated for today's tier says nothing about it.
 */
export function serverMemoryFor(neededMb: number): number {
  let memoryMb = Math.ceil(neededMb / (1 - 1 / 3 - SERVER_MEMORY_HEADROOM_SHARE));
  while (memoryForBackends({ memoryMb }).backendsMb < neededMb) memoryMb += 1;
  return memoryMb;
}
