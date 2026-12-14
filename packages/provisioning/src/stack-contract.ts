// SPDX-License-Identifier: MPL-2.0

/**
 * What a GCP install looks like, declared once for both ways of producing
 * one: the Pulumi stacks (`stacks/gcp`, `stacks/gcp-firebase`) for new
 * installs and `pulumi up`, and `cms-provision upgrade` (stack-converge.ts)
 * for existing installs, which rolls images through gcloud without running
 * Pulumi.
 *
 * Before this contract, everything added to the stacks after an install was
 * created never reached that install: `CAELO_SITE_URL` (so `site_base_url`
 * stayed unset and Stage failed), the run SA's `run.viewer` on the gateway
 * (Firebase Hosting deploys 403'd), the telemetry roles, the one-year CDN
 * TTLs. Three parts close that gap:
 *
 *   - {@link adminEnvContract} / {@link gatewayEnvContract}: the complete
 *     env of the two Cloud Run services — plain values and Secret Manager
 *     references. The stacks deploy them as the Cloud Run `envs`; upgrade
 *     applies them (`--update-env-vars` / `--update-secrets`) in the same
 *     `services update` that rolls the image.
 *   - {@link stackIamInvariants} + {@link STATIC_CDN_POLICY}: the IAM
 *     bindings and CDN settings upgrade ensures with gcloud.
 *   - {@link STACK_IAM_NOT_ENSURED}: bindings upgrade deliberately leaves to
 *     Pulumi, each with the reason. The parity test
 *     (stack-contract-parity.test.ts) fails when a stack declares an IAM
 *     binding that is in neither list, so a new binding cannot ship without
 *     a decision about existing installs.
 *
 * No secret value is ever a plain env var: database URLs carry no password
 * (the apps add it from the `<NAME>_PASSWORD` var, @caelo-cms/shared
 * `databaseUrlFromEnv`), and every secret is a `secretKeyRef` to Secret
 * Manager. Anyone with `run.services.get` sees secret names, never values.
 *
 * Pure module — the stacks import it from `dist/`.
 */

import {
  CLOUD_SQL_CA_BUNDLE,
  GATEWAY_REFRESH_ACCOUNT_ENV,
  isIpLiteral,
  verifyFullQuery,
} from "@caelo-cms/shared";
import { z } from "zod";
import type { SupportedProvider } from "./adapter.js";
import {
  COLLECTIONS_LIVE_STORE_ENV,
  COLLECTIONS_STAGING_STORE_ENV,
  gcpCollectionStore,
} from "./collection-stores.js";
import {
  auditJobResource,
  captureJobResource,
  convergeJobResource,
  gatewayServiceAccountEmail,
  gcpBucketName,
  gcpNamePrefix,
  gcpSecretId,
  mcpAuthProxyServiceAccountEmail,
  mcpIapServiceAccountEmail,
  operatorAccessJobResource,
  renderJobResource,
  runServiceAccountEmail,
  STATIC_BUCKET_METADATA_ROLE,
  schedulerServiceAccountEmail,
  stagingGatewayServiceAccountEmail,
  staticPublisherServiceAccountId,
  upgraderJobResource,
} from "./gcp-names.js";
import { reportingJobAdminEnv } from "./reporting-job-catalog.js";

export type GcpProvider = "gcp" | "gcp-firebase";
/**
 * The install's Cloud Run services, by role: the admin, the visitor data
 * gateway, (#1330) the staging gateway — the same image as the live one,
 * gate on, serving the staged build and staging's own data
 * (`cms_public_staging`) — and (#1328) the MCP-Auth-Proxy — remote MCP's
 * sign-in broker and its forwarder to the IAP-protected admin, a service of
 * its own so a hole in a visitor handler can never reach the operators'
 * Google tokens. Which deployed service plays which role is
 * {@link cloudRunServicePrefix}.
 */
export type CloudRunSlug = "admin" | "gateway" | "staging-gateway" | "mcp-auth-proxy";

/** Every {@link CloudRunSlug}, in roll order: the admin first, the proxy last. */
export const CLOUD_RUN_SLUGS: readonly CloudRunSlug[] = [
  "admin",
  "gateway",
  "staging-gateway",
  "mcp-auth-proxy",
];

/** The release images the Cloud Run services run (one per image, not per service). */
export type ServiceImageName = "admin" | "gateway" | "mcp-auth-proxy";

/** Every {@link ServiceImageName}, in roll order. */
export const SERVICE_IMAGE_NAMES: readonly ServiceImageName[] = [
  "admin",
  "gateway",
  "mcp-auth-proxy",
];

/**
 * The release image each service runs: the staging gateway runs the live
 * gateway's image (#1330 — one image, its environment decides what it
 * serves), every other service its own.
 */
export const SERVICE_IMAGE: Readonly<Record<CloudRunSlug, ServiceImageName>> = {
  admin: "admin",
  gateway: "gateway",
  "staging-gateway": "gateway",
  "mcp-auth-proxy": "mcp-auth-proxy",
};

/**
 * The name prefix of the Cloud Run service that plays `slug` on an install
 * (Pulumi suffixes the names it generates; the services named explicitly,
 * {@link fixedCloudRunServiceName}, match their prefix exactly).
 *
 * One asymmetry, decided as E13 (a) of the gateway hardening plan (#763):
 * on `gcp-firebase` the MCP-Auth-Proxy is the service that was the gateway
 * before #1328. Its `run.app` URL is the remote-MCP address every connector
 * in claude.ai / ChatGPT holds, and the Google sign-in client's registered
 * redirect URI points at it; neither can move without the Owner
 * re-connecting every client and editing the OAuth client by hand. So that
 * service keeps its name and becomes the proxy, and the visitor gateway is
 * the new `caelo-<env>-data-gateway` (the Firebase `/api/**` rewrite the
 * publisher writes follows the admin's `CAELO_GATEWAY_SERVICE`). On `gcp`
 * the MCP address is the site's own host behind the load balancer, so no
 * service name is pinned there and the proxy is the new service.
 *
 * #1330 — the staging gateway is `caelo-<env>-staging-gateway` on both
 * providers, created by the CLI (staging-gateway-setup.ts) under that fixed
 * name.
 *
 * No prefix is a prefix of another (`…-gateway` does not prefix
 * `…-data-gateway` or `…-staging-gateway`), so a `metadata.name~^<prefix>`
 * lookup finds one role.
 */
export function cloudRunServicePrefix(
  provider: GcpProvider,
  env: string,
  slug: CloudRunSlug,
): string {
  const prefix = gcpNamePrefix(env);
  if (slug === "admin") return `${prefix}-admin`;
  if (slug === "staging-gateway") return `${prefix}-staging-gateway`;
  if (provider === "gcp-firebase") {
    return slug === "gateway" ? `${prefix}-data-gateway` : `${prefix}-gateway`;
  }
  return slug === "gateway" ? `${prefix}-gateway` : `${prefix}-mcp-auth-proxy`;
}

/**
 * The exact name of a service that is created under a fixed name (#1328):
 * the `gcp-firebase` data gateway, the `gcp` MCP-Auth-Proxy and (#1330) the
 * staging gateway on both. Fixed, not
 * Pulumi-suffixed, because the converge creates them on existing installs
 * with gcloud, and the stack's next `pulumi up` must then find the same
 * service instead of creating a second one. Null for the services Pulumi
 * has always auto-named.
 */
export function fixedCloudRunServiceName(
  provider: GcpProvider,
  env: string,
  slug: CloudRunSlug,
): string | null {
  const fixed =
    slug === "staging-gateway" ||
    (provider === "gcp-firebase" && slug === "gateway") ||
    (provider === "gcp" && slug === "mcp-auth-proxy");
  return fixed ? cloudRunServicePrefix(provider, env, slug) : null;
}

/**
 * One container env var, in the shape Pulumi's `gcp.cloudrunv2.Service`
 * `envs` accepts. `V` is the value type: `pulumi.Input<string>` in the
 * stacks, `string` in upgrade.
 */
export type CloudRunEnvVar<V = string> =
  | { readonly name: string; readonly value: V }
  | {
      readonly name: string;
      readonly valueSource: {
        readonly secretKeyRef: { readonly secret: V; readonly version: string };
      };
    };

/** Install metadata every service's env derives from. */
export interface ServiceEnvInputs {
  readonly provider: GcpProvider;
  readonly projectId: string;
  /** Pulumi stack name (`production`). */
  readonly env: string;
  /** Install domain; the public site is served at its apex. */
  readonly domain: string;
  readonly region: string;
  /**
   * #650 — the protected staging site's host: the install's setting (the
   * wizard's answer / `--staging-domain`, {@link defaultStagingHost} when
   * the install predates it). Seeds the admin's staging host setting.
   */
  readonly stagingHost: string;
}

/** The password-less connection URLs of the install's Cloud SQL databases. */
export interface DatabaseUrls<V = string> {
  /** admin_role on cms_admin — the admin's primary pool. */
  readonly admin: V;
  /** admin_role on cms_public — the admin's second pool (DDL, migrations). */
  readonly publicAdmin: V;
  /**
   * public_role on cms_public — the gateway's only pool. The gateway has no
   * cms_admin login (#635, CLAUDE.md §2): what it needs from authoring
   * state the admin publishes into cms_public.
   */
  readonly public: V;
  /**
   * #1329 — admin_role on cms_public_staging: the admin's third pool, for
   * the staging database's plugin schemas and its half of the projection.
   */
  readonly publicStagingAdmin: V;
  /**
   * #1329 — public_staging_role on cms_public_staging, the staging
   * gateway's only pool (served from P3b-2 on). It reaches no live data.
   */
  readonly publicStaging: V;
}

/** Port Cloud SQL Postgres listens on (private IP). */
const DATABASE_PORT = 5432;

/**
 * Password-less connection URLs for a Cloud SQL instance at `host`. The
 * password reaches the apps separately, as a Secret Manager reference
 * ({@link SERVICE_SECRET_ENV}).
 *
 * TLS is `verify-full` against Google's Cloud SQL shared-CA bundle, which
 * every image carries (#1338, shared database-tls.ts). The shared CA's
 * server certificate names the instance's DNS name and no IP, so `host`
 * must be that name (cloudsql-tls.ts resolves it in the VPC); an IP is
 * refused here rather than producing URLs no connection can verify.
 *
 * @throws Error when `host` is an IP literal
 */
export function databaseUrls(host: string): DatabaseUrls {
  if (isIpLiteral(host)) {
    throw new Error(
      `the Cloud SQL host is the IP address ${host}, but verify-full connections must use the instance's DNS name (its certificate names no IP, #1338). The converge moves the services onto it: run \`cms-provision upgrade\`.`,
    );
  }
  const url = (role: string, db: string) =>
    `postgresql://${role}@${host}:${DATABASE_PORT}/${db}?${verifyFullQuery(CLOUD_SQL_CA_BUNDLE)}`;
  return {
    admin: url("admin_role", "cms_admin"),
    publicAdmin: url("admin_role", "cms_public"),
    public: url("public_role", "cms_public"),
    publicStagingAdmin: url("admin_role", "cms_public_staging"),
    publicStaging: url("public_staging_role", "cms_public_staging"),
  };
}

/**
 * #1338 — the Cloud SQL server CA mode every install runs: Google's shared
 * CA. Its server certificate carries the instance's DNS name, so a client
 * can verify the host (`sslmode=verify-full`). The default per-instance CA
 * names no host a private-IP client can dial ("The SAN field contains the
 * hostname (DNS name of the instance) only for instances enabled with
 * Private Service Connect" — docs.cloud.google.com/sql/docs/postgres/authorize-ssl).
 * An instance moves from per-instance to shared, never back.
 */
export const CLOUD_SQL_SERVER_CA_MODE = "GOOGLE_MANAGED_CAS_CA";

/** #1338 — Cloud SQL refuses unencrypted connections: every client uses verify-full. */
export const CLOUD_SQL_SSL_MODE = "ENCRYPTED_ONLY";

/** The `dnsNames[].connectionType` of the name a private-services-access client dials. */
export const CLOUD_SQL_PSA_CONNECTION_TYPE = "PRIVATE_SERVICES_ACCESS";

/**
 * The private Cloud DNS zone that resolves the instance's DNS name to its
 * private IP inside the install's VPC. Cloud SQL assigns the name but does
 * not resolve it: "create the DNS record in a private DNS zone in the
 * corresponding Virtual Private Cloud (VPC) network"
 * (docs.cloud.google.com/sql/docs/postgres/configure-ssl-instance). The zone
 * is the name itself, holding its one A record.
 */
export function cloudSqlDnsZoneName(env: string): string {
  return `${gcpNamePrefix(env)}-pg-dns`;
}

/**
 * The DNS name a private-IP client dials, from an instance's `dnsNames`,
 * lower-case and without the trailing dot. Null when the instance has none
 * (a per-instance-CA instance before its move to the shared CA).
 */
export function cloudSqlPrivateDnsName(
  dnsNames: readonly { readonly name?: string; readonly connectionType?: string }[] | undefined,
): string | null {
  const entry = (dnsNames ?? []).find((d) => d.connectionType === CLOUD_SQL_PSA_CONNECTION_TYPE);
  const name = entry?.name?.replace(/\.$/, "").toLowerCase();
  return name ? name : null;
}

