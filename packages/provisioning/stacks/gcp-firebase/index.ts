// SPDX-License-Identifier: MPL-2.0

/**
 * Caelo GCP Firebase Hosting stack (v0.3.0).
 *
 * Architecture (differs from `gcp/` stack):
 *   - Static site:  Firebase Hosting site (no LB, no BackendBucket)
 *   - Admin:        Cloud Run + custom domain mapping (admin.<domain>)
 *                   + IAP-on-Cloud-Run (no LB IAP)
 *   - Gateway:      Cloud Run `caelo-<env>-data-gateway` + Firebase
 *                   Hosting `rewrites` (no LB, no Cloud Armor)
 *   - Staging gateway: Cloud Run `caelo-<env>-staging-gateway` behind a
 *                   second Hosting site's `**` rewrite (#1330)
 *   - MCP-Auth-Proxy: Cloud Run on its own run.app URL (#1328; the
 *                   service that was the gateway, E13 a of #763)
 *   - Database:     Cloud SQL Postgres on private VPC IP only (same
 *                   as `gcp/`)
 *   - Workers:      share admin Cloud Run (same as `gcp/`)
 *
 * No load balancer and no WAF (epic #763 decision E3): this is the cheap
 * setup. Leaving out the LB, Cloud CDN and the two Cloud Armor policies
 * saves their lines of the cost table (src/wizards/gcp-cost.ts, the
 * source of every price; about $37 a month at list prices). No protection
 * depends on a WAF: the three public services are publicly invokable on
 * their run.app URLs too (`allUsers`, needed by the Firebase rewrites and
 * by MCP clients), so each one sheds junk and rate-limits itself before
 * the database (in-memory budgets per client and per operation, captcha,
 * per-operation database limits, `public_role`'s connection limit and
 * timeouts; docs/dev/gateway-hardening.md), and the instance caps bound
 * the rest. A public service whose feature is off answers a fixed 404
 * before it reads the request (E14 a). Where a provider has a WAF (gcp:
 * Cloud Armor), it is an extra layer.
 *
 * Code structure mirrors `packages/provisioning/stacks/gcp/index.ts`
 * for the shared blocks (VPC, Secrets, Cloud SQL, run SA, Cloud Run
 * services); the divergent blocks (Firebase Hosting site, Cloud Run
 * domain mapping, Cloud Run IAP) live at the bottom of this file.
 * Shared code lives in `packages/provisioning/src/` (imported here).
 */

import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type { CloudAdapterOutputs, DnsRecord } from "../../dist/adapter.js";
import { cloudSqlMemory, requireDatabaseMemory } from "../../dist/database-memory.js";
import {
  firebaseStagingSiteId,
  gatewayServiceAccountId,
  gcpBucketName,
  gcpSecretId,
  MCP_IAP_SERVICE_ACCOUNT_ID,
  mcpAuthProxyServiceAccountId,
  runServiceAccountId,
  stagingGatewayServiceAccountId,
} from "../../dist/gcp-names.js";
import {
  assertMinInstancesFit,
  configuredInstanceCount,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
  stackScaleOut,
} from "../../dist/pool-budget-stack.js";
import {
  ADMIN_MEMORY_DEFAULT,
  adminEnvContract,
  adminMediaVolume,
  adminMediaVolumeTemplate,
  CLOUD_RUN_IGNORE_CHANGES,
  CLOUD_SQL_PSA_CONNECTION_TYPE,
  CLOUD_SQL_SERVER_CA_MODE,
  CLOUD_SQL_SSL_MODE,
  type CloudRunEnvVar,
  type CloudRunSlug,
  cloudSqlDnsZoneName,
  cloudSqlPrivateDnsName,
  DEFAULT_MCP_AUTH_PROXY_MAX_INSTANCES,
  databaseUrls,
  defaultStagingHost,
  fixedCloudRunServiceName,
  GATEWAY_MEMORY_DEFAULT,
  gatewayEnvContract,
  MCP_AUTH_PROXY_TIMEOUT_SECONDS,
  mcpAuthProxyEnvContract,
  REMOTE_MCP_IDENTITY_CONFIG,
  type RuntimeSecret,
  remoteMcpIdentityStackEnv,
  runtimeSecretBindings,
  SERVICE_CPU_IDLE,
  SERVICE_VPC_EGRESS,
  secretFileVolumesTemplate,
} from "../../dist/stack-contract.js";
import { DEPLOY_GATEWAYS_CONFIG, parseDeployGateways } from "../../dist/stack-gateways.js";

const cfg = new pulumi.Config();
const domain = cfg.require("domain");
// #650 — the protected staging site's host (wizard / `--staging-domain`).
const stagingHost = cfg.get("stagingDomain") ?? defaultStagingHost(domain);
const ownerEmail = cfg.require("ownerEmail");
const project = cfg.require("project");
// #607 — chosen by the operator in the wizard and fixed after install; no
// default, so a stack run without it fails instead of landing in a region
// nobody picked.
const region = cfg.require("region");

// Where Secret Manager keeps the secret payloads. Fixed at create time —
// changing it replaces every secret — so the wizard pins it per stack:
// `regional` (the install region) for new stacks, because orgs with a
// `gcp.resourceLocations` policy reject `auto` (it resolves to location
// "global"); `auto` for stacks whose secrets already exist that way.
const secretReplicationMode = cfg.require("secretReplication");
if (secretReplicationMode !== "auto" && secretReplicationMode !== "regional") {
  throw new Error(`secretReplication must be "auto" or "regional", got "${secretReplicationMode}"`);
}
const secretReplication =
  secretReplicationMode === "regional"
    ? { userManaged: { replicas: [{ location: region }] } }
    : { auto: {} };

// === Operator-tunable knobs ===
const cloudSqlTier = cfg.get("cloudSqlTier") ?? "db-f1-micro";
const cloudSqlHa = cfg.getBoolean("cloudSqlHa") ?? false;
const cloudSqlEdition = cfg.get("cloudSqlEdition") ?? "ENTERPRISE";
const deletionProtection = cfg.getBoolean("deletionProtection") ?? false;
const adminMinInstances = Number.parseInt(cfg.get("adminMinInstances") ?? "0", 10);
// #553 — the admin also runs the Lighthouse quality audit; same knob and
// default on every adapter (stack-contract.ts ADMIN_MEMORY_DEFAULT).
const adminMemory = cfg.get("adminMemory") ?? ADMIN_MEMORY_DEFAULT;
const gatewayMinInstances = Number.parseInt(cfg.get("gatewayMinInstances") ?? "0", 10);
const maxConnections = Number.parseInt(
  cfg.get("maxConnections") ?? String(DEFAULT_MAX_CONNECTIONS["gcp-firebase"]),
  10,
);
// #1254, #1772 — every service's pool sizes and scale-out, from the
// server's max_connections and its tier's memory (stacks/gcp has the long
// comment): unset, `adminMaxInstances` / `gatewayMaxInstances` are the most
// the tier holds.
const poolBudget = stackScaleOut("gcp-firebase", {
  maxConnections,
  database: requireDatabaseMemory(cloudSqlMemory(cloudSqlTier)),
  adminMaxInstances: configuredInstanceCount(cfg.get("adminMaxInstances")),
  gatewayMaxInstances: configuredInstanceCount(cfg.get("gatewayMaxInstances")),
  // #1329 — the staging gateway (P3b-2) is budgeted from this release on.
  stagingGatewayMaxInstances: DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
});
const { adminMaxInstances, gatewayMaxInstances } = poolBudget;
// Refused here, at preview: Cloud Run would refuse it only at deploy.
assertMinInstancesFit("adminMinInstances", adminMinInstances, adminMaxInstances);
assertMinInstancesFit("gatewayMinInstances", gatewayMinInstances, gatewayMaxInstances);
const backupRetentionDays = Number.parseInt(cfg.get("backupRetentionDays") ?? "7", 10);
const iapAllowlistRaw = cfg.get("iapAllowlist");
const iapAllowlist =
  iapAllowlistRaw && iapAllowlistRaw.trim().length > 0
    ? iapAllowlistRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [`user:${ownerEmail}`];

