// SPDX-License-Identifier: MPL-2.0

/**
 * The app-roll half of an upgrade (epic #696): migrations with the new admin
 * image, then admin and gateway onto their new images with the env contract
 * riding the same revision, traffic onto the new revisions, a deep health
 * check, and — on any failure — traffic back onto the revisions that served
 * before.
 *
 * It never changes IAM, never creates a service account or secret and never
 * touches other cloud resources: everything here works under an identity
 * that may only deploy Cloud Run revisions, run the migration job and take a
 * Cloud SQL backup. That is the identity the in-cloud upgrader job runs as.
 * Whatever needs more lives in converge.ts; `cms-provision upgrade` runs
 * both, and the upgrader job refuses to run while the install needs a
 * converge (`needsConverge`).
 *
 * Converge steps that must sit between app-roll steps — a database role that
 * a migration creates gets its password after migrations and before the
 * gateway rolls — come in through {@link AppRollHooks}. The upgrader job
 * passes none.
 *
 * All gcloud calls go through the injected runner, all output through the
 * injected reporter, so the whole sequence runs against a fake in tests.
 */

import {
  DB_POOL_MAX_ENV,
  DB_PUBLIC_POOL_MAX_ENV,
  GATEWAY_ROLE_CONNECTION_LIMIT,
  GATEWAY_ROLE_INSTANCE_LIMIT,
} from "@caelo-cms/shared";
import type { GcloudRunner, Sleep } from "../gcloud-retry.js";
import {
  gatewayServiceAccountEmail,
  mcpAuthProxyServiceAccountEmail,
  runServiceAccountEmail,
  stagingGatewayServiceAccountEmail,
} from "../gcp-names.js";
import type { ImageDigests } from "../install-state.js";
import {
  BUDGET_RECORD_LABELS,
  GATEWAY_POOL_ENV,
  type LiveScaleOut,
  type LiveSetting,
  liveScaleOut,
  type SettledSetting,
  UNSET_LIVE_SETTING,
} from "../pool-budget-stack.js";
import {
  adminMediaVolume,
  CLOUD_RUN_SLUGS,
  type CloudRunEnvVar,
  type CloudRunSlug,
  cloudRunServicePrefix,
  MCP_AUTH_PROXY_TIMEOUT_SECONDS,
  RETIRED_SECRET_FILES,
  SERVICE_CPU_IDLE,
  SERVICE_SECRET_FILES,
  SERVICE_VPC_EGRESS,
} from "../stack-contract.js";
import {
  type DeployedService,
  type EnvChange,
  findVolumesWithMissingSecrets,
  type LiveEnvValue,
  type LiveVolumes,
  liveContainerEnv,
  liveContainerMemory,
  liveCpuIdle,
  liveDatabaseHost,
  liveDirectVpc,
  liveLabels,
  liveMaxInstances,
  liveMinInstances,
  liveTimeoutSeconds,
  liveVolumes,
  planContractEnv,
  planCpuIdle,
  planEnvUpdate,
  planLabels,
  planMaxInstances,
  planMediaVolume,
  planNoVpc,
  planRequestTimeout,
  planSecretFiles,
  planServiceMemory,
  rollService,
  serviceRollArgs,
} from "../stack-converge.js";
import { adminImageJobs, describeJobImage, setJobImage } from "./admin-image-jobs.js";
import { restoreCommand, type SqlBackup } from "./backup.js";
import { budgetRefusal } from "./budget-refusal.js";
import {
  describeServiceJson,
  findCurrentRevision,
  findServiceUrl,
  type GcloudCredentials,
  lookupFailure,
  pinTraffic,
  resolveGcpResourceName,
} from "./gcp-lookup.js";
import type { HealthProbe } from "./health.js";
import { describeLiveDatabase, type LiveDatabase, TIER_CHANGE_CAVEAT } from "./live-database.js";
import type { UpgradeReporter } from "./reporter.js";

export type RollSlug = CloudRunSlug;

/**
 * The roll order: the gateways follow the admin, never the other way round
 * (the admin's migrations and projection come first), the staging gateway
 * (#1330) right after the live one with the same image, and the
 * MCP-Auth-Proxy last (#1328).
 */
export const ROLL_ORDER: readonly RollSlug[] = CLOUD_RUN_SLUGS;

/** The service account each service's new revision runs as. */
export function rollServiceAccount(slug: RollSlug, projectId: string, env: string): string {
  switch (slug) {
    case "admin":
      return runServiceAccountEmail(projectId, env);
    case "gateway":
      return gatewayServiceAccountEmail(projectId, env);
    case "staging-gateway":
      return stagingGatewayServiceAccountEmail(projectId, env);
    case "mcp-auth-proxy":
      return mcpAuthProxyServiceAccountEmail(projectId, env);
  }
}

/** The install an app-roll acts on. */
export interface AppRollInstall {
  readonly provider: "gcp" | "gcp-firebase";
  readonly projectId: string;
  readonly region: string;
  /** Pulumi stack name (`production`). */
  readonly env: string;
  readonly domain: string;
  /** The protected staging host the admin is told about (#650). */
  readonly stagingHost: string;
  /** Whose gcloud credentials the lookups run with; names the fix for an auth failure. */
  readonly credentials: GcloudCredentials;
}

/** The release image one service rolls to. */
export interface ReleaseImage {
  /** Fully qualified, digest-pinned reference (`…/admin@sha256:…`). */
  readonly imageRef: string;
  readonly digest: string;
}