/** The database URL vars each service carries (the env contract below sets them). */
export const DATABASE_URL_VARS = {
  admin: ["ADMIN_DATABASE_URL", "PUBLIC_ADMIN_DATABASE_URL", "PUBLIC_STAGING_ADMIN_DATABASE_URL"],
  gateway: ["PUBLIC_DATABASE_URL"],
  // #1330 — public_staging_role on cms_public_staging, its only login.
  "staging-gateway": ["PUBLIC_DATABASE_URL"],
  // #1328 — no database login at all. On gcp-firebase the service still
  // carries the gateway's URL until its roll removes it with the rest of
  // the gateway env (RETIRED_SERVICE_ENV), so the TLS step leaves it alone.
  "mcp-auth-proxy": [],
} as const;

/** What a running service's env derives from: install metadata + the database. */
export interface RuntimeEnvInputs<V = string> extends ServiceEnvInputs {
  /** From the Cloud SQL private IP — an Output in the stacks. */
  readonly databaseUrls: DatabaseUrls<V>;
}

/**
 * What the admin's env derives from. Most values come from install metadata;
 * the few Pulumi generates (database host, Firebase site id, the gateway's
 * auto-named Cloud Run service) are passed in — as Outputs by the stack, as
 * discovered strings by upgrade.
 */
export type AdminEnvInputs<V = string> =
  | (RuntimeEnvInputs<V> & { readonly provider: "gcp" })
  | (RuntimeEnvInputs<V> & {
      readonly provider: "gcp-firebase";
      readonly firebaseSiteId: V;
      /** #1330 — the second Hosting site that serves the staging host (gcp-names.ts firebaseStagingSiteId). */
      readonly firebaseStagingSiteId: V;
      readonly gatewayService: V;
    });

/** The public site's base URL, as the admin seeds `site_base_url` from it (#551). */
export function publicSiteUrl(domain: string): string {
  return `https://${domain}`;
}

/**
 * #650 — the staging host an install gets when the operator names none.
 * Same rule as @caelo-cms/shared `defaultStagingHost` (the stacks load this
 * module from `dist/` without the shared package, hence the local copy).
 */
export function defaultStagingHost(domain: string): string {
  return `staging.${domain.trim().toLowerCase().replace(/\.$/, "")}`;
}

/** Env var the admin seeds its staging host setting from. */
export const STAGING_HOST_ENV = "CAELO_STAGING_HOST";

/** #1330 — env var naming the gcp-firebase staging Hosting site on the admin. */
export const FIREBASE_STAGING_SITE_ENV = "CAELO_FIREBASE_STAGING_SITE";

/**
 * The admin env var naming the MCP service account (issue #37). `upgrade`
 * leaves it untouched when it could not set that account up.
 */
export const MCP_ENV_VAR = "CAELO_MCP_IAP_SERVICE_ACCOUNT";

/**
 * The admin env var naming the operator-access sync job. `upgrade` leaves it
 * untouched when it could not set the job up.
 */
export const OPERATOR_ACCESS_JOB_ENV_VAR = "CAELO_OPERATOR_ACCESS_JOB";

/**
 * The admin env var naming the upgrader job (#696) — what Settings →
 * Updates' "Install update" starts. `upgrade` leaves it untouched when it
 * could not set the job up.
 */
export const UPGRADER_JOB_ENV_VAR = "CAELO_UPGRADER_JOB";

/**
 * The admin env var naming the converge job (#819) — what "Install update"
 * starts for a release that changes the cloud setup. `upgrade` leaves it
 * untouched when it could not set the job up.
 */
export const CONVERGE_JOB_ENV_VAR = "CAELO_CONVERGE_JOB";

/**
 * #875 — the admin env vars naming the parallel quality-audit job and the
 * bucket its tasks write results into (admin-core quality/
 * gcp-audit-launcher.ts). `upgrade` leaves them untouched when it could not
 * set the job up.
 */
export const AUDIT_JOB_ENV_VAR = "CAELO_AUDIT_JOB";
export const AUDIT_RESULTS_BUCKET_ENV_VAR = "CAELO_AUDIT_RESULTS_BUCKET";

/**
 * #1217 — the admin env vars naming the capture job, the bucket it hands
 * inputs and results through, and the media bucket whose objects the admin
 * signs read URLs for (admin-core capture/capture-backend.ts). `upgrade`
 * leaves the first two untouched when it could not set the job up.
 */
export const CAPTURE_JOB_ENV_VAR = "CAELO_CAPTURE_JOB";
export const CAPTURE_BUCKET_ENV_VAR = "CAELO_CAPTURE_BUCKET";
export const MEDIA_BUCKET_ENV_VAR = "CAELO_MEDIA_BUCKET";

/**
 * Epic #1872 — the admin env vars naming the render job (a Stage's pages
 * render in its tasks) and the pipeline bucket a run's objects live in
 * (admin-core stage/pipeline/install-backend.ts). `upgrade` leaves them
 * untouched when it could not set the job up.
 */
export const RENDER_JOB_ENV_VAR = "CAELO_RENDER_JOB";
export const PIPELINE_BUCKET_ENV_VAR = "CAELO_PIPELINE_BUCKET";

/**
 * #1359, #1360, #1574, epic #1644 — each reporting job's pair of admin env
 * vars (the job, and the one service account whose reports the admin takes
 * for it) is its catalog entry's (reporting-job-catalog.ts
 * `REPORTING_JOB_CATALOG`); {@link adminEnvContract} sets every entry's.
 */

/**
 * #1140 — the admin env var naming the service account of the scheduler
 * tick (scheduler-setup.ts): the one IAP identity the admin's
 * `/api/internal/scheduler/tick` accepts. `upgrade` leaves it untouched when
 * it could not set the tick up.
 */
export const SCHEDULER_SERVICE_ACCOUNT_ENV_VAR = "CAELO_SCHEDULER_SERVICE_ACCOUNT";

/**
 * #1140 — how often the one scheduler job calls the admin's tick, in
 * minutes (the `schedulerIntervalMinutes` install knob). Each task's own
 * cadence lives in the admin's due-table; this only bounds how soon a due
 * task runs. 1 is Cloud Scheduler's floor; above 15 Cloud Run has stopped
 * the idle admin, so every tick would pay a cold start without saving
 * anything (maintainer decision on #1140, 2026-10-26).
 */
export const SCHEDULER_INTERVAL_MINUTES = { default: 5, min: 1, max: 15 } as const;

/**
 * Parse the `schedulerIntervalMinutes` knob. Undefined (not configured) is
 * the default; anything else must be an integer in the bounds — an
 * out-of-range or non-numeric value throws (CLAUDE.md §2: no silent
 * substitute).
 *
 * @param raw - the configured value (CLI flag, Pulumi config, install.json).
 * @param source - names where the value came from, for the error.
 */
export function parseSchedulerIntervalMinutes(
  raw: string | number | undefined,
  source = "schedulerIntervalMinutes",
): number {
  if (raw === undefined || raw === "") return SCHEDULER_INTERVAL_MINUTES.default;
  const n = typeof raw === "number" ? raw : /^\s*\d+\s*$/.test(raw) ? Number(raw) : Number.NaN;
  const { min, max } = SCHEDULER_INTERVAL_MINUTES;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(
      `${source} ${JSON.stringify(raw)} is not a whole number of minutes between ${min} and ${max} (default ${SCHEDULER_INTERVAL_MINUTES.default})`,
    );
  }
  return n;
}

/** The Cloud Scheduler / cron expression of a tick every `minutes` minutes (UTC). */
export function schedulerCron(minutes: number): string {
  const m = parseSchedulerIntervalMinutes(minutes);
  return m === 1 ? "* * * * *" : `*/${m} * * * *`;
}

/** Where the admin image ships the static-generator CLI. */
const GENERATOR_CLI = "/app/apps/static-generator/src/cli.ts";

// ===========================================================================
// Media volume
// ===========================================================================

/**
 * Where the admin keeps media: the image's default media root
 * (`/app/apps/admin` + `data/media`), now the mount point of the media
 * bucket. The admin's `MEDIA_ROOT_DIR` and the static generator (a child
 * process of the admin, same env) both read this path.
 */
export const MEDIA_MOUNT_PATH = "/app/apps/admin/data/media";

/** Name of the admin's Cloud Storage volume. */
export const MEDIA_VOLUME_NAME = "media";

/**
 * The admin's media storage on GCP: the install's media bucket, mounted
 * read-write with Cloud Run's Cloud Storage (gcsfuse) volume at
 * {@link MEDIA_MOUNT_PATH}. Before this, media lived on the container's
 * in-memory filesystem: lost on every new revision and every scale-to-zero,
 * and different on every instance.
 *
 * Cloud Storage volumes need the second-generation execution environment.
 * The stacks deploy this shape ({@link adminMediaVolumeTemplate}); upgrade
 * adds whatever part of it a service is missing (stack-converge.ts
 * `planMediaVolume`).
 */
export interface MediaVolumeContract {
  readonly volumeName: string;
  readonly bucket: string;
  readonly mountPath: string;
}

/** The admin's media volume on an install. */
export function adminMediaVolume(projectId: string, env: string): MediaVolumeContract {
  return {
    volumeName: MEDIA_VOLUME_NAME,
    bucket: gcpBucketName(projectId, env, "media"),
    mountPath: MEDIA_MOUNT_PATH,
  };
}

/**
 * {@link adminMediaVolume} in the shape `gcp.cloudrunv2.Service` takes:
 * `executionEnvironment` + `volumes` on the template, `volumeMounts` on the
 * container.
 */
export function adminMediaVolumeTemplate(volume: MediaVolumeContract) {
  return {
    executionEnvironment: "EXECUTION_ENVIRONMENT_GEN2",
    volumes: [{ name: volume.volumeName, gcs: { bucket: volume.bucket, readOnly: false } }],
    volumeMounts: [{ name: volume.volumeName, mountPath: volume.mountPath }],
  } as const;
}

// ===========================================================================
// Runtime secrets
// ===========================================================================

/**
 * The Secret Manager secrets admin + gateway read at runtime, by logical
 * name ({@link gcpSecretId} gives the secret id).
 */
export type RuntimeSecret =
  | "postgres-password"
  | "public-role-password"
  /** #1329 — public_staging_role's password, the staging gateway's login. */
  | "public-staging-role-password"
  | "secret-kek"
  | "internal-secret"
  | "tool-approval-secret"
  | "staging-gate-secret"
  /**
   * #914 — the install's Google sign-in client: JSON
   * `{"client_id","client_secret"}`, `{}` while it is not set up. One client
   * for IAP browser login, IAP programmatic access and the remote-MCP broker
   * (#806 introduced it as `mcp-oauth-client`). The Owner writes it from
   * Settings → Google sign-in (the admin may add versions, never read them);
   * the gateway reads it from a file, the operator-access sync job reads it
   * to hand it to IAP.
   */
  | "operator-oauth-client"
  /**
   * #806 — the broker's AES-256-GCM key (base64, 32 bytes) that seals its
   * stateless OAuth state, codes and refresh tokens. Gateway only.
   */
  | "mcp-oauth-seal-key"
  /**
   * #1654 — the visitor AI's key of the live site: JSON
   * `{"provider","apiKey"}`, `{}` while none is set. The Owner pastes it on
   * the approval card or under Settings → Visitor AI (the admin may add
   * versions, never read them); only the live gateway reads it, from a file.
   */
  | "visitor-ai-key"
  /**
   * #1654 — staging's own visitor-AI key (the same key or none, the Owner's
   * choice), read only by the staging gateway: a staging gateway never
   * holds the live key unless the Owner gave staging the same one.
   */
  | "visitor-ai-staging-key"
  /**
   * #1896 — the live gateway's mail key: the send-only key of the site's
   * mail provider that mails a visitor triggers go out with, JSON, `{}`
   * while none is set. The Owner stores it under Settings → Email (the
   * admin may add versions, never read them); only the live gateway reads
   * it, from a file.
   */
  | "gateway-mail-key"
  /**
   * #1896 — staging's own gateway mail key, read only by the staging
   * gateway: whoever takes over one gateway sends with that gateway's key
   * only, and a staging gateway never holds the live key unless the Owner
   * gave staging the same one.
   */
  | "gateway-mail-staging-key";

/**
 * Every {@link RuntimeSecret} as a value (the record makes the compiler
 * check the list against the union): the cost table prices one active
 * version of each.
 */
export const RUNTIME_SECRETS = Object.keys({
  "postgres-password": true,
  "public-role-password": true,
  "public-staging-role-password": true,
  "secret-kek": true,
  "internal-secret": true,
  "tool-approval-secret": true,
  "staging-gate-secret": true,
  "operator-oauth-client": true,
  "mcp-oauth-seal-key": true,
  "visitor-ai-key": true,
  "visitor-ai-staging-key": true,
  "gateway-mail-key": true,
  "gateway-mail-staging-key": true,
} satisfies Record<RuntimeSecret, true>) as readonly RuntimeSecret[];

/** The Postgres roles Caelo's services log in as, with their passwords. */
export type DatabaseRole = "admin_role" | "public_role" | "public_staging_role";

/**
 * Each database role's password secret — one per role (#613), so the
 * gateway's SA, which reads only the public_role password, can never read
 * admin_role's (or, since #635, gateway_role's). `postgres-password` keeps its
 * name: it has always been admin_role's (and, before #613, shared with
 * public_role). `rotate-secret` changes exactly the role(s) listed here.
 */
export const DATABASE_ROLE_SECRET: Readonly<Record<DatabaseRole, RuntimeSecret>> = {
  admin_role: "postgres-password",
  public_role: "public-role-password",
  // #1329 — its own, so neither gateway can ever log in as the other.
  public_staging_role: "public-staging-role-password",
};

/**
 * Secrets the CLI generates and stores (runtime-secrets.ts
 * `ensureGeneratedSecrets`) rather than Pulumi: the wizard creates them
 * before `pulumi up`, upgrade creates them on installs that predate them.
 * Pulumi only references them, so a `pulumi up` after an upgrade never
 * collides with a secret upgrade created.
 */
