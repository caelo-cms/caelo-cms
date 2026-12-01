// SPDX-License-Identifier: MPL-2.0

/**
 * #1254, #1772 — every adapter sizes its pools and its scale-out from the
 * connection budget (CLAUDE.md §11.C: all four adapters). Pins the numbers
 * each stack's defaults produce, that each stack actually sets them on its
 * services, and what `upgrade` brings a running install to.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type DatabaseMemory,
  GATEWAY_POOL_MAX,
  GATEWAY_ROLE_CONNECTION_LIMIT,
  LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE,
  STAGING_GATEWAY_ROLE_CONNECTION_LIMIT,
} from "@caelo-cms/shared";
import { COMPOSE_POOL_BUDGET } from "./compose.js";
import {
  azureFlexibleServerMemory,
  cloudSqlMemory,
  rdsMemory,
  requireDatabaseMemory,
} from "./database-memory.js";
import {
  assertMinInstancesFit,
  type BudgetProvider,
  CLOUD_RUN_DEFAULT_MAX_INSTANCES,
  configuredInstanceCount,
  DEFAULT_ADMIN_MAX_INSTANCES,
  DEFAULT_GATEWAY_MAX_INSTANCES,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
  GATEWAY_MAX_INSTANCES_CEILING,
  GATEWAY_POOL_ENV,
  liveScaleOut,
  stackPoolBudget,
  stackScaleOut,
} from "./pool-budget-stack.js";

const stackSource = (provider: string): string =>
  readFileSync(resolve(import.meta.dir, "..", "stacks", provider, "index.ts"), "utf8");

/** Each managed stack's default database tier, as its Pulumi.yaml states it. */
const DEFAULT_DATABASE: Record<Exclude<BudgetProvider, "self-hosted">, DatabaseMemory> = {
  gcp: requireDatabaseMemory(cloudSqlMemory("db-f1-micro")),
  "gcp-firebase": requireDatabaseMemory(cloudSqlMemory("db-f1-micro")),
  aws: requireDatabaseMemory(rdsMemory("db.t4g.small")),
  azure: requireDatabaseMemory(azureFlexibleServerMemory("Standard_B2s")),
};

/** What each managed stack deploys with no knob set. */
const defaultScaleOut = (provider: Exclude<BudgetProvider, "self-hosted">) =>
  stackScaleOut(provider, {
    maxConnections: DEFAULT_MAX_CONNECTIONS[provider],
    database: DEFAULT_DATABASE[provider],
    stagingGatewayMaxInstances: DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
    // Azure: the admin, orchestrator and runner apps, up to ten replicas each.
    ...(provider === "azure" ? { adminDefault: { ceiling: 30, step: 3 } } : {}),
  });

/**
 * [admin instances, gateway instances, cms_admin pool per admin instance,
 * which half sized it]. #1772 — the default database tier's memory decides:
 * a db-f1-micro (614 MB) holds one admin instance next to eight gateway
 * instances, where its 100 connections alone allowed four and ten; Azure's
 * Standard_B2s (4 GiB) nine admin-side replicas, where its 429 connections
 * allowed thirty.
 */
const EXPECTED: Record<
  Exclude<BudgetProvider, "self-hosted">,
  [number, number, number, "connections" | "memory"]
> = {
  gcp: [1, 8, 4, "memory"],
  "gcp-firebase": [1, 8, 4, "memory"],
  aws: [4, 10, 5, "connections"],
  azure: [9, 10, 4, "memory"],
};