/** A service as it runs now, plus the image it rolls to. */
export interface ServicePlan {
  readonly slug: RollSlug;
  readonly serviceName: string;
  readonly imageRef: string;
  readonly digest: string;
  readonly priorRevision: string;
  readonly liveEnv: ReadonlyMap<string, LiveEnvValue>;
  /** Container memory limit now (null = Cloud Run's default). */
  readonly liveMemory: string | null;
  readonly liveVolumes: LiveVolumes;
  /** Request timeout now, in seconds (null = Cloud Run's default). */
  readonly liveTimeout: number | null;
  /** Whether the service gets CPU only during requests now. */
  readonly liveCpuIdle: boolean;
  /** Whether the service egresses into the install's VPC now. */
  readonly liveDirectVpc: boolean;
  /** Most instances the service may start now (null = Cloud Run's default). */
  readonly liveMaxInstances: number | null;
  /** Instances the revision keeps warm now (null = none). */
  readonly liveMinInstances: number | null;
  /** The service's labels, among them the budget's records (#1772). */
  readonly liveLabels: ReadonlyMap<string, string>;
}

/** A service plan plus the changes its roll applies. */
export interface RollPlan extends ServicePlan {
  readonly envFlags: readonly string[];
  readonly envChanges: readonly EnvChange[];
  /**
   * #553 — e.g. `--memory=2Gi` when the admin runs below the stack default;
   * #806 — `--timeout=3600` when the gateway runs below its contract timeout;
   * `--cpu-throttling` when the contract wants request-based CPU;
   * #1463, #1772 — `--max-instances=<n>` when the admin or a gateway does
   * not run with the count the connection budget gives it, and
   * `--update-labels=…` for the budget's records.
   */
  readonly resourceFlags: readonly string[];
  readonly resourceChanges: readonly string[];
  /**
   * The admin's media bucket volume when it is (partly) missing, the
   * service's secret files (#806, the gateway's OAuth client) when not
   * mounted; empty otherwise.
   */
  readonly volumeFlags: readonly string[];
  readonly volumeChanges: readonly string[];
}

/**
 * #1772 — the connection budget of the install as it runs now: the server
 * it was computed for and what it gives the admin. The roll applies it in
 * the revisions that roll the images.
 */
export interface AppRollBudget {
  readonly database: LiveDatabase;
  readonly scaleOut: LiveScaleOut;
}

/** Everything an app-roll will do, computed read-only before anything changes. */
export interface AppRollPlan {
  readonly install: AppRollInstall;
  /** In {@link ROLL_ORDER}. */
  readonly services: readonly RollPlan[];
  /** #1772 — what sized the admin's pools and every service's scale-out. */
  readonly budget: AppRollBudget;
  /**
   * #1993 — a stepping stone's plan: the services keep their configuration
   * but for the connection budget (`keepConfiguration`). No converge
   * adjusts it.
   */
  readonly keepConfiguration?: true;
  /** Notes for the operator (e.g. a memory limit left as is). */
  readonly warnings: readonly string[];
  /**
   * #1338 — the services dial the Cloud SQL instance's IP, which no
   * verify-full connection can use, so their database URLs are not planned.
   * A converge moves them onto the instance's DNS name
   * ({@link EnvAdjustments.databaseHost}); a roll refuses while this holds.
   */
  readonly databaseHostPending?: boolean;
}

export type PlanResult =
  | { readonly ok: true; readonly plan: AppRollPlan }
  | { readonly ok: false; readonly error: string };

/** One of the install's Cloud Run services as it is deployed. */
export type LiveService =
  | {
      readonly ok: true;
      readonly serviceName: string;
      /** `gcloud run services describe --format=json`. */
      readonly json: string;
    }
  | { readonly ok: false; readonly error: string };

/**
 * Find the install's `slug` service and read its configuration. Read-only:
 * {@link planAppRoll} plans each roll from it, and the upgrade's pre-flight
 * reads the admin's env from it before the plan exists (#1682).
 */
export async function describeLiveService(
  install: Pick<AppRollInstall, "provider" | "projectId" | "region" | "env" | "credentials">,
  slug: RollSlug,
  run: GcloudRunner,
): Promise<LiveService> {
  const prefix = cloudRunServicePrefix(install.provider, install.env, slug);
  const lookup = await resolveGcpResourceName(
    run,
    "run-service",
    prefix,
    install.projectId,
    install.region,
  );
  if (lookup.status !== "found") {
    return {
      ok: false,
      error: lookupFailure(lookup, `${prefix}* Cloud Run service`, install.credentials),
    };
  }
  const json = await describeServiceJson(run, install.projectId, install.region, lookup.name);
  if (!json) {
    return {
      ok: false,
      error: `Could not read the ${slug} service's configuration — refusing to roll`,
    };
  }
  return { ok: true, serviceName: lookup.name, json };
}

/** How a refusal of the connection budget starts, wherever an upgrade meets it. */
export const BUDGET_REFUSED = "the connection budget can't be applied";

/** The server an install's connection budget is computed for, or why it cannot be. */
export type BudgetServerResult =
  | { readonly ok: true; readonly database: LiveDatabase }
  | { readonly ok: false; readonly error: string };

/**
 * #1772 — read the install's database server (its Cloud SQL tier and
 * `max_connections`) and make sure it holds this install's pools at all:
 * one admin instance next to the gateways. Read-only.
 *
 * An upgrade that sets up services before it plans (`cms-provision
 * upgrade` and the converge job: the accounts, secrets and services an
 * older install lacks) calls this before that first write, so a server
 * that cannot be budgeted stops the run with nothing changed. Whether
 * anything fits does not depend on how far the services scale now, so the
 * answer is the plan's.
 *
 * @param admin the admin service as it runs: its `ADMIN_DATABASE_URL`
 *   names the instance when several carry the install's name prefix.
 */