export const CLI_GENERATED_SECRETS = [
  "internal-secret",
  "tool-approval-secret",
  // #613 — the gateway's own role password. Generated (never seeded from
  // `postgres-password`), so the gateway never learns admin_role's.
  "public-role-password",
  // #1329 — the staging gateway's role password, never shared with the
  // live gateway's (a test asserts the two public logins share no secret).
  "public-staging-role-password",
  // #650 — the staging access gate's key: signs "Open staging" links and
  // session cookies, derives the crawler credentials. Read by the admin
  // only; since #1330 the admin publishes it to the staging gateway through
  // the staging projection (cms_public_staging), so no gateway reads it
  // from Secret Manager (moved, never re-minted: the crawler credentials
  // derived from it keep working).
  "staging-gate-secret",
  // #914 / #806 — the Google sign-in client starts as the `{}` placeholder
  // (not configured; the Owner fills it under Settings → Google sign-in),
  // the broker's seal key as 32 random bytes in base64
  // ({@link GENERATED_SECRET_FORMAT}).
  "operator-oauth-client",
  "mcp-oauth-seal-key",
  // #1654 — the visitor AI's keys start as `{}` (no key); the Owner adds one.
  "visitor-ai-key",
  "visitor-ai-staging-key",
  // #1896 — so do the gateways' mail keys.
  "gateway-mail-key",
  "gateway-mail-staging-key",
] as const satisfies readonly RuntimeSecret[];

/**
 * CLI-generated secrets no running service reads yet, each with what reads
 * it until then. Everything else in {@link CLI_GENERATED_SECRETS} must be
 * read by a service (stack-contract.test.ts), so an orphaned secret cannot
 * ship by accident.
 */
export const SECRETS_SET_UP_AHEAD_OF_THEIR_READER: Readonly<
  Partial<Record<(typeof CLI_GENERATED_SECRETS)[number], string>>
> = {};

/** A CLI-generated secret's first value: random hex, random base64, or a fixed placeholder. */
export type GeneratedSecretFormat =
  | { readonly kind: "hex32" }
  | { readonly kind: "base64-32" }
  | { readonly kind: "placeholder"; readonly value: string };

/**
 * How each CLI-generated secret's first version is made. Every secret not
 * listed is 32 random bytes as hex — the shape the stacks always generated.
 */
export const GENERATED_SECRET_FORMAT: Readonly<
  Record<(typeof CLI_GENERATED_SECRETS)[number], GeneratedSecretFormat>
> = {
  "internal-secret": { kind: "hex32" },
  "tool-approval-secret": { kind: "hex32" },
  "public-role-password": { kind: "hex32" },
  "public-staging-role-password": { kind: "hex32" },
  "staging-gate-secret": { kind: "hex32" },
  // The gateway's seal key contract (#806): base64 of exactly 32 bytes.
  "mcp-oauth-seal-key": { kind: "base64-32" },
  // "Not configured" until the Owner pastes a client (#914). A version must
  // exist from the start: Cloud Run refuses a revision whose secret volume
  // points at a secret without an enabled version.
  "operator-oauth-client": { kind: "placeholder", value: "{}" },
  // #1654 — "no key" until the Owner pastes one; a version must exist for the volume.
  "visitor-ai-key": { kind: "placeholder", value: "{}" },
  "visitor-ai-staging-key": { kind: "placeholder", value: "{}" },
  // #1896 — the same for the gateways' mail keys.
  "gateway-mail-key": { kind: "placeholder", value: "{}" },
  "gateway-mail-staging-key": { kind: "placeholder", value: "{}" },
};

/**
 * Secrets an older contract created that nothing reads any more. Upgrade
 * deletes each once both services rolled onto revisions that no longer
 * reference it (stack-converge.ts `deleteRetiredSecrets`); deleting a
 * secret drops its IAM bindings with it. Pre-1.0 delete-don't-migrate: a
 * renamed secret is created fresh, never copied.
 */
export const RETIRED_RUNTIME_SECRETS: readonly { readonly name: string; readonly why: string }[] = [
  {
    // #914 — renamed to `operator-oauth-client`; nobody had configured
    // remote MCP when the rename shipped, so there is nothing to carry over.
    name: "mcp-oauth-client",
    why: "the Google sign-in client moved to operator-oauth-client (#914)",
  },
];

/**
 * Each service's Secret Manager-backed env vars and the secret each reads.
 * The services' run SAs get `secretAccessor` on exactly these secrets
 * ({@link runtimeSecretBindings}), so this table is also the least-privilege
 * boundary between the two services.
 */
export const SERVICE_SECRET_ENV: Readonly<
  Record<CloudRunSlug, Readonly<Record<string, RuntimeSecret>>>
> = {
  admin: {
    ADMIN_DATABASE_PASSWORD: "postgres-password",
    PUBLIC_ADMIN_DATABASE_PASSWORD: "postgres-password",
    // #1329 — admin_role on the staging database.
    PUBLIC_STAGING_ADMIN_DATABASE_PASSWORD: "postgres-password",
    // P18 — encrypts AI provider keys and other at-rest secrets in cms_admin.
    CAELO_SECRET_KEK: "secret-kek",
    // P15.1 — HMAC key of the /api/internal/* bearer tokens (internal-jwt.ts).
    CAELO_INTERNAL_SECRET: "internal-secret",
    // Binds an AI tool-approval to the exact call the operator approved
    // (admin-core ai/providers/_sdk-shared.ts).
    CAELO_TOOL_APPROVAL_SECRET: "tool-approval-secret",
    // #650 — issues "Open staging" links, shows the Owner the crawler
    // credentials (admin-core ops/staging_access.ts).
    CAELO_STAGING_GATE_SECRET: "staging-gate-secret",
  },
  gateway: {
    // CLAUDE.md §2: no cms_admin credential of any role (#613, #635).
    // public_role on cms_public is the gateway's only login. Its one
    // credential (#763: each gateway holds exactly one).
    PUBLIC_DATABASE_PASSWORD: "public-role-password",
  },
  // #1330 — public_staging_role on cms_public_staging: the staging
  // gateway's one credential. The gate key comes through the staging
  // projection, never from here; the two gateways share no secret.
  "staging-gateway": {
    PUBLIC_DATABASE_PASSWORD: "public-staging-role-password",
  },
  // #1328 — with the Google sign-in client file below, the proxy's whole
  // Secret Manager reach: no database password, no other key.
  "mcp-auth-proxy": {
    // #806 — seals the remote-MCP broker's state, codes and refresh tokens.
    CAELO_MCP_OAUTH_SEAL_KEY: "mcp-oauth-seal-key",
  },
};

// ===========================================================================
// Secret files (#806)
// ===========================================================================

/** Env var naming the file that holds the install's Google sign-in client (#914). */
export const OPERATOR_OAUTH_CLIENT_FILE_ENV = "CAELO_OPERATOR_OAUTH_CLIENT_FILE";

/**
 * A Secret Manager secret mounted into a service as one file, at `latest`.
 *
 * Why a file and not an env var: Cloud Run resolves a secret env var once,
 * at instance start, but reads a secret volume from Secret Manager each
 * time the file is read ("When reading a volume, Cloud Run always fetches
 * the secret value from the Secret Manager to use the value with the latest
 * version" — cloud.google.com/run/docs/configuring/services/secrets). So the
 * client the Owner saves under Settings → Google sign-in reaches the running
 * MCP-Auth-Proxy (which re-reads it within 60 s) without a new revision, and
 * the admin needs no right to deploy the proxy.
 */
export interface SecretFileContract {
  readonly secret: RuntimeSecret;
  /** Volume name the stacks give it (gcloud names the ones upgrade adds itself). */
  readonly volumeName: string;
  /** Directory the volume is mounted at; must not exist in the image. */
  readonly mountDir: string;
  readonly fileName: string;
  /** Always `latest`: a pinned version would never see the Owner's new client. */
  readonly version: "latest";
}

/** The Google sign-in client file the remote-MCP broker reads (#806, #914; in the MCP-Auth-Proxy since #1328). */
export const OPERATOR_OAUTH_CLIENT_FILE: SecretFileContract = {
  secret: "operator-oauth-client",
  volumeName: "operator-oauth-client",
  mountDir: "/secrets/operator-oauth-client",
  fileName: "client.json",
  version: "latest",
};

/** #1654 — the env var naming the visitor-AI key file a gateway reads. */
export const VISITOR_AI_KEY_FILE_ENV = "CAELO_VISITOR_AI_KEY_FILE";

/**
 * #1654 — the live gateway's visitor-AI key file. Read per turn: a file at
 * `latest`, so a key the Owner rotates or removes takes effect at once.
 */
export const VISITOR_AI_KEY_FILE: SecretFileContract = {
  secret: "visitor-ai-key",
  volumeName: "visitor-ai-key",
  mountDir: "/secrets/visitor-ai",
  fileName: "key.json",
  version: "latest",
};

/** #1654 — the staging gateway's own key, at the same path (one image, one env). */
export const VISITOR_AI_STAGING_KEY_FILE: SecretFileContract = {
  secret: "visitor-ai-staging-key",
  volumeName: "visitor-ai-staging-key",
  mountDir: "/secrets/visitor-ai",
  fileName: "key.json",
  version: "latest",
};

/** #1896 — the env var naming the mail key file a gateway sends visitor-triggered mail with. */
export const GATEWAY_MAIL_KEY_FILE_ENV = "CAELO_GATEWAY_MAIL_KEY_FILE";

/**
 * #1896 — self-hosted only: the env var naming the admin's writable file of
 * staging's mail key. The admin gets {@link GATEWAY_MAIL_KEY_FILE_ENV} for
 * the live one's; on Google Cloud it gets the two stores instead
 * ({@link GATEWAY_MAIL_KEY_STORE_ENV}, {@link GATEWAY_MAIL_STAGING_KEY_STORE_ENV}).
 */
export const GATEWAY_MAIL_STAGING_KEY_FILE_ENV = "CAELO_GATEWAY_MAIL_STAGING_KEY_FILE";

/**
 * #1896 — the live gateway's mail key file. Read per send: a file at
 * `latest`, so a key the Owner replaces or removes takes effect at once,
 * without a new revision.
 */
export const GATEWAY_MAIL_KEY_FILE: SecretFileContract = {
  secret: "gateway-mail-key",
  volumeName: "gateway-mail-key",
  mountDir: "/secrets/gateway-mail",
  fileName: "key.json",
  version: "latest",
};

/** #1896 — the staging gateway's own mail key, at the same path (one image, one env). */
export const GATEWAY_MAIL_STAGING_KEY_FILE: SecretFileContract = {
  secret: "gateway-mail-staging-key",
  volumeName: "gateway-mail-staging-key",
  mountDir: "/secrets/gateway-mail",
  fileName: "key.json",
  version: "latest",
};

/** Full path of a secret file inside the container. */
export function secretFilePath(file: SecretFileContract): string {
  return `${file.mountDir}/${file.fileName}`;
}

/**
 * Each service's secret files: the MCP-Auth-Proxy's Google sign-in client,
 * and each gateway's own visitor-AI key (#1654) and mail key (#1896). The
 * admin has none: it adds key versions and never reads one.
 */
export const SERVICE_SECRET_FILES: Readonly<Record<CloudRunSlug, readonly SecretFileContract[]>> = {
  admin: [],
  gateway: [VISITOR_AI_KEY_FILE, GATEWAY_MAIL_KEY_FILE],
  "staging-gateway": [VISITOR_AI_STAGING_KEY_FILE, GATEWAY_MAIL_STAGING_KEY_FILE],
  "mcp-auth-proxy": [OPERATOR_OAUTH_CLIENT_FILE],
};

/** A secret file an older contract mounted; upgrade unmounts it in the roll. */
export interface RetiredSecretFile {
  /**
   * The contract name of the secret the file was mounted from (gcp id
   * `caelo-<env>-<secret>`). Names the volume behind the mount — and a
   * volume left behind without one (#954) — so the roll removes it too.
   */
  readonly secret: string;
  readonly mountDir: string;
  readonly fileName: string;
  readonly why: string;
}

/**
 * Secret files older contracts mounted that nothing reads any more, per
 * service. The roll removes each mount (`--remove-secrets=<path>`) and the
 * volume of that secret (`--remove-volume=<name>`) in the same revision that
 * mounts its replacement (stack-converge.ts planSecretFiles).
 */
export const RETIRED_SECRET_FILES: Readonly<Record<CloudRunSlug, readonly RetiredSecretFile[]>> = {
  admin: [],
  gateway: [
    {
      secret: "mcp-oauth-client",
      mountDir: "/secrets/mcp-oauth-client",
      fileName: "client.json",
      why: "the Google sign-in client is mounted from operator-oauth-client now (#914)",
    },
    {
      secret: "operator-oauth-client",
      mountDir: "/secrets/operator-oauth-client",
      fileName: "client.json",
      why: "the remote-MCP broker moved to the MCP-Auth-Proxy (#1328); the visitor gateway must not hold the Google sign-in client",
    },
  ],
  "staging-gateway": [],
  "mcp-auth-proxy": [
    {
      // gcp-firebase: the proxy is the service that was the gateway, which
      // mounted this file until #914.
      secret: "mcp-oauth-client",
      mountDir: "/secrets/mcp-oauth-client",
      fileName: "client.json",
      why: "the Google sign-in client is mounted from operator-oauth-client now (#914)",
    },
  ],
};

/**
 * The secret files of `service` in the shape `gcp.cloudrunv2.Service`
 * takes: `volumes` on the template, `volumeMounts` on the container.
 */
