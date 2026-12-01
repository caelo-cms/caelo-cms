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
  ADMIN_PUBLIC_POOL_MAX,
  computePoolBudget,
  type DatabaseMemory,
  DB_POOL_MAX_ENV,
  DB_PUBLIC_POOL_MAX_ENV,
  DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
  fitPoolBudget,
  GATEWAY_POOL_MAX,
  GATEWAY_ROLE_INSTANCE_LIMIT,
  MIN_POOL_MAX,
  type PoolBudget,
  type PoolBudgetBase,
  type PoolBudgetInput,
  poolBudgetEnv,
  poolBudgetFits,
  type TierCeilings,
  type TierScaleOut,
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
 * to an existing install. Above it the database refuses the gateway's
 * connections (`public_role`'s CONNECTION LIMIT, pool-budget.ts). For the
 * staging gateway it is a plain ceiling: the live value is lowered to it
 * and never raised (app-roll.ts). The live gateway's count follows the
 * database server like the admin's ({@link liveScaleOut}, #1772): a server
 * with little memory holds fewer.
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
  /**
   * The scale-out the server holds with nothing set, whose pool bounds
   * every other one's (`@caelo-cms/shared` pool-budget-fit.ts); `null` when
   * the server does not hold the defaults' smallest scale-out.
   */
  readonly tier: TierScaleOut | null;
  /**
   * #1772 — the labels that record, on each service, which of its budgeted
   * settings Caelo set from the server's size ({@link BUDGET_RECORD_LABELS}).
   * `upgrade` reads them at its next roll ({@link liveScaleOut}).
   */
  readonly recordLabels: {
    readonly admin: Readonly<Record<string, string>>;
    readonly gateway: Readonly<Record<string, string>>;
  };
}

/**
 * #1772 — the labels on a Cloud Run service that record what Caelo set its
 * budgeted settings to.
 *
 * `upgrade` reads no stack config, so on its own it cannot tell a maximum
 * of one instance that an earlier update set (because the database held no
 * more) from one the operator chose. The first must rise again when the
 * database grows; the second must stay. Whoever sets a value from the
 * server's size, a stack or a roll, writes it here in the same revision; a
 * value the operator chose is recorded as {@link BUDGET_RECORD_OPERATOR}.
 * At the next roll a setting whose live value still equals its record is
 * Caelo's and follows the server both ways; any other is the operator's
 * (docs/dev/connection-budget.md, "Whose value it is").
 */
export const BUDGET_RECORD_LABELS = {
  /** The service's maximum instances. */
  maxInstances: "caelo-budget-max-instances",
  /** The admin's cms_admin pool (`CAELO_DB_POOL_MAX`). */
  pool: "caelo-budget-pool",
  /** The admin's cms_public pool (`CAELO_DB_PUBLIC_POOL_MAX`). */
  publicPool: "caelo-budget-public-pool",
} as const;

/** The record of a setting the operator chose (a stack knob, or a value set by hand). */
export const BUDGET_RECORD_OPERATOR = "operator";