const env = pulumi.getStack() as "dev" | "staging" | "production";
const namePrefix = `caelo-${env}`;
const adminDomain = `admin.${domain}`;
// Firebase site IDs are GLOBALLY unique across all Firebase projects —
// and reserved for ~30 days even after the parent project is deleted.
// A fixed default like `caelo-production-site` collides on re-install
// or after a failed run against a soft-deleted project. The suffix is
// a `random.RandomId` so it persists in Pulumi state across `up` runs
// but stays unique across installs. Operator override stays available
// for branded URLs (e.g. `cms.example.com` → `cms-example-com`).
const firebaseSiteSuffix = new random.RandomId(`${namePrefix}-firebase-site-suffix`, {
  byteLength: 3, // 6 hex chars — `caelo-production-site-abc123`
});
const firebaseSiteIdOverride = cfg.get("firebaseSiteId");
const firebaseSiteId: pulumi.Input<string> = firebaseSiteIdOverride
  ? firebaseSiteIdOverride
  : pulumi.interpolate`${namePrefix}-site-${firebaseSiteSuffix.hex}`;

const gcpProvider = new gcp.Provider(`${namePrefix}-gcp`, { project, region });
const opts = { provider: gcpProvider };

// =========================================================================
// VPC for private Cloud SQL — Cloud Run reaches Postgres via private IP only
// =========================================================================

const network = new gcp.compute.Network(
  `${namePrefix}-vpc`,
  { autoCreateSubnetworks: false, description: `Caelo ${env} VPC` },
  opts,
);

const subnet = new gcp.compute.Subnetwork(
  `${namePrefix}-subnet`,
  {
    region,
    ipCidrRange: "10.20.0.0/20",
    network: network.id,
    privateIpGoogleAccess: true,
  },
  opts,
);

const privateIpAlloc = new gcp.compute.GlobalAddress(
  `${namePrefix}-pg-private-ip`,
  {
    purpose: "VPC_PEERING",
    addressType: "INTERNAL",
    prefixLength: 16,
    network: network.id,
  },
  opts,
);

const sqlPeering = new gcp.servicenetworking.Connection(
  `${namePrefix}-pg-peering`,
  {
    network: network.id,
    service: "servicenetworking.googleapis.com",
    reservedPeeringRanges: [privateIpAlloc.name],
  },
  opts,
);

// =========================================================================
// Secret Manager — random.RandomBytes for stable values across `pulumi up`
// (v0.2.81 fix: pre-v0.2.81 every up rotated secrets, breaking the KEK).
// =========================================================================

const pgPasswordBytes = new random.RandomBytes(`${namePrefix}-pg-password-bytes`, { length: 32 });
const kekBytes = new random.RandomBytes(`${namePrefix}-secret-kek-bytes`, { length: 32 });

const postgresPassword = pulumi.secret(pgPasswordBytes.hex);
const caeloSecretKek = pulumi.secret(kekBytes.hex);
// v0.3.2 — anthropic-api-key Secret + Pulumi config dropped. The
// runtime AI provider configuration lives at /settings/ai (key
// encrypted under the project KEK + stored in ai_providers).
// Pre-v0.3.2 the wizard prompted for a key + Pulumi provisioned a
// Secret + SecretVersion, but the Cloud Run service never read it
// (no env-var mount existed). Dead code path removed.
// v0.6.6 — resend-api-key secret + IAM binding removed. The Resend
// API key now lives in the email_config DB row (set via the Owner UI
// /settings/email/pending flow per email_config_pending.ts), not in
// Secret Manager. The Pulumi-managed secret + binding were scaffolded
// in v0.3.0 but never wired to runtime (transport.ts reads from
// cfg.config.apiKey, never from Secret Manager). Drop to reduce
// surface area + monthly cost.
// csrf-secret + cookie-secret were dropped for the same reason: CSRF
// secrets are per session (in cms_admin) and the gateway's cookie secret
// lives in site_settings — nothing read the Secret Manager copies.
// `pulumi up` deletes them; `cms-provision upgrade` leaves them in place.
//
// internal-secret (CAELO_INTERNAL_SECRET) and tool-approval-secret
// (CAELO_TOOL_APPROVAL_SECRET) are generated by the CLI, not here (see the
// same note in stacks/gcp/index.ts); this program references them by id.

interface MadeSecret {
  resource: gcp.secretmanager.Secret;
  version: gcp.secretmanager.SecretVersion;
}

function makeSecret(name: string, value: pulumi.Output<string>): MadeSecret {
  const resource = new gcp.secretmanager.Secret(
    `${namePrefix}-${name}`,
    { secretId: gcpSecretId(env, name), replication: secretReplication },
    opts,
  );
  const version = new gcp.secretmanager.SecretVersion(
    `${namePrefix}-${name}-v1`,
    { secret: resource.name, secretData: value },
    { ...opts, dependsOn: [resource] },
  );
  return { resource, version };
}

const pgSecret = makeSecret("postgres-password", postgresPassword);
const kekSecret = makeSecret("secret-kek", caeloSecretKek);

// The id each runtime secret is bound by: the Pulumi resource where this
// program owns the secret, the CLI-generated id otherwise.
const runtimeSecretIds: Record<RuntimeSecret, pulumi.Input<string>> = {
  "postgres-password": pgSecret.resource.secretId,
  "secret-kek": kekSecret.resource.secretId,
  "internal-secret": gcpSecretId(env, "internal-secret"),
  "tool-approval-secret": gcpSecretId(env, "tool-approval-secret"),
  "staging-gate-secret": gcpSecretId(env, "staging-gate-secret"),
  "public-role-password": gcpSecretId(env, "public-role-password"),
  // #1329 — the staging gateway's login, never the live one's.
  "public-staging-role-password": gcpSecretId(env, "public-staging-role-password"),
  // #914 / #806 — the Owner-set Google sign-in client (a placeholder until
  // then; IAP login, IAP programmatic access and the remote-MCP broker) and
  // the broker's seal key, both CLI-generated.
  "operator-oauth-client": gcpSecretId(env, "operator-oauth-client"),
  // #1654 — the visitor AI's key per environment, CLI-generated as `{}`.
  "visitor-ai-key": gcpSecretId(env, "visitor-ai-key"),
  "visitor-ai-staging-key": gcpSecretId(env, "visitor-ai-staging-key"),
  // #1896 — the gateways' mail key per environment, CLI-generated as `{}`.
  "gateway-mail-key": gcpSecretId(env, "gateway-mail-key"),
  "gateway-mail-staging-key": gcpSecretId(env, "gateway-mail-staging-key"),
  "mcp-oauth-seal-key": gcpSecretId(env, "mcp-oauth-seal-key"),
};

// #613 — public_role's own password (CLI-generated, stack-contract.ts
// DATABASE_ROLE_SECRET), so the gateway, which reads it, never holds
// admin_role's. The gateway has no other database login (#635).
const publicRolePassword = pulumi.secret(
  gcp.secretmanager.getSecretVersionOutput(
    { project, secret: gcpSecretId(env, "public-role-password") },
    { provider: gcpProvider },
  ).secretData,
);
// #1329 — public_staging_role's own password (CLI-generated like the one
// above): the staging gateway's only login, on cms_public_staging only.
const publicStagingRolePassword = pulumi.secret(
  gcp.secretmanager.getSecretVersionOutput(
    { project, secret: gcpSecretId(env, "public-staging-role-password") },
    { provider: gcpProvider },
  ).secretData,
);

