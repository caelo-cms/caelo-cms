// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1772 — the memory half of the connection budget
 * (pool-budget-memory.ts, pool-budget.ts) and the fit (pool-budget-fit.ts).
 *
 * The numbers pinned here are what the smallest Google Cloud install runs
 * on: a db-f1-micro (614 MB, shared_buffers 128 MB, max_connections 100).
 * Production filled it with 44 backends, 32 of them on cms_admin, and
 * swapped until sign-in timed out (2026-12-01); the connection half of the
 * budget would still hand its four admin instances five connections each.
 */

import { describe, expect, it } from "bun:test";
import {
  ADMIN_POOL_FLOOR,
  ADMIN_PUBLIC_POOL_MAX,
  ADMIN_PUBLIC_STAGING_POOL_MAX,
  computePoolBudget,
  GATEWAY_POOL_MAX,
  largestFittingCount,
  type PoolBudgetInput,
  PoolBudgetRefusal,
  poolBudgetEnv,
  poolBudgetFits,
} from "./pool-budget.js";
import { fitPoolBudget, tierScaleOut } from "./pool-budget-fit.js";
import {
  BACKEND_MEMORY_MB,
  memoryForBackends,
  SERVER_MEMORY_HEADROOM_SHARE,
  serverMemoryFor,
  sharedBuffersAllowanceMb,
} from "./pool-budget-memory.js";

const F1_MICRO = { memoryMb: 614, sharedBuffersMb: 128 } as const;

/** The GCP reserves (provisioning pool-budget-stack.ts PROVIDER_RESERVES). */
const GCP = {
  maxConnections: 100,
  stagingGatewayMaxInstances: 1,
  concurrentBuilds: 2,
  maintenanceReserve: 5,
  migrationsReserve: 2,
  jobsReserve: 4,
} as const;

/** The default GCP install on its default tier holds six gateway instances. */
const onF1Micro = (adminMaxInstances: number, gatewayMaxInstances = 6): PoolBudgetInput => ({
  ...GCP,
  database: F1_MICRO,
  adminMaxInstances,
  gatewayMaxInstances,
});

describe("memoryForBackends", () => {
  it("leaves a db-f1-micro 332 MB for connections", () => {
    expect(SERVER_MEMORY_HEADROOM_SHARE).toBe(0.25);
    expect(memoryForBackends(F1_MICRO)).toEqual({
      serverMb: 614,
      sharedBuffersMb: 128,
      headroomMb: 154,
      backendsMb: 332,
    });
  });

  it("sets a third of the memory aside for shared_buffers the adapter does not state", () => {
    expect(sharedBuffersAllowanceMb(3840)).toBe(1280);
    expect(memoryForBackends({ memoryMb: 3840 })).toEqual({
      serverMb: 3840,
      sharedBuffersMb: 1280,
      headroomMb: 960,
      backendsMb: 1600,
    });
  });

  it("serverMemoryFor is the smallest memory that leaves the MB asked for", () => {
    for (const neededMb of [1, 260, 350, 812, 5000]) {
      const memoryMb = serverMemoryFor(neededMb);
      expect(memoryForBackends({ memoryMb }).backendsMb).toBeGreaterThanOrEqual(neededMb);
      expect(memoryForBackends({ memoryMb: memoryMb - 1 }).backendsMb).toBeLessThan(neededMb);
    }
  });
});