export function secretFileVolumesTemplate(
  service: CloudRunSlug,
  env: string,
): {
  readonly volumes: {
    name: string;
    secret: { secret: string; items: { version: string; path: string }[] };
  }[];
  readonly volumeMounts: { name: string; mountPath: string }[];
} {
  const files = SERVICE_SECRET_FILES[service];
  return {
    volumes: files.map((f) => ({
      name: f.volumeName,
      secret: {
        secret: gcpSecretId(env, f.secret),
        items: [{ version: f.version, path: f.fileName }],
      },
    })),
    volumeMounts: files.map((f) => ({ name: f.volumeName, mountPath: f.mountDir })),
  };
}

/** The secrets `service` reads, as env or as files (deduplicated, table order). */
export function serviceSecrets(service: CloudRunSlug): RuntimeSecret[] {
  return [
    ...new Set([
      ...Object.values(SERVICE_SECRET_ENV[service]),
      ...SERVICE_SECRET_FILES[service].map((f) => f.secret),
    ]),
  ];
}

/**
 * Env vars an older stack set that the contract no longer gives a service;
 * upgrade removes them. The gateway never used the KEK, and its run SA
 * cannot read it. Its admin_role pool went with #613 and its gateway_role
 * pool with #635 — the gateway refuses to boot while any cms_admin
 * credential is in its env (apps/api-gateway `adminDatabaseAccessInEnv`).
 */
export const RETIRED_SERVICE_ENV: Readonly<Record<CloudRunSlug, readonly string[]>> = {
  // #914 — the sign-in client's store was renamed with its secret.
  admin: ["CAELO_MCP_OAUTH_CLIENT_STORE"],
  gateway: [
    // #914 — renamed to CAELO_OPERATOR_OAUTH_CLIENT_FILE with its secret.
    "CAELO_MCP_OAUTH_CLIENT_FILE",
    "CAELO_SECRET_KEK",
    "ADMIN_DATABASE_URL",
    "ADMIN_DATABASE_PASSWORD",
    // #635 — its gateway_role login on cms_admin is gone too.
    "GATEWAY_DATABASE_URL",
    "GATEWAY_DATABASE_PASSWORD",
    // #1328 — remote MCP moved to the MCP-Auth-Proxy.
    "CAELO_OPERATOR_OAUTH_CLIENT_FILE",
    "CAELO_MCP_OAUTH_SEAL_KEY",
    "CAELO_MCP_OAUTH_SEAL_KEY_PREVIOUS",
    "CAELO_MCP_PUBLIC_URL",
    "CAELO_ADMIN_URL",
    // #1330/#1331 — the staging gate moved to the staging gateway, which
    // gets its key through the staging projection.
    "CAELO_STAGING_GATE_SECRET",
  ],
  // #1330 — a fresh service; nothing older to remove. Listed so the
  // contract names every service.
  "staging-gateway": [],
  // #1328 — on gcp-firebase the proxy is the service that was the gateway:
  // everything that service carried for visitor traffic goes, above all
  // every database login and the staging gate key. The proxy's SA cannot
  // read their secrets, so a revision that kept one would not even deploy.
  "mcp-auth-proxy": [
    "PUBLIC_DATABASE_URL",
    "PUBLIC_DATABASE_PASSWORD",
    "CAELO_STAGING_GATE_SECRET",
    "CAELO_ENV",
    "MEDIA_STORAGE_URL",
    "CAELO_DB_PUBLIC_POOL_MAX",
    "CAELO_MCP_OAUTH_CLIENT_FILE",
    "CAELO_SECRET_KEK",
    "ADMIN_DATABASE_URL",
    "ADMIN_DATABASE_PASSWORD",
    "GATEWAY_DATABASE_URL",
    "GATEWAY_DATABASE_PASSWORD",
    // #1331 — the interim forwarder to the data gateway is gone: the live
    // rewrite names the data gateway, the staging host the staging gateway.
    "CAELO_INTERIM_FORWARD_ORIGIN",
  ],
};

function secretEnv(service: CloudRunSlug, env: string): CloudRunEnvVar[] {
  return Object.entries(SERVICE_SECRET_ENV[service]).map(([name, secret]) => ({
    name,
    valueSource: { secretKeyRef: { secret: gcpSecretId(env, secret), version: "latest" } },
  }));
}

// ===========================================================================
// Env contracts
// ===========================================================================

/** Env vars both services carry. */
function commonEnv(inputs: ServiceEnvInputs): CloudRunEnvVar[] {
  return [
    { name: "CAELO_PROVIDER", value: inputs.provider },
    { name: "CAELO_ENV", value: inputs.env },
    {
      name: "MEDIA_STORAGE_URL",
      value: `gs://${gcpBucketName(inputs.projectId, inputs.env, "media")}`,
    },
  ];
}

/**
 * The env var telling the gateway which `X-Forwarded-For` entry is the
 * visitor (apps/api-gateway client-ip.ts): the number of entries the proxies
 * in front of it append, counting the client's own.
 */
export const TRUSTED_PROXY_HOPS_ENV = "CAELO_TRUSTED_PROXY_HOPS";

/**
 * #1329 — the env var naming which environment a gateway serves, `live` or
 * `staging` (apps/api-gateway database-env.ts): its database and login
 * follow from it, and it refuses anything of the other environment's. The
 * gateway refuses to boot without it. Every adapter sets `live` on the
 * gateway it runs today; the staging gateway (P3b-2) gets `staging`.
 */
export const GATEWAY_ENVIRONMENT_ENV = "CAELO_GATEWAY_ENVIRONMENT";

/**
 * {@link TRUSTED_PROXY_HOPS_ENV} per provider — a property of each
 * adapter's topology (CLAUDE.md §11.B), so it is declared here once and every
 * adapter sets it on its gateway. The gateway refuses to boot without it.
 * A change to an adapter's path to the gateway must update its entry, or
 * rate limits pool every visitor (too high) or trust a forgeable entry (too
 * low).
 */
export const GATEWAY_TRUSTED_PROXY_HOPS: Readonly<Record<SupportedProvider, number>> = {
  // External Application LB appends `<client>,<LB IP>`; the gateway's
  // ingress is internal-and-LB only, so nothing reaches it around the LB.
  gcp: 2,
  // Cloud Run's front end appends its peer. Behind the Firebase Hosting
  // rewrite that peer is a Google front-end proxy that changes per request,
  // and the visitor entry Hosting writes before it cannot be told apart
  // from a forged one (the service is invokable on *.run.app too) — so the
  // proxy address is the most that can be trusted
  // (docs/dev/firebase-hosting-behaviour.md). Staging (Cloud Run domain
  // mapping) gets the visitor.
  "gcp-firebase": 1,
  // Caddy without `trusted_proxies` replaces the header with its peer; the
  // gateway is reachable only on the Compose network.
  "self-hosted": 1,
  // CloudFront appends the viewer, the ALB appends CloudFront. (No ECS task
  // definition consumes it yet — see stacks/aws.)
  aws: 2,
  // Container Apps ingress appends its peer; the gateway's ingress is
  // internal to the environment (no Front Door route to it yet).
  azure: 1,
};

/**
 * #1330 — {@link TRUSTED_PROXY_HOPS_ENV} of the staging gateway per
 * provider: its own topology, so the staging gate's IP allowlist trusts
 * exactly the entry its own front end appends and a forged
 * `X-Forwarded-For` cannot pass it (stack-contract.test.ts pins the table).
 */
export const STAGING_GATEWAY_TRUSTED_PROXY_HOPS: Readonly<Record<SupportedProvider, number>> = {
  // The staging host's own host rule on the external Application LB:
  // `<client>,<LB IP>`; ingress is internal-and-LB only, so nothing reaches
  // the service around the LB.
  gcp: 2,
  // The second Hosting site's `**` rewrite, then Cloud Run's front end,
  // which appends a per-request Google proxy (#1325). The visitor entry
  // Hosting writes before it cannot be told from a forged one (the service
  // is invokable on *.run.app too), so the IP-allowlist mode is refused on
  // gcp-firebase and the entry is used only to throttle failed attempts.
  "gcp-firebase": 1,
  // Caddy without `trusted_proxies` replaces the header with its peer; the
  // staging gateway is reachable only on the Compose network.
  "self-hosted": 1,
  // Not deployed yet (#749): the live gateway's topology once it is.
  aws: 2,
  // Not deployed yet (#750).
  azure: 1,
};

/**
 * #1330 — where the staging gateway reads the staged build:
 * `gs://<staging bucket>` on gcp / gcp-firebase, `file:///srv/staging` on
 * self-hosted (the admin's `output/staging`, mounted read-only). The
 * gateway reads only the build slots under it (`_slots/` on GCS).
 */
export const STAGING_STORAGE_ENV = "CAELO_STAGING_STORAGE";

/** {@link STAGING_STORAGE_ENV} of a GCP install. */
export function gcpStagingStorage(projectId: string, env: string): string {
  return `gs://${gcpBucketName(projectId, env, "staging")}`;
}

/** #1330 — the staging gateway's request timeout: Firebase Hosting cuts a rewrite at 60 s (#1325). */
export const STAGING_GATEWAY_TIMEOUT_SECONDS = 60;

/**
 * The env of the gateway service. Order is stable so the stacks see no
 * spurious diffs.
 */
export function gatewayEnvContract<V>(inputs: RuntimeEnvInputs<V>): CloudRunEnvVar<V | string>[] {
  return [
    ...commonEnv(inputs),
    // #1329 — this service is the live site's gateway: it may reach
    // cms_public as public_role and refuses anything of the staging data.
    { name: GATEWAY_ENVIRONMENT_ENV, value: "live" },
    { name: TRUSTED_PROXY_HOPS_ENV, value: String(GATEWAY_TRUSTED_PROXY_HOPS[inputs.provider]) },
    { name: "PUBLIC_DATABASE_URL", value: inputs.databaseUrls.public },
    // Epic #1644 — the live collection store, read-only for its account
    // (collections-setup.ts): search, suggest and read answer from it.
    {
      name: COLLECTIONS_LIVE_STORE_ENV,
      value: gcpCollectionStore(inputs.projectId, inputs.env, "live"),
    },
    // The only account whose refresh pings the gateway takes: the admin's
    // (@caelo-cms/shared gateway-refresh.ts). An identity, not a secret.
    {
      name: GATEWAY_REFRESH_ACCOUNT_ENV,
      value: runServiceAccountEmail(inputs.projectId, inputs.env),
    },
    // #1654 — the live site's visitor-AI key, a file only this gateway mounts.
    { name: VISITOR_AI_KEY_FILE_ENV, value: secretFilePath(VISITOR_AI_KEY_FILE) },
    // #1896 — the live site's mail key, a file only this gateway mounts.
    { name: GATEWAY_MAIL_KEY_FILE_ENV, value: secretFilePath(GATEWAY_MAIL_KEY_FILE) },
    ...secretEnv("gateway", inputs.env),
  ];
}

/**
 * #1330 — the env of the staging gateway: the live gateway's image with
 * `CAELO_GATEWAY_ENVIRONMENT=staging`. Its one credential is
 * `public_staging_role` on `cms_public_staging`; it reads the staged build
 * from {@link STAGING_STORAGE_ENV}. No media bucket, no gate key (the
 * admin publishes that to the staging database), nothing of the live data.
 */
export function stagingGatewayEnvContract<V>(
  inputs: RuntimeEnvInputs<V>,
): CloudRunEnvVar<V | string>[] {
  return [
    { name: "CAELO_PROVIDER", value: inputs.provider },
    { name: "CAELO_ENV", value: inputs.env },
    { name: GATEWAY_ENVIRONMENT_ENV, value: "staging" },
    {
      name: TRUSTED_PROXY_HOPS_ENV,
      value: String(STAGING_GATEWAY_TRUSTED_PROXY_HOPS[inputs.provider]),
    },
    { name: "PUBLIC_DATABASE_URL", value: inputs.databaseUrls.publicStaging },
    { name: STAGING_STORAGE_ENV, value: gcpStagingStorage(inputs.projectId, inputs.env) },
    // Epic #1644 — the staging collection store, read-only for its account:
    // staging's search answers from the Stage's releases, never the live ones.
    {
      name: COLLECTIONS_STAGING_STORE_ENV,
      value: gcpCollectionStore(inputs.projectId, inputs.env, "staging"),
    },
    // As the live gateway's: whose refresh pings it takes.
    {
      name: GATEWAY_REFRESH_ACCOUNT_ENV,
      value: runServiceAccountEmail(inputs.projectId, inputs.env),
    },
    // #1654 — staging's own visitor-AI key file, never the live one's secret.
    { name: VISITOR_AI_KEY_FILE_ENV, value: secretFilePath(VISITOR_AI_STAGING_KEY_FILE) },
    // #1896 — staging's own mail key file, never the live one's secret.
    { name: GATEWAY_MAIL_KEY_FILE_ENV, value: secretFilePath(GATEWAY_MAIL_STAGING_KEY_FILE) },
    ...secretEnv("staging-gateway", inputs.env),
  ];
}

/**
 * #1328 — whether remote MCP can exist on a provider, as the MCP-Auth-Proxy
 * reads it. It needs the admin behind Google IAP, which only the Google
 * Cloud installs have. `unavailable` makes the proxy answer one fixed 404
 * to everything but its health check: the service exists on every provider
 * at zero minimum instances (E14 a of #763), its attack surface one branch.
 * The proxy refuses to start without the var — no default (CLAUDE.md §2).
 */
export const REMOTE_MCP_MODE_ENV = "CAELO_REMOTE_MCP";