export async function readBudgetServer(
  install: Pick<AppRollInstall, "provider" | "projectId" | "env" | "credentials">,
  run: GcloudRunner,
  admin: { readonly liveEnv: ReadonlyMap<string, LiveEnvValue> },
): Promise<BudgetServerResult> {
  // Which instance is the install's when several carry its name (a read
  // replica, a clone): the one the admin connects to.
  const host = liveDatabaseHost(admin.liveEnv);
  const live = await describeLiveDatabase(install, run, host.ok ? host.host : null);
  if (!live.ok) return live;
  const { database } = live;
  try {
    liveScaleOut(install.provider, {
      maxConnections: database.maxConnections,
      database: database.memory,
      admin: {
        maxInstances: UNSET_LIVE_SETTING,
        pool: UNSET_LIVE_SETTING,
        publicPool: UNSET_LIVE_SETTING,
      },
      gateway: { maxInstances: UNSET_LIVE_SETTING },
      stagingGatewayMaxInstances: null,
    });
  } catch (e) {
    return { ok: false, error: budgetRefusal(database, e) };
  }
  return { ok: true, database };
}

/** A whole number of at least `min`, or null: an unreadable setting counts as none. */
function countOrNull(raw: number | null, min: number): number | null {
  return raw !== null && Number.isInteger(raw) && raw >= min ? raw : null;
}

/** A service's maximum instances with its record ({@link BUDGET_RECORD_LABELS}). */
function liveMaxSetting(service: ServicePlan): LiveSetting {
  return {
    value: countOrNull(service.liveMaxInstances, 1),
    record: service.liveLabels.get(BUDGET_RECORD_LABELS.maxInstances) ?? null,
  };
}

/** A pool env var of the admin with its record; a secret or a non-number counts as unset. */
function livePoolSetting(admin: ServicePlan, name: string, label: string): LiveSetting {
  const env = admin.liveEnv.get(name);
  const raw = env?.kind === "value" && /^\d+$/.test(env.value) ? Number(env.value) : null;
  return { value: countOrNull(raw, 1), record: admin.liveLabels.get(label) ?? null };
}

/**
 * #1772 — the connection budget of the install as it runs: its database
 * server, and each service's budgeted settings with their records. An
 * install set up before the budget (#1254), or before it counted memory,
 * still runs the old pools and counts, and `upgrade` runs no `pulumi up`,
 * so the roll is what brings it there.
 */
function planBudget(
  install: AppRollInstall,
  services: readonly ServicePlan[],
  database: LiveDatabase,
):
  | { readonly ok: true; readonly budget: AppRollBudget }
  | { readonly ok: false; readonly error: string } {
  const service = (slug: RollSlug) => services.find((s) => s.slug === slug) as ServicePlan;
  const admin = service("admin");
  try {
    const scaleOut = liveScaleOut(install.provider, {
      maxConnections: database.maxConnections,
      database: database.memory,
      admin: {
        maxInstances: liveMaxSetting(admin),
        pool: livePoolSetting(admin, DB_POOL_MAX_ENV, BUDGET_RECORD_LABELS.pool),
        publicPool: livePoolSetting(admin, DB_PUBLIC_POOL_MAX_ENV, BUDGET_RECORD_LABELS.publicPool),
      },
      gateway: { maxInstances: liveMaxSetting(service("gateway")) },
      stagingGatewayMaxInstances: countOrNull(service("staging-gateway").liveMaxInstances, 1),
    });
    return { ok: true, budget: { database, scaleOut } };
  } catch (e) {
    return { ok: false, error: budgetRefusal(database, e) };
  }
}

/**
 * Read both services and plan their rolls: prior revisions (the rollback
 * targets), env-contract changes, the admin's memory and media volume, and
 * the connection budget (#1772). Makes no change; fails when anything a
 * roll needs is missing.
 */