describe("computePoolBudget — the memory half", () => {
  it("counts every reserve at what its connections hold", () => {
    const b = computePoolBudget(onF1Micro(1));
    const mb = new Map(b.reserves.map((r) => [r.name, r.memoryMb]));
    const m = BACKEND_MEMORY_MB;
    expect(mb.get("maintenance")).toBe(5 * m.idle);
    expect(mb.get("migrations")).toBe(2 * m.schemaWork);
    expect(mb.get("jobs")).toBe(4 * m.small);
    // What two overlapping builds open: one connection per database each.
    expect(mb.get("generator")).toBe(2 * (m.schemaWork + m.small));
    expect(mb.get("gateway")).toBe(6 * GATEWAY_POOL_MAX * m.small);
    expect(mb.get("gateway-listen")).toBe(6 * m.idle);
    expect(mb.get("staging-gateway")).toBe(GATEWAY_POOL_MAX * m.small + m.idle);
    expect(mb.get("listen")).toBe(m.idle);
    expect(mb.get("admin-public")).toBe(ADMIN_PUBLIC_POOL_MAX * m.small);
    expect(mb.get("admin-public-staging")).toBe(ADMIN_PUBLIC_STAGING_POOL_MAX * m.small);
  });

  it("db-f1-micro: one admin instance gets a cms_admin pool of 4, sized by memory", () => {
    const b = computePoolBudget(onF1Micro(1));
    expect(b.limitedBy).toBe("memory");
    expect(b.adminPoolMax).toBe(4);
    // The connections alone would hand that instance 53.
    expect(computePoolBudget({ ...onF1Micro(1), database: null }).adminPoolMax).toBe(53);
    expect(b.memory).toEqual({
      serverMb: 614,
      sharedBuffersMb: 128,
      headroomMb: 154,
      backendsMb: 332,
      reservedMb: 182,
      adminPoolsMb: 4 * BACKEND_MEMORY_MB.adminPool,
      unassignedMb: 332 - 182 - 4 * BACKEND_MEMORY_MB.adminPool,
    });
    expect(poolBudgetEnv(b, "admin")).toEqual([
      { name: "CAELO_DB_POOL_MAX", value: "4" },
      { name: "CAELO_DB_PUBLIC_POOL_MAX", value: "4" },
    ]);
  });

  it("never hands out more memory than the server leaves for connections", () => {
    for (const memoryMb of [614, 1024, 1740, 2048, 3840, 7680]) {
      for (const adminMaxInstances of [1, 2, 4, 8]) {
        const input: PoolBudgetInput = {
          ...GCP,
          maxConnections: 400,
          database: { memoryMb },
          adminMaxInstances,
          gatewayMaxInstances: 10,
        };
        if (!poolBudgetFits(input)) continue;
        const b = computePoolBudget(input);
        const m = b.memory;
        if (m === null) throw new Error("a stated memory gives a memory half");
        expect(m.reservedMb + m.adminPoolsMb + m.unassignedMb).toBe(m.backendsMb);
        expect(m.unassignedMb).toBeGreaterThanOrEqual(0);
        expect(b.adminPoolMax).toBeGreaterThanOrEqual(ADMIN_POOL_FLOOR);
      }
    }
  });

  it("a larger server is sized by its connections again", () => {
    const b = computePoolBudget({
      ...GCP,
      database: { memoryMb: 3840 },
      adminMaxInstances: 4,
      gatewayMaxInstances: 10,
    });
    expect(b.limitedBy).toBe("connections");
    expect(b.adminPoolMax).toBe(5);
  });

  it("refuses the four admin instances a db-f1-micro ran with, naming the one it holds", () => {
    expect(poolBudgetFits(onF1Micro(4))).toBe(false);
    expect(poolBudgetFits(onF1Micro(2))).toBe(false);
    expect(() => computePoolBudget(onF1Micro(4))).toThrow(
      "pool budget: a database server with 614 MB of memory cannot hold 4 admin instances with the minimum of 4 cms_admin connections each. " +
        "After shared_buffers (128 MB) and the headroom for the server itself (154 MB), 332 MB are left for connections; " +
        "the reserved ones hold 260 MB (maintenance 10, migrations 26, jobs 16, generator 34, gateway 48, listen 8, gateway-listen 12, admin-public 64, staging-gateway 10, admin-public-staging 32), " +
        "and 4 × 4 cms_admin connections hold 592 MB (37 MB each): 852 MB in all. " +
        "Lower adminMaxInstances to 1, or choose a database tier with at least 2046 MB of memory.",
    );
  });

  it("names fewer gateway instances when not even one admin instance fits", () => {
    // The default tier next to all ten gateway instances: 370 MB of its 332.
    // The step names the count the server holds, not a knob to lower: a
    // stack lowers a gateway count that is not set by itself, so telling
    // its operator to lower it would name a knob they never touched.
    expect(() => computePoolBudget(onF1Micro(1, 10))).toThrow(
      /: 370 MB in all\. One admin instance fits next to at most 6 gateway instances \(gatewayMaxInstances; a count that is not set comes down by itself\)\. Or choose a database tier with at least 888 MB of memory\.$/,
    );
    expect(() => computePoolBudget(onF1Micro(4, 10))).toThrow(
      /Lower adminMaxInstances to 1; the server then holds at most 6 gateway instances \(gatewayMaxInstances; a count that is not set comes down by itself\) next to it\. Or choose a database tier/,
    );
    // 548 MB leave 283 MB for connections: one admin instance next to one
    // gateway instance (280 MB), not next to two (290 MB).
    const small = { memoryMb: 548, sharedBuffersMb: 128 } as const;
    expect(() => computePoolBudget({ ...onF1Micro(1), database: small })).toThrow(
      /: 330 MB in all\. One admin instance fits next to at most 1 gateway instance \(gatewayMaxInstances; .*\)\. Or choose a database tier/,
    );
  });

  it("names only a larger tier when nothing smaller fits", () => {
    expect(() =>
      computePoolBudget({ ...onF1Micro(1, 1), database: { memoryMb: 300, sharedBuffersMb: 64 } }),
    ).toThrow(/: 280 MB in all\. Choose a database tier with at least 672 MB of memory\.$/);
  });

  it("names the connections first when both halves refuse", () => {
    expect(() => computePoolBudget({ ...onF1Micro(4), maxConnections: 50 })).toThrow(
      /max_connections 50 cannot give each of 4 admin instances/,
    );
  });

  it("rejects a malformed memory instead of guessing", () => {
    expect(() => computePoolBudget({ ...onF1Micro(1), database: { memoryMb: 0 } })).toThrow(
      /database\.memoryMb/,
    );
    expect(() =>
      computePoolBudget({ ...onF1Micro(1), database: { memoryMb: 614, sharedBuffersMb: 0.5 } }),
    ).toThrow(/database\.sharedBuffersMb/);
  });
});