// =========================================================================
// Tier 4 — Cloud SQL Postgres (private IP only; HA configurable)
// =========================================================================

const sqlInstance = new gcp.sql.DatabaseInstance(
  `${namePrefix}-pg`,
  {
    databaseVersion: "POSTGRES_16",
    region,
    settings: {
      tier: cloudSqlTier,
      edition: cloudSqlEdition,
      availabilityType: cloudSqlHa ? "REGIONAL" : "ZONAL",
      diskSize: 20,
      diskType: "PD_SSD",
      diskAutoresize: true,
      backupConfiguration: {
        enabled: true,
        startTime: "03:00",
        backupRetentionSettings: { retainedBackups: backupRetentionDays },
        pointInTimeRecoveryEnabled: true,
        transactionLogRetentionDays: 7,
      },
      ipConfiguration: {
        ipv4Enabled: false,
        privateNetwork: network.id,
        enablePrivatePathForGoogleCloudServices: true,
        // #1338 — the shared CA names the instance's DNS name in its server
        // certificate, so every client verifies it (sslmode=verify-full);
        // unencrypted connections are refused outright.
        serverCaMode: CLOUD_SQL_SERVER_CA_MODE,
        sslMode: CLOUD_SQL_SSL_MODE,
      },
      databaseFlags: [
        { name: "max_connections", value: maxConnections.toString() },
        // The operator-access sync job logs in as its service account (Cloud
        // SQL IAM database authentication, no password). No restart needed.
        { name: "cloudsql.iam_authentication", value: "on" },
      ],
    },
    deletionProtection,
  },
  { ...opts, dependsOn: [sqlPeering] },
);

const cmsAdminDb = new gcp.sql.Database(
  `${namePrefix}-cms-admin`,
  { instance: sqlInstance.name, name: "cms_admin" },
  opts,
);
const cmsPublicDb = new gcp.sql.Database(
  `${namePrefix}-cms-public`,
  { instance: sqlInstance.name, name: "cms_public" },
  opts,
);
// #1329 — staging's own data: the twin of cms_public on the same instance
// (no extra cost), reached by the staging gateway only.
const cmsPublicStagingDb = new gcp.sql.Database(
  `${namePrefix}-cms-public-staging`,
  { instance: sqlInstance.name, name: "cms_public_staging" },
  opts,
);

const pgAdminUser = new gcp.sql.User(
  `${namePrefix}-admin-user`,
  { instance: sqlInstance.name, name: "admin_role", password: postgresPassword },
  opts,
);
// #633 — the Admin API makes this user a member of cloudsqlsuperuser, and
// the stack cannot declare "no roles" (an empty `databaseRoles` reads as
// unset, and the field is write-only, so drift would never show).
// `cms-provision` revokes the membership on every install pass and every
// `upgrade` (public-role-isolation.ts); the migration job's role audit
// fails the install or upgrade while it remains
// (packages/migrations/src/role-audit.ts).
new gcp.sql.User(
  `${namePrefix}-public-user`,
  { instance: sqlInstance.name, name: "public_role", password: publicRolePassword },
  opts,
);
// #1329 — the staging gateway's login: an Admin API user like public_role,
// so the same membership revoke (public-role-isolation.ts) and the same
// audit apply; migration 0530 gives it CONNECT on cms_public_staging only.
new gcp.sql.User(
  `${namePrefix}-public-staging-user`,
  { instance: sqlInstance.name, name: "public_staging_role", password: publicStagingRolePassword },
  opts,
);

// #1338 — the instance's DNS name, resolved to its private IP by a private
// zone in the VPC (Cloud SQL assigns the name, it does not resolve it).
// Every client dials this name with sslmode=verify-full; the certificate
// names no IP. `cms-provision upgrade` converges the same zone and record
// through gcloud (cloudsql-tls.ts); the installer adopts them (#1079).
const sqlDnsName = sqlInstance.dnsNames.apply((names) => {
  const name = cloudSqlPrivateDnsName(names);
  if (!name) {
    throw new Error(
      `Cloud SQL instance has no ${CLOUD_SQL_PSA_CONNECTION_TYPE} DNS name; it needs the shared server CA (${CLOUD_SQL_SERVER_CA_MODE}) for verify-full connections (#1338)`,
    );
  }
  return name;
});
const sqlDnsZone = new gcp.dns.ManagedZone(
  `${namePrefix}-pg-dns`,
  {
    name: cloudSqlDnsZoneName(env),
    dnsName: pulumi.interpolate`${sqlDnsName}.`,
    visibility: "private",
    privateVisibilityConfig: { networks: [{ networkUrl: network.id }] },
    description: `Caelo ${env}: the Cloud SQL instance's DNS name inside the VPC (#1338)`,
  },
  opts,
);
const sqlDnsRecord = new gcp.dns.RecordSet(
  `${namePrefix}-pg-dns-a`,
  {
    // Literal names, not the zone's outputs: the installer can then adopt
    // a record an upgrade created (adopt-existing.ts) from the preview.
    managedZone: cloudSqlDnsZoneName(env),
    name: pulumi.interpolate`${sqlDnsName}.`,
    type: "A",
    ttl: 300,
    rrdatas: [sqlInstance.privateIpAddress],
  },
  { ...opts, dependsOn: [sqlDnsZone] },
);

// Password-less connection URLs (stack-contract.ts databaseUrls); the
// services get the password as a Secret Manager reference. Tied to the
// record so no revision boots before its database host resolves.
const dbUrls = pulumi.all([sqlDnsName, sqlDnsRecord.id]).apply(([host]) => databaseUrls(host));

// =========================================================================
// Media bucket — private, signed-URL access only (same as `gcp` stack)
// =========================================================================

const mediaBucket = new gcp.storage.Bucket(
  `${namePrefix}-media`,
  {
    name: gcpBucketName(project, env, "media"),
    location: region.toUpperCase(),
    uniformBucketLevelAccess: true,
    forceDestroy: env !== "production",
    versioning: { enabled: env === "production" },
  },
  opts,
);

// =========================================================================
// Cloud Run service account + IAM roles
// =========================================================================

const runSa = new gcp.serviceaccount.Account(
  `${namePrefix}-run-sa`,
  {
    accountId: runServiceAccountId(env),
    displayName: `Caelo ${env} Cloud Run service account`,
  },
  opts,
);

// The gateway runs as its own SA so it can read only the secrets it needs
// (stack-contract.ts SERVICE_SECRET_ENV). `cms-provision upgrade` creates it
// on older installs, hence createIgnoreAlreadyExists.
const gatewaySa = new gcp.serviceaccount.Account(
  `${namePrefix}-gateway-sa`,
  {
    accountId: gatewayServiceAccountId(env),
    displayName: `Caelo ${env} gateway`,
    createIgnoreAlreadyExists: true,
  },
  opts,
);
// #1328 — the MCP-Auth-Proxy's own SA: secretAccessor on its two secrets
// below and nothing else — no project role, not even the log writer (Cloud
// Run ships a container's stdout to Cloud Logging without one).
const mcpAuthProxySa = new gcp.serviceaccount.Account(
  `${namePrefix}-mcp-auth-proxy-sa`,
  {
    accountId: mcpAuthProxyServiceAccountId(env),
    displayName: `Caelo ${env} MCP-Auth-Proxy`,
    createIgnoreAlreadyExists: true,
  },
  opts,
);
// #1330 — the staging gateway's own SA and (below) its secretAccessor on
// its one login password, plus the telemetry roles. Its service, its read
// access to the staging bucket and its edge (gcp: NEG, backend, host rule,
// certificate; gcp-firebase: the second Hosting site) are the CLI's
// (staging-gateway-setup.ts, after the first `up` and in every converge).
const stagingGatewaySa = new gcp.serviceaccount.Account(
  `${namePrefix}-staging-gateway-sa`,
  {
    accountId: stagingGatewayServiceAccountId(env),
    displayName: `Caelo ${env} staging gateway`,
    createIgnoreAlreadyExists: true,
  },
  opts,
);
const serviceSa: Record<CloudRunSlug, gcp.serviceaccount.Account> = {
  admin: runSa,
  gateway: gatewaySa,
  "staging-gateway": stagingGatewaySa,
  "mcp-auth-proxy": mcpAuthProxySa,
};

