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
  BACKEND_MEMORY_MB,
  type DatabaseMemory,
  GATEWAY_POOL_MAX,
  GATEWAY_ROLE_CONNECTION_LIMIT,
  LISTEN_CONNECTIONS_PER_GATEWAY_INSTANCE,
  PoolBudgetRefusal,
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
  BUDGET_RECORD_LABELS,
  type BudgetProvider,
  CLOUD_RUN_DEFAULT_MAX_INSTANCES,
  configuredInstanceCount,
  DEFAULT_ADMIN_MAX_INSTANCES,
  DEFAULT_GATEWAY_MAX_INSTANCES,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
  GATEWAY_MAX_INSTANCES_CEILING,
  GATEWAY_POOL_ENV,
  type LiveScale,
  type LiveScaleOut,
  type LiveSetting,
  liveScaleOut,
  type StackScaleOut,
  stackPoolBudget,
  stackScaleOut,
  UNSET_LIVE_SETTING,
} from "./pool-budget-stack.js";
import { CLOUD_RUN_IGNORE_CHANGES } from "./stack-contract.js";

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
 * a db-f1-micro (614 MB) holds one admin instance next to six gateway
 * instances, where its 100 connections alone allowed four and ten; AWS's
 * db.t4g.small (2 GiB) four admin instances with a pool of 4, where its
 * connections allowed 5 (since adminPool is 37 MB); Azure's Standard_B2s
 * (4 GiB) six admin-side replicas, where its 429 connections allowed
 * thirty.
 */
const EXPECTED: Record<
  Exclude<BudgetProvider, "self-hosted">,
  [number, number, number, "connections" | "memory"]
> = {
  gcp: [1, 6, 4, "memory"],
  "gcp-firebase": [1, 6, 4, "memory"],
  aws: [4, 10, 4, "memory"],
  azure: [6, 10, 6, "memory"],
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
      reservedMb: 182,
      adminPoolsMb: 148,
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
      /cannot hold 4 admin instances .* Lower adminMaxInstances to 1; the server then holds at most 6 gateway instances \(gatewayMaxInstances; a count that is not set comes down by itself\) next to it\. Or choose a database tier with at least 2142 MB of memory\.$/,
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
          budgetLabels?: Record<string, string>;
        },
    )
    .filter((d) => d.type === "gcp:cloudrunv2/service:Service");
  const service = (suffix: string) => services.find((d) => d.name.endsWith(suffix));
  return { exitCode: r.exitCode, stderr: r.stderr.toString(), service };
}

