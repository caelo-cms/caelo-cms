// SPDX-License-Identifier: MPL-2.0

/** Issue #1254 — the connection budget formula (pool-budget.ts). */

import { describe, expect, it } from "bun:test";
import {
  ADMIN_POOL_FLOOR,
  ADMIN_PUBLIC_POOL_MAX,
  ADMIN_PUBLIC_STAGING_POOL_MAX,
  computePoolBudget,
  DB_POOL_MAX_ENV,
  DB_PUBLIC_POOL_MAX_ENV,
  GATEWAY_POOL_MAX,
  GATEWAY_ROLE_CONNECTION_LIMIT,
  GENERATOR_POOL_MAX,
  LISTEN_CONNECTIONS_PER_ADMIN_INSTANCE,
  LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE,
  MIN_POOL_MAX,
  type PoolBudgetInput,
  poolBudgetEnv,
  STAGING_GATEWAY_ROLE_CONNECTION_LIMIT,
} from "./pool-budget.js";

/**
 * The connection half on its own: a server whose memory the adapter does
 * not state (`database: null`), four admin instances on 100 slots.
 */
const GCP_DEFAULT: PoolBudgetInput = {
  maxConnections: 100,
  database: null,
  adminMaxInstances: 4,
  gatewayMaxInstances: 10,
  stagingGatewayMaxInstances: 1,
  concurrentBuilds: 2,
  maintenanceReserve: 5,
  migrationsReserve: 2,
  jobsReserve: 4,
};