describe("largestFittingCount", () => {
  it("finds the largest count a monotone check accepts, in steps", () => {
    expect(largestFittingCount(10, (n) => n <= 7)).toBe(7);
    expect(largestFittingCount(10, () => true)).toBe(10);
    expect(largestFittingCount(10, () => false)).toBeNull();
    expect(largestFittingCount(0, () => true)).toBeNull();
    // Multiples of three up to 30: 9 is the largest at most 11.
    expect(largestFittingCount(30, (n) => n <= 11, 3)).toBe(9);
    expect(largestFittingCount(2, () => true, 3)).toBeNull();
  });

  it("answers a ceiling of any size with a few dozen checks", () => {
    let checks = 0;
    const largest = largestFittingCount(1_000_000_000, (n) => {
      checks += 1;
      return n <= 123_456;
    });
    expect(largest).toBe(123_456);
    expect(checks).toBeLessThan(40);
  });
});

/** The GCP defaults: the tier's own scale-out is fitted within them. */
const TIER = { adminMaxInstances: 4, gatewayMaxInstances: 10 } as const;

/** {@link fitPoolBudget} with the GCP defaults as the tier's ceilings. */
const fit = (
  base: Parameters<typeof fitPoolBudget>[0],
  ceilings: Omit<Parameters<typeof fitPoolBudget>[1], "tier">,
) => fitPoolBudget(base, { tier: TIER, ...ceilings });