/** {@link REMOTE_MCP_MODE_ENV} per provider. */
export const REMOTE_MCP_MODE: Readonly<Record<SupportedProvider, "available" | "unavailable">> = {
  gcp: "available",
  "gcp-firebase": "available",
  "self-hosted": "unavailable",
  aws: "unavailable",
  azure: "unavailable",
};

/**
 * {@link TRUSTED_PROXY_HOPS_ENV} of the MCP-Auth-Proxy per provider: its
 * rate limits key on the client address by the same rule as the gateway's
 * (@caelo-cms/shared client-address.ts), under its own topology.
 */
export const MCP_AUTH_PROXY_TRUSTED_PROXY_HOPS: Readonly<Record<SupportedProvider, number>> = {
  // Behind the external Application LB (`<client>,<LB IP>`); its ingress
  // is internal-and-LB only.
  gcp: 2,
  // Its own run.app URL with no rewrite in front: Cloud Run's front end
  // appends the client.
  "gcp-firebase": 1,
  // Caddy (its own vhost) replaces the header with its peer.
  "self-hosted": 1,
  // Not deployed yet (#749); the gateway's topology once it is.
  aws: 2,
  // Container Apps ingress appends its peer.
  azure: 1,
};

/**
 * The env of the MCP-Auth-Proxy. No database URL, no pool size, no site
 * settings: the broker reads env plus one secret file and nothing else
 * (apps/mcp-auth-proxy, whose import lint keeps every database client out).
 * The remote-MCP identity env — its public origin, the admin's URL — comes
 * on top from {@link remoteMcpIdentityEnv}.
 */
export function mcpAuthProxyEnvContract(inputs: {
  readonly provider: SupportedProvider;
  readonly env: string;
}): CloudRunEnvVar[] {
  return [
    { name: "CAELO_PROVIDER", value: inputs.provider },
    { name: REMOTE_MCP_MODE_ENV, value: REMOTE_MCP_MODE[inputs.provider] },
    {
      name: TRUSTED_PROXY_HOPS_ENV,
      value: String(MCP_AUTH_PROXY_TRUSTED_PROXY_HOPS[inputs.provider]),
    },
    // #806 — where the broker reads the Google sign-in client (the secret
    // volume of SERVICE_SECRET_FILES).
    { name: OPERATOR_OAUTH_CLIENT_FILE_ENV, value: secretFilePath(OPERATOR_OAUTH_CLIENT_FILE) },
    ...secretEnv("mcp-auth-proxy", inputs.env),
  ];
}

/**
 * #806 — the MCP-Auth-Proxy's request timeout, in seconds: Cloud Run's
 * maximum (the gateway's until #1328 moved the broker out). The proxy
 * streams remote-MCP requests to the admin, and a `caelo_chat` turn streams
 * for as long as the admin's own chat stream may (the admin runs at 3600 s
 * for the same reason). A timeout is a ceiling, not a reservation: Cloud
 * Run bills request time, not the allowed maximum. On `gcp` the load
 * balancer in front adds no shorter limit — the backend-service timeout
 * does not apply to serverless NEGs, which get a fixed 60 minutes
 * (cloud.google.com/load-balancing/docs/negs/serverless-neg-concepts).
 */
export const MCP_AUTH_PROXY_TIMEOUT_SECONDS = 3600;

/**
 * #1328 — the MCP-Auth-Proxy's maximum instances. It holds no database
 * pool, so the connection budget does not bound it; ten instances of
 * streaming proxies carry far more agent sessions than an install has
 * operators, and the ceiling caps what a flood of sign-in requests can cost.
 * Always provisioned at minimum 0 (E14 a of #763).
 */
export const DEFAULT_MCP_AUTH_PROXY_MAX_INSTANCES = 10;

/**
 * Whether each Cloud Run service gets CPU only while it handles a request
 * (Cloud Run's request-based billing, `cpuIdle: true`) or for its whole
 * lifetime (`false`, instance-based billing). Set explicitly: the v2 API
 * reads a missing `cpuIdle` as `false` as soon as a service declares
 * `resources`, which is how both services ran with always-on CPU without
 * anyone choosing it — billed for every idle minute an instance stayed up.
 *
 * Every service only does work inside requests (CLAUDE.md §11.B Tier 5,
 * #1140, #1361): the admin's periodic work and plugin workers run on the
 * scheduler tick, the quality audit and the site-import crawl in container
 * jobs that report back by request, the plugin runtime heartbeat at
 * request start. So every one of them is billed only while a request is
 * open — the admin idles at about nothing, which is the point: always-on
 * CPU kept one admin instance billed around the clock on every install.
 * An upgrade moves a service still on always-on CPU here (`planCpuIdle`,
 * one way only).
 */
export const SERVICE_CPU_IDLE: Readonly<Record<CloudRunSlug, boolean>> = {
  admin: true,
  gateway: true,
  "staging-gateway": true,
  "mcp-auth-proxy": true,
};

/**
 * Whether each service egresses into the install's VPC: the admin and the
 * gateway reach Cloud SQL's private IP; the MCP-Auth-Proxy reaches nothing
 * private (#1328) — it calls Google's token endpoint and the admin's public,
 * IAP-gated URL, so it gets no route to the database's network at all.
 */
export const SERVICE_VPC_EGRESS: Readonly<Record<CloudRunSlug, boolean>> = {
  admin: true,
  gateway: true,
  // #1330 — reaches the staging database on Cloud SQL's private IP.
  "staging-gateway": true,
  "mcp-auth-proxy": false,
};

/** #1654 — admin env vars naming the secrets the Owner's visitor-AI key is added to. */
export const VISITOR_AI_KEY_STORE_ENV = "CAELO_VISITOR_AI_KEY_STORE";
export const VISITOR_AI_STAGING_KEY_STORE_ENV = "CAELO_VISITOR_AI_STAGING_KEY_STORE";

/** `projects/<project>/secrets/<id>` of an environment's visitor-AI key (#1654). */
export function visitorAiKeySecretResource(
  projectId: string,
  env: string,
  environment: "live" | "staging",
): string {
  return `projects/${projectId}/secrets/${gcpSecretId(env, environment === "live" ? "visitor-ai-key" : "visitor-ai-staging-key")}`;
}

/** #1896 — admin env vars naming the secrets the Owner's gateway mail keys are added to. */
export const GATEWAY_MAIL_KEY_STORE_ENV = "CAELO_GATEWAY_MAIL_KEY_STORE";
export const GATEWAY_MAIL_STAGING_KEY_STORE_ENV = "CAELO_GATEWAY_MAIL_STAGING_KEY_STORE";

/** `projects/<project>/secrets/<id>` of an environment's gateway mail key (#1896). */
export function gatewayMailKeySecretResource(
  projectId: string,
  env: string,
  environment: "live" | "staging",
): string {
  return `projects/${projectId}/secrets/${gcpSecretId(env, environment === "live" ? "gateway-mail-key" : "gateway-mail-staging-key")}`;
}

/** Admin env var naming the Secret Manager secret the Owner writes the Google sign-in client to. */
export const OPERATOR_OAUTH_CLIENT_STORE_ENV = "CAELO_OPERATOR_OAUTH_CLIENT_STORE";

/** `projects/<project>/secrets/<id>` of the Google sign-in client secret (#914). */
export function operatorOAuthClientSecretResource(projectId: string, env: string): string {
  return `projects/${projectId}/secrets/${gcpSecretId(env, "operator-oauth-client")}`;
}

// ===========================================================================
// Remote MCP identity env (#806)
// ===========================================================================

/**
 * The remote-MCP env vars that name generated identities of the install:
 * the admin's URL, the gateway's public origin, and the audience of the IAP
 * JWTs the admin verifies.
 *
 * They are not part of {@link adminEnvContract} / {@link gatewayEnvContract}
 * because the stacks cannot declare them: on `gcp-firebase` each service's
 * value names a Cloud Run service Pulumi auto-names (the admin's audience is
 * its own name; the gateway's public URL is its own URL; the admin's URL is
 * a service created after the gateway), and on `gcp` the audience is the
 * numeric id of a backend service created after the admin. A resource
 * cannot take its own (or a later resource's) output as input.
 *
 * So the CLI reads the live identities and hands them to the stack as
 * config ({@link REMOTE_MCP_IDENTITY_CONFIG}, the way the image digests are
 * pinned), and the stacks declare the vars from it
 * ({@link remoteMcpIdentityStackEnv}): the stack is their one owner, and a
 * `pulumi up` keeps them (#1082 — before, the CLI set them with gcloud
 * after every `up`, every `up` removed them again, and `state migrate`'s
 * preview could never come back clean). The installer resolves them before
 * every `up` of a deployed install, and on a fresh one after the first `up`
 * followed by a second (wizards/gcp.ts); `state migrate`'s preview resolves
 * them the same way (state-pulumi.ts). `upgrade`, which does not run
 * Pulumi, applies the same derived values with its gcloud roll (like the
 * rest of the env contract); a roll that does not set them leaves them as
 * they are (planEnvUpdate never removes a var the contract does not own).
 *
 * #914 adds two the admin's Google sign-in needs: its own URL (the
 * self-check opens it signed out) and the project's Google organisation
 * domain, which the admin's service account cannot read (organisation
 * metadata needs a grant on the organisation) but the operator's identity
 * usually can.
 */
export interface RemoteMcpIdentity {
  /** Where the MCP-Auth-Proxy forwards `/api/mcp/<surface>` to (IAP in front). */
  readonly adminUrl: string;
  /** The broker's public origin; no trailing slash. */
  readonly mcpPublicUrl: string;
  /** The `aud` of the admin's IAP JWTs. */
  readonly iapAudience: string;
  /**
   * #914 — the project's Google organisation domain, `none` when the project
   * is in no organisation, undefined when it could not be read (the var is
   * then left as it is and the admin reports the organisation as unknown).
   */
  readonly googleOrgDomain?: string;
}

/** Env var names of {@link RemoteMcpIdentity}. */
export const REMOTE_MCP_ENV = {
  adminUrl: "CAELO_ADMIN_URL",
  mcpPublicUrl: "CAELO_MCP_PUBLIC_URL",
  iapAudience: "CAELO_IAP_AUDIENCE",
  googleOrgDomain: "CAELO_GOOGLE_ORG_DOMAIN",
} as const;

/** What {@link remoteMcpIdentity} derives the identity from — all read from the live install. */
export type RemoteMcpIdentityInputs =
  | {
      readonly provider: "gcp";
      readonly domain: string;
      readonly projectNumber: string;
      /** Numeric `id` of the admin's IAP-enabled backend service. */
      readonly adminBackendServiceId: string;
    }
  | {
      readonly provider: "gcp-firebase";
      readonly projectNumber: string;
      readonly region: string;
      readonly adminServiceName: string;
      /** The services' `status.url` (`https://<name>-<hash>-<r>.a.run.app`). */
      readonly adminServiceUrl: string;
      /** The MCP-Auth-Proxy's: the service that was the gateway before #1328 (E13 a). */
      readonly mcpAuthProxyServiceUrl: string;
    };

/**
 * The install's remote-MCP identity.
 *
 * - `gcp`: the broker answers on the site's own host through the load
 *   balancer (its MCP path rules route to the MCP-Auth-Proxy's backend,
 *   #1328), the admin on `admin.<domain>` behind the LB's IAP; the IAP
 *   audience is `/projects/<number>/global/backendServices/<id>`.
 * - `gcp-firebase`: the broker answers on the MCP-Auth-Proxy's own Cloud Run
 *   URL — the URL the gateway had before #1328 (E13 a) — never through
 *   Firebase Hosting (rewrites cut requests at 60 s and buffer streams), the
 *   admin on its Cloud Run URL behind native IAP — whatever custom domain
 *   is mapped to it, IAP and its audience are the service's; the audience
 *   is `/projects/<number>/locations/<region>/services/<name>`.
 *
 * Audience formats: cloud.google.com/iap/docs/signed-headers-howto.
 */
export function remoteMcpIdentity(i: RemoteMcpIdentityInputs): RemoteMcpIdentity {
  const origin = (url: string) => url.replace(/\/+$/, "");
  if (i.provider === "gcp") {
    return {
      adminUrl: `https://admin.${i.domain}`,
      mcpPublicUrl: publicSiteUrl(i.domain),
      iapAudience: `/projects/${i.projectNumber}/global/backendServices/${i.adminBackendServiceId}`,
    };
  }
  return {
    adminUrl: origin(i.adminServiceUrl),
    mcpPublicUrl: origin(i.mcpAuthProxyServiceUrl),
    iapAudience: `/projects/${i.projectNumber}/locations/${i.region}/services/${i.adminServiceName}`,
  };
}

/** {@link RemoteMcpIdentity} as each service's env vars. */
export function remoteMcpIdentityEnv(
  id: RemoteMcpIdentity,
): Record<CloudRunSlug, CloudRunEnvVar[]> {
  return {
    admin: [
      { name: REMOTE_MCP_ENV.iapAudience, value: id.iapAudience },
      // The setup pages show the redirect URI and the MCP URLs from it.
      { name: REMOTE_MCP_ENV.mcpPublicUrl, value: id.mcpPublicUrl },
      // #914 — Google sign-in's self-check opens the admin signed out.
      { name: REMOTE_MCP_ENV.adminUrl, value: id.adminUrl },
      // #914 — who IAP admits without the Google sign-in client
      // (admin-core security/identity-gate.ts).
      ...(id.googleOrgDomain
        ? [{ name: REMOTE_MCP_ENV.googleOrgDomain, value: id.googleOrgDomain }]
        : []),
    ],
    // #1328 — the broker lives in the MCP-Auth-Proxy; the visitor gateways
    // get none of it.
    gateway: [],
    "staging-gateway": [],
    "mcp-auth-proxy": [
      { name: REMOTE_MCP_ENV.adminUrl, value: id.adminUrl },
      { name: REMOTE_MCP_ENV.mcpPublicUrl, value: id.mcpPublicUrl },
    ],
  };
}