describe("computePoolBudget", () => {
  it("splits what the reserves leave across the admin instances", () => {
    const b = computePoolBudget(GCP_DEFAULT);
    // 100 - (5 + 2 + 4 + 8 + 20 + 4 + 10 + 16 + 3 + 8) = 20 → floor(20 / 4) = 5, 0 left.
    expect(b.adminPoolMax).toBe(5);
    expect(b.unassigned).toBe(0);
    expect(b.adminPublicStagingPoolMax).toBe(ADMIN_PUBLIC_STAGING_POOL_MAX);
    expect(b.adminPublicPoolMax).toBe(ADMIN_PUBLIC_POOL_MAX);
    expect(b.gatewayPoolMax).toBe(GATEWAY_POOL_MAX);
    expect(b.generatorPoolMax).toBe(GENERATOR_POOL_MAX);
    // No stated memory: connections alone size the pool.
    expect(b.memory).toBeNull();
    expect(b.limitedBy).toBe("connections");
  });

  it("never hands out more than max_connections at full scale-out", () => {
    for (const maxConnections of [60, 100, 250, 429]) {
      for (const adminMaxInstances of [1, 3, 5]) {
        const input = { ...GCP_DEFAULT, maxConnections, adminMaxInstances };
        let b: ReturnType<typeof computePoolBudget>;
        try {
          b = computePoolBudget(input);
        } catch {
          continue;
        }
        const reserved = b.reserves.reduce((s, r) => s + r.connections, 0);
        expect(reserved + b.adminPoolMax * adminMaxInstances + b.unassigned).toBe(maxConnections);
      }
    }
  });

  it("names a LISTEN reserve of one connection per admin instance (#1267)", () => {
    const listen = computePoolBudget(GCP_DEFAULT).reserves.find((r) => r.name === "listen");
    expect(LISTEN_CONNECTIONS_PER_ADMIN_INSTANCE).toBe(1);
    expect(listen?.connections).toBe(GCP_DEFAULT.adminMaxInstances);
  });

  it("budgets the gateway and the generator from their instance counts", () => {
    const r = new Map(computePoolBudget(GCP_DEFAULT).reserves.map((x) => [x.name, x.connections]));
    expect(r.get("gateway")).toBe(10 * GATEWAY_POOL_MAX);
    expect(r.get("generator")).toBe(2 * 2 * GENERATOR_POOL_MAX);
    expect(r.get("admin-public")).toBe(4 * ADMIN_PUBLIC_POOL_MAX);
  });

  it("budgets the staging gateway and the admin's staging pool (#1329)", () => {
    const r = new Map(computePoolBudget(GCP_DEFAULT).reserves.map((x) => [x.name, x.connections]));
    expect(r.get("staging-gateway")).toBe(
      1 * (GATEWAY_POOL_MAX + LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE),
    );
    expect(ADMIN_PUBLIC_STAGING_POOL_MAX).toBe(MIN_POOL_MAX);
    expect(r.get("admin-public-staging")).toBe(4 * ADMIN_PUBLIC_STAGING_POOL_MAX);
    // On today's default the five admin instances before #1329 no longer
    // fit: the stacks lower their default to four (connection-budget.md).
    expect(() => computePoolBudget({ ...GCP_DEFAULT, adminMaxInstances: 5 })).toThrow(
      /minimum of 4 cms_admin connections/,
    );
  });

  it("refuses a staging scale-out beyond public_staging_role's CONNECTION LIMIT (#1329)", () => {
    expect(STAGING_GATEWAY_ROLE_CONNECTION_LIMIT).toBe(GATEWAY_ROLE_CONNECTION_LIMIT);
    expect(() =>
      computePoolBudget({ ...GCP_DEFAULT, maxConnections: 1000, stagingGatewayMaxInstances: 11 }),
    ).toThrow(
      "11 staging gateway instances need 33 connections, but the database lets the staging gateway's login (public_staging_role) hold at most 30",
    );
  });

  it("refuses a budget below the admin floor, naming the connections needed", () => {
    // Ten gateway instances on 60 slots: 30 for the gateway leave too little.
    expect(() => computePoolBudget({ ...GCP_DEFAULT, maxConnections: 60 })).toThrow(
      /Raise maxConnections to at least 96/,
    );
    expect(() => computePoolBudget({ ...GCP_DEFAULT, maxConnections: 50 })).toThrow(
      new RegExp(`minimum of ${ADMIN_POOL_FLOOR}`),
    );
  });

  it("refuses a gateway scale-out beyond public_role's CONNECTION LIMIT (#1338)", () => {
    expect(GATEWAY_ROLE_CONNECTION_LIMIT).toBe(
      10 * (GATEWAY_POOL_MAX + LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE),
    );
    expect(() =>
      computePoolBudget({ ...GCP_DEFAULT, maxConnections: 1000, gatewayMaxInstances: 11 }),
    ).toThrow(
      "11 gateway instances need 33 connections, but the database lets the gateway's login (public_role) hold at most 30",
    );
    expect(() => computePoolBudget({ ...GCP_DEFAULT, gatewayMaxInstances: 10 })).not.toThrow();
  });

  it("accepts exactly the floor", () => {
    // reserves 80 + 4 × 4 = 96.
    expect(computePoolBudget({ ...GCP_DEFAULT, maxConnections: 96 }).adminPoolMax).toBe(4);
    expect(() => computePoolBudget({ ...GCP_DEFAULT, maxConnections: 95 })).toThrow();
  });

  it("rejects malformed input instead of guessing", () => {
    expect(() => computePoolBudget({ ...GCP_DEFAULT, adminMaxInstances: 0 })).toThrow(
      /adminMaxInstances/,
    );
    expect(() => computePoolBudget({ ...GCP_DEFAULT, maxConnections: Number.NaN })).toThrow(
      /maxConnections/,
    );
    expect(() => computePoolBudget({ ...GCP_DEFAULT, jobsReserve: -1 })).toThrow(/jobsReserve/);
  });
});

describe("poolBudgetEnv", () => {
  const b = computePoolBudget(GCP_DEFAULT);

  it("sizes both admin pools", () => {
    expect(poolBudgetEnv(b, "admin")).toEqual([
      { name: DB_POOL_MAX_ENV, value: "5" },
      { name: DB_PUBLIC_POOL_MAX_ENV, value: String(ADMIN_PUBLIC_POOL_MAX) },
    ]);
  });

  it("sizes the gateway's only (cms_public) pool", () => {
    expect(poolBudgetEnv(b, "gateway")).toEqual([
      { name: DB_PUBLIC_POOL_MAX_ENV, value: String(GATEWAY_POOL_MAX) },
    ]);
  });
});