// secretAccessor for each service's SA on exactly the secrets its env reads.
// Cloud Run refuses to deploy a revision whose SA can't read a referenced
// secret, so each service waits for its bindings.
const secretBindings: Record<CloudRunSlug, gcp.secretmanager.SecretIamMember[]> = {
  admin: [],
  gateway: [],
  "staging-gateway": [],
  "mcp-auth-proxy": [],
};
for (const binding of runtimeSecretBindings()) {
  secretBindings[binding.service].push(
    new gcp.secretmanager.SecretIamMember(
      `${namePrefix}-${binding.stackResource}`,
      {
        secretId: runtimeSecretIds[binding.secret],
        role: "roles/secretmanager.secretAccessor",
        member: pulumi.interpolate`serviceAccount:${serviceSa[binding.service].email}`,
      },
      opts,
    ),
  );
}

// #914 — the Owner's Google sign-in setup (Settings → Google sign-in) stores
// the install's Google OAuth client in this one secret. Add-version only: the
// admin can replace the client the gateway and the operator-access job read, never read it back or touch any
// other secret (stack-contract.ts GCP_COMMON says why).
new gcp.secretmanager.SecretIamMember(
  `${namePrefix}-admin-operator-oauth-client-version-adder`,
  {
    secretId: runtimeSecretIds["operator-oauth-client"],
    role: "roles/secretmanager.secretVersionAdder",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);

// #1654 — the Owner's visitor-AI keys, one secret per environment, the same
// add-version-only grant: the admin stores or removes a key, never reads
// one; each gateway reads only its own (stack-contract.ts GCP_COMMON).
new gcp.secretmanager.SecretIamMember(
  `${namePrefix}-admin-visitor-ai-key-version-adder`,
  {
    secretId: runtimeSecretIds["visitor-ai-key"],
    role: "roles/secretmanager.secretVersionAdder",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);
new gcp.secretmanager.SecretIamMember(
  `${namePrefix}-admin-visitor-ai-staging-key-version-adder`,
  {
    secretId: runtimeSecretIds["visitor-ai-staging-key"],
    role: "roles/secretmanager.secretVersionAdder",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);

// #1896 — the Owner's gateway mail keys, one secret per environment, the
// same add-version-only grant: the admin stores or removes a key, never
// reads one; each gateway reads only its own (stack-contract.ts GCP_COMMON).
new gcp.secretmanager.SecretIamMember(
  `${namePrefix}-admin-gateway-mail-key-version-adder`,
  {
    secretId: runtimeSecretIds["gateway-mail-key"],
    role: "roles/secretmanager.secretVersionAdder",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);
new gcp.secretmanager.SecretIamMember(
  `${namePrefix}-admin-gateway-mail-staging-key-version-adder`,
  {
    secretId: runtimeSecretIds["gateway-mail-staging-key"],
    role: "roles/secretmanager.secretVersionAdder",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);

new gcp.storage.BucketIAMMember(
  `${namePrefix}-media-rw`,
  {
    bucket: mediaBucket.name,
    role: "roles/storage.objectAdmin",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);

// v0.3.0 — Firebase Hosting admin role for the static-publisher path.
// The admin Cloud Run service calls the Firebase Hosting REST API to
// create versions, populateFiles, finalize, and create channels.
new gcp.projects.IAMMember(
  `${namePrefix}-run-firebase-hosting`,
  {
    project,
    role: "roles/firebasehosting.admin",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);

// v0.6.6 — Cloud Run telemetry IAM. When a Cloud Run service is
// assigned a CUSTOM runtime SA (serviceAccount: runSa.email below),
// Cloud Run does NOT automatically grant that SA the roles needed
// for telemetry to flow:
//   - roles/logging.logWriter: container stdout → Cloud Logging
//   - roles/monitoring.metricWriter: CPU/memory metrics → autoscaler
// The default Compute Engine SA gets these implicitly; our custom
// runSa needs them explicit. Without these, logs vanish silently and
// autoscaling decisions degrade. Project-scoped (telemetry endpoints
// are project-level resources).
new gcp.projects.IAMMember(
  `${namePrefix}-run-log-writer`,
  {
    project,
    role: "roles/logging.logWriter",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);
new gcp.projects.IAMMember(
  `${namePrefix}-run-metric-writer`,
  {
    project,
    role: "roles/monitoring.metricWriter",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);
// #1764 — the admin reads the project's Cloud Run CPU quota (read-only) to
// size the quality check's Lighthouse runs and a search index's tasks.
new gcp.projects.IAMMember(
  `${namePrefix}-run-quota-viewer`,
  {
    project,
    role: "roles/serviceusage.serviceUsageViewer",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);
new gcp.projects.IAMMember(
  `${namePrefix}-gateway-log-writer`,
  {
    project,
    role: "roles/logging.logWriter",
    member: pulumi.interpolate`serviceAccount:${gatewaySa.email}`,
  },
  opts,
);
new gcp.projects.IAMMember(
  `${namePrefix}-gateway-metric-writer`,
  {
    project,
    role: "roles/monitoring.metricWriter",
    member: pulumi.interpolate`serviceAccount:${gatewaySa.email}`,
  },
  opts,
);
new gcp.projects.IAMMember(
  `${namePrefix}-staging-gateway-log-writer`,
  {
    project,
    role: "roles/logging.logWriter",
    member: pulumi.interpolate`serviceAccount:${stagingGatewaySa.email}`,
  },
  opts,
);
new gcp.projects.IAMMember(
  `${namePrefix}-staging-gateway-metric-writer`,
  {
    project,
    role: "roles/monitoring.metricWriter",
    member: pulumi.interpolate`serviceAccount:${stagingGatewaySa.email}`,
  },
  opts,
);

// =========================================================================
// Tier 1 — Firebase Hosting site
// =========================================================================

// v0.3.6 — initialize Firebase services on the GCP project. A
// project with `firebase.googleapis.com` enabled is NOT
// automatically a Firebase project — Firebase needs an explicit
// `addFirebase` API call (via gcp.firebase.Project) before
// HostingSite can be created. Without this v0.3.5 hit "Error 403:
// The caller does not have permission" on HostingSite create.
const firebaseProject = new gcp.firebase.Project(
  `${namePrefix}-firebase-project`,
  { project },
  opts,
);

const firebaseSite = new gcp.firebase.HostingSite(
  `${namePrefix}-firebase-site`,
  {
    project,
    siteId: firebaseSiteId,
  },
  { ...opts, dependsOn: [firebaseProject] },
);

// Custom domain on the Firebase site for the apex. The operator wires
// DNS by following the records printed in the stack outputs.
const firebaseCustomDomain = new gcp.firebase.HostingCustomDomain(
  `${namePrefix}-firebase-apex`,
  {
    project,
    // Use the input string (known at config time) instead of the
    // resource's siteId output — the typed output is
    // `Output<string | undefined>` but Input<string> doesn't accept
    // undefined.
    siteId: firebaseSiteId,
    customDomain: domain,
    waitDnsVerification: false,
  },
  { ...opts, dependsOn: [firebaseSite] },
);

// =========================================================================
// Cloud Run services — admin, data gateway, MCP-Auth-Proxy
// =========================================================================

interface CloudRunArgs {
  readonly serviceName: CloudRunSlug;
  /**
   * The Pulumi resource name, when it is not `${namePrefix}-<serviceName>`.
   * #1328 E13 a: the proxy keeps the logical name the gateway had, so Pulumi
   * keeps the same resource and its auto-generated service name — an alias
   * under a new name would let the provider pick a new name, and a new
   * service means a new run.app URL.
   */
  readonly resourceName?: string;
  readonly minInstances: number;
  readonly maxInstances: number;
  /**
   * #1772 — the labels recording which of the service's budgeted settings
   * this stack set from the database tier's size (pool-budget-stack.ts
   * BUDGET_RECORD_LABELS). `upgrade` reads them to tell Caelo's values,
   * which follow the database, from the operator's, which stay.
   */
  readonly budgetLabels?: Readonly<Record<string, string>>;
  readonly memory: string;
  readonly timeout: string;
  /**
   * The service's complete env — plain values and Secret Manager
   * references: its env contract (src/stack-contract.ts).
   */
  readonly contractEnv: ReadonlyArray<CloudRunEnvVar<pulumi.Input<string>>>;
  /**
   * The admin's media: the media bucket mounted as a Cloud Storage volume
   * (src/stack-contract.ts adminMediaVolume — upgrade adds the same volume
   * to existing installs). Without it media lands on the container's
   * in-memory filesystem and is lost with the instance.
   */
  readonly mediaVolume?: ReturnType<typeof adminMediaVolumeTemplate>;
  /** v0.3.1 — admin: ALL (so IAP gates internet traffic). Every
   *  service is ALL today: the public ones are reached through Firebase
   *  Hosting rewrites and their run.app URLs (E3 of #763). */
  readonly ingress: "INGRESS_TRAFFIC_ALL" | "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER";
  /** v0.3.1 — set true on admin so Cloud Run IAP gates traffic. */
  readonly iapEnabled?: boolean;
}

// Same image-pin mechanism as the gcp stack: the wizard resolves the
// floating `:latest` release tag to a sha256 digest at provision time
// and stores it as `image-digest-<service>` config. Reading it here
// keeps every `pulumi up` on the exact resolved image — and never
// rolls a digest-pinned service (e.g. after `cms-provision upgrade`)
// back to whatever the floating tag currently points at. Pre-v0.11
// this stack hardcoded `:main` and silently ignored the wizard's pin.
function imageRef(service: string): string {
  const digest = cfg.get(`image-digest-${service}`);
  const base = `europe-west1-docker.pkg.dev/caelo-website/caelo-cms-images/${service}`;
  return digest ? `${base}@${digest}` : `${base}:${cfg.get("image-tag") ?? "latest"}`;
}

// #1082 — the remote-MCP identity env (stack-contract.ts RemoteMcpIdentity):
// names generated identities no resource here can take as input, so the CLI
// resolves them from the live install and writes them as config before `up`.
// Declared here so the stack is their one owner and `up` keeps them.
const remoteMcpEnv = remoteMcpIdentityStackEnv(cfg.get(REMOTE_MCP_IDENTITY_CONFIG));

function cloudRunService(args: CloudRunArgs): gcp.cloudrunv2.Service {
  // #1328 — the data gateway has a fixed name: the converge creates it on
  // installs whose stack predates it, and the installer adopts that one.
  const fixedName = fixedCloudRunServiceName("gcp-firebase", env, args.serviceName);
  return new gcp.cloudrunv2.Service(
    args.resourceName ?? `${namePrefix}-${args.serviceName}`,
    {
      ...(fixedName ? { name: fixedName } : {}),
      location: region,
      ingress: args.ingress,
      // v0.3.1 — Cloud Run native IAP. With this on, every request
      // is gated by IAP before the container sees it. Allowlisted
      // users get through via the IAM bindings further below;
      // others get a 403 from IAP's login challenge.
      iapEnabled: args.iapEnabled ?? false,
      deletionProtection,
      // Labels another writer adds stay (the provider manages only these).
      ...(args.budgetLabels ? { labels: { ...args.budgetLabels } } : {}),
      template: {
        serviceAccount: serviceSa[args.serviceName].email,
        scaling: {
          minInstanceCount: args.minInstances,
          maxInstanceCount: args.maxInstances,
        },
        timeout: args.timeout,
        ...(args.mediaVolume
          ? { executionEnvironment: args.mediaVolume.executionEnvironment }
          : {}),
        // The admin's media bucket, plus each service's secret files (#806:
        // the MCP-Auth-Proxy's remote-MCP OAuth client) — both from the
        // contract upgrade applies to existing installs.
        volumes: [
          ...(args.mediaVolume?.volumes ?? []),
          ...secretFileVolumesTemplate(args.serviceName, env).volumes,
        ],
        containers: [
          {
            image: imageRef(args.serviceName),
            envs: [...args.contractEnv],
            volumeMounts: [
              ...(args.mediaVolume?.volumeMounts ?? []),
              ...secretFileVolumesTemplate(args.serviceName, env).volumeMounts,
            ],
            // Explicit: a missing cpuIdle means always-on CPU (stack-contract.ts).
            resources: {
              limits: { cpu: "1", memory: args.memory },
              cpuIdle: SERVICE_CPU_IDLE[args.serviceName],
            },
          },
        ],
        // #1328 — the MCP-Auth-Proxy gets no route into the VPC (and so
        // none to Cloud SQL's private IP): SERVICE_VPC_EGRESS.
        ...(SERVICE_VPC_EGRESS[args.serviceName]
          ? {
              vpcAccess: {
                networkInterfaces: [{ network: network.name, subnetwork: subnet.name }],
                egress: "PRIVATE_RANGES_ONLY",
              },
            }
          : {}),
      },
    },
    {
      ...opts,
      // #1082 — which tool deployed last; see CLOUD_RUN_IGNORE_CHANGES.
      ignoreChanges: [...CLOUD_RUN_IGNORE_CHANGES],
      dependsOn: [
        pgAdminUser,
        cmsAdminDb,
        cmsPublicDb,
        cmsPublicStagingDb,
        // The env contract names the media bucket as a string; keep it
        // ordered before the services that use it.
        mediaBucket,
        // Referenced secrets must have a version, and the service's SA
        // must be able to read them, before Cloud Run deploys a revision.
        pgSecret.version,
        kekSecret.version,
        ...secretBindings[args.serviceName],
      ],
    },
  );
}

// Inputs of the admin + gateway env contracts. The contracts are shared with
// `cms-provision upgrade`, which applies them to installs it rolls — add new
// env vars and secrets there, not here.
const envContractInputs = {
  provider: "gcp-firebase",
  projectId: project,
  env,
  domain,
  region,
  stagingHost,
  databaseUrls: {
    admin: dbUrls.admin,
    publicAdmin: dbUrls.publicAdmin,
    public: dbUrls.public,
    publicStagingAdmin: dbUrls.publicStagingAdmin,
    publicStaging: dbUrls.publicStaging,
  },
} as const;

// #1328 — the data gateway, a service of its own (`caelo-<env>-data-gateway`);
// before, the gateway was also the remote-MCP broker. Its fixed name goes into
// the admin's env (the Firebase publisher wires the /api/** rewrite to it).
//
// The first `up` of a fresh install withholds it (stack-gateways.ts): it
// refuses to start until the migrations, which run after that `up`, have
// isolated its database login. The admin names it by its fixed name, not by
// this resource, so the admin does not wait for it and keeps its env when it
// is declared.
const deployGateways = parseDeployGateways(cfg.get(DEPLOY_GATEWAYS_CONFIG));
const dataGatewayName = fixedCloudRunServiceName("gcp-firebase", env, "gateway");
if (!dataGatewayName) throw new Error("the gcp-firebase data gateway has no fixed service name");
const gatewaySvc = deployGateways
  ? cloudRunService({
      serviceName: "gateway",
      // Its own logical name: `${namePrefix}-gateway` belongs to the
      // MCP-Auth-Proxy (E13 a, below), and two resources with one URN fail
      // every `pulumi up` (a fresh install could not converge, 2026-11-04).
      resourceName: `${namePrefix}-data-gateway`,
      minInstances: gatewayMinInstances,
      maxInstances: gatewayMaxInstances,
      budgetLabels: poolBudget.recordLabels.gateway,
      // Epic #1644 — collection index files are cached in memory.
      memory: GATEWAY_MEMORY_DEFAULT,
      // Firebase Hosting cuts a rewritten request at 60 s anyway.
      timeout: "300s",
      // All traffic: the Firebase rewrite arrives from Google's edge, and it is
      // invokable by allUsers anyway (data-gateway-public-invoker below): every
      // /api request passes its rate limits, captcha and honeypot. Staging has a
      // gateway of its own since #1330 (staging-gateway-setup.ts).
      ingress: "INGRESS_TRAFFIC_ALL",
      contractEnv: [...gatewayEnvContract(envContractInputs), ...poolBudget.env.gateway],
    })
  : null;

// #1328 — the MCP-Auth-Proxy: remote MCP's sign-in broker and its stream to
// the IAP-protected admin, with no database, no VPC route and an account
// that reads two secrets. E13 (a) of #763: it is the resource that was the
// gateway (same logical name), so its service and run.app URL — the address every
// connector in claude.ai / ChatGPT holds, and the Google sign-in client's
// registered redirect URI — stay as they were. Always deployed at minimum
// zero; while remote MCP is not set up it answers a fixed 404 (E14 a).
const mcpAuthProxySvc = cloudRunService({
  serviceName: "mcp-auth-proxy",
  resourceName: `${namePrefix}-gateway`,
  minInstances: 0,
  maxInstances: DEFAULT_MCP_AUTH_PROXY_MAX_INSTANCES,
  memory: "512Mi",
  // #806 — chat turns stream for minutes (MCP_AUTH_PROXY_TIMEOUT_SECONDS);
  // MCP clients call its run.app URL, never the Firebase rewrite (which
  // buffers streams and cuts at 60 s).
  timeout: `${MCP_AUTH_PROXY_TIMEOUT_SECONDS}s`,
  // Public: MCP clients reach it directly.
  ingress: "INGRESS_TRAFFIC_ALL",
  contractEnv: [
    ...mcpAuthProxyEnvContract({ provider: "gcp-firebase", env }),
    ...remoteMcpEnv["mcp-auth-proxy"],
  ],
});

const adminSvc = cloudRunService({
  serviceName: "admin",
  minInstances: adminMinInstances,
  maxInstances: adminMaxInstances,
  budgetLabels: poolBudget.recordLabels.admin,
  memory: adminMemory,
  timeout: "3600s",
  // v0.3.1 — admin is internet-reachable but gated by Cloud Run
  // native IAP. iapEnabled flips the IAP integration on the service.
  ingress: "INGRESS_TRAFFIC_ALL",
  iapEnabled: true,
  // Use the input string (known at config time) for the site — the
  // resource output is Output<string | undefined>, which Input<string>
  // rejects.
  contractEnv: [
    ...adminEnvContract({
      ...envContractInputs,
      firebaseSiteId,
      firebaseStagingSiteId: pulumi
        .output(firebaseSiteId)
        .apply((id) => firebaseStagingSiteId(env, id)),
      gatewayService: dataGatewayName,
    }),
    ...remoteMcpEnv.admin,
    ...poolBudget.env.admin,
  ],
  mediaVolume: adminMediaVolumeTemplate(adminMediaVolume(project, env)),
});

// =========================================================================
// Gateway — Firebase Hosting service identity gets run.invoker
// =========================================================================

// v0.3.1 — Firebase Hosting uses a Google-managed service identity
// to proxy traffic via `rewrites` to Cloud Run. Grant it
// `roles/run.invoker` on the gateway so /api/** requests succeed.
//
// v0.3.13 — Gateway is PUBLIC by design.
//
// Per the gcp-firebase architecture decision (E3 of #763): no LB and no
// Cloud Armor on the gateway; its own layers gate abuse (the file
// comment). The original plan was to grant the
// Firebase Hosting SA `roles/run.invoker` so Firebase rewrites
// could call the gateway as that SA. But the gcp-sa-firebasehosting
// SA is created lazily by Firebase on first Cloud-Run-rewrite
// deploy — there's no public API that materializes it
// (GenerateServiceIdentity, ServiceIdentity, `gcloud beta services
// identity create`, project-level IAMMember all return
// IAM_SERVICE_NOT_CONFIGURED_FOR_IDENTITIES or
// SA-does-not-exist).
//
// The cleaner architecture: skip the SA-specific binding and make
// the gateway publicly invokable (`allUsers`). Same effective
// behavior — Firebase rewrites work, and so do direct *.run.app
// hits (which were already possible without Cloud Armor). The
// in-app rate-limit middleware + form CAPTCHA + per-endpoint
// authentication remain the real security boundary, exactly as
// designed.
if (gatewaySvc) {
  new gcp.cloudrunv2.ServiceIamMember(
    `${namePrefix}-data-gateway-public-invoker`,
    {
      project,
      location: region,
      name: gatewaySvc.name,
      role: "roles/run.invoker",
      member: "allUsers",
    },
    opts,
  );
}

// #1328 — the MCP-Auth-Proxy: MCP clients sign in and call it without a
// Google identity of their own. The binding the service had as the gateway,
// under its old logical name, so it never lapses.
new gcp.cloudrunv2.ServiceIamMember(
  `${namePrefix}-gateway-public-invoker`,
  {
    project,
    location: region,
    name: mcpAuthProxySvc.name,
    role: "roles/run.invoker",
    member: "allUsers",
  },
  opts,
);

// v0.6.5 — `run.services.get` on the gateway for the admin runtime
// SA. Required at DEPLOY TIME (not runtime): when the static
// publisher creates a Firebase Hosting version with a Cloud Run
// rewrite target, Firebase's REST API runs an authorization check
// that the CALLER (the admin SA — see static-publisher-firebase.ts's
// googleAuthToken via ADC) has read access on the rewrite target.
// Without this, every Firebase Hosting deploy hits:
//   403 PERMISSION_DENIED Permission 'run.services.get' denied on
//   resource 'namespaces/<proj>/services/<gateway-svc>'
//
// Scope is the gateway service only (not project-wide). The admin
// runs on its own Cloud Run service AS runSa via the pod-identity
// assignment below (`serviceAccount: runSa.email` on the service
// spec) — Cloud Run handles self-invocation implicitly + does NOT
// require an explicit roles/run.developer binding on the admin
// service for the runSa to act as itself. The gateway needs the
// explicit cross-service grant because the admin's runSa is a
// DIFFERENT-resource caller from the gateway's perspective.
if (gatewaySvc) {
  new gcp.cloudrunv2.ServiceIamMember(
    `${namePrefix}-data-gateway-viewer-for-admin-sa`,
    {
      project,
      location: region,
      name: gatewaySvc.name,
      role: "roles/run.viewer",
      member: pulumi.interpolate`serviceAccount:${runSa.email}`,
    },
    opts,
  );
}

// =========================================================================
// Admin custom domain — Cloud Run domain mapping
// =========================================================================
//
// v0.3.10 — Cloud Run DomainMapping requires the operator to verify
// domain ownership in Google Search Console FIRST. Without that
// verification the create fails with "Caller is not authorized to
// administer the domain ..." even when the provisioner SA has full
// admin rights on the project. This is a one-time manual step we
// cannot automate.
//
// To keep the install working out of the box, the DomainMapping is
// opt-in via `provisionAdminDomain=true`. When disabled (default),
// the operator reaches the admin via the Cloud Run-generated URL
// (`https://<admin-svc>-<hash>-<region>.a.run.app`). They can flip
// the knob + verify the domain at https://search.google.com/search-console
// later and run `pulumi up` to bind admin.<domain> → Cloud Run.
//
// The supported path is `cms-provision admin-domain enable`
// (src/admin-domain.ts): it creates the same mapping as the operator's own
// gcloud identity — the verified domain owner — which the provisioner SA
// running this stack never is. Leave this knob false after using it.
const provisionAdminDomain = cfg.getBoolean("provisionAdminDomain") ?? false;
const adminDomainMapping = provisionAdminDomain
  ? new gcp.cloudrun.DomainMapping(
      `${namePrefix}-admin-domain`,
      {
        location: region,
        name: adminDomain,
        metadata: { namespace: project },
        spec: {
          routeName: adminSvc.name,
        },
      },
      { ...opts, dependsOn: [adminSvc] },
    )
  : undefined;

// =========================================================================
// IAP on the admin Cloud Run service (no LB)
// =========================================================================

// Cloud Run native IAP: per-allowlist-entry IAM binding on the admin
// service grants `roles/iap.httpsResourceAccessor`. The actual "IAP
// enabled" flag on Cloud Run is set via `iapEnabled` (gen2) which
// gates every request through IAP before the container sees it.
// Allowlisted users get to the container; everyone else gets 403.
//
// NOTE — Cloud Run native IAP support is GA but the Pulumi resource
// surface for the `iapEnabled` flag depends on the @pulumi/gcp version
// shipped. If your provider build is older than v8.x, run
// `gcloud beta run services update <admin-service> --iap` as a
// post-up step. The stack provisions the IAM bindings either way.
// v0.3.19 — Native IAP on Cloud Run needs THREE bindings to
// actually serve requests. The first two go per allowlisted user;
// the third goes on the IAP service identity (one for the whole
// install).
//
//   1. `roles/iap.httpsResourceAccessor` on the IAP WEB layer
//      (per user) — passes IAP auth.
//      Resource: `gcp.iap.WebCloudRunServiceIamMember`
//      (matches `gcloud beta iap web add-iam-policy-binding`).
//
//   2. `roles/run.invoker` on the Cloud Run service v2 IAM
//      (per user) — kept for "private mode" (user hits the
//      *.run.app URL with an OAuth token directly, bypassing
//      IAP). Not strictly required for IAP-forwarded traffic
//      since IAP forwards as its own SA (#3) — but the user
//      principal is harmless extra.
//
//   3. `roles/run.invoker` to the IAP SERVICE IDENTITY
//      (`service-<projectnum>@gcp-sa-iap.iam.gserviceaccount.com`)
//      on the Cloud Run service. THIS is the critical one for
//      IAP-forwarded traffic: when IAP intercepts a request and
//      forwards to Cloud Run, it does so AS the IAP SA, and
//      Cloud Run gates the invocation on `run.invoker` for that
//      principal. Without this, Cloud Run returns 403 "request
//      was not authenticated" even after IAP allowed the user
//      through.
//
// The IAP SA is materialized via `gcp.projects.ServiceIdentity`
// (works for iap.googleapis.com; the v0.3.10 attempt failed only
// for firebasehosting.googleapis.com).

const iapServiceIdentity = new gcp.projects.ServiceIdentity(
  `${namePrefix}-iap-sa`,
  { project, service: "iap.googleapis.com" },
  opts,
);

new gcp.cloudrunv2.ServiceIamMember(
  `${namePrefix}-admin-iap-sa-invoker`,
  {
    project,
    location: region,
    name: adminSvc.name,
    role: "roles/run.invoker",
    member: pulumi.interpolate`serviceAccount:${iapServiceIdentity.email}`,
  },
  { ...opts, dependsOn: [iapServiceIdentity] },
);

for (const principal of iapAllowlist) {
  const slug = principal.replace(/[^a-z0-9]/gi, "-").slice(0, 40);

  new gcp.iap.WebCloudRunServiceIamMember(
    `${namePrefix}-admin-iap-${slug}`,
    {
      project,
      location: region,
      cloudRunServiceName: adminSvc.name,
      role: "roles/iap.httpsResourceAccessor",
      member: principal,
    },
    opts,
  );

  new gcp.cloudrunv2.ServiceIamMember(
    `${namePrefix}-admin-invoker-${slug}`,
    {
      project,
      location: region,
      name: adminSvc.name,
      role: "roles/run.invoker",
      member: principal,
    },
    opts,
  );
}

// =========================================================================
// MCP through IAP (issue #37)
// =========================================================================
//
// External MCP clients (`@caelo-cms/mcp-server`) can't use the browser's IAP
// login, and IAP's Google-managed OAuth client allows no programmatic user
// tokens. They present a JWT signed by this service account instead (signed
// via IAM Credentials `signJwt` with the operator's own ADC — no keys).
// Everyone on the IAP allowlist may sign as it, so MCP access matches admin
// browser access. `cms-provision upgrade` ensures the same for installs that
// predate this (packages/provisioning/src/mcp-iap.ts), hence
// createIgnoreAlreadyExists.
const mcpServiceAccount = new gcp.serviceaccount.Account(
  `${namePrefix}-mcp-sa`,
  {
    project,
    accountId: MCP_IAP_SERVICE_ACCOUNT_ID,
    displayName: "Caelo MCP (IAP ingress)",
    description:
      "Signs the IAP credential external MCP clients use to reach the admin (issue #37).",
    createIgnoreAlreadyExists: true,
  },
  opts,
);

for (const principal of iapAllowlist) {
  const slug = principal
    .replace(/[^a-z0-9]/gi, "-")
    .slice(0, 40)
    .toLowerCase();
  new gcp.serviceaccount.IAMMember(
    `${namePrefix}-mcp-token-creator-${slug}`,
    {
      serviceAccountId: mcpServiceAccount.name,
      role: "roles/iam.serviceAccountTokenCreator",
      member: principal,
    },
    opts,
  );
}

new gcp.iap.WebCloudRunServiceIamMember(
  `${namePrefix}-admin-iap-mcp`,
  {
    project,
    location: region,
    cloudRunServiceName: adminSvc.name,
    role: "roles/iap.httpsResourceAccessor",
    member: pulumi.interpolate`serviceAccount:${mcpServiceAccount.email}`,
  },
  opts,
);

// =========================================================================
// Quality-audit job — deliberately NOT here
// =========================================================================
//
// #875 — every Stage audit's Lighthouse runs execute in parallel in a Cloud
// Run job, one task per run, under its own service account (results bucket
// create-only, staged build read-only, no secrets, no VPC). The CLI owns the
// job, its account, the results bucket and the grants
// (packages/provisioning/src/audit-job-setup.ts, run by the wizard after
// `pulumi up` and by `upgrade`), because `upgrade` never runs Pulumi: a
// bucket or job both this program and `upgrade` created would collide on
// the next wizard run. The app-roll moves the job's image with the admin's.

// =========================================================================
// Capture job — deliberately NOT here
// =========================================================================
//
// #1217 — every server-side browser render (screenshots, rendered HTML of
// external pages, the site-import crawl) runs in a short-lived Cloud Run job,
// one execution per render, so no Chromium runs in the admin. Its service
// account may only create results under `out/` of the capture bucket; it
// reads its input and a preview's media through URLs the admin signs per
// capture. The CLI owns the job, its account, the bucket and the grants
// (packages/provisioning/src/capture-job-setup.ts), for the same reason as
// the audit job above.

// =========================================================================
// Render job and pipeline bucket — deliberately NOT here
// =========================================================================
//
// Epic #1872 — a Stage that renders enough pages runs them in the tasks of
// one execution of a Cloud Run job (3 to 5 tasks of 1 vCPU / 2 GiB), so the
// admin's one vCPU does not render a large site. The admin stays the only
// process with a database: it writes a run's inputs to the private pipeline
// bucket, the tasks read them and create their outputs there, as the job's
// own account, which holds nothing else. The CLI owns the job, its account,
// the bucket, its lifecycle and the grants
// (packages/provisioning/src/render-job-setup.ts), for the same reason as
// the audit job above.

// =========================================================================
// Scheduler tick — deliberately NOT here
// =========================================================================
//
// #1140 — one Cloud Scheduler job starts a Cloud Workflows execution every
// `schedulerIntervalMinutes` (1–15, default 5); the workflow signs an IAP
// credential as the scheduler's own service account and POSTs the admin's
// /api/internal/scheduler/tick, where the admin runs its periodic work and
// plugin workers from its due-table. The CLI owns the account, its grants,
// the workflow and the job (packages/provisioning/src/scheduler-setup.ts),
// for the same reason as the audit job above.

// =========================================================================
// Operator access — deliberately NOT here
// =========================================================================
//
// Who passes IAP beyond the allowlist above follows the Caelo user list. A
// Cloud Run job with its own service account keeps the IAP binding and the
// caelo-mcp token-creator binding in step (admin-core
// security/operator-access/sync-job.ts); the admin's run SA holds no IAM
// policy rights and may only start that job. The CLI owns the job, its
// account, its grants and its schedule (packages/provisioning/src/
// operator-access.ts, run by the wizard after migrations and by `upgrade`),
// because the job's database user can only be assigned its role after the
// migrations have created that role.

// =========================================================================
// Outputs — DNS records the operator wires manually
// =========================================================================

const adminMappingStatuses: pulumi.Output<
  gcp.types.output.cloudrun.DomainMappingStatus[] | undefined
> = adminDomainMapping
  ? adminDomainMapping.statuses
  : (pulumi.output(undefined) as pulumi.Output<
      gcp.types.output.cloudrun.DomainMappingStatus[] | undefined
    >);

const dnsRecords: pulumi.Output<DnsRecord[]> = pulumi
  .all([adminMappingStatuses, firebaseCustomDomain.requiredDnsUpdates])
  .apply(([adminStatuses, firebaseUpdates]) => {
    const out: DnsRecord[] = [];

    // Admin subdomain — Cloud Run domain mapping prints CNAMEs/As.
    // When `provisionAdminDomain=false`, no mapping exists and the
    // operator reaches admin via the *.run.app URL printed separately.
    const adminTargets =
      adminStatuses
        ?.flatMap((s) => s.resourceRecords ?? [])
        .map((r) => ({ type: r.type ?? "CNAME", value: r.rrdata ?? "" })) ?? [];
    for (const t of adminTargets) {
      out.push({
        hostname: adminDomain,
        type: t.type as DnsRecord["type"],
        value: t.value,
        purpose: "Admin app → Cloud Run direct (gen2 IAP-gated)",
      });
    }

    // Apex — Firebase Hosting custom-domain DNS instructions.
    // firebaseCustomDomain.requiredDnsUpdates is an array of update
    // groups; each group has a list of `desired` records the operator
    // creates and `discovered` records currently in DNS. We surface the
    // `desired` set so the operator knows what to put in the registrar.
    // Each record carries its own name: besides the apex A records Firebase
    // asks for TXT records, some on `_acme-challenge.<domain>`, which let it
    // issue the certificate before the apex moves. Records Firebase wants
    // REMOVED (the old site's A records) are not records to add; replacing
    // the apex records at go-live drops them.
    const apex = firebaseUpdates?.[0];
    if (apex) {
      for (const desired of apex.desireds ?? []) {
        for (const v of desired.records ?? []) {
          if (v.requiredAction === "REMOVE") continue;
          out.push({
            hostname: (v.domainName ?? desired.domainName ?? domain).replace(/\.$/, ""),
            type: (v.type ?? "A") as DnsRecord["type"],
            value: v.rdata ?? "",
            purpose: "Public site → Firebase Hosting CDN",
          });
        }
      }
    }
    return out;
  });

// Cast pulumi.Output<string> values to plain `string` to satisfy the
// shared CloudAdapterOutputs shape. Pulumi serialises Outputs to
// plain strings in stack outputs at runtime; the cast bridges the
// build-time type. Same pattern as packages/provisioning/stacks/gcp/index.ts.
const out: CloudAdapterOutputs = {
  // Password-less — the password lives only in Secret Manager.
  adminDatabaseUrl: dbUrls.admin as unknown as string,
  publicDatabaseUrl: dbUrls.public as unknown as string,
  publicStagingDatabaseUrl: dbUrls.publicStaging as unknown as string,
  mediaStorageUrl: pulumi.interpolate`gs://${mediaBucket.name}` as unknown as string,
  // Firebase Hosting serves media via its own CDN; we proxy through
  // the Firebase site's apex domain for canonical URLs.
  mediaCdnBaseUrl: `https://${domain}/media` as unknown as string,
  // No token: the installer mints it at the end of the install and adds it to
  // the link (src/owner-setup-token.ts, #1476). Minted here, it would change
  // on every `pulumi up` and sit in the stack's state.
  bootstrapUrl: `https://${adminDomain}/setup`,
  dnsRecordsRequired: dnsRecords as unknown as DnsRecord[],
  // #1339 — no BigQuery export here (that dataset was never created):
  // the services' request logs stay in Cloud Logging, the cross-cutting
  // single sink of CLAUDE.md §11.B, in the project's `_Default` bucket.
  edgeLogSinkUrl: `logging://${project}/_Default` as unknown as string,
  provider: "gcp-firebase",
  environment: env,
};

export const adminDatabaseUrlOut = out.adminDatabaseUrl;
export const publicDatabaseUrlOut = out.publicDatabaseUrl;
export const publicStagingDatabaseUrlOut = out.publicStagingDatabaseUrl;
export const mediaStorageUrlOut = out.mediaStorageUrl;
export const mediaCdnBaseUrlOut = out.mediaCdnBaseUrl;
export const bootstrapUrlOut = out.bootstrapUrl;
export const dnsRecordsRequiredOut = out.dnsRecordsRequired;
export const edgeLogSinkUrlOut = out.edgeLogSinkUrl;
export const providerOut = out.provider;
export const environmentOut = out.environment;
export const adminCloudRunUrlOut = adminSvc.uri;
export const gatewayCloudRunUrlOut = gatewaySvc?.uri;
export const mcpAuthProxyCloudRunUrlOut = mcpAuthProxySvc.uri;
export const adminDomainOut = adminDomain;
export const firebaseSiteIdOut = firebaseSiteId;