export async function planAppRoll(
  install: AppRollInstall,
  images: Readonly<Record<RollSlug, ReleaseImage>>,
  run: GcloudRunner,
  checks: {
    /**
     * #954 — check that every secret volume's secret still exists. The
     * operator / converge identity can read secret metadata; the upgrader
     * job's narrow identity holds no Secret Manager permission at all
     * (upgrader-setup.ts), so it passes false.
     */
    readonly secretVolumes: boolean;
    /**
     * #1772 — the database server, when the caller already read it
     * ({@link readBudgetServer}, before its first write); otherwise the
     * plan reads it.
     */
    readonly database?: LiveDatabase;
    /**
     * #1993 — a stepping stone: roll its images and keep every service's
     * configuration (env, secret files, volumes, resources) as it is, but
     * for the connection budget, which this code computes for the database
     * server as it runs ({@link planKeepingConfiguration}). The stone's
     * infrastructure contract is the one the services were configured for,
     * so this code's own contract (a newer release's) must not be applied
     * to it.
     */
    readonly keepConfiguration?: boolean;
  },
): Promise<PlanResult> {
  const services: ServicePlan[] = [];
  for (const slug of ROLL_ORDER) {
    const live = await describeLiveService(install, slug, run);
    if (!live.ok) return { ok: false, error: live.error };
    const { serviceName, json } = live;
    const priorRevision = await findCurrentRevision(
      run,
      install.projectId,
      install.region,
      serviceName,
    );
    if (!priorRevision) {
      return {
        ok: false,
        error: `Could not capture the current ${slug} revision — refusing to roll`,
      };
    }
    services.push({
      slug,
      serviceName,
      ...images[slug],
      priorRevision,
      liveEnv: liveContainerEnv(json),
      liveMemory: liveContainerMemory(json),
      liveVolumes: liveVolumes(json),
      liveTimeout: liveTimeoutSeconds(json),
      liveCpuIdle: liveCpuIdle(json),
      liveDirectVpc: liveDirectVpc(json),
      liveMaxInstances: liveMaxInstances(json),
      liveMinInstances: liveMinInstances(json),
      liveLabels: liveLabels(json),
    });
  }
  const server: BudgetServerResult = checks.database
    ? { ok: true, database: checks.database }
    : await readBudgetServer(install, run, services.find((s) => s.slug === "admin") as ServicePlan);
  const budgeted = server.ok ? planBudget(install, services, server.database) : server;
  if (!budgeted.ok) {
    return { ok: false, error: `${BUDGET_REFUSED}: ${budgeted.error}` };
  }
  const { budget } = budgeted;
  if (checks.keepConfiguration)
    return planKeepingConfiguration(install, services, budget, run, checks);
  const env = planEnv(install, services, {}, budget);
  if (!env.ok)
    return { ok: false, error: `the install's env contract can't be applied: ${env.error}` };
  // Without the media volume every upload is lost on the next revision or
  // scale-to-zero, so a volume the roll cannot add fails the plan.
  const admin = services.find((s) => s.slug === "admin") as ServicePlan;
  const media = planMediaVolume(
    admin.liveVolumes,
    adminMediaVolume(install.projectId, install.env),
  );
  if (!media.ok)
    return { ok: false, error: `the admin's media volume can't be set up: ${media.error}` };
  // #806/#914 — each service's secret files (the gateway's Google sign-in
  // client). A file the roll cannot mount fails the plan: the new gateway
  // reads its path from the env contract.
  const secretFiles = {} as Record<RollSlug, { flags: string[]; changes: string[] }>;
  for (const s of services) {
    const files = planSecretFiles(
      s.liveVolumes,
      SERVICE_SECRET_FILES[s.slug],
      install.env,
      RETIRED_SECRET_FILES[s.slug],
    );
    if (!files.ok) {
      return { ok: false, error: `the ${s.slug}'s secret files can't be mounted: ${files.error}` };
    }
    secretFiles[s.slug] = files;
  }
  // #954 — a volume pointing at a deleted secret makes Cloud Run refuse
  // every new revision: name it with its fix now, before any roll starts.
  const orphaned: string[] = [];
  for (const s of checks.secretVolumes ? services : []) {
    const removing = secretFiles[s.slug].flags
      .filter((f) => f.startsWith("--remove-volume="))
      .map((f) => f.slice("--remove-volume=".length));
    orphaned.push(
      ...(await findVolumesWithMissingSecrets(
        s.liveVolumes,
        { serviceName: s.serviceName, projectId: install.projectId, region: install.region },
        removing,
        run,
      )),
    );
  }
  if (orphaned.length > 0) {
    return { ok: false, error: `a service can't take a new revision: ${orphaned.join(" ")}` };
  }
  const warnings: string[] = [];
  const rolls = services.map((s): RollPlan => {
    // #553 — the admin runs the Lighthouse quality audit; epic #1644 — both
    // gateways keep collection index files in memory. Raise each to its
    // floor (never lowered; an unparsable value is kept).
    const memory = planServiceMemory(s.slug, s.liveMemory);
    if (!memory.ok) warnings.push(`${s.slug} memory left as is: ${memory.error}`);
    // #806 — the MCP-Auth-Proxy streams remote-MCP chat turns
    // (stack-contract.ts MCP_AUTH_PROXY_TIMEOUT_SECONDS). The other services'
    // timeouts are the stacks' alone.
    const timeout =
      s.slug === "mcp-auth-proxy"
        ? planRequestTimeout(s.liveTimeout, MCP_AUTH_PROXY_TIMEOUT_SECONDS)
        : null;
    const memoryFlags = memory.ok ? memory.flags : [];
    const timeoutFlags = timeout?.ok ? timeout.flags : [];
    const cpu = planCpuIdle(s.liveCpuIdle, SERVICE_CPU_IDLE[s.slug]);
    const cpuFlags = cpu.ok ? cpu.flags : [];
    // #1328 — the gcp-firebase proxy is the former gateway service: it
    // leaves the VPC in the same revision that drops its database env.
    const vpc = SERVICE_VPC_EGRESS[s.slug] ? null : planNoVpc(s.liveDirectVpc);
    const vpcFlags = vpc?.ok ? vpc.flags : [];
    // #1463, #1772 — every instance holds its pools' connections and their
    // memory, so the scale-out rides the roll with the pool env (planEnv),
    // and so do the records of what Caelo set.
    const scaling = budgetScaling(budget, s);
    return {
      ...s,
      envFlags: env.services[s.slug].flags,
      envChanges: env.services[s.slug].changes,
      resourceFlags: [...memoryFlags, ...timeoutFlags, ...cpuFlags, ...vpcFlags, ...scaling.flags],
      resourceChanges: [
        ...memoryFlags.map((f) => `${s.liveMemory ?? "(default)"} → ${f}`),
        ...(timeout?.ok ? timeout.changes : []),
        ...(cpu.ok ? cpu.changes : []),
        ...(vpc?.ok ? vpc.changes : []),
        ...scaling.changes,
      ],
      volumeFlags: [...(s.slug === "admin" ? media.flags : []), ...secretFiles[s.slug].flags],
      volumeChanges: [...(s.slug === "admin" ? media.changes : []), ...secretFiles[s.slug].changes],
    };
  });
  if (env.databaseHostPending) {
    warnings.push(
      "the services still dial the Cloud SQL instance's IP; the converge moves them onto its DNS name for verify-full TLS (#1338) before anything rolls",
    );
  }
  // #1772 — an update from Settings → Updates shows the plan's notes, not
  // its change lines: say there when this roll changes how far the admin
  // and the gateway scale and how many connections the admin opens.
  const note = budgetNote(budget);
  if (note !== null) warnings.push(note);
  return {
    ok: true,
    plan: {
      install,
      services: rolls,
      budget,
      warnings,
      databaseHostPending: env.databaseHostPending,
    },
  };
}

/**
 * #1463, #1772 — the maximum instances the budget gives a service and the
 * budget's records on it, as roll flags and change lines.
 */
function budgetScaling(
  budget: AppRollBudget,
  s: ServicePlan,
): { readonly flags: readonly string[]; readonly changes: readonly string[] } {
  const most = budgetedMaxInstances(budget, s.slug);
  const scale =
    most === null
      ? null
      : planMaxInstances(s.liveMaxInstances, most.count, {
          why: most.why,
          liveMin: s.liveMinInstances,
          exact: most.exact,
        });
  const records =
    s.slug === "admin" || s.slug === "gateway"
      ? planLabels(s.liveLabels, budget.scaleOut.recordLabels[s.slug])
      : [];
  return {
    flags: [...(scale?.ok ? scale.flags : []), ...records],
    changes: scale?.ok ? scale.changes : [],
  };
}