describe("fitPoolBudget", () => {
  const base = { ...GCP, database: F1_MICRO } as const;

  it("db-f1-micro under the default ceilings: one admin instance next to six gateway instances", () => {
    const fitted = fit(base, { adminMaxInstances: 4, gatewayMaxInstances: 10 });
    expect(fitted.adminMaxInstances).toBe(1);
    // The gateways give way before the first admin instance goes without
    // its minimum pool: all ten would leave it three connections.
    expect(fitted.gatewayMaxInstances).toBe(6);
    expect(fitted.budget).toEqual(computePoolBudget(onF1Micro(1, 6)));
    expect(fitted.budget.memory?.unassignedMb).toBe(2);
  });

  it("a server with room keeps the ceilings", () => {
    const fitted = fit(
      { ...GCP, database: { memoryMb: 3840 } },
      { adminMaxInstances: 4, gatewayMaxInstances: 10 },
    );
    expect([fitted.adminMaxInstances, fitted.gatewayMaxInstances]).toEqual([4, 10]);
    expect(fitted.budget.adminPoolMax).toBe(5);
  });

  it("lowers a count above what the connections allow (five admin instances before #1329)", () => {
    const fitted = fit(
      { ...GCP, database: { memoryMb: 3840 } },
      { adminMaxInstances: 5, gatewayMaxInstances: 10 },
    );
    expect(fitted.adminMaxInstances).toBe(4);
  });

  it("never raises a ceiling", () => {
    const fitted = fit(
      { ...GCP, database: { memoryMb: 7680 } },
      { adminMaxInstances: 2, gatewayMaxInstances: 3 },
    );
    expect([fitted.adminMaxInstances, fitted.gatewayMaxInstances]).toEqual([2, 3]);
  });

  it("lowers the gateways before it gives up on the first admin instance", () => {
    // 283 MB for connections: one admin instance fits next to one gateway
    // instance (280 MB), not next to two (290 MB).
    const fitted = fit(
      { ...base, database: { memoryMb: 548, sharedBuffersMb: 128 } },
      { adminMaxInstances: 4, gatewayMaxInstances: 10 },
    );
    expect(fitted.adminMaxInstances).toBe(1);
    expect(fitted.gatewayMaxInstances).toBe(1);
    expect(fitted.budget.adminPoolMax).toBe(ADMIN_POOL_FLOOR);
  });

  it("lowers a gateway ceiling above its login's CONNECTION LIMIT (the 100 before #1463)", () => {
    const fitted = fit(
      { ...GCP, database: { memoryMb: 3840 } },
      { adminMaxInstances: 4, gatewayMaxInstances: 100 },
    );
    expect(fitted.gatewayMaxInstances).toBe(10);
  });

  it("keeps a count the operator set, and refuses it when the server cannot hold it", () => {
    expect(() =>
      fit(base, {
        adminMaxInstances: 4,
        gatewayMaxInstances: 10,
        fixed: { admin: true },
      }),
    ).toThrow(
      // Counted next to the ten gateway instances of the default: the tier
      // it names holds what was asked for, not four admin instances alone.
      /cannot hold 4 admin instances .*gateway 80.* Lower adminMaxInstances to 1; the server then holds at most 6 gateway instances .* next to it\. Or choose/,
    );
    // A set gateway count is kept; the admin instances fit around it.
    const fitted = fit(
      { ...GCP, database: { memoryMb: 1740 } },
      { adminMaxInstances: 4, gatewayMaxInstances: 4, fixed: { gateway: true } },
    );
    expect(fitted.gatewayMaxInstances).toBe(4);
    expect(fitted.adminMaxInstances).toBe(3);
  });

  it("refuses with the formula's next step when not even the smallest scale-out fits", () => {
    expect(() =>
      fit(
        { ...GCP, database: { memoryMb: 300, sharedBuffersMb: 64 } },
        { adminMaxInstances: 4, gatewayMaxInstances: 10 },
      ),
    ).toThrow(
      // The smallest scale-out, one admin instance next to one gateway
      // instance: what the server must offer at least, not what the ten
      // gateway instances of the default would need.
      /cannot hold 1 admin instance .*gateway 8,.*: 280 MB in all\. Choose a database tier with at least 672 MB of memory\.$/,
    );
    expect(() =>
      fit(
        { ...GCP, maxConnections: 30, database: { memoryMb: 3840 } },
        { adminMaxInstances: 4, gatewayMaxInstances: 10 },
      ),
    ).toThrow(
      // Nothing is left to lower at the smallest scale-out, so no knob is named.
      /max_connections 30 cannot give each of 1 admin instance the minimum of 4 cms_admin connections \(.*; 36 needed\)\. Raise maxConnections to at least 36 \(a larger database tier may be required\)\.$/,
    );
  });

  it("the refusal carries its numbers, for a caller that words its own (an update)", () => {
    let thrown: unknown;
    try {
      fit(
        { ...GCP, maxConnections: 30, database: { memoryMb: 3840 } },
        { adminMaxInstances: 4, gatewayMaxInstances: 10 },
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(PoolBudgetRefusal);
    const refusal = thrown as PoolBudgetRefusal;
    expect(refusal.half).toBe("connections");
    expect(refusal.neededConnections).toBe(36);
    expect([refusal.input.adminMaxInstances, refusal.input.gatewayMaxInstances]).toEqual([1, 1]);
    let memory: unknown;
    try {
      fit(
        { ...GCP, database: { memoryMb: 300, sharedBuffersMb: 64 } },
        { adminMaxInstances: 4, gatewayMaxInstances: 10 },
      );
    } catch (e) {
      memory = e;
    }
    expect(memory).toBeInstanceOf(PoolBudgetRefusal);
    expect((memory as PoolBudgetRefusal).half).toBe("memory");
    expect((memory as PoolBudgetRefusal).neededBackendsMb).toBe(280);
    expect((memory as PoolBudgetRefusal).memory?.backendsMb).toBe(161);
  });

  describe("an instance's pool is never all the rest", () => {
    const roomy = { ...GCP, database: { memoryMb: 3840 } } as const;

    it("the tier's own scale-out: four admin instances with pools of 5", () => {
      expect(tierScaleOut(roomy, TIER)).toEqual({
        adminMaxInstances: 4,
        gatewayMaxInstances: 10,
        adminPoolMax: 5,
        limitedBy: "connections",
      });
      expect(tierScaleOut(base, TIER)).toEqual({
        adminMaxInstances: 1,
        gatewayMaxInstances: 6,
        adminPoolMax: 4,
        limitedBy: "memory",
      });
    });

    it("one instance where the server holds four gets the pool of four, not their connections", () => {
      // The splits alone would hand the one instance everything its memory
      // holds (41 by its connections).
      expect(
        computePoolBudget({ ...roomy, adminMaxInstances: 1, gatewayMaxInstances: 10 }).adminPoolMax,
      ).toBe(37);
      const fitted = fit(roomy, {
        adminMaxInstances: 1,
        gatewayMaxInstances: 10,
        fixed: { admin: true },
      });
      expect(fitted.adminMaxInstances).toBe(1);
      expect(fitted.budget.adminPoolMax).toBe(5);
      expect(fitted.budget.limitedBy).toBe("ceiling");
      expect(fitted.tier?.adminPoolMax).toBe(5);
      // The memory half counts the pool it gives, not the one it could.
      expect(fitted.budget.memory?.adminPoolsMb).toBe(5 * BACKEND_MEMORY_MB.adminPool);
    });

    it("fewer gateway instances do not enlarge the admin's pool either", () => {
      const fitted = fit(roomy, {
        adminMaxInstances: 4,
        gatewayMaxInstances: 2,
        fixed: { gateway: true },
      });
      expect([fitted.adminMaxInstances, fitted.gatewayMaxInstances]).toEqual([4, 2]);
      expect(fitted.budget.adminPoolMax).toBe(5);
    });

    it("more instances than the tier's own get what the splits leave, when that is less", () => {
      const wide = { ...GCP, maxConnections: 400, database: { memoryMb: 15360 } } as const;
      const own = tierScaleOut(wide, TIER);
      const eight = fit(wide, {
        adminMaxInstances: 8,
        gatewayMaxInstances: 10,
        fixed: { admin: true },
      });
      expect(eight.adminMaxInstances).toBe(8);
      expect(eight.budget.adminPoolMax).toBeLessThan(own?.adminPoolMax ?? 0);
      expect(eight.budget.limitedBy).not.toBe("ceiling");
    });

    it("a server that does not hold the defaults' smallest scale-out gives the minimum pool", () => {
      // 273 MB for connections: an install without a gateway fits (270 MB),
      // one gateway instance does not (280 MB).
      const tiny = { ...base, database: { memoryMb: 535, sharedBuffersMb: 128 } } as const;
      expect(tierScaleOut(tiny, TIER)).toBeNull();
      const fitted = fit(tiny, { adminMaxInstances: 1, gatewayMaxInstances: 0 });
      expect(fitted.tier).toBeNull();
      expect(fitted.budget.adminPoolMax).toBe(ADMIN_POOL_FLOOR);
    });

    it("computePoolBudget takes a ceiling of its own, and refuses one below the smallest pool", () => {
      const at = { ...roomy, adminMaxInstances: 2, gatewayMaxInstances: 10 } as const;
      expect(computePoolBudget({ ...at, adminPoolCeiling: 8 }).adminPoolMax).toBe(8);
      expect(computePoolBudget({ ...at, adminPoolCeiling: 8 }).limitedBy).toBe("ceiling");
      // A ceiling above the splits changes nothing.
      const free = computePoolBudget(at);
      expect(computePoolBudget({ ...at, adminPoolCeiling: 500 })).toEqual(free);
      expect(() => computePoolBudget({ ...at, adminPoolCeiling: 1 })).toThrow(
        /adminPoolCeiling must be an integer >= 2/,
      );
    });
  });

  it("steps admin instances in multiples (three admin-side apps that scale together)", () => {
    const fitted = fit(
      { ...GCP, maxConnections: 429, maintenanceReserve: 15, database: { memoryMb: 4096 } },
      { adminMaxInstances: 30, gatewayMaxInstances: 10, adminStep: 3 },
    );
    expect(fitted.adminMaxInstances % 3).toBe(0);
    expect(fitted.adminMaxInstances).toBe(6);
  });

  it("is not slowed by a ceiling of any size (a live service's unlimited maximum, a mistyped knob)", () => {
    const started = performance.now();
    const fitted = fit(
      { ...GCP, database: { memoryMb: 7680 } },
      { adminMaxInstances: 1_000_000_000, gatewayMaxInstances: 1_000_000_000 },
    );
    expect([fitted.adminMaxInstances, fitted.gatewayMaxInstances]).toEqual([4, 10]);
    // The refusal's own search for a count that fits is bounded too.
    expect(() =>
      computePoolBudget({ ...onF1Micro(1_000_000_000, 10), maxConnections: 2_000_000_000_000 }),
    ).toThrow(/Lower adminMaxInstances to 1; the server then holds at most 6 gateway instances/);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("fits connections alone where the adapter states no memory", () => {
    const fitted = fit(
      { ...GCP, database: null },
      { adminMaxInstances: 5, gatewayMaxInstances: 10 },
    );
    expect(fitted.adminMaxInstances).toBe(4);
    expect(fitted.budget.memory).toBeNull();
  });

  it("rejects malformed ceilings", () => {
    expect(() => fit(base, { adminMaxInstances: 0, gatewayMaxInstances: 10 })).toThrow(
      /adminMaxInstances must be an integer >= 1/,
    );
    expect(() => fit(base, { adminMaxInstances: Number.NaN, gatewayMaxInstances: 10 })).toThrow(
      /adminMaxInstances/,
    );
    expect(() => fit(base, { adminMaxInstances: 2, gatewayMaxInstances: -1 })).toThrow(
      /gatewayMaxInstances/,
    );
    expect(() =>
      fit(base, { adminMaxInstances: 2, gatewayMaxInstances: 10, adminStep: 3 }),
    ).toThrow(/adminMaxInstances must be an integer >= 3/);
  });
});