/**
 * #1082 — stack config key (`caelo-<provider>:remoteMcpIdentity`) carrying
 * the {@link RemoteMcpIdentity} as JSON. Written by the CLI before `up`,
 * read by the stacks ({@link remoteMcpIdentityStackEnv}).
 */
export const REMOTE_MCP_IDENTITY_CONFIG = "remoteMcpIdentity";

const remoteMcpIdentitySchema = z
  .object({
    adminUrl: z.string().regex(/^https:\/\/[^\s/]+$/),
    mcpPublicUrl: z.string().regex(/^https:\/\/[^\s/]+$/),
    iapAudience: z.string().regex(/^\/projects\/\d+\/[^\s]+$/),
    googleOrgDomain: z
      .string()
      .regex(/^([a-z0-9.-]+\.[a-z]{2,}|none)$/)
      .optional(),
  })
  .strict();

/** {@link RemoteMcpIdentity} as the value of {@link REMOTE_MCP_IDENTITY_CONFIG}. */
export function serializeRemoteMcpIdentity(id: RemoteMcpIdentity): string {
  return JSON.stringify(remoteMcpIdentitySchema.parse(id));
}

/**
 * Parse the {@link REMOTE_MCP_IDENTITY_CONFIG} value; null when unset (a
 * fresh install before its first `up`).
 *
 * @throws Error naming the key when the value is not a valid identity — a
 *   hand-edited or corrupt config must stop the `up`, not silently drop
 *   the vars.
 */
export function parseRemoteMcpIdentityConfig(raw: string | undefined): RemoteMcpIdentity | null {
  if (raw === undefined || raw === "") return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(
      `stack config ${REMOTE_MCP_IDENTITY_CONFIG} is not JSON; delete the key and re-run the installer, which writes it again from the live install`,
    );
  }
  const parsed = remoteMcpIdentitySchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `stack config ${REMOTE_MCP_IDENTITY_CONFIG} is not a remote-MCP identity (${parsed.error.issues.map((i) => i.path.join(".") || i.message).join(", ")}); delete the key and re-run the installer, which writes it again from the live install`,
    );
  }
  return parsed.data;
}

/**
 * The remote-MCP identity env each Cloud Run service declares in the stacks:
 * {@link remoteMcpIdentityEnv} of the configured identity, nothing while the
 * config is unset.
 */
export function remoteMcpIdentityStackEnv(
  raw: string | undefined,
): Record<CloudRunSlug, CloudRunEnvVar[]> {
  const id = parseRemoteMcpIdentityConfig(raw);
  return id
    ? remoteMcpIdentityEnv(id)
    : { admin: [], gateway: [], "staging-gateway": [], "mcp-auth-proxy": [] };
}

/** Whether two identities would give the services the same env. */
export function sameRemoteMcpIdentity(
  a: RemoteMcpIdentity | null,
  b: RemoteMcpIdentity | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.adminUrl === b.adminUrl &&
    a.mcpPublicUrl === b.mcpPublicUrl &&
    a.iapAudience === b.iapAudience &&
    a.googleOrgDomain === b.googleOrgDomain
  );
}

/**
 * #1082 — Pulumi options both stacks give the Cloud Run v2 services.
 * `client` / `clientVersion` only record which tool deployed the service
 * last: `gcloud` sets them on every `upgrade` roll, and the provider
 * (terraform-provider-google `google_cloud_run_v2_service`: `Optional`, not
 * `Computed`) reads them back on refresh, so the stack, which leaves them
 * unset, would plan an update on every service `upgrade` ever rolled. They
 * affect nothing that runs. `ignoreChanges` is Pulumi's way to leave a
 * property to another writer. (The env itself needs no such option: the
 * provider holds `containers.env` as a set, so gcloud's reordering is no
 * diff — only a missing or different var is.)
 *
 * #1772 — `template.labels` is such a property too. A roll records the
 * connection budget on the service with `gcloud … --update-labels`, and
 * gcloud copies a service's labels onto the revision template ("adds the
 * labels to both `metadata.labels` and `spec.template.metadata.labels`",
 * Cloud Run's labels page). The stacks set the service's labels and none
 * on the template, so without this a refresh would see the copies and the
 * next `up` would plan to drop them: a new revision of the admin and the
 * gateway for nothing. The service's own `labels` are not ignored: the
 * provider manages only the keys a stack declares there, and those are the
 * budget's records, which a stack must be able to rewrite.
 */
export const CLOUD_RUN_IGNORE_CHANGES: readonly string[] = [
  "client",
  "clientVersion",
  "template.labels",
];

/**
 * The env of the admin service.
 *
 * @example
 *   adminEnvContract({ provider: "gcp", projectId: "p", env: "production",
 *     domain: "example.com", region: "europe-west1",
 *     databaseUrls: databaseUrls("10.20.0.3") })
 *   // → [{ name: "CAELO_PROVIDER", value: "gcp" }, …,
 *   //    { name: "CAELO_SITE_URL", value: "https://example.com" }, …,
 *   //    { name: "CAELO_SECRET_KEK", valueSource: { secretKeyRef: … } }, …]
 */
export function adminEnvContract<V>(inputs: AdminEnvInputs<V>): CloudRunEnvVar<V | string>[] {
  const { projectId, env, domain } = inputs;
  const admin: CloudRunEnvVar<V | string>[] = [
    ...commonEnv(inputs),
    { name: "ADMIN_DATABASE_URL", value: inputs.databaseUrls.admin },
    // admin_role on cms_public: cross-DB reads, plugin DDL, migrations.
    // Not public_role (write-limited).
    { name: "PUBLIC_ADMIN_DATABASE_URL", value: inputs.databaseUrls.publicAdmin },
    // #1329 — admin_role on cms_public_staging: the staging database's
    // plugin schemas and its half of the projection.
    { name: "PUBLIC_STAGING_ADMIN_DATABASE_URL", value: inputs.databaseUrls.publicStagingAdmin },
    // #551 — the admin seeds site_defaults.site_base_url from it (canonical,
    // og:url, sitemap) when it is not configured yet.
    { name: "CAELO_SITE_URL", value: publicSiteUrl(domain) },
    { name: "CAELO_GENERATOR_CLI", value: GENERATOR_CLI },
    // The mounted media bucket (adminMediaVolume). Explicit so the admin's
    // boot check and the static generator name the same path.
    { name: "MEDIA_ROOT_DIR", value: MEDIA_MOUNT_PATH },
    // Issue #37 — shown in the /settings/mcp `claude mcp add` command.
    { name: MCP_ENV_VAR, value: mcpIapServiceAccountEmail(projectId) },
    // The operator-access sync job the admin starts after user/role changes
    // (admin-core security/operator-access/gcp-job-trigger.ts).
    {
      name: OPERATOR_ACCESS_JOB_ENV_VAR,
      value: operatorAccessJobResource(projectId, inputs.region, env),
    },
    // #696 — the job "Install update" starts (upgrader-setup.ts); the admin
    // may only run it, never override it.
    { name: UPGRADER_JOB_ENV_VAR, value: upgraderJobResource(projectId, inputs.region, env) },
    // #819 — the job "Install update" starts for a release that changes the
    // cloud setup (converge-job-setup.ts); start-only as well.
    { name: CONVERGE_JOB_ENV_VAR, value: convergeJobResource(projectId, inputs.region, env) },
    // #875 — the job the quality audit fans its Lighthouse runs out to, and
    // where the tasks write their results (audit-job-setup.ts).
    { name: AUDIT_JOB_ENV_VAR, value: auditJobResource(projectId, inputs.region, env) },
    { name: AUDIT_RESULTS_BUCKET_ENV_VAR, value: gcpBucketName(projectId, env, "audit-results") },
    // #1217 — the job every server-side browser render runs in, the bucket
    // it exchanges inputs and results through, and the media bucket the
    // admin signs a preview's media URLs for (capture-job-setup.ts).
    { name: CAPTURE_JOB_ENV_VAR, value: captureJobResource(projectId, inputs.region, env) },
    { name: CAPTURE_BUCKET_ENV_VAR, value: gcpBucketName(projectId, env, "capture") },
    { name: MEDIA_BUCKET_ENV_VAR, value: gcpBucketName(projectId, env, "media") },
    // Epic #1872 — the job whose tasks render a Stage's pages, and the
    // bucket the admin and the tasks exchange a run's objects through
    // (render-job-setup.ts).
    { name: RENDER_JOB_ENV_VAR, value: renderJobResource(projectId, inputs.region, env) },
    { name: PIPELINE_BUCKET_ENV_VAR, value: gcpBucketName(projectId, env, "pipeline") },
    // #1359, #1360, #1574, epic #1644 — each reporting job and the only IAP
    // identity whose reports the admin takes for it, in catalog order
    // (reporting-job-catalog.ts).
    ...reportingJobAdminEnv(projectId, inputs.region, env),
    // Epic #1644 — both collection stores: the admin writes change files to
    // staging and copies a Stage's releases to live at Publish live
    // (collections-setup.ts).
    {
      name: COLLECTIONS_STAGING_STORE_ENV,
      value: gcpCollectionStore(projectId, env, "staging"),
    },
    { name: COLLECTIONS_LIVE_STORE_ENV, value: gcpCollectionStore(projectId, env, "live") },
    // #1140 — the only IAP identity the admin's scheduler tick endpoint
    // accepts (scheduler-setup.ts).
    {
      name: SCHEDULER_SERVICE_ACCOUNT_ENV_VAR,
      value: schedulerServiceAccountEmail(projectId, env),
    },
    // #914 — where Settings → Google sign-in writes the install's Google
    // sign-in client (add-version only, see the run SA's secretVersionAdder
    // invariant).
    {
      name: OPERATOR_OAUTH_CLIENT_STORE_ENV,
      value: operatorOAuthClientSecretResource(projectId, env),
    },
    // #1654 — where the Owner's visitor-AI keys are added (add-version only,
    // the run SA's secretVersionAdder invariants below).
    { name: VISITOR_AI_KEY_STORE_ENV, value: visitorAiKeySecretResource(projectId, env, "live") },
    {
      name: VISITOR_AI_STAGING_KEY_STORE_ENV,
      value: visitorAiKeySecretResource(projectId, env, "staging"),
    },
    // #1896 — where the Owner's gateway mail keys are added, the same
    // add-version-only grant.
    {
      name: GATEWAY_MAIL_KEY_STORE_ENV,
      value: gatewayMailKeySecretResource(projectId, env, "live"),
    },
    {
      name: GATEWAY_MAIL_STAGING_KEY_STORE_ENV,
      value: gatewayMailKeySecretResource(projectId, env, "staging"),
    },
  ];
  // #1330 — the staging bucket: the full staged build in two slots that the
  // staging gateway serves from (gcp: Stage also keeps its per-run prefixes
  // there for Publish live and rollback).
  admin.push({ name: "CAELO_STAGING_BUCKET", value: gcpBucketName(projectId, env, "staging") });
  if (inputs.provider === "gcp") {
    // v0.2.78 — the GCS StaticPublisher: Stage uploads to staging,
    // Confirm-publish copies to static.
    admin.push({ name: "CAELO_STATIC_BUCKET", value: gcpBucketName(projectId, env, "static") });
  } else {
    // v0.3.1 — the Firebase publisher deploys to this site and declares
    // the /api/** rewrite to the gateway service.
    admin.push(
      { name: "CAELO_FIREBASE_SITE", value: inputs.firebaseSiteId },
      // #1330 — the staging host's Hosting site: Settings → Updates reads
      // the DNS records of its custom domain.
      { name: FIREBASE_STAGING_SITE_ENV, value: inputs.firebaseStagingSiteId },
      { name: "CAELO_GATEWAY_SERVICE", value: inputs.gatewayService },
      { name: "CAELO_GATEWAY_REGION", value: inputs.region },
    );
  }
  // #650 — seeds the admin's staging host setting (staging pages carry it,
  // the staging gateway's gate answers on it); the admin DB is the truth
  // afterwards, changed under Settings → Domains. Every provider since
  // #1330: each serves staging at its own host.
  admin.push({ name: STAGING_HOST_ENV, value: inputs.stagingHost });
  admin.push(...secretEnv("admin", env));
  return admin;
}

// ===========================================================================
// IAM + CDN invariants
// ===========================================================================

/**
 * Cloud CDN policy of the `gcp` stack's static backend bucket. The GCS
 * publisher sets an explicit Cache-Control on every object: content-hashed
 * assets `max-age=31536000, immutable`, pages `max-age=60` + SWR. In
 * CACHE_ALL_STATIC mode `clientTtl` clamps the max-age browsers see and
 * `maxTtl` caps the edge TTL, so both must allow a year or the immutable
 * policy is cut back to 1h (#555). `defaultTtl` applies only to responses
 * without a max-age.
 */
export const STATIC_CDN_POLICY = {
  cacheMode: "CACHE_ALL_STATIC",
  defaultTtl: 3600,
  maxTtl: 31536000,
  clientTtl: 31536000,
} as const;