describe("stack budgets at the default config", () => {
  for (const provider of Object.keys(EXPECTED) as (keyof typeof EXPECTED)[]) {
    it(`${provider}: the default tier holds ${EXPECTED[provider][0]} admin instance(s)`, () => {
      const scaleOut = defaultScaleOut(provider);
      const { budget, env } = scaleOut;
      expect(budget.reserves.map((r) => r.name)).toContain("staging-gateway");
      expect(budget.reserves.map((r) => r.name)).toContain("admin-public-staging");
      expect([
        scaleOut.adminMaxInstances,
        scaleOut.gatewayMaxInstances,
        budget.adminPoolMax,
        budget.limitedBy,
      ]).toEqual(EXPECTED[provider]);
      expect(scaleOut.stagingGatewayMaxInstances).toBe(DEFAULT_STAGING_GATEWAY_MAX_INSTANCES);
      expect(env.admin).toEqual([
        { name: "CAELO_DB_POOL_MAX", value: String(EXPECTED[provider][2]) },
        { name: "CAELO_DB_PUBLIC_POOL_MAX", value: "4" },
      ]);
      expect(env.gateway).toEqual([{ name: "CAELO_DB_PUBLIC_POOL_MAX", value: "2" }]);
      // Never more than the server has, in either half.
      const reserved = budget.reserves.reduce((sum, r) => sum + r.connections, 0);
      expect(reserved + budget.adminPoolMax * scaleOut.adminMaxInstances + budget.unassigned).toBe(
        DEFAULT_MAX_CONNECTIONS[provider],
      );
      expect(budget.memory?.unassignedMb).toBeGreaterThanOrEqual(0);
    });
  }

  it("the default GCP install is the budget's tightest case: db-f1-micro, pool 4, 2 MB to spare", () => {
    // A release that grows what a connection holds (pool-budget-memory.ts
    // BACKEND_MEMORY_MB) moves this; the fit then lowers the gateways'
    // ceiling before it refuses the tier.
    expect(defaultScaleOut("gcp").budget.memory).toEqual({
      serverMb: 614,
      sharedBuffersMb: 128,
      headroomMb: 154,
      backendsMb: 332,
      reservedMb: 202,
      adminPoolsMb: 128,
      unassignedMb: 2,
    });
  });

  it("a larger tier brings the four admin instances back", () => {
    for (const tier of ["db-custom-1-3840", "db-custom-2-7680", "db-perf-optimized-N-2"]) {
      const scaleOut = stackScaleOut("gcp", {
        maxConnections: 100,
        database: requireDatabaseMemory(cloudSqlMemory(tier)),
        stagingGatewayMaxInstances: 1,
      });
      expect([scaleOut.adminMaxInstances, scaleOut.budget.adminPoolMax]).toEqual([
        DEFAULT_ADMIN_MAX_INSTANCES,
        5,
      ]);
      expect(scaleOut.budget.limitedBy).toBe("connections");
    }
    // db-g1-small (1.7 GB): three.
    expect(
      stackScaleOut("gcp", {
        maxConnections: 100,
        database: requireDatabaseMemory(cloudSqlMemory("db-g1-small")),
        stagingGatewayMaxInstances: 1,
      }).adminMaxInstances,
    ).toBe(3);
  });

  it("keeps a count the operator set, and refuses one the tier cannot hold at preview", () => {
    expect(() =>
      stackScaleOut("gcp", {
        maxConnections: 100,
        database: DEFAULT_DATABASE.gcp,
        adminMaxInstances: 4,
        stagingGatewayMaxInstances: 1,
      }),
    ).toThrow(
      /cannot hold 4 admin instances .* Lower adminMaxInstances to 1 and gatewayMaxInstances to 8, or choose a database tier with at least 1950 MB of memory\.$/,
    );
    const set = stackScaleOut("gcp", {
      maxConnections: 100,
      database: requireDatabaseMemory(cloudSqlMemory("db-custom-2-7680")),
      adminMaxInstances: 2,
      gatewayMaxInstances: 3,
      stagingGatewayMaxInstances: 1,
    });
    expect([set.adminMaxInstances, set.gatewayMaxInstances]).toEqual([2, 3]);
  });

  it("refuses the pre-#1254 GCP gateway scale-out of 100 on 100 slots", () => {
    expect(() =>
      stackPoolBudget("gcp", {
        maxConnections: 100,
        database: DEFAULT_DATABASE.gcp,
        adminMaxInstances: 1,
        gatewayMaxInstances: 100,
        stagingGatewayMaxInstances: 1,
      }),
    ).toThrow(/CONNECTION LIMIT, #1338/);
    expect(() =>
      stackScaleOut("gcp", {
        maxConnections: 100,
        database: DEFAULT_DATABASE.gcp,
        gatewayMaxInstances: 100,
        stagingGatewayMaxInstances: 1,
      }),
    ).toThrow(/CONNECTION LIMIT, #1338/);
  });

  it("refuses instances kept warm beyond what the service may start, by its knob", () => {
    expect(() => assertMinInstancesFit("adminMinInstances", 0, 1)).not.toThrow();
    expect(() => assertMinInstancesFit("adminMinInstances", 1, 1)).not.toThrow();
    expect(() => assertMinInstancesFit("gatewayMinInstances", 3, 2)).toThrow(
      "pool budget: gatewayMinInstances is 3, but the gateway may start at most 2 instances: that is what the database tier's connections and memory hold (docs/dev/connection-budget.md). Lower gatewayMinInstances to at most 2, or choose a larger database tier.",
    );
  });

  it("reads an instance-count knob: unset is the default, anything else is the operator's", () => {
    expect(configuredInstanceCount(undefined)).toBeUndefined();
    expect(configuredInstanceCount("")).toBeUndefined();
    expect(configuredInstanceCount("4")).toBe(4);
    expect(() =>
      stackScaleOut("gcp", {
        maxConnections: 100,
        database: DEFAULT_DATABASE.gcp,
        adminMaxInstances: configuredInstanceCount("many"),
        stagingGatewayMaxInstances: 1,
      }),
    ).toThrow(/adminMaxInstances must be an integer/);
  });
});

/** One config entry of a stack's Pulumi.yaml. */
const yamlEntry = (provider: string, key: string): string => {
  const yaml = readFileSync(
    resolve(import.meta.dir, "..", "stacks", provider, "Pulumi.yaml"),
    "utf8",
  );
  const entry = yaml.match(new RegExp(`caelo-${provider}:${key}:\\n((?: {4}.*\\n)+)`))?.[1];
  if (entry === undefined) throw new Error(`${provider} Pulumi.yaml declares no ${key}`);
  return entry;
};

describe("stacks set the budget on their services", () => {
  for (const provider of ["gcp", "gcp-firebase"]) {
    it(`${provider}: admin + gateway env and scale-out from the tier's budget`, () => {
      const src = stackSource(provider);
      expect(src).toContain(`stackScaleOut("${provider}"`);
      expect(src).toContain("database: requireDatabaseMemory(cloudSqlMemory(cloudSqlTier))");
      expect(src).toContain('configuredInstanceCount(cfg.get("adminMaxInstances"))');
      expect(src).toContain('configuredInstanceCount(cfg.get("gatewayMaxInstances"))');
      expect(src).toContain("const { adminMaxInstances, gatewayMaxInstances } = poolBudget;");
      expect(src).toContain(
        'assertMinInstancesFit("adminMinInstances", adminMinInstances, adminMaxInstances);',
      );
      expect(src).toContain("...poolBudget.env.admin");
      expect(src).toContain("...poolBudget.env.gateway");
      expect(src).toContain("maxInstances: adminMaxInstances");
      expect(src).toContain("maxInstances: gatewayMaxInstances");
      expect(src).toContain("stagingGatewayMaxInstances: DEFAULT_STAGING_GATEWAY_MAX_INSTANCES");
      expect(src).not.toContain("maxInstances: 100");
    });
  }

  // A number as the project-level default would reach the program as if
  // the operator had set it, and the tier's own scale-out could never
  // apply. No default at all would make the key required on every stack.
  for (const provider of ["gcp", "gcp-firebase", "aws"]) {
    it(`${provider} Pulumi.yaml: the instance counts default to "unset"`, () => {
      for (const key of ["adminMaxInstances", "gatewayMaxInstances"]) {
        expect(yamlEntry(provider, key)).toContain('default: ""\n');
      }
    });
  }

  it("aws: pins max_connections, sizes from the instance class and exports env and scale-out", () => {
    const src = stackSource("aws");
    expect(src).toContain('stackScaleOut("aws"');
    expect(src).toContain("database: requireDatabaseMemory(rdsMemory(rdsInstanceClass))");
    expect(src).toContain('name: "max_connections"');
    expect(src).toContain("export const poolBudgetEnvOut = poolBudget.env");
    expect(src).toContain("export const scaleOutOut = {");
  });

  it("azure: pins max_connections, sizes replicas from the SKU and sets the env on every app", () => {
    const src = stackSource("azure");
    expect(src).toContain('stackScaleOut("azure"');
    expect(src).toContain(
      "database: requireDatabaseMemory(azureFlexibleServerMemory(flexibleServerSku))",
    );
    expect(src).toContain(
      "adminDefault: { ceiling: ADMIN_SIDE_APPS * MAX_REPLICAS, step: ADMIN_SIDE_APPS }",
    );
    expect(src).toContain('configurationName: "max_connections"');
    expect(src).toContain("...poolBudget.env.admin");
    expect(src).toContain("...poolBudget.env.gateway");
    // The three admin-side apps and the gateway scale to the budget's counts.
    expect(src.match(/maxReplicas: adminSideMaxReplicas,/g)).toHaveLength(3);
    expect(src).toContain("maxReplicas: poolBudget.gatewayMaxInstances,");
    expect(src).toContain("maxReplicas: args.maxReplicas ?? MAX_REPLICAS,");
  });

  it("self-hosted: connections only, the Compose budget (yaml: self-hosted-compose.test.ts)", () => {
    // One container on a machine the operator sizes: no tier, no memory half.
    expect(COMPOSE_POOL_BUDGET.budget.memory).toBeNull();
    expect(COMPOSE_POOL_BUDGET.budget.adminPoolMax).toBe(72);
    expect(COMPOSE_POOL_BUDGET.budget.unassigned).toBe(0);
  });
});

/**
 * Run a stack program under Pulumi mocks (src/__tests__/stack-under-mocks.ts)
 * with `knobs` on top of the config every stack needs.
 */
function runStack(provider: "gcp" | "gcp-firebase", knobs: Record<string, string>) {
  const config = {
    domain: "example.com",
    ownerEmail: "o@example.com",
    project: "p-1",
    region: "europe-west1",
    secretReplication: "regional",
    deployGateways: "true",
    ...knobs,
  };
  const r = Bun.spawnSync(
    [
      process.execPath,
      resolve(import.meta.dir, "__tests__", "stack-under-mocks.ts"),
      provider,
      JSON.stringify(config),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const services = r.stdout
    .toString()
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map(
      (line) =>
        JSON.parse(line) as {
          type: string;
          name: string;
          maxInstances?: number;
          poolEnv?: Record<string, string>;
        },
    )
    .filter((d) => d.type === "gcp:cloudrunv2/service:Service");
  const service = (suffix: string) => services.find((d) => d.name.endsWith(suffix));
  return { exitCode: r.exitCode, stderr: r.stderr.toString(), service };
}

describe("#1772 — the stack programs deploy the tier's budget (under Pulumi mocks)", () => {
  for (const provider of ["gcp", "gcp-firebase"] as const) {
    // The gateway's logical name differs: `data-gateway` on gcp-firebase.
    const gateway = provider === "gcp" ? "-gateway" : "-data-gateway";

    it(`${provider}, nothing set: the default db-f1-micro gets one admin instance with pools of 4 and 4`, () => {
      const stack = runStack(provider, {});
      expect(stack.stderr).toBe("");
      expect(stack.service("-admin")).toMatchObject({
        maxInstances: 1,
        poolEnv: { CAELO_DB_POOL_MAX: "4", CAELO_DB_PUBLIC_POOL_MAX: "4" },
      });
      // Eight of the gateways' ten: all ten would leave the admin no pool.
      expect(stack.service(gateway)).toMatchObject({
        maxInstances: 8,
        poolEnv: { CAELO_DB_PUBLIC_POOL_MAX: "2" },
      });
    }, 60_000);

    it(`${provider}: a larger tier brings four admin instances with pools of 5`, () => {
      const stack = runStack(provider, { cloudSqlTier: "db-custom-2-7680" });
      expect(stack.service("-admin")).toMatchObject({
        maxInstances: 4,
        poolEnv: { CAELO_DB_POOL_MAX: "5", CAELO_DB_PUBLIC_POOL_MAX: "4" },
      });
      expect(stack.service(gateway)).toMatchObject({ maxInstances: 10 });
    }, 60_000);

    it(`${provider}: a count the tier cannot hold fails the program, as at \`pulumi preview\`, with the next step`, () => {
      const stack = runStack(provider, { adminMaxInstances: "4" });
      expect(stack.exitCode).not.toBe(0);
      expect(stack.stderr).toContain(
        "pool budget: a database server with 614 MB of memory cannot hold 4 admin instances",
      );
      expect(stack.stderr).toContain(
        "Lower adminMaxInstances to 1 and gatewayMaxInstances to 8, or choose a database tier with at least 1950 MB of memory.",
      );
      // Two instances kept warm where the tier holds one: Cloud Run would
      // refuse that only when the service is deployed.
      const warm = runStack(provider, { adminMinInstances: "2" });
      expect(warm.exitCode).not.toBe(0);
      expect(warm.stderr).toContain(
        "pool budget: adminMinInstances is 2, but the admin may start at most 1 instance",
      );
      expect(warm.stderr).toContain("Lower adminMinInstances to at most 1, or choose a larger");
      expect(runStack(provider, { adminMinInstances: "1" }).exitCode).toBe(0);
      const unknownTier = runStack(provider, { cloudSqlTier: "db-c4a-highmem-4" });
      expect(unknownTier.exitCode).not.toBe(0);
      expect(unknownTier.stderr).toContain(
        'pool budget: the Cloud SQL tier "db-c4a-highmem-4" is not one whose memory Caelo knows',
      );
    }, 60_000);
  }
});

describe("#1463 — what an upgrade applies to an existing install's gateways", () => {
  const atCeiling = stackPoolBudget("gcp", {
    maxConnections: DEFAULT_MAX_CONNECTIONS.gcp,
    database: requireDatabaseMemory(cloudSqlMemory("db-custom-1-3840")),
    adminMaxInstances: DEFAULT_ADMIN_MAX_INSTANCES,
    gatewayMaxInstances: GATEWAY_MAX_INSTANCES_CEILING.gateway,
    stagingGatewayMaxInstances: GATEWAY_MAX_INSTANCES_CEILING["staging-gateway"],
  });

  it("is the budget the stacks deploy", () => {
    expect(GATEWAY_POOL_ENV).toEqual(atCeiling.env.gateway);
    expect(GATEWAY_MAX_INSTANCES_CEILING.gateway).toBe(DEFAULT_GATEWAY_MAX_INSTANCES);
  });

  it("stays inside what the database lets each gateway login hold", () => {
    for (const [slug, limit] of [
      ["gateway", GATEWAY_ROLE_CONNECTION_LIMIT],
      ["staging-gateway", STAGING_GATEWAY_ROLE_CONNECTION_LIMIT],
    ] as const) {
      const perInstance = GATEWAY_POOL_MAX + LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE;
      expect(GATEWAY_MAX_INSTANCES_CEILING[slug] * perInstance).toBeLessThanOrEqual(limit);
    }
  });
});

describe("#1772 — what an upgrade brings a running install to", () => {
  const f1Micro = requireDatabaseMemory(cloudSqlMemory("db-f1-micro"));

  it("an install from before #1254 on a db-f1-micro: one admin instance, pools of 4 and 4", () => {
    // searchVIU, 2026-12-01: maxScale 5, no pool env, gateways at their ceilings.
    const live = liveScaleOut("gcp-firebase", {
      maxConnections: 100,
      database: f1Micro,
      adminMaxInstances: 5,
      gatewayMaxInstances: 10,
      stagingGatewayMaxInstances: 1,
    });
    expect(live.adminMaxInstances).toBe(1);
    expect(live.gatewayMaxInstances).toBe(8);
    expect(live.stagingGatewayMaxInstances).toBe(1);
    expect(live.env.admin).toEqual([
      { name: "CAELO_DB_POOL_MAX", value: "4" },
      { name: "CAELO_DB_PUBLIC_POOL_MAX", value: "4" },
    ]);
    expect(live.budget.limitedBy).toBe("memory");
  });

  it("is what a fresh install of the same shape deploys (CLAUDE.md §11.C)", () => {
    for (const tier of ["db-f1-micro", "db-g1-small", "db-custom-2-7680"]) {
      const database = requireDatabaseMemory(cloudSqlMemory(tier));
      const fresh = stackScaleOut("gcp", {
        maxConnections: 100,
        database,
        stagingGatewayMaxInstances: 1,
      });
      // The fresh install's own counts, read back by a later upgrade.
      const upgraded = liveScaleOut("gcp", {
        maxConnections: 100,
        database,
        adminMaxInstances: fresh.adminMaxInstances,
        gatewayMaxInstances: fresh.gatewayMaxInstances,
        stagingGatewayMaxInstances: fresh.stagingGatewayMaxInstances,
      });
      expect(upgraded).toEqual(fresh);
      // … and an install that still runs the counts from before the budget.
      const old = liveScaleOut("gcp", {
        maxConnections: 100,
        database,
        adminMaxInstances: 5,
        gatewayMaxInstances: null,
        stagingGatewayMaxInstances: null,
      });
      expect(old).toEqual(fresh);
    }
  });

  it("lowers, never raises: a smaller count an operator set stays", () => {
    const live = liveScaleOut("gcp", {
      maxConnections: 200,
      database: requireDatabaseMemory(cloudSqlMemory("db-custom-4-15360")),
      adminMaxInstances: 2,
      gatewayMaxInstances: 3,
      stagingGatewayMaxInstances: 1,
    });
    expect([live.adminMaxInstances, live.gatewayMaxInstances]).toEqual([2, 3]);
    // Two instances share what 200 slots leave: sized by connections.
    expect(live.budget.limitedBy).toBe("connections");
    expect(live.budget.adminPoolMax).toBeGreaterThan(5);
  });

  it("a service without a maximum counts as Cloud Run's 100", () => {
    expect(CLOUD_RUN_DEFAULT_MAX_INSTANCES).toBe(100);
    const live = liveScaleOut("gcp", {
      maxConnections: 100,
      database: requireDatabaseMemory(cloudSqlMemory("db-custom-2-7680")),
      adminMaxInstances: null,
      gatewayMaxInstances: null,
      stagingGatewayMaxInstances: null,
    });
    expect([
      live.adminMaxInstances,
      live.gatewayMaxInstances,
      live.stagingGatewayMaxInstances,
    ]).toEqual([4, 10, 1]);
  });

  it("lowers the gateways when the connections leave one admin instance no pool otherwise", () => {
    // 40 slots: ten gateway instances alone would take 30.
    const live = liveScaleOut("gcp", {
      maxConnections: 40,
      database: f1Micro,
      adminMaxInstances: 4,
      gatewayMaxInstances: 10,
      stagingGatewayMaxInstances: 1,
    });
    expect([live.adminMaxInstances, live.gatewayMaxInstances]).toEqual([1, 2]);
  });

  it("refuses a server that holds not even one admin instance, with the next step", () => {
    expect(() =>
      liveScaleOut("gcp", {
        maxConnections: 30,
        database: f1Micro,
        adminMaxInstances: 4,
        gatewayMaxInstances: 10,
        stagingGatewayMaxInstances: 1,
      }),
    ).toThrow(
      /max_connections 30 cannot give each of 1 admin instances .* Raise maxConnections to at least 63/,
    );
    expect(() =>
      liveScaleOut("gcp", {
        maxConnections: 100,
        database: { memoryMb: 300, sharedBuffersMb: 64 },
        adminMaxInstances: 4,
        gatewayMaxInstances: 10,
        stagingGatewayMaxInstances: 1,
      }),
    ).toThrow(
      /cannot hold 1 admin instance .*: 350 MB in all\. Choose a database tier with at least 840 MB of memory\.$/,
    );
  });
});