/** The connection budget's env of one service: the pools (#1463, #1772). */
function budgetEnv(budget: AppRollBudget, slug: RollSlug): readonly CloudRunEnvVar[] {
  switch (slug) {
    case "admin":
      return budget.scaleOut.env.admin;
    case "gateway":
    case "staging-gateway":
      return GATEWAY_POOL_ENV;
    case "mcp-auth-proxy":
      return [];
  }
}

/**
 * #1993 — the plan of a stepping stone that keeps the services'
 * configuration (`keepConfiguration`): its images, plus the connection
 * budget computed for the database server as it runs (the pools' env, the
 * maximum instances, the budget's records). Nothing else of this code's
 * contract is applied: env, secret files, volumes, memory, CPU, timeout and
 * egress stay as they are. The budget is the one part a stone's own roll
 * may have changed with the same infrastructure contract (#1854 in
 * v0.12.26), and its env reads the same in every release since v0.12.19
 * (update-path.ts). The pre-flights still run: the budget's (in the
 * caller) and the #954 volume check, since a volume on a deleted secret
 * refuses every new revision.
 */
async function planKeepingConfiguration(
  install: AppRollInstall,
  services: readonly ServicePlan[],
  budget: AppRollBudget,
  run: GcloudRunner,
  checks: { readonly secretVolumes: boolean },
): Promise<PlanResult> {
  const orphaned: string[] = [];
  for (const s of checks.secretVolumes ? services : []) {
    orphaned.push(
      ...(await findVolumesWithMissingSecrets(
        s.liveVolumes,
        { serviceName: s.serviceName, projectId: install.projectId, region: install.region },
        [],
        run,
      )),
    );
  }
  if (orphaned.length > 0) {
    return { ok: false, error: `a service can't take a new revision: ${orphaned.join(" ")}` };
  }
  const rolls: RollPlan[] = [];
  for (const s of services) {
    const env = planEnvUpdate(s.liveEnv, budgetEnv(budget, s.slug));
    if (!env.ok) {
      return {
        ok: false,
        error: `the ${s.slug}'s connection budget can't be applied: ${env.error}`,
      };
    }
    const scaling = budgetScaling(budget, s);
    rolls.push({
      ...s,
      envFlags: env.flags,
      envChanges: env.changes,
      resourceFlags: scaling.flags,
      resourceChanges: scaling.changes,
      volumeFlags: [],
      volumeChanges: [],
    });
  }
  const note = budgetNote(budget);
  return {
    ok: true,
    plan: {
      install,
      services: rolls,
      budget,
      warnings: note === null ? [] : [note],
      keepConfiguration: true,
    },
  };
}

/** Why a setting has the value the roll gives it, for the line the roll prints. */
function settledWhy(setting: SettledSetting, held: string): string {
  return setting.how === "over" ? `it was set outside Caelo to more than ${held}` : held;
}

/**
 * The instances the budget gives `slug`, whether the service gets exactly
 * that count or at most it, and why in the operator's terms; null for a
 * service that opens no database connection.
 */
function budgetedMaxInstances(
  budget: AppRollBudget,
  slug: RollSlug,
): { readonly count: number; readonly why: string; readonly exact: boolean } | null {
  const { database, scaleOut } = budget;
  const server = `${database.tier} with max_connections ${database.maxConnections}`;
  switch (slug) {
    case "admin":
      return {
        count: scaleOut.adminMaxInstances,
        why: settledWhy(scaleOut.settings.adminMaxInstances, `what ${server} holds`),
        exact: true,
      };
    case "gateway": {
      // At the login's limit the server is not what bounds the gateway.
      const held =
        scaleOut.gatewayMaxInstances >= GATEWAY_ROLE_INSTANCE_LIMIT
          ? `what the gateway's database login has room for: public_role's CONNECTION LIMIT is ${GATEWAY_ROLE_CONNECTION_LIMIT}`
          : `what ${server} holds next to the admin`;
      return {
        count: scaleOut.gatewayMaxInstances,
        why: settledWhy(scaleOut.settings.gatewayMaxInstances, held),
        exact: true,
      };
    }
    case "staging-gateway":
      return {
        count: scaleOut.stagingGatewayMaxInstances,
        why: "staging serves the team",
        exact: false,
      };
    case "mcp-auth-proxy":
      return null;
  }
}

/** `N instance(s)`. */
function instances(count: number): string {
  return `${count} instance${count === 1 ? "" : "s"}`;
}

/**
 * What one setting's roll means, for the note; null when nothing about it
 * changes for the Owner.
 *
 * @param unset what a service without the setting ran with, e.g. "which is 10".
 */
function settingNote(
  what: string,
  setting: SettledSetting,
  unit: (n: number) => string,
  unset: string,
): string | null {
  if (setting.was === setting.value) return null;
  if (setting.how === "over") {
    return `${what} was set outside Caelo to ${setting.was}, more than the database server holds: now ${unit(setting.value)}`;
  }
  const before = setting.was === null ? `none set before, ${unset}` : `${setting.was} before`;
  return `${what}: ${unit(setting.value)} (${before})`;
}

/**
 * What this roll changes for the connection budget, in the Owner's terms:
 * the admin's instances and pools and the visitor gateway's instances.
 * Null when nothing changes.
 *
 * It says only what holds afterwards: a value Caelo sets follows the
 * database server at every update, up as well as down, so a larger machine
 * type does bring more; a value set outside Caelo stays as it is.
 */