/**
 * Epic #1644 (#1649) — Cloud CDN on the `gcp` stack's live gateway backend.
 * `USE_ORIGIN_HEADERS`: the CDN keeps only what the gateway marks
 * `public` with an `s-maxage`, which is exactly a collection operation's
 * answer for the release the request names (apps/api-gateway
 * collections.ts); every other gateway answer is `no-store` and passes
 * through. The query string is part of the cache key (the query, the
 * language, the release), and a cached error is never served
 * (`negativeCaching` off). Cache hits never reach the gateway, nor the
 * backend's Cloud Armor policy, which judges only what goes to the origin.
 * The staging gateway's backend gets no CDN: staged pages stay behind the
 * staging gate.
 */
export const GATEWAY_CDN_POLICY = {
  cacheMode: "USE_ORIGIN_HEADERS",
  negativeCaching: false,
  serveWhileStale: 0,
  cacheKeyPolicy: { includeHost: true, includeProtocol: true, includeQueryString: true },
} as const;

/** The `gcp` stack's live gateway backend service (Pulumi adds a suffix). */
export function gatewayBackendPrefix(env: string): string {
  return `${gcpNamePrefix(env)}-gateway-backend`;
}

/** Who an IAM invariant grants a role to. */
export type IamPrincipal =
  /** The runtime SA the admin (and the migration jobs) run as. */
  | "run-sa"
  /** The runtime SA the gateway runs as. */
  | "gateway-sa"
  /** #1328 — the MCP-Auth-Proxy's SA: two secrets, nothing else. */
  | "mcp-auth-proxy-sa"
  /** #1330 — the staging gateway's SA: its login password and the staging bucket. */
  | "staging-gateway-sa"
  /** The `gcp` stack's static-publisher SA. */
  | "static-publisher-sa"
  /** IAP's Google-managed service agent (forwards IAP traffic to Cloud Run). */
  | "iap-service-agent"
  | "allUsers";

/** The resource an IAM invariant's binding lives on. */
export type IamTarget =
  | { readonly kind: "project" }
  | { readonly kind: "secret"; readonly name: string }
  | { readonly kind: "bucket"; readonly bucket: "media" | "static" | "staging" }
  | { readonly kind: "run-service"; readonly service: CloudRunSlug };

/**
 * One IAM binding a stack declares and upgrade ensures.
 *
 * `onFailure` decides what upgrade does when it can neither find nor add the
 * binding: `abort` (before any traffic shifts) when the install cannot work
 * without it, `warn` when only something non-essential degrades.
 */
export interface IamInvariant {
  /**
   * Logical name of the stack resource that declares the binding, without
   * the `${namePrefix}-` prefix — the parity test finds it in the stack by
   * this name.
   */
  readonly stackResource: string;
  readonly role: string;
  readonly member: IamPrincipal;
  readonly target: IamTarget;
  readonly onFailure: "abort" | "warn";
  readonly why: string;
}

const SECRET_ACCESSOR = "roles/secretmanager.secretAccessor";
const SECRET_VERSION_ADDER = "roles/secretmanager.secretVersionAdder";

/** One `secretAccessor` binding a stack declares for a service's run SA. */
export interface RuntimeSecretBinding {
  readonly service: CloudRunSlug;
  readonly secret: RuntimeSecret;
  /** Logical stack resource name, without the `${namePrefix}-` prefix. */
  readonly stackResource: string;
}

/**
 * The `secretAccessor` bindings both stacks declare: each service's run SA
 * on exactly the secrets its env reads ({@link SERVICE_SECRET_ENV}).
 */
export function runtimeSecretBindings(): RuntimeSecretBinding[] {
  return CLOUD_RUN_SLUGS.flatMap((service) =>
    serviceSecrets(service).map((secret) => ({
      service,
      secret,
      // The admin's keep the names they had when one SA served both.
      stackResource: service === "admin" ? `${secret}-binding` : `${service}-${secret}-binding`,
    })),
  );
}

/** The runtime SA each Cloud Run service runs as. */
export const SERVICE_PRINCIPAL: Readonly<Record<CloudRunSlug, IamPrincipal>> = {
  admin: "run-sa",
  gateway: "gateway-sa",
  "staging-gateway": "staging-gateway-sa",
  "mcp-auth-proxy": "mcp-auth-proxy-sa",
};

function secretAccessors(): IamInvariant[] {
  return runtimeSecretBindings().map((b) => ({
    stackResource: b.stackResource,
    role: SECRET_ACCESSOR,
    member: SERVICE_PRINCIPAL[b.service],
    target: { kind: "secret", name: b.secret },
    onFailure: "abort",
    why: `the ${b.service} reads ${b.secret} from Secret Manager at boot`,
  }));
}

/** Bindings both GCP stacks declare beyond the secret accessors and telemetry. */
const GCP_COMMON: readonly IamInvariant[] = [
  {
    stackResource: "admin-operator-oauth-client-version-adder",
    // Why the admin may write a secret at all: the Owner pastes the
    // install's Google sign-in client under Settings → Google sign-in, and
    // the admin stores it where the gateway and the operator-access sync job
    // read it. secretVersionAdder is add-version only (no access, no
    // destroy, no IAM), bound on this one secret only — the admin can
    // replace the client, never read it or any other secret.
    role: SECRET_VERSION_ADDER,
    member: "run-sa",
    target: { kind: "secret", name: "operator-oauth-client" },
    onFailure: "warn",
    why: "the Owner's Google sign-in setup (Settings → Google sign-in) stores the OAuth client; without it only that setup fails",
  },
  // #1654 — the Owner's visitor-AI keys: the same add-version-only grant, one
  // per environment's secret. The admin can replace or remove a key, never
  // read it; each gateway reads only its own (secretAccessors).
  {
    stackResource: "admin-visitor-ai-key-version-adder",
    role: SECRET_VERSION_ADDER,
    member: "run-sa",
    target: { kind: "secret", name: "visitor-ai-key" },
    onFailure: "warn",
    why: "the Owner's visitor-AI key (approval card, Settings → Visitor AI) is stored for the live gateway; without it only storing the key fails",
  },
  {
    stackResource: "admin-visitor-ai-staging-key-version-adder",
    role: SECRET_VERSION_ADDER,
    member: "run-sa",
    target: { kind: "secret", name: "visitor-ai-staging-key" },
    onFailure: "warn",
    why: "staging's visitor-AI key is stored for the staging gateway; without it only storing the key fails",
  },
  // #1896 — the Owner's gateway mail keys: the same add-version-only grant,
  // one per environment's secret. The admin can replace or remove a key,
  // never read it; each gateway reads only its own (secretAccessors).
  {
    stackResource: "admin-gateway-mail-key-version-adder",
    role: SECRET_VERSION_ADDER,
    member: "run-sa",
    target: { kind: "secret", name: "gateway-mail-key" },
    onFailure: "warn",
    why: "the Owner's gateway mail key (Settings → Email) is stored for the live gateway; without it only storing the key fails",
  },
  {
    stackResource: "admin-gateway-mail-staging-key-version-adder",
    role: SECRET_VERSION_ADDER,
    member: "run-sa",
    target: { kind: "secret", name: "gateway-mail-staging-key" },
    onFailure: "warn",
    why: "staging's gateway mail key is stored for the staging gateway; without it only storing the key fails",
  },
  {
    // #1764 — read-only: the services the project enables and their quotas.
    // The admin reads the Cloud Run CPU quota at every job start and sizes
    // the quality check's Lighthouse runs and a search index's tasks from it
    // (admin-core reporting-jobs/run-capacity.ts); a fixed width stopped
    // fresh installs on a new project's 20 vCPU.
    stackResource: "run-quota-viewer",
    role: "roles/serviceusage.serviceUsageViewer",
    member: "run-sa",
    target: { kind: "project" },
    onFailure: "abort",
    why: "the admin sizes the quality check and search index jobs from the project's Cloud Run CPU quota; without it every Stage audit and large index fails to start",
  },
];

/** v0.6.6 — a custom runtime SA gets no telemetry roles implicitly. */
const TELEMETRY: readonly IamInvariant[] = [
  {
    stackResource: "run-log-writer",
    role: "roles/logging.logWriter",
    member: "run-sa",
    target: { kind: "project" },
    onFailure: "warn",
    why: "container logs reach Cloud Logging",
  },
  {
    stackResource: "run-metric-writer",
    role: "roles/monitoring.metricWriter",
    member: "run-sa",
    target: { kind: "project" },
    onFailure: "warn",
    why: "CPU/memory metrics reach Cloud Monitoring (autoscaling signals)",
  },
  {
    stackResource: "gateway-log-writer",
    role: "roles/logging.logWriter",
    member: "gateway-sa",
    target: { kind: "project" },
    onFailure: "warn",
    why: "gateway container logs reach Cloud Logging",
  },
  {
    stackResource: "gateway-metric-writer",
    role: "roles/monitoring.metricWriter",
    member: "gateway-sa",
    target: { kind: "project" },
    onFailure: "warn",
    why: "gateway CPU/memory metrics reach Cloud Monitoring (autoscaling signals)",
  },
  {
    stackResource: "staging-gateway-log-writer",
    role: "roles/logging.logWriter",
    member: "staging-gateway-sa",
    target: { kind: "project" },
    onFailure: "warn",
    why: "staging gateway container logs reach Cloud Logging",
  },
  {
    stackResource: "staging-gateway-metric-writer",
    role: "roles/monitoring.metricWriter",
    member: "staging-gateway-sa",
    target: { kind: "project" },
    onFailure: "warn",
    why: "staging gateway CPU/memory metrics reach Cloud Monitoring (autoscaling signals)",
  },
];

const GCP_ONLY: readonly IamInvariant[] = [
  {
    stackResource: "static-public-read",
    role: "roles/storage.objectViewer",
    member: "allUsers",
    target: { kind: "bucket", bucket: "static" },
    onFailure: "abort",
    why: "Cloud CDN fetches the public site from the static bucket",
  },
  {
    stackResource: "media-rw",
    role: "roles/storage.objectAdmin",
    member: "run-sa",
    target: { kind: "bucket", bucket: "media" },
    onFailure: "abort",
    why: "the admin stores and serves media",
  },
  {
    stackResource: "admin-static-rw",
    role: "roles/storage.objectAdmin",
    member: "run-sa",
    target: { kind: "bucket", bucket: "static" },
    onFailure: "abort",
    why: "Confirm-publish copies the staged build into the static bucket",
  },
  {
    stackResource: "admin-static-bucket-read",
    // Why a bucket role beside objectAdmin: Compute checks the bucket a
    // backend bucket references as the caller on every patch, and Publish
    // live patches the backend bucket's page headers (#1454, contract 24).
    role: STATIC_BUCKET_METADATA_ROLE,
    member: "run-sa",
    target: { kind: "bucket", bucket: "static" },
    onFailure: "abort",
    why: "Publish live and rollback write the build's page headers to the static backend bucket, which Compute allows only to a caller that may read the bucket it serves",
  },
  {
    stackResource: "admin-staging-rw",
    role: "roles/storage.objectAdmin",
    member: "run-sa",
    target: { kind: "bucket", bucket: "staging" },
    onFailure: "abort",
    why: "Stage uploads builds to the private staging bucket (v0.2.78)",
  },
  {
    stackResource: "static-publisher-rw",
    role: "roles/storage.objectAdmin",
    member: "static-publisher-sa",
    target: { kind: "bucket", bucket: "static" },
    onFailure: "warn",
    why: "manual `deploy` uploads as the static-publisher SA (the admin publishes without it)",
  },
  {
    stackResource: "iap-invoke-admin",
    role: "roles/run.invoker",
    member: "iap-service-agent",
    target: { kind: "run-service", service: "admin" },
    onFailure: "abort",
    why: "IAP forwards admin traffic to Cloud Run as its service agent",
  },
  {
    stackResource: "data-gateway-public-invoker",
    role: "roles/run.invoker",
    member: "allUsers",
    target: { kind: "run-service", service: "gateway" },
    onFailure: "abort",
    why: "visitors reach the gateway through the load balancer without a Google identity; its load-balancer-only ingress is what closes the run.app URL",
  },
];

const GCP_FIREBASE_ONLY: readonly IamInvariant[] = [
  {
    stackResource: "media-rw",
    role: "roles/storage.objectAdmin",
    member: "run-sa",
    target: { kind: "bucket", bucket: "media" },
    onFailure: "abort",
    why: "the admin stores and serves media",
  },
  {
    stackResource: "run-firebase-hosting",
    role: "roles/firebasehosting.admin",
    member: "run-sa",
    target: { kind: "project" },
    onFailure: "abort",
    why: "the admin publishes the site to Firebase Hosting",
  },
  {
    stackResource: "data-gateway-public-invoker",
    role: "roles/run.invoker",
    member: "allUsers",
    target: { kind: "run-service", service: "gateway" },
    onFailure: "abort",
    why: "Firebase Hosting rewrites /api/** to the public gateway",
  },
  {
    stackResource: "data-gateway-viewer-for-admin-sa",
    role: "roles/run.viewer",
    member: "run-sa",
    target: { kind: "run-service", service: "gateway" },
    onFailure: "abort",
    why: "Firebase Hosting checks run.services.get on the rewrite target at deploy time (v0.6.5; without it every publish 403s)",
  },
  {
    // #1328 — the service that was the gateway (E13 a); MCP clients call
    // its run.app URL without a Google identity of their own. The stack
    // keeps the binding's old logical name, like the service's.
    stackResource: "gateway-public-invoker",
    role: "roles/run.invoker",
    member: "allUsers",
    target: { kind: "run-service", service: "mcp-auth-proxy" },
    onFailure: "abort",
    why: "MCP clients sign in and call remote MCP at the MCP-Auth-Proxy's run.app URL",
  },
  {
    stackResource: "admin-iap-sa-invoker",
    role: "roles/run.invoker",
    member: "iap-service-agent",
    target: { kind: "run-service", service: "admin" },
    onFailure: "abort",
    why: "IAP forwards admin traffic to Cloud Run as its service agent",
  },
];