describe("#1772 — a roll's labels do not make the installer plan a new revision", () => {
  it("both stacks leave the revision template's labels to gcloud", () => {
    // A roll records the budget with `--update-labels`, and gcloud copies a
    // service's labels onto the revision template. The stacks set none
    // there, so a refresh would see the copies and the next `up` would plan
    // to drop them: a new revision of the admin and the gateway. Pulumi's
    // mocks do not carry resource options, so this reads the sources.
    expect(CLOUD_RUN_IGNORE_CHANGES).toContain("template.labels");
    // The service's own labels stay the stack's to write: they are the records.
    expect(CLOUD_RUN_IGNORE_CHANGES).not.toContain("labels");
    for (const provider of ["gcp", "gcp-firebase"]) {
      const source = stackSource(provider);
      expect(source).toContain("ignoreChanges: [...CLOUD_RUN_IGNORE_CHANGES]");
      // … and no stack sets template labels a refresh could then disagree with.
      expect(source).not.toMatch(/template:\s*\{[^}]*\blabels:/);
    }
  });
});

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
        // What the stack set from the tier's size is recorded on the
        // service, so a later update moves it with the database.
        budgetLabels: {
          "caelo-budget-max-instances": "1",
          "caelo-budget-pool": "4",
          "caelo-budget-public-pool": "4",
        },
      });
      // Six of the gateways' ten: a seventh would leave the admin below its
      // minimum pool.
      expect(stack.service(gateway)).toMatchObject({
        maxInstances: 6,
        poolEnv: { CAELO_DB_PUBLIC_POOL_MAX: "2" },
        budgetLabels: { "caelo-budget-max-instances": "6" },
      });
    }, 60_000);

    it(`${provider}: a count the operator set is recorded as theirs, and its pool is the tier's`, () => {
      const stack = runStack(provider, {
        cloudSqlTier: "db-custom-2-7680",
        adminMaxInstances: "2",
        gatewayMaxInstances: "3",
      });
      expect(stack.stderr).toBe("");
      expect(stack.service("-admin")).toMatchObject({
        maxInstances: 2,
        // Not what two instances could share of 100 connections (17 each).
        poolEnv: { CAELO_DB_POOL_MAX: "5", CAELO_DB_PUBLIC_POOL_MAX: "4" },
        budgetLabels: {
          "caelo-budget-max-instances": "operator",
          "caelo-budget-pool": "5",
          "caelo-budget-public-pool": "4",
        },
      });
      expect(stack.service(gateway)).toMatchObject({
        maxInstances: 3,
        budgetLabels: { "caelo-budget-max-instances": "operator" },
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
      // Only adminMaxInstances was set: the step does not tell the operator
      // to lower a gateway count they never touched.
      expect(stack.stderr).toContain(
        "Lower adminMaxInstances to 1; the server then holds at most 6 gateway instances (gatewayMaxInstances; a count that is not set comes down by itself) next to it. Or choose a database tier with at least 2142 MB of memory.",
      );
      expect(stack.stderr).not.toContain("and gatewayMaxInstances to");
      // Two instances kept warm where the tier holds one: Cloud Run would
      // refuse that only when the service is deployed.
      const warm = runStack(provider, { adminMinInstances: "2" });
      expect(warm.exitCode).not.toBe(0);
      expect(warm.stderr).toContain(
        "pool budget: adminMinInstances is 2, but the admin may start at most 1 instance",
      );
      expect(warm.stderr).toContain("Lower adminMinInstances to at most 1, or choose a larger");
      expect(runStack(provider, { adminMinInstances: "1" }).exitCode).toBe(0);
      const unknownTier = runStack(provider, { cloudSqlTier: "db-zz-standard-4" });
      expect(unknownTier.exitCode).not.toBe(0);
      expect(unknownTier.stderr).toContain(
        'pool budget: the Cloud SQL tier "db-zz-standard-4" is not one whose memory this release knows',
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
  const roomy = requireDatabaseMemory(cloudSqlMemory("db-custom-1-3840"));

  /** A live setting: its value and its record label. */
  const at = (value: number | null, record: string | null = null): LiveSetting => ({
    value,
    record,
  });

  /** A running install; everything not named is unset and unrecorded. */
  const running = (
    database: DatabaseMemory,
    live: {
      readonly admin?: LiveSetting;
      readonly gateway?: LiveSetting;
      readonly pool?: LiveSetting;
      readonly publicPool?: LiveSetting;
      readonly maxConnections?: number;
    } = {},
  ): LiveScale => ({
    maxConnections: live.maxConnections ?? 100,
    database,
    admin: {
      maxInstances: live.admin ?? UNSET_LIVE_SETTING,
      pool: live.pool ?? UNSET_LIVE_SETTING,
      publicPool: live.publicPool ?? UNSET_LIVE_SETTING,
    },
    gateway: { maxInstances: live.gateway ?? UNSET_LIVE_SETTING },
    stagingGatewayMaxInstances: 1,
  });

  /** A running install exactly as an earlier scale-out left it, records included. */
  const leftBy = (database: DatabaseMemory, earlier: StackScaleOut): LiveScale =>
    running(database, {
      admin: at(
        earlier.adminMaxInstances,
        earlier.recordLabels.admin[BUDGET_RECORD_LABELS.maxInstances],
      ),
      gateway: at(
        earlier.gatewayMaxInstances,
        earlier.recordLabels.gateway[BUDGET_RECORD_LABELS.maxInstances],
      ),
      pool: at(earlier.budget.adminPoolMax, earlier.recordLabels.admin[BUDGET_RECORD_LABELS.pool]),
      publicPool: at(
        earlier.budget.adminPublicPoolMax,
        earlier.recordLabels.admin[BUDGET_RECORD_LABELS.publicPool],
      ),
    });

  it("an install from before #1254 on a db-f1-micro: one admin instance, pools of 4 and 4", () => {
    // searchVIU, 2026-12-01: maxScale 5, no pool env, ten gateway instances.
    const live = liveScaleOut("gcp-firebase", running(f1Micro, { admin: at(5), gateway: at(10) }));
    expect(live.adminMaxInstances).toBe(1);
    expect(live.gatewayMaxInstances).toBe(6);
    expect(live.stagingGatewayMaxInstances).toBe(1);
    expect(live.env.admin).toEqual([
      { name: "CAELO_DB_POOL_MAX", value: "4" },
      { name: "CAELO_DB_PUBLIC_POOL_MAX", value: "4" },
    ]);
    expect(live.budget.limitedBy).toBe("memory");
    // Counts from before the budget counted the server's size, which the
    // server does not hold: nobody chose them against a record, so they
    // follow, and are Caelo's from now on.
    expect(live.settings.adminMaxInstances).toEqual({
      value: 1,
      was: 5,
      owner: "caelo",
      how: "follows",
      record: "1",
    });
    expect(live.settings.gatewayMaxInstances).toMatchObject({ value: 6, was: 10, how: "follows" });
    expect(live.settings.adminPool).toMatchObject({ value: 4, was: null, how: "set" });
    expect(live.recordLabels).toEqual({
      admin: {
        "caelo-budget-max-instances": "1",
        "caelo-budget-pool": "4",
        "caelo-budget-public-pool": "4",
      },
      gateway: { "caelo-budget-max-instances": "6" },
    });
  });

  it("is what a fresh install of the same shape deploys (CLAUDE.md §11.C)", () => {
    for (const tier of ["db-f1-micro", "db-g1-small", "db-custom-2-7680"]) {
      const database = requireDatabaseMemory(cloudSqlMemory(tier));
      const fresh = stackScaleOut("gcp", {
        maxConnections: 100,
        database,
        stagingGatewayMaxInstances: 1,
      });
      const same = (live: LiveScaleOut) => {
        const { settings: _settings, ...scaleOut } = live;
        expect(scaleOut).toEqual(fresh);
      };
      // The fresh install, read back by a later upgrade: nothing moves.
      const upgraded = liveScaleOut("gcp", leftBy(database, fresh));
      same(upgraded);
      expect(Object.values(upgraded.settings).map((s) => s.how)).toEqual([
        "same",
        "same",
        "same",
        "same",
      ]);
      // … and an install that still runs the counts from before the budget,
      // with no pool env and no record.
      same(liveScaleOut("gcp", running(database, { admin: at(5) })));
    }
  });

  it("an install an update lowered comes back up when its database grows", () => {
    // db-f1-micro: one instance, pools of 4, six gateway instances.
    const lowered = liveScaleOut("gcp", running(f1Micro, { admin: at(5), gateway: at(10) }));
    // The Owner moves the instance to a larger machine type; the next
    // update reads the same services with their records.
    const grown = liveScaleOut("gcp", leftBy(roomy, lowered));
    expect([grown.adminMaxInstances, grown.gatewayMaxInstances]).toEqual([4, 10]);
    expect(grown.budget.adminPoolMax).toBe(5);
    expect(grown.settings.adminMaxInstances).toMatchObject({ value: 4, was: 1, how: "follows" });
    expect(grown.settings.gatewayMaxInstances).toMatchObject({ value: 10, was: 6, how: "follows" });
    expect(grown.settings.adminPool).toMatchObject({ value: 5, was: 4, how: "follows" });
    // … and what a fresh install on that machine type deploys.
    const fresh = stackScaleOut("gcp", {
      maxConnections: 100,
      database: roomy,
      stagingGatewayMaxInstances: 1,
    });
    expect(grown.recordLabels).toEqual(fresh.recordLabels);
    // Back on the small one, it comes down again.
    const shrunk = liveScaleOut("gcp", leftBy(f1Micro, grown));
    expect([shrunk.adminMaxInstances, shrunk.gatewayMaxInstances]).toEqual([1, 6]);
    expect(shrunk.settings.adminMaxInstances.how).toBe("follows");
  });

  it("one instance on a larger server gets the tier's pool, not all the rest", () => {
    // The scenario of the review: lowered to one instance on a db-f1-micro,
    // then changed by hand to stay at one on a db-custom-1-3840.
    const live = liveScaleOut(
      "gcp",
      running(roomy, { admin: at(1, "operator"), gateway: at(10, "10"), pool: at(4, "4") }),
    );
    expect(live.adminMaxInstances).toBe(1);
    expect(live.settings.adminMaxInstances).toMatchObject({ owner: "operator", how: "kept" });
    // The splits would hand the one instance 38 connections (its memory's
    // share; 41 by the connections alone); it gets the pool of four.
    expect(live.budget.adminPoolMax).toBe(5);
    expect(live.budget.limitedBy).toBe("ceiling");
    expect(live.env.admin[0]).toEqual({ name: "CAELO_DB_POOL_MAX", value: "5" });
  });

  it("the operator's own count stays: lower than the server holds", () => {
    const big = requireDatabaseMemory(cloudSqlMemory("db-custom-4-15360"));
    const live = liveScaleOut(
      "gcp",
      running(big, { admin: at(2), gateway: at(3), maxConnections: 200 }),
    );
    expect([live.adminMaxInstances, live.gatewayMaxInstances]).toEqual([2, 3]);
    expect(live.settings.adminMaxInstances).toEqual({
      value: 2,
      was: 2,
      owner: "operator",
      how: "kept",
      record: "operator",
    });
    expect(live.settings.gatewayMaxInstances.record).toBe("operator");
    // A count Caelo recorded and someone changed since is the operator's too.
    const changed = liveScaleOut("gcp", running(big, { admin: at(2, "4"), gateway: at(10, "10") }));
    expect(changed.adminMaxInstances).toBe(2);
    expect(changed.settings.adminMaxInstances.how).toBe("kept");
    // The pool is the tier's, whatever the count.
    expect(live.budget.adminPoolMax).toBe(
      liveScaleOut("gcp", running(big, { maxConnections: 200 })).budget.adminPoolMax,
    );
  });

  it("the operator's own count that the server does not hold is replaced, and Caelo's from then on", () => {
    // Eight admin instances on 100 connections: the server holds four.
    const live = liveScaleOut(
      "gcp",
      running(roomy, { admin: at(8, "operator"), gateway: at(10, "10") }),
    );
    expect(live.adminMaxInstances).toBe(4);
    expect(live.settings.adminMaxInstances).toEqual({
      value: 4,
      was: 8,
      owner: "caelo",
      how: "over",
      record: "4",
    });
    // The gateway's count is kept when only the admin's does not fit.
    const both = liveScaleOut(
      "gcp",
      running(roomy, { admin: at(8, "operator"), gateway: at(6, "operator") }),
    );
    expect([both.adminMaxInstances, both.gatewayMaxInstances]).toEqual([4, 6]);
    expect(both.settings.gatewayMaxInstances.how).toBe("kept");
    // A gateway count above its login's limit is no choice the database lets
    // stand: the 100 of an install from before #1463 follows, and one a
    // person recorded as theirs is replaced.
    const login = liveScaleOut("gcp", running(roomy, { gateway: at(100) }));
    expect(login.gatewayMaxInstances).toBe(10);
    expect(login.settings.gatewayMaxInstances).toMatchObject({ how: "follows", owner: "caelo" });
    const chosen = liveScaleOut("gcp", running(roomy, { gateway: at(40, "operator") }));
    expect(chosen.settings.gatewayMaxInstances).toMatchObject({
      value: 10,
      was: 40,
      how: "over",
      owner: "caelo",
    });
  });

  it("a count without a record that is exactly Caelo's is recorded as Caelo's", () => {
    const live = liveScaleOut("gcp", running(roomy, { admin: at(4), gateway: at(10) }));
    expect(live.settings.adminMaxInstances).toEqual({
      value: 4,
      was: 4,
      owner: "caelo",
      how: "adopted",
      record: "4",
    });
    expect(live.settings.gatewayMaxInstances.how).toBe("adopted");
    // A stack's knob is recorded as the operator's, and stays that.
    const knob = liveScaleOut("gcp", running(roomy, { admin: at(4, "operator") }));
    expect(knob.settings.adminMaxInstances).toMatchObject({ owner: "operator", how: "kept" });
  });

  it("a pool: Caelo's without a record, the operator's once it differs from its record", () => {
    // Before #1772 only a stack wrote a pool env, from the formula of its
    // day (here: all the rest for two instances). It follows the fit.
    const legacy = liveScaleOut("gcp", running(roomy, { admin: at(2), pool: at(20) }));
    expect(legacy.settings.adminPool).toMatchObject({
      value: 5,
      was: 20,
      owner: "caelo",
      how: "follows",
    });
    // Set by hand since Caelo recorded 5: kept, because the server holds it.
    const own = liveScaleOut(
      "gcp",
      running(roomy, { admin: at(1, "operator"), pool: at(12, "5") }),
    );
    expect(own.settings.adminPool).toEqual({
      value: 12,
      was: 12,
      owner: "operator",
      how: "kept",
      record: "operator",
    });
    expect(own.budget.adminPoolMax).toBe(12);
    expect(own.budget.memory?.adminPoolsMb).toBe(12 * BACKEND_MEMORY_MB.adminPool);
    expect(own.env.admin[0]).toEqual({ name: "CAELO_DB_POOL_MAX", value: "12" });
    // More than the server holds for four instances: replaced.
    const over = liveScaleOut("gcp", running(roomy, { admin: at(4, "4"), pool: at(12, "5") }));
    expect(over.settings.adminPool).toMatchObject({
      value: 5,
      was: 12,
      owner: "caelo",
      how: "over",
    });
    // A smaller pool than Caelo's is the operator's to keep.
    const small = liveScaleOut("gcp", running(roomy, { pool: at(2, "5") }));
    expect(small.settings.adminPool).toMatchObject({ value: 2, how: "kept" });
    // One connection is no pool an adapter accepts: not a choice.
    const one = liveScaleOut("gcp", running(roomy, { pool: at(1, "5") }));
    expect(one.settings.adminPool).toMatchObject({ value: 5, owner: "caelo" });
  });

  it("the cms_public pool: the budget reserves four per instance, and no more is kept", () => {
    const more = liveScaleOut("gcp", running(roomy, { publicPool: at(10, "4") }));
    expect(more.settings.adminPublicPool).toMatchObject({ value: 4, was: 10, how: "over" });
    const fewer = liveScaleOut("gcp", running(roomy, { publicPool: at(2, "4") }));
    expect(fewer.settings.adminPublicPool).toMatchObject({ value: 2, how: "kept" });
    expect(fewer.env.admin[1]).toEqual({ name: "CAELO_DB_PUBLIC_POOL_MAX", value: "2" });
  });

  it("a service without a maximum counts as Cloud Run's 100", () => {
    expect(CLOUD_RUN_DEFAULT_MAX_INSTANCES).toBe(100);
    const live = liveScaleOut(
      "gcp",
      running(requireDatabaseMemory(cloudSqlMemory("db-custom-2-7680"))),
    );
    expect([
      live.adminMaxInstances,
      live.gatewayMaxInstances,
      live.stagingGatewayMaxInstances,
    ]).toEqual([4, 10, 1]);
    expect(live.settings.adminMaxInstances).toMatchObject({ was: null, how: "set" });
  });

  it("lowers the gateways when the connections leave one admin instance no pool otherwise", () => {
    // 40 slots: ten gateway instances alone would take 30.
    const live = liveScaleOut(
      "gcp",
      running(f1Micro, { admin: at(4), gateway: at(10), maxConnections: 40 }),
    );
    expect([live.adminMaxInstances, live.gatewayMaxInstances]).toEqual([1, 2]);
  });

  it("refuses a server that holds not even the smallest install, with its numbers", () => {
    const refusalOf = (live: LiveScale): PoolBudgetRefusal => {
      try {
        liveScaleOut("gcp", live);
      } catch (e) {
        return e as PoolBudgetRefusal;
      }
      throw new Error("did not refuse");
    };
    // The operator's counts change nothing about it.
    const connections = refusalOf(
      running(f1Micro, {
        admin: at(1, "operator"),
        gateway: at(1, "operator"),
        maxConnections: 30,
      }),
    );
    expect(connections).toBeInstanceOf(PoolBudgetRefusal);
    expect(connections.half).toBe("connections");
    // One admin instance next to one gateway instance: 36, not the 63 ten gateways would need.
    expect(connections.neededConnections).toBe(36);
    const memory = refusalOf(running({ memoryMb: 300, sharedBuffersMb: 64 }));
    expect(memory.half).toBe("memory");
    expect(memory.neededBackendsMb).toBe(280);
  });
});