function budgetNote(budget: AppRollBudget): string | null {
  const { database, scaleOut } = budget;
  const { settings } = scaleOut;
  const connections = (n: number) => `${n}`;
  const notes = [
    settingNote(
      "the admin's maximum",
      settings.adminMaxInstances,
      instances,
      "which is Cloud Run's 100",
    ),
    settingNote("the admin's cms_admin pool", settings.adminPool, connections, "which is 10"),
    settingNote(
      "the admin's cms_public pool",
      settings.adminPublicPool,
      connections,
      "which is 10",
    ),
    settingNote(
      "the visitor gateway's maximum",
      settings.gatewayMaxInstances,
      instances,
      "which is Cloud Run's 100",
    ),
  ].filter((n): n is string => n !== null);
  if (notes.length === 0) return null;
  const all = Object.values(settings);
  // Only a server whose memory is the limit gets more from a larger one,
  // and only for the values Caelo sets.
  const grows =
    scaleOut.tier?.limitedBy === "memory" && all.some((s) => s.owner === "caelo")
      ? ` Caelo sets these from the database server's size at every update, so a larger machine type brings more at the next one. ${TIER_CHANGE_CAVEAT}`
      : "";
  const yours = all.some((s) => s.owner === "operator")
    ? " A value set outside Caelo that the server holds stays as it is."
    : "";
  return `this update brings the services to the connection budget of their database server (${database.tier}, ${database.memory.memoryMb} MB, max_connections ${database.maxConnections}): ${notes.join("; ")}.${grows}${yours}`;
}

/** Env the converge half adds to, or keeps out of, the rolls ({@link AppRollHooks.afterMigrations}). */
export interface EnvAdjustments {
  /** Contract vars to leave exactly as the services have them. */
  readonly leaveUntouched?: readonly string[];
  /**
   * Vars outside the env contract the rolls set too — #806's remote-MCP
   * identity env, which only the converge (operator identity) can resolve.
   */
  readonly extraEnv?: Readonly<Partial<Record<RollSlug, readonly CloudRunEnvVar[]>>>;
  /**
   * #1338 — the database host the converge moved the services onto (the
   * Cloud SQL instance's DNS name, cloudsql-tls.ts).
   */
  readonly databaseHost?: string;
}

function planEnv(
  install: AppRollInstall,
  services: readonly ServicePlan[],
  adjust: EnvAdjustments,
  budget: AppRollBudget,
) {
  const deployed = Object.fromEntries(
    services.map((s) => [s.slug, { serviceName: s.serviceName, liveEnv: s.liveEnv }]),
  ) as Record<RollSlug, DeployedService>;
  // #1463, #1772 — the pool env is the stacks', outside the contract: it
  // used to reach an install only through `pulumi up`, so an install from
  // before the budget never got it. The gateways' does not depend on the
  // scale-out; the admin's comes from the budget of the server as it runs.
  const extraEnv = {
    ...adjust.extraEnv,
    admin: [...(adjust.extraEnv?.admin ?? []), ...budget.scaleOut.env.admin],
    gateway: [...(adjust.extraEnv?.gateway ?? []), ...GATEWAY_POOL_ENV],
    "staging-gateway": [...(adjust.extraEnv?.["staging-gateway"] ?? []), ...GATEWAY_POOL_ENV],
  };
  return planContractEnv(
    {
      provider: install.provider,
      projectId: install.projectId,
      env: install.env,
      domain: install.domain,
      region: install.region,
      stagingHost: install.stagingHost,
    },
    deployed,
    {
      leaveUntouched: adjust.leaveUntouched ?? [],
      extraEnv,
      ...(adjust.databaseHost ? { databaseHost: adjust.databaseHost } : {}),
    },
  );
}

/**
 * The plan with the converge's adjustments: vars left exactly as the
 * services have them (they point at something a converge step could not set
 * up) and vars outside the contract the rolls set too.
 */
export function adjustingEnv(plan: AppRollPlan, adjust: EnvAdjustments): AppRollPlan {
  const extra = Object.values(adjust.extraEnv ?? {}).some((v) => (v?.length ?? 0) > 0);
  if ((adjust.leaveUntouched?.length ?? 0) === 0 && !extra && !adjust.databaseHost) return plan;
  // A roll that keeps the configuration (a stepping stone) adjusts none.
  if (plan.keepConfiguration) return plan;
  const env = planEnv(plan.install, plan.services, adjust, plan.budget);
  if (!env.ok) return plan;
  return {
    ...plan,
    databaseHostPending: env.databaseHostPending,
    services: plan.services.map((s) => ({
      ...s,
      envFlags: env.services[s.slug].flags,
      envChanges: env.services[s.slug].changes,
    })),
  };
}

/** Print what the plan will change, one line per change. */
export function reportPlan(plan: AppRollPlan, reporter: UpgradeReporter): void {
  for (const w of plan.warnings) reporter.warn(w);
  for (const s of plan.services) {
    for (const c of s.volumeChanges) reporter.info(`${s.slug} volumes: ${c}`);
    for (const c of s.resourceChanges) reporter.info(`${s.slug} resources: ${c}`);
    for (const c of s.envChanges) {
      reporter.info(
        `${s.slug} env ${c.name}: ${c.from === undefined ? "(unset)" : c.from} → ${c.to === undefined ? "(removed)" : c.to}`,
      );
    }
  }
}