/**
 * A binding an older stack declared that upgrade removes once nothing reads
 * through it any more (after the rolls). Pulumi drops it on its own: the
 * stacks no longer declare it.
 */
export interface RetiredIamBinding {
  readonly role: string;
  readonly member: IamPrincipal;
  readonly target: IamTarget;
  readonly why: string;
}

/**
 * #613 — the gateway SA's read access to admin_role's password. Removed
 * only after the gateway rolled onto its own role passwords: a revision
 * that still references the secret would fail to start without it.
 */
export const RETIRED_IAM_BINDINGS: readonly RetiredIamBinding[] = [
  {
    role: SECRET_ACCESSOR,
    member: "gateway-sa",
    target: { kind: "secret", name: "postgres-password" },
    why: "the gateway no longer logs in as admin_role and must not be able to read its password (CLAUDE.md §2)",
  },
  {
    role: SECRET_ACCESSOR,
    member: "gateway-sa",
    target: { kind: "secret", name: "gateway-role-password" },
    why: "the gateway has no cms_admin login at all and must not be able to read gateway_role's password (CLAUDE.md §2, #635)",
  },
  {
    role: SECRET_ACCESSOR,
    member: "gateway-sa",
    target: { kind: "secret", name: "mcp-oauth-seal-key" },
    why: "the remote-MCP broker moved to the MCP-Auth-Proxy (#1328); a hole in a visitor handler must not open or mint the broker's sealed tokens",
  },
  {
    role: SECRET_ACCESSOR,
    member: "gateway-sa",
    target: { kind: "secret", name: "operator-oauth-client" },
    why: "the remote-MCP broker moved to the MCP-Auth-Proxy (#1328); the visitor gateway must not read the Google sign-in client's secret",
  },
  {
    // #1330/#1331 — the gate key moved to the staging gateway's projection.
    role: SECRET_ACCESSOR,
    member: "gateway-sa",
    target: { kind: "secret", name: "staging-gate-secret" },
    why: "the staging gate moved to the staging gateway, which gets its key through the staging projection (#1330); the live gateway must not hold it",
  },
  {
    // gcp-firebase: the Firebase rewrite targets the data gateway since
    // #1328, so the publisher no longer needs to read the proxy.
    role: "roles/run.viewer",
    member: "run-sa",
    target: { kind: "run-service", service: "mcp-auth-proxy" },
    why: "the Firebase /api/** rewrite targets the data gateway since #1328; the admin needs no read access to the MCP-Auth-Proxy",
  },
];

/** Every IAM binding upgrade ensures on an install of `provider`. */
export function stackIamInvariants(provider: GcpProvider): IamInvariant[] {
  return [
    ...secretAccessors(),
    ...GCP_COMMON,
    ...(provider === "gcp" ? GCP_ONLY : GCP_FIREBASE_ONLY),
    ...TELEMETRY,
  ];
}

/**
 * IAM bindings the stacks declare that upgrade deliberately does not ensure,
 * keyed by provider and the stack resource's logical name as written in the
 * stack source, with each `${…}` placeholder written as `*`.
 */
export const STACK_IAM_NOT_ENSURED: Record<GcpProvider, Readonly<Record<string, string>>> = {
  gcp: {
    "admin-iap-allow-*":
      "The IAP allowlist is operator-managed membership from stack config; upgrade must not re-add principals an Owner removed.",
    "mcp-token-creator-*": "Ensured by ensureMcpIapAccess (mcp-iap.ts).",
    "admin-iap-mcp": "Ensured by ensureMcpIapAccess (mcp-iap.ts).",
    "edge-log-sink-bq-perms":
      "The member is the sink's generated writer identity, which only Pulumi knows; analytics only.",
  },
  "gcp-firebase": {
    "admin-iap-*":
      "The IAP allowlist is operator-managed membership from stack config; upgrade must not re-add principals an Owner removed.",
    "admin-invoker-*":
      "Per-principal invoker for the IAP allowlist (operator-managed, see admin-iap-*).",
    "mcp-token-creator-*": "Ensured by ensureMcpIapAccess (mcp-iap.ts).",
    "admin-iap-mcp": "Ensured by ensureMcpIapAccess (mcp-iap.ts).",
  },
};

/** The IAM member string for a principal on a concrete install. */
export function iamMember(
  principal: IamPrincipal,
  install: { readonly projectId: string; readonly projectNumber: string; readonly env: string },
): string {
  switch (principal) {
    case "run-sa":
      return `serviceAccount:${runServiceAccountEmail(install.projectId, install.env)}`;
    case "gateway-sa":
      return `serviceAccount:${gatewayServiceAccountEmail(install.projectId, install.env)}`;
    case "mcp-auth-proxy-sa":
      return `serviceAccount:${mcpAuthProxyServiceAccountEmail(install.projectId, install.env)}`;
    case "staging-gateway-sa":
      return `serviceAccount:${stagingGatewayServiceAccountEmail(install.projectId, install.env)}`;
    case "static-publisher-sa":
      return `serviceAccount:${staticPublisherServiceAccountId(install.env)}@${install.projectId}.iam.gserviceaccount.com`;
    case "iap-service-agent":
      return `serviceAccount:service-${install.projectNumber}@gcp-sa-iap.iam.gserviceaccount.com`;
    case "allUsers":
      return "allUsers";
  }
}

// ===========================================================================
// Firewall rules that must not exist
// ===========================================================================

/** One `allowed` entry of a firewall rule, as the Compute API returns it. */
export interface FirewallAllow {
  readonly IPProtocol: "tcp" | "udp" | "icmp";
  readonly ports?: readonly string[];
}

/**
 * One firewall rule GCP auto-creates on the project's `default` network that
 * a Caelo install must not have, in the exact shape GCP creates it. Only a
 * rule matching this shape is deleted; a rule with the same name in any other
 * shape is someone's deliberate change and is reported instead
 * (default-firewall.ts).
 */
export interface AbsentDefaultFirewallRule {
  readonly name: string;
  /** The rule's exact source ranges as GCP creates it. */
  readonly sourceRanges: readonly string[];
  /** The rule's exact `allowed` entries as GCP creates it (order-insensitive). */
  readonly allowed: readonly FirewallAllow[];
  /**
   * The rule carries traffic between VMs on the `default` network. Deleting
   * it cuts that traffic, so it is only deleted when no VM instance in the
   * project sits on the `default` network (default-firewall.ts checks).
   */
  readonly guardsInstanceTraffic: boolean;
  readonly why: string;
}

/** The auto-created network every new GCP project gets with Compute Engine. */
export const GCP_DEFAULT_NETWORK = "default";

/**
 * Enabling Compute Engine gives a new project the `default` VPC network with
 * four pre-populated ingress firewall rules (priority 65534, documented at
 * https://cloud.google.com/firewall/docs/firewalls, "Pre-populated rules in
 * the default network").
 * Caelo runs no VMs and does not use the `default` network at all: the
 * stacks create their own `${namePrefix}-vpc`, with no firewall rules, for
 * Cloud SQL private IP and Cloud Run direct VPC egress
 * (`vpcAccess.networkInterfaces` points at that network;
 * default-firewall.test.ts pins it). So the rules grant nothing today, but
 * every ISO 27001-style audit flags them, and the first VM anyone adds to the
 * project would inherit them. The wizard and `upgrade` delete all four.
 *
 * The shapes are the documented ones. GCP documents no other variant (older
 * legacy-mode default networks are not described), so a rule in any other
 * shape is reported with the delete command instead of deleted. The network
 * itself stays: deleting it is not ours to decide.
 */
export const ABSENT_DEFAULT_FIREWALL_RULES: readonly AbsentDefaultFirewallRule[] = [
  {
    name: "default-allow-ssh",
    sourceRanges: ["0.0.0.0/0"],
    allowed: [{ IPProtocol: "tcp", ports: ["22"] }],
    guardsInstanceTraffic: false,
    why: "SSH open to 0.0.0.0/0 on the default network; Caelo runs no VMs",
  },
  {
    name: "default-allow-rdp",
    sourceRanges: ["0.0.0.0/0"],
    allowed: [{ IPProtocol: "tcp", ports: ["3389"] }],
    guardsInstanceTraffic: false,
    why: "RDP open to 0.0.0.0/0 on the default network; Caelo runs no VMs",
  },
  {
    name: "default-allow-icmp",
    sourceRanges: ["0.0.0.0/0"],
    allowed: [{ IPProtocol: "icmp" }],
    guardsInstanceTraffic: false,
    why: "ICMP open to 0.0.0.0/0 on the default network; Caelo runs no VMs",
  },
  {
    name: "default-allow-internal",
    sourceRanges: ["10.128.0.0/9"],
    allowed: [
      { IPProtocol: "tcp", ports: ["0-65535"] },
      { IPProtocol: "udp", ports: ["0-65535"] },
      { IPProtocol: "icmp" },
    ],
    guardsInstanceTraffic: true,
    why: "all ports between instances on the default network; Caelo does not use that network",
  },
];

/** `tcp:22 from 0.0.0.0/0` — a rule's shape in one line, for reports. */
export function describeFirewallShape(
  allowed: readonly { readonly IPProtocol: string; readonly ports?: readonly string[] }[],
  sourceRanges: readonly string[],
): string {
  const allow = allowed
    .map((a) => `${a.IPProtocol}${a.ports?.length ? `:${a.ports.join(",")}` : ""}`)
    .join(" ");
  return `${allow || "(none)"} from ${sourceRanges.join(",") || "(no ranges)"}`;
}

/** Name prefix of the `gcp` stack's static backend bucket (Pulumi auto-suffixed). */
export function staticBackendBucketPrefix(env: string): string {
  return `${gcpNamePrefix(env)}-static-backend`;
}

/**
 * #553 — the admin's memory, in Cloud Run / Kubernetes quantity notation.
 * The admin runs the quality audit (Lighthouse driving the bundled
 * Chromium in a child process) next to the editor's requests; 1 GiB left
 * no headroom for both, 2 GiB does. Every adapter exposes the same
 * `adminMemory` knob with this default (CLAUDE.md §11.B), and `upgrade`
 * raises an existing install's admin to it (never lowers a larger value).
 */
export const ADMIN_MEMORY_DEFAULT = "2Gi";

/**
 * Epic #1644 (#1649) — the live and the staging gateway's memory. Search,
 * suggest and read answer from collection index files the gateway keeps
 * parsed in memory (`CAELO_COLLECTIONS_CACHE_MB`,
 * COLLECTIONS_CACHE_MB_DEFAULT), and a search by meaning embeds the query
 * with a model the gateway loads itself (@caelo-cms/shared
 * gateway-memory.ts). On 2026-11-26 (#1745) a searchVIU gateway with 1 GiB
 * was lost in the middle of its first semantic search, and #1747 raised it
 * to 2 GiB; #1777 removed the causes (the model's load is a third of what
 * it was, the cache bound counts parsed bytes), so 1 GiB holds the model's
 * peak and a full cache with a quarter to spare. `upgrade` raises a Google
 * Cloud gateway below it and never lowers a larger value
 * (stack-converge.ts planServiceMemory): an install #1747 raised to 2 GiB
 * keeps it. The Azure stack sizes its gateway app from it, and the AWS
 * stack defines no gateway task yet (#749). Request-billed, so it costs
 * memory only while a request runs.
 */
export const GATEWAY_MEMORY_DEFAULT = "1Gi";

/** The memory upgrade raises each Cloud Run service to (null: the stacks' alone). */
export const SERVICE_MEMORY_FLOOR: Readonly<Record<CloudRunSlug, string | null>> = {
  admin: ADMIN_MEMORY_DEFAULT,
  gateway: GATEWAY_MEMORY_DEFAULT,
  "staging-gateway": GATEWAY_MEMORY_DEFAULT,
  "mcp-auth-proxy": null,
};

/**
 * Parse a memory quantity (`512Mi`, `2Gi`, `2G`, `1.5Gi`) to MiB; null when
 * it is not a quantity this contract understands.
 */
/**
 * #553 — Azure Container Apps (Consumption) only accepts fixed CPU/memory
 * pairs: 0.25 vCPU / 0.5Gi up to 4 vCPU / 8Gi in 0.25 vCPU steps, memory
 * always 2 GiB per vCPU. Map `adminMemory` onto that pair, or throw with
 * the accepted values — an unsupported size must fail before `pulumi up`
 * does, not deploy something else.
 */
export function azureContainerAppResources(quantity: string): {
  readonly cpu: number;
  readonly memory: string;
} {
  const mib = memoryQuantityMiB(quantity);
  if (mib === null || mib % 512 !== 0 || mib < 512 || mib > 8192) {
    throw new Error(
      `caelo-azure:adminMemory "${quantity}" is not a Container Apps size; use 0.5Gi to 8Gi in 0.5Gi steps (e.g. 2Gi = 1 vCPU)`,
    );
  }
  return { cpu: mib / 2048, memory: `${(mib / 1024).toFixed(1)}Gi` };
}

export function memoryQuantityMiB(quantity: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*(Mi|Gi|M|G)$/.exec(quantity.trim());
  if (!m) return null;
  const n = Number(m[1]);
  switch (m[2]) {
    case "Mi":
      return Math.round(n);
    case "Gi":
      return Math.round(n * 1024);
    case "M":
      return Math.round((n * 1000 * 1000) / (1024 * 1024));
    default:
      return Math.round((n * 1000 * 1000 * 1000) / (1024 * 1024));
  }
}