/** The adapter-default ceilings a GCP or AWS stack's own scale-out is fitted within. */
const DEFAULT_TIER_CEILINGS = (): TierCeilings => ({
  adminMaxInstances: DEFAULT_ADMIN_MAX_INSTANCES,
  gatewayMaxInstances: DEFAULT_GATEWAY_MAX_INSTANCES,
});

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
 * (`@caelo-cms/shared` pool-budget-fit.ts). The admin's pool is never more
 * than the tier's own scale-out gives an instance, so a lower count the
 * operator sets does not enlarge it.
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
  const setAdmin = request.adminMaxInstances !== undefined;
  const setGateway = request.gatewayMaxInstances !== undefined;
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
      fixed: { admin: setAdmin, gateway: setGateway },
      adminStep: setAdmin ? 1 : adminDefault.step,
      tier: {
        adminMaxInstances: adminDefault.ceiling,
        gatewayMaxInstances: DEFAULT_GATEWAY_MAX_INSTANCES,
        adminStep: adminDefault.step,
      },
    },
  );
  const { budget } = fitted;
  const record = (set: boolean, value: number) => (set ? BUDGET_RECORD_OPERATOR : String(value));
  return {
    ...withEnv(budget),
    adminMaxInstances: fitted.adminMaxInstances,
    gatewayMaxInstances: fitted.gatewayMaxInstances,
    stagingGatewayMaxInstances: request.stagingGatewayMaxInstances,
    tier: fitted.tier,
    recordLabels: {
      admin: {
        [BUDGET_RECORD_LABELS.maxInstances]: record(setAdmin, fitted.adminMaxInstances),
        // A stack has no knob for a pool: both are always the budget's.
        [BUDGET_RECORD_LABELS.pool]: String(budget.adminPoolMax),
        [BUDGET_RECORD_LABELS.publicPool]: String(budget.adminPublicPoolMax),
      },
      gateway: {
        [BUDGET_RECORD_LABELS.maxInstances]: record(setGateway, fitted.gatewayMaxInstances),
      },
    },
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

/**
 * One budgeted setting of a running service as `upgrade` reads it: its
 * value, and what its record label says ({@link BUDGET_RECORD_LABELS}).
 */
export interface LiveSetting {
  /** The value now; `null` when the service sets none, or one that cannot be read as a count. */
  readonly value: number | null;
  /** The record label's value; `null` without one. */
  readonly record: string | null;
}

/** A running install as `upgrade` reads it ({@link liveScaleOut}). */
export interface LiveScale {
  /** The server's `max_connections` flag. */
  readonly maxConnections: number;
  /** The server's memory, from its tier (database-memory.ts). */
  readonly database: DatabaseMemory;
  readonly admin: {
    /** The most instances the admin may start (null: Cloud Run's default). */
    readonly maxInstances: LiveSetting;
    /** `CAELO_DB_POOL_MAX` (null: unset, which is Bun's 10). */
    readonly pool: LiveSetting;
    /** `CAELO_DB_PUBLIC_POOL_MAX`, likewise. */
    readonly publicPool: LiveSetting;
  };
  readonly gateway: { readonly maxInstances: LiveSetting };
  /** The staging gateway's maximum instances now; `null` without one. */
  readonly stagingGatewayMaxInstances: number | null;
}

/** A service none of whose budgeted settings is set: what {@link liveScaleOut} gives a server alone. */
export const UNSET_LIVE_SETTING: LiveSetting = { value: null, record: null };

/**
 * What `upgrade` does with one budgeted setting ({@link liveScaleOut}).
 *
 * - `set`: the service had no value; it gets Caelo's.
 * - `follows`: Caelo's value (its record matched), moved to what the server holds now.
 * - `same`: Caelo's value, already what the server holds.
 * - `adopted`: a value without a record that is exactly what Caelo would
 *   set; it is recorded as Caelo's from now on.
 * - `kept`: the operator's value, which the server holds.
 * - `over`: a value recorded as the operator's (or changed since Caelo
 *   recorded it) was more than the server holds; it is replaced by Caelo's,
 *   which Caelo moves from now on.
 */
export type SettledHow = "set" | "follows" | "same" | "adopted" | "kept" | "over";

/** One budgeted setting after {@link liveScaleOut} settled it. */
export interface SettledSetting {
  /** The value the service runs with after the roll. */
  readonly value: number;
  /** The value before; `null` when the service set none. */
  readonly was: number | null;
  /** Whose value it is from now on. */
  readonly owner: "caelo" | "operator";
  readonly how: SettledHow;
  /** What the record label must say after the roll. */
  readonly record: string;
}

/** The scale-out `upgrade` brings a running install to, setting by setting. */
export interface LiveScaleOut extends StackScaleOut {
  readonly settings: {
    readonly adminMaxInstances: SettledSetting;
    readonly gatewayMaxInstances: SettledSetting;
    readonly adminPool: SettledSetting;
    readonly adminPublicPool: SettledSetting;
  };
}

/**
 * Whether a live setting is the operator's own. A value that differs from
 * its record is: someone changed it after Caelo set it, or a stack recorded
 * a knob. Without any record (an install from before #1772) a count is
 * taken as chosen, because a stack knob or the console may have set it; a
 * pool is not, because only a stack ever wrote a pool env, from the formula
 * of its day.
 */
function isOperators(setting: LiveSetting, kind: "count" | "pool"): boolean {
  if (setting.value === null) return false;
  if (setting.record === null) return kind === "count";
  return setting.record !== String(setting.value);
}

function settled(
  live: LiveSetting,
  value: number,
  outcome: "caelo" | "kept" | "over",
): SettledSetting {
  if (outcome === "kept") {
    return {
      value,
      was: live.value,
      owner: "operator",
      how: "kept",
      record: BUDGET_RECORD_OPERATOR,
    };
  }
  const how: SettledHow =
    outcome === "over"
      ? "over"
      : live.value === null
        ? "set"
        : live.value !== value
          ? "follows"
          : live.record === null
            ? "adopted"
            : "same";
  return { value, was: live.value, owner: "caelo", how, record: String(value) };
}

/**
 * #1772 — the scale-out `upgrade` brings a running install to.
 *
 * An upgrade reads no stack config; it reads each service's settings and
 * their records ({@link BUDGET_RECORD_LABELS}) and settles each one:
 *
 * - Caelo's value (unset, or equal to its record) becomes what the server
 *   holds now, up or down: an install an update once lowered comes back up
 *   by itself when its database grows.
 * - The operator's value stays while the server holds it. One the server
 *   does not hold is replaced by Caelo's, and Caelo moves it from then on.
 * - An admin instance's pool is at most the pool of the tier's own
 *   scale-out, so one instance where the server holds four gets the pool of
 *   four, not their connections.
 *
 * Instance counts come first, the gateway's before the admin's (the fit's
 * order: visitors keep their scale-out, so an admin count that does not fit
 * beside the gateway's gives way), then the pools for those counts. The
 * staging gateway keeps #1463's plain ceiling.
 *
 * @throws PoolBudgetRefusal when the server holds not even one admin
 *   instance next to one gateway instance.
 */
export function liveScaleOut(provider: "gcp" | "gcp-firebase", live: LiveScale): LiveScaleOut {
  const stagingGatewayMaxInstances = Math.min(
    live.stagingGatewayMaxInstances ?? CLOUD_RUN_DEFAULT_MAX_INSTANCES,
    GATEWAY_MAX_INSTANCES_CEILING["staging-gateway"],
  );
  const base: PoolBudgetBase = {
    ...PROVIDER_RESERVES[provider],
    maxConnections: live.maxConnections,
    database: live.database,
    stagingGatewayMaxInstances,
  };
  const tier = DEFAULT_TIER_CEILINGS();
  const adminLive = live.admin.maxInstances;
  const gatewayLive = live.gateway.maxInstances;
  const input = (admin: number, gateway: number): PoolBudgetInput => ({
    ...base,
    adminMaxInstances: admin,
    gatewayMaxInstances: gateway,
  });
  // What Caelo sets with nothing chosen. It throws when the server holds
  // not even the smallest install, which no operator's count changes.
  const own = fitPoolBudget(base, { ...tier, tier });

  // The gateway first, as in the fit: the operator's count stays when the
  // server holds it next to one admin instance. A count above the login's
  // limit is no choice the database lets stand.
  const wantGateway = isOperators(gatewayLive, "count");
  const keepGateway =
    wantGateway &&
    (gatewayLive.value as number) <= GATEWAY_ROLE_INSTANCE_LIMIT &&
    poolBudgetFits(input(1, gatewayLive.value as number));
  const gatewayCount = keepGateway ? (gatewayLive.value as number) : own.gatewayMaxInstances;
  // Then the admin, next to those gateway instances. Its own count never
  // costs the visitors theirs: one that does not fit beside them gives way.
  const wantAdmin = isOperators(adminLive, "count");
  const keepAdmin = wantAdmin && poolBudgetFits(input(adminLive.value as number, gatewayCount));
  const fitted = fitPoolBudget(base, {
    adminMaxInstances: keepAdmin ? (adminLive.value as number) : tier.adminMaxInstances,
    gatewayMaxInstances: gatewayCount,
    fixed: { admin: keepAdmin, gateway: true },
    tier,
  });
  const count = (
    liveSetting: LiveSetting,
    value: number,
    wanted: boolean,
    wasKept: boolean,
    ownValue: number,
  ): SettledSetting => {
    if (!wanted) return settled(liveSetting, value, "caelo");
    // A count without any record that the server does not hold is from
    // before the budget counted the server's size: nobody chose it against
    // a record, so it simply follows.
    if (!wasKept)
      return settled(liveSetting, value, liveSetting.record === null ? "caelo" : "over");
    // A count without a record that is exactly Caelo's own is Caelo's.
    if (liveSetting.record === null && value === ownValue) {
      return settled(liveSetting, value, "caelo");
    }
    return settled(liveSetting, value, "kept");
  };
  const adminMaxInstances = count(
    adminLive,
    fitted.adminMaxInstances,
    wantAdmin,
    keepAdmin,
    own.adminMaxInstances,
  );
  const gatewayMaxInstances = count(
    gatewayLive,
    fitted.gatewayMaxInstances,
    wantGateway,
    keepGateway,
    own.gatewayMaxInstances,
  );

  // The pools, for those counts. What the server gives one instance at most
  // is the split without the tier's ceiling.
  const at = input(fitted.adminMaxInstances, fitted.gatewayMaxInstances);
  const holds = computePoolBudget(at).adminPoolMax;
  const poolLive = live.admin.pool;
  const ownPool = fitted.budget.adminPoolMax;
  const operatorsPool = isOperators(poolLive, "pool") && (poolLive.value as number) >= MIN_POOL_MAX;
  const keepPool = operatorsPool && (poolLive.value as number) <= holds;
  const adminPool = keepPool
    ? settled(poolLive, poolLive.value as number, "kept")
    : settled(poolLive, ownPool, operatorsPool ? "over" : "caelo");
  // The budget reserves ADMIN_PUBLIC_POOL_MAX cms_public connections per
  // admin instance: that is what the server holds for this pool.
  const publicLive = live.admin.publicPool;
  const operatorsPublic =
    isOperators(publicLive, "pool") && (publicLive.value as number) >= MIN_POOL_MAX;
  const keepPublic = operatorsPublic && (publicLive.value as number) <= ADMIN_PUBLIC_POOL_MAX;
  const adminPublicPool = keepPublic
    ? settled(publicLive, publicLive.value as number, "kept")
    : settled(publicLive, ADMIN_PUBLIC_POOL_MAX, operatorsPublic ? "over" : "caelo");

  const budget = keepPool
    ? computePoolBudget({ ...at, adminPoolCeiling: adminPool.value })
    : fitted.budget;
  return {
    budget,
    env: {
      admin: [
        { name: DB_POOL_MAX_ENV, value: String(adminPool.value) },
        { name: DB_PUBLIC_POOL_MAX_ENV, value: String(adminPublicPool.value) },
      ],
      gateway: poolBudgetEnv(budget, "gateway"),
    },
    adminMaxInstances: fitted.adminMaxInstances,
    gatewayMaxInstances: fitted.gatewayMaxInstances,
    stagingGatewayMaxInstances,
    tier: fitted.tier,
    recordLabels: {
      admin: {
        [BUDGET_RECORD_LABELS.maxInstances]: adminMaxInstances.record,
        [BUDGET_RECORD_LABELS.pool]: adminPool.record,
        [BUDGET_RECORD_LABELS.publicPool]: adminPublicPool.record,
      },
      gateway: { [BUDGET_RECORD_LABELS.maxInstances]: gatewayMaxInstances.record },
    },
    settings: { adminMaxInstances, gatewayMaxInstances, adminPool, adminPublicPool },
  };
}