/** Converge steps that must sit between app-roll steps (none for the upgrader job). */
export interface AppRollHooks {
  /**
   * After migrations, before any service rolls. Returns the contract env
   * vars the rolls must leave untouched because what they point at could
   * not be set up; `ok: false` aborts the upgrade (nothing rolled yet).
   */
  afterMigrations?(): Promise<
    | ({ readonly ok: true; readonly leaveUntouched: readonly string[] } & Pick<
        EnvAdjustments,
        "extraEnv" | "databaseHost"
      >)
    | { readonly ok: false }
  >;
  /** Right before `slug` rolls; `ok: false` aborts and rolls back what rolled. */
  beforeRoll?(
    slug: RollSlug,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
  /** After `slug` went back to its prior revision (or its roll failed). */
  afterRollback?(slug: RollSlug): Promise<void>;
}

export interface AppRollDeps {
  readonly run: GcloudRunner;
  readonly sleep?: Sleep;
  readonly reporter: UpgradeReporter;
  /** Runs both migration targets with `imageRef` (the NEW admin image). */
  readonly migrate: (
    imageRef: string,
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  /** The deep health check, or null when the operator explicitly skipped it. */
  readonly health: HealthProbe | null;
  /** Persist the digests now serving (install.json, stack config, …). */
  readonly recordDigests: (digests: ImageDigests) => Promise<void>;
}

export interface AppRollInput {
  readonly plan: AppRollPlan;
  /**
   * The backup taken before this roll. Required: migrations never run
   * without a backup to go back to.
   */
  readonly backup: SqlBackup;
  /** The release version rolled to, when known (`0.11.0`; null for a channel tag). */
  readonly targetVersion: string | null;
  /**
   * Whether the release's migrations are contract-type (destructive for the
   * previous release; from the signed release manifest). null = unknown.
   */
  readonly migrationsContract: boolean | null;
}

export type AppRollPhase = "health-baseline" | "migrations" | "converge" | "roll" | "health";

export type AppRollResult =
  | { readonly ok: true; readonly digests: ImageDigests }
  | {
      readonly ok: false;
      readonly phase: AppRollPhase;
      /** Whether migrations ran before the failure (the backup matters then). */
      readonly migrated: boolean;
      /**
       * Whether services had rolled and EVERY one of them was pinned back to
       * the revision that served before — i.e. the previous release serves
       * again. False when nothing had rolled, or when a pin failed (then a
       * person must pin it; the reporter named which).
       */
      readonly rolledBack: boolean;
    };

/** Run the app-roll. See the file comment for the sequence. */
export async function executeAppRoll(
  input: AppRollInput,
  hooks: AppRollHooks,
  deps: AppRollDeps,
): Promise<AppRollResult> {
  const { reporter: r, run } = deps;
  const { install } = input.plan;
  let plan = input.plan;
  /** Set by {@link rollBack}: null until one ran with services to restore. */
  let rollbackOk: boolean | null = null;
  const fail = (phase: AppRollPhase, migrated: boolean): AppRollResult => ({
    ok: false,
    phase,
    migrated,
    rolledBack: rollbackOk === true,
  });

  // A probe that cannot reach the install now would only fail after the
  // migrations, and roll a healthy release back.
  if (deps.health) {
    const s = r.step("Checking the health check can reach admin + gateway...");
    const base = await deps.health
      .baseline((reason) => s.progress(reason))
      .catch((e: unknown) => ({
        ok: false as const,
        error: e instanceof Error ? e.message : String(e),
      }));
    if (!base.ok) {
      s.failed(`Health check can't reach the install: ${base.error}`);
      r.warn(
        "No migrations ran and no traffic moved. Fix the access problem, or re-run with --skip-health-check to roll with Cloud Run's readiness check only.",
      );
      return fail("health-baseline", false);
    }
    s.done(`Health check reaches the install (${base.detail})`);
  } else {
    r.warn("--skip-health-check set — the new revisions get Cloud Run's readiness check only.");
  }

  // #1338 — the new images refuse a database URL without verify-full, and
  // only a converge can move the services off the instance's IP. Without
  // one (the in-cloud upgrader) the roll stops before it changes anything.
  if (plan.databaseHostPending && !hooks.afterMigrations) {
    r.error(
      "The services still dial the Cloud SQL instance's IP address. This release connects with verify-full TLS, which needs the instance's DNS name: run the converge first (Settings → Updates installs it as a cloud-setup release, or `cms-provision upgrade` from a terminal).",
    );
    r.warn("No migrations ran and no traffic moved.");
    return fail("migrations", false);
  }

  // Migrations BEFORE any traffic moves, with the NEW admin image: the old
  // image does not carry the release's migration files (v0.9.2).
  const admin = plan.services.find((s) => s.slug === "admin") as RollPlan;
  const sMig = r.step("Applying DB migrations (idempotent)...");
  const mig = await deps.migrate(admin.imageRef);
  if (!mig.ok) {
    sMig.failed(`Migrations failed (${mig.error ?? "unknown"}). Aborting upgrade.`);
    r.warn(
      `No traffic was shifted. Inspect the Cloud Run Job logs:\n  gcloud logging read 'resource.type=cloud_run_job AND resource.labels.job_name=~"caelo-migrate-.*"' --project=${install.projectId} --limit=50\n${restoreHint(input, "if a migration left the schema half-applied")}`,
    );
    return fail("migrations", true);
  }
  sMig.done("Migrations applied");

  if (hooks.afterMigrations) {
    const converged = await hooks.afterMigrations();
    if (!converged.ok) return fail("converge", true);
    plan = adjustingEnv(plan, {
      leaveUntouched: converged.leaveUntouched,
      ...(converged.extraEnv ? { extraEnv: converged.extraEnv } : {}),
      ...(converged.databaseHost ? { databaseHost: converged.databaseHost } : {}),
    });
  }
  if (plan.databaseHostPending) {
    r.error(
      "The converge did not move the services onto the Cloud SQL instance's DNS name, so the new revisions could not reach the database with verify-full TLS (#1338). Nothing rolled; fix the database TLS step above and re-run.",
    );
    return fail("converge", true);
  }

  const rolled: RollPlan[] = [];
  /** Jobs this roll moved onto the admin's image (#875, #1217), with their prior image. */
  const movedJobs: { readonly name: string; readonly label: string; readonly prior: string }[] = [];
  const rollBack = async (alsoCurrent?: RollPlan): Promise<void> => {
    for (const j of movedJobs) {
      const back = await setJobImage(run, install, j.name, j.prior);
      if (back.ok) r.info(`  ${j.label} image restored to ${j.prior.slice(-19)}`);
      else
        r.error(
          `  ${j.label} rollback FAILED (${back.error}) — set its image to ${j.prior} by hand`,
        );
    }
    const services = alsoCurrent ? [...rolled, alsoCurrent] : rolled;
    if (services.length === 0) return;
    r.warn(`Rolling back ${services.length} service(s) to the revisions that served before...`);
    rollbackOk = true;
    for (const p of [...services].reverse()) {
      const ok = await pinTraffic(
        run,
        install.projectId,
        install.region,
        p.serviceName,
        p.priorRevision,
      );
      if (ok) r.info(`  ${p.slug} traffic restored to ${p.priorRevision}`);
      else {
        rollbackOk = false;
        r.error(`  ${p.slug} rollback FAILED — pin ${p.priorRevision} by hand`);
      }
      await hooks.afterRollback?.(p.slug);
    }
  };

  for (const p of plan.services) {
    const s = r.step(`Rolling ${p.slug} → ${p.digest.slice(0, 19)}...`);
    const before = (await hooks.beforeRoll?.(p.slug)) ?? { ok: true as const };
    if (!before.ok) {
      s.failed(before.error);
      await rollBack();
      return fail("roll", true);
    }
    const upd = await rollService(
      serviceRollArgs({
        serviceName: p.serviceName,
        region: install.region,
        projectId: install.projectId,
        imageRef: p.imageRef,
        serviceAccount: rollServiceAccount(p.slug, install.projectId, install.env),
        envFlags: p.envFlags,
        resourceFlags: p.resourceFlags,
        volumeFlags: p.volumeFlags,
      }),
      { run, ...(deps.sleep ? { sleep: deps.sleep } : {}) },
    );
    if (!upd.ok) {
      s.failed(`Failed: ${upd.stderr.trim()}`);
      // The failed update created no serving revision; only undo what the
      // hook changed for it, then the services that rolled before.
      await hooks.afterRollback?.(p.slug);
      await rollBack();
      return fail("roll", true);
    }
    // `update --image` only moves traffic when the service has no explicit
    // traffic config — but a rollback pins traffic to the prior revision,
    // and that pin survives later updates. Moving traffic to latest on
    // every roll is idempotent and un-pins services an earlier failed
    // upgrade left pinned.
    const flip = await run([
      "run",
      "services",
      "update-traffic",
      p.serviceName,
      "--region",
      install.region,
      "--project",
      install.projectId,
      "--to-latest",
      "--quiet",
    ]);
    if (!flip.ok) {
      s.failed(`Traffic flip to latest failed: ${flip.stderr.trim()}`);
      await rollBack(p);
      return fail("roll", true);
    }
    if (!(await findServiceUrl(run, install.projectId, install.region, p.serviceName))) {
      s.failed(`Could not resolve the service URL for ${p.slug} — rolling back`);
      await rollBack(p);
      return fail("roll", true);
    }
    s.done(`${p.slug} rolled to ${p.digest.slice(0, 19)}...`);
    rolled.push(p);
  }

  // #875 / #1217 — the audit and capture jobs run the admin's image; they
  // follow the admin. A failure here does not undo the release: the job then
  // refuses with the version mismatch and the fix, until the next upgrade
  // moves it.
  for (const job of adminImageJobs(install.env)) {
    const sJob = r.step(`Moving the ${job.label} onto the admin's image...`);
    const described = await describeJobImage(run, install, job.name);
    const prior = described.ok ? described.image : null;
    if (!described.ok) {
      sJob.warned(
        `Could not read the ${job.label} (${described.error}); ${job.lagging} until the next upgrade moves it.`,
      );
    } else if (!prior) {
      sJob.warned(
        `The install has no ${job.label} yet; ${job.lagging} until \`cms-provision upgrade\` sets it up.`,
      );
    } else if (prior === admin.imageRef) {
      sJob.done(`The ${job.label} is already on the admin's image`);
    } else {
      const moved = await setJobImage(run, install, job.name, admin.imageRef);
      if (moved.ok) {
        movedJobs.push({ name: job.name, label: job.label, prior });
        sJob.done(`The ${job.label} is on ${admin.digest.slice(0, 19)}...`);
      } else {
        sJob.warned(
          `The ${job.label} was not moved (${moved.error}); ${job.lagging} until the next upgrade moves it.`,
        );
      }
    }
  }

  if (deps.health) {
    const s = r.step("Deep health check (database, migrations, version)...");
    // A probe that throws is a failed check: roll back, never leave the
    // new revisions serving unverified.
    const deep = await deps.health.deep({ version: input.targetVersion }).catch((e: unknown) => ({
      ok: false as const,
      error: e instanceof Error ? e.message : String(e),
    }));
    if (!deep.ok) {
      s.failed(`Deep health check failed: ${deep.error}`);
      await rollBack();
      r.warn(restoreHint(input, "if the previous release now fails against the migrated schema"));
      return fail("health", true);
    }
    s.done(`Healthy: ${deep.detail}`);
  }

  const digestOf = (slug: RollSlug) =>
    (plan.services.find((s) => s.slug === slug) as RollPlan).digest;
  const digests: ImageDigests = {
    admin: digestOf("admin"),
    gateway: digestOf("gateway"),
    "mcp-auth-proxy": digestOf("mcp-auth-proxy"),
  };
  await deps.recordDigests(digests);
  return { ok: true, digests };
}

/**
 * The restore hint after migrations ran and the roll failed. Expand-only
 * migrations leave a schema the previous release still runs on, so restoring
 * is only advised outright for contract-type migrations.
 */
function restoreHint(input: AppRollInput, when: string): string {
  const cmd = restoreCommand(input.backup);
  if (input.migrationsContract === true) {
    return `This release's migrations are contract-type: the previous release may not work against the migrated schema. Restore the pre-upgrade backup ${input.backup.backupId} (overwrites all data written since):\n  ${cmd}`;
  }
  return `Pre-upgrade backup: ${input.backup.backupId}. Restore it only ${when} (overwrites all data written since):\n  ${cmd}`;
}
