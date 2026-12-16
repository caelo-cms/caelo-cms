// SPDX-License-Identifier: MPL-2.0

/**
 * Caelo GCP stack — three-tier deployment per CLAUDE.md §11.B.
 *
 *   Tier 1 — Static site:    GCS + Cloud CDN + Managed SSL via single LB
 *   Tier 2 — Admin app:      Cloud Run + Identity-Aware Proxy (allowlist)
 *   Tier 3 — API gateway:    Cloud Run + Cloud Armor (path-prefix on the LB);
 *                            the staging gateway (#1330) shares the policy.
 *                            Cloud Armor is an extra layer: the gateways
 *                            protect themselves without it (E3 of #763)
 *   Tier 4 — Database:       Cloud SQL Postgres on private VPC IP only
 *   Tier 5 — Workers:        share the admin's Cloud Run process
 *
 * The same single LB serves both the static site (default route) and the
 * gateway (/api/* prefix). The admin sits on its own Cloud Run domain
 * mapping (admin.<domain>) so IAP can gate it independently — IAP can't
 * be attached selectively to one path of a multi-backend LB.
 *
 * Defaults: minimal-cost; src/wizards/gcp-cost.ts prices every resource
 * (the wizard shows it before `up`). Operators bump knobs to scale up.
 */

import * as gcp from "@pulumi/gcp";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import type { CloudAdapterOutputs, DnsRecord } from "../../dist/adapter.js";
import { cloudSqlMemory, requireDatabaseMemory } from "../../dist/database-memory.js";
import { gatewayArmorRuleArgs } from "../../dist/gateway-edge.js";
import {
  gatewayServiceAccountId,
  gcpBucketName,
  gcpSecretId,
  MCP_IAP_SERVICE_ACCOUNT_ID,
  mcpAuthProxyServiceAccountId,
  runServiceAccountId,
  stagingGatewayServiceAccountId,
  staticPublisherServiceAccountId,
  visitorQueryLogExclusionName,
} from "../../dist/gcp-names.js";
import { createSiteUrlMap } from "../../dist/gcp-url-map.js";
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
  databaseUrls,
  defaultStagingHost,
  GATEWAY_CDN_POLICY,
  GATEWAY_MEMORY_DEFAULT,
  gatewayEnvContract,
  REMOTE_MCP_IDENTITY_CONFIG,
  type RuntimeSecret,
  remoteMcpIdentityStackEnv,
  runtimeSecretBindings,
  SERVICE_CPU_IDLE,
  STATIC_CDN_POLICY,
  secretFileVolumesTemplate,
} from "../../dist/stack-contract.js";
import { DEPLOY_GATEWAYS_CONFIG, parseDeployGateways } from "../../dist/stack-gateways.js";
import { GCP_STATIC_RESPONSE_HEADERS } from "../../dist/static-security-headers.js";
import {
  VISITOR_QUERY_LOG_DESCRIPTION,
  VISITOR_QUERY_LOG_FILTER,
} from "../../dist/visitor-query-logs.js";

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

// === Operator-tunable knobs (defaults: minimal viable; scale-up later) ===
const cloudSqlTier = cfg.get("cloudSqlTier") ?? "db-f1-micro";
const cloudSqlHa = cfg.getBoolean("cloudSqlHa") ?? false;
// ENTERPRISE supports legacy shared-core tiers (db-f1-micro etc., ~$10/mo).
// ENTERPRISE_PLUS requires per-tier-N machines (~$50+/mo). For docs-shaped
// installs ENTERPRISE is the right call; production-traffic operators can
// flip to PLUS for the IOPS + sub-second failover.
const cloudSqlEdition = cfg.get("cloudSqlEdition") ?? "ENTERPRISE";
// CLAUDE.md §11.C: defaults are minimal-cost + easy-to-tear-down.
// Operators flip deletionProtection ON for production deploys; the
// opt-in shape is safer than the opt-out (a fresh-install user who
// wants to `caelo-cms destroy` shouldn't hit a wall).
const deletionProtection = cfg.getBoolean("deletionProtection") ?? false;
const adminMinInstances = Number.parseInt(cfg.get("adminMinInstances") ?? "0", 10);
// #553 — the admin also runs the Lighthouse quality audit; same knob and
// default on every adapter (stack-contract.ts ADMIN_MEMORY_DEFAULT).
const adminMemory = cfg.get("adminMemory") ?? ADMIN_MEMORY_DEFAULT;
const gatewayMinInstances = Number.parseInt(cfg.get("gatewayMinInstances") ?? "0", 10);
// Postgres connection slot ceiling, set as a database flag below (Cloud
// SQL's db-f1-micro defaults to 25). The pool budget is computed from it.
const maxConnections = Number.parseInt(
  cfg.get("maxConnections") ?? String(DEFAULT_MAX_CONNECTIONS.gcp),
  10,
);
// The connection budget (src/pool-budget-stack.ts, docs/dev/connection-budget.md).
// Every admin instance holds two pools (cms_admin + cms_public), the
// staging pool and a LISTEN connection, every gateway instance a cms_public
// pool, and all of them share the server's max_connections and its memory
// with the generator and the jobs. #1254 sizes the pools from that budget
// instead of Bun's default 10 per pool; #1772 counts the tier's memory too.
//
// The scale-out follows from it: with no `adminMaxInstances` /
// `gatewayMaxInstances` set, the services may start the most instances the
// tier holds (the default db-f1-micro: one admin instance). A count the
// operator sets is kept, and one the server cannot hold fails at preview,
// naming the connections or the memory it needs. On a larger tier, raise
// `maxConnections` with it for more than four admin instances.
const poolBudget = stackScaleOut("gcp", {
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
const wafAdaptiveProtection = cfg.getBoolean("wafAdaptiveProtection") ?? false;
const backupRetentionDays = Number.parseInt(cfg.get("backupRetentionDays") ?? "7", 10);
// IAP allowlist: comma-list of "user:<email>" or "group:<group@domain>".
// Empty config string falls back to just the ownerEmail.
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
// Secret Manager — never env-var literal; Cloud Run reads each via secretKeyRef
// =========================================================================

// v0.2.81 — secrets MUST be generated by a Pulumi resource that
// persists in stack state, NOT by `randomHex(32)` at program-eval
// time. Pulumi re-evaluates the program on every `pulumi up`, so
// any plain-JS random() call produces a new value each run, and
// the matching SecretVersion gets re-created with the new value.
// Symptom: after a re-up, all secrets encrypted under the old KEK
// (AI provider API keys in ai_providers) became permanently
// unreadable — and Secret Manager destroyed the prior versions
// after their soft-delete window so recovery was impossible.
//
// `random.RandomBytes` materialises ONCE, persists the bytes in
// state, reuses on subsequent runs. This is the canonical fix for
// "auto-generated but stable" secret values in Pulumi.
// random.RandomBytes uses the @pulumi/random provider, not the gcp
// one — don't pass `opts` (which carries gcpProvider). Pulumi
// auto-loads the random provider on first reference.
const pgPasswordBytes = new random.RandomBytes(`${namePrefix}-pg-password-bytes`, { length: 32 });
const kekBytes = new random.RandomBytes(`${namePrefix}-secret-kek-bytes`, { length: 32 });

const postgresPassword = pulumi.secret(pgPasswordBytes.hex);
// P18 — project KEK (32 bytes hex) encrypts AI provider API keys
// + future at-rest secrets in cms_admin. Stable across `pulumi up`
// (see comment above). Cloud Run binds it as CAELO_SECRET_KEK env
// via `valueSource.secretKeyRef` below.
const caeloSecretKek = pulumi.secret(kekBytes.hex);
// v0.3.2 — anthropic-api-key Secret + Pulumi config dropped. The
// runtime AI provider configuration lives at /settings/ai (key
// encrypted under the project KEK + stored in ai_providers).
// Pre-v0.3.2 the wizard prompted for a key + Pulumi provisioned a
// Secret + SecretVersion, but the Cloud Run service never read it
// (no env-var mount existed). Dead code path removed.
//
// csrf-secret, cookie-secret and resend-api-key were dropped for the same
// reason: CSRF secrets are per session (in cms_admin), the gateway's cookie
// secret lives in site_settings, and the Resend key in the email config —
// no service ever read the three Secret Manager secrets. `pulumi up` deletes
// them; `cms-provision upgrade` leaves them in place (nothing reads them).
//
// internal-secret (CAELO_INTERNAL_SECRET) and tool-approval-secret
// (CAELO_TOOL_APPROVAL_SECRET) are generated by the CLI, not here
// (src/runtime-secrets.ts, stack-contract.ts CLI_GENERATED_SECRETS): the
// wizard creates them before `pulumi up`, `upgrade` on installs that predate
// them. This program only references them by id, so a plain `pulumi up`
// needs them to exist (run the wizard or `cms-provision upgrade` once).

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
// program owns the secret (so bindings wait for it), the CLI-generated id
// otherwise.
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
// Tier 4 — Cloud SQL Postgres (private IP only; HA + retention configurable)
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
      // db-f1-micro defaults max_connections=25. Set explicitly: the
      // services' pool sizes are computed from this exact number
      // (poolBudget above), so the server must have it.
      databaseFlags: [
        { name: "max_connections", value: maxConnections.toString() },
        // The operator-access sync job logs in as its service account (Cloud
        // SQL IAM database authentication, no password). No restart needed.
        { name: "cloudsql.iam_authentication", value: "on" },
      ],
      backupConfiguration: {
        enabled: true,
        pointInTimeRecoveryEnabled: cloudSqlHa,
        startTime: "03:00",
        backupRetentionSettings: {
          retentionUnit: "COUNT",
          retainedBackups: backupRetentionDays,
        },
      },
      ipConfiguration: {
        ipv4Enabled: false,
        privateNetwork: network.id,
        // #1338 — the shared CA names the instance's DNS name in its server
        // certificate, so every client verifies it (sslmode=verify-full);
        // unencrypted connections are refused outright.
        serverCaMode: CLOUD_SQL_SERVER_CA_MODE,
        sslMode: CLOUD_SQL_SSL_MODE,
      },
      deletionProtectionEnabled: deletionProtection,
    },
    deletionProtection,
  },
  { ...opts, dependsOn: [sqlPeering] },
);

// Caelo's DatabaseAdapter.verifyRoles() asserts that the connecting
// user IS named admin_role or public_role per CMS_REQUIREMENTS §12.3
// (matches the bootstrap.sh self-hosted setup). Cloud SQL uses
// CREATE USER which is just CREATE ROLE WITH LOGIN, so the role names
// passed here become the auth user names — no rename needed.
const pgAdminUser = new gcp.sql.User(
  `${namePrefix}-pg-admin`,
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
const pgPublicUser = new gcp.sql.User(
  `${namePrefix}-pg-public`,
  { instance: sqlInstance.name, name: "public_role", password: publicRolePassword },
  opts,
);
// #1329 — the staging gateway's login: an Admin API user like public_role,
// so the same membership revoke (public-role-isolation.ts) and the same
// audit apply; migration 0530 gives it CONNECT on cms_public_staging only.
new gcp.sql.User(
  `${namePrefix}-pg-public-staging`,
  { instance: sqlInstance.name, name: "public_staging_role", password: publicStagingRolePassword },
  opts,
);

const cmsAdminDb = new gcp.sql.Database(
  `${namePrefix}-cms-admin-db`,
  { instance: sqlInstance.name, name: "cms_admin" },
  opts,
);
const cmsPublicDb = new gcp.sql.Database(
  `${namePrefix}-cms-public-db`,
  { instance: sqlInstance.name, name: "cms_public" },
  opts,
);
// #1329 — staging's own data: the twin of cms_public on the same instance
// (no extra cost), reached by the staging gateway only.
const cmsPublicStagingDb = new gcp.sql.Database(
  `${namePrefix}-cms-public-staging-db`,
  { instance: sqlInstance.name, name: "cms_public_staging" },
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
// services get the password as a Secret Manager reference
// (SERVICE_SECRET_ENV), so no revision ever carries it. Tied to the record
// so no revision boots before its database host resolves.
const dbUrls = pulumi.all([sqlDnsName, sqlDnsRecord.id]).apply(([host]) => databaseUrls(host));

// Reference pgPublicUser so Pulumi knows it's part of the dependency
// graph (Cloud Run env-var deps don't see this directly).
void pgPublicUser;

// =========================================================================
// GCS buckets — static (Tier 1 origin, public-read) + media (private, signed-URL only)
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

const staticBucket = new gcp.storage.Bucket(
  `${namePrefix}-static`,
  {
    name: gcpBucketName(project, env, "static"),
    location: region.toUpperCase(),
    uniformBucketLevelAccess: true,
    forceDestroy: env !== "production",
    website: { mainPageSuffix: "index.html", notFoundPage: "404.html" },
    cors: [
      {
        origins: [`https://${domain}`],
        methods: ["GET", "HEAD"],
        responseHeaders: ["Content-Type"],
        maxAgeSeconds: 3600,
      },
    ],
  },
  opts,
);

// Public read on the static bucket so Cloud CDN can fetch.
new gcp.storage.BucketIAMMember(
  `${namePrefix}-static-public-read`,
  {
    bucket: staticBucket.name,
    role: "roles/storage.objectViewer",
    member: "allUsers",
  },
  opts,
);

// v0.2.78 — private staging bucket. Stage uploads here; Confirm-publish
// server-side copies to the public static bucket. Never has allUsers
// binding: since #1330 the staged build is reachable ONLY through the
// staging gateway (the staging host, behind the staging gate), whose
// account may read this bucket and nothing else. The public CDN never
// serves from it.
const stagingBucket = new gcp.storage.Bucket(
  `${namePrefix}-staging`,
  {
    name: gcpBucketName(project, env, "staging"),
    location: region.toUpperCase(),
    uniformBucketLevelAccess: true,
    forceDestroy: env !== "production",
    // No website config + no allUsers — private. Lifecycle: stage
    // builds older than 7 days are GC'd by the admin's proposal-gc
    // worker (extended in v0.2.78 to sweep stale runId prefixes).
  },
  opts,
);

// =========================================================================
// Cloud Run service account — single SA used by admin + gateway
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
// (stack-contract.ts SERVICE_SECRET_ENV) — never the KEK or the admin-only
// secrets. `cms-provision upgrade` creates it on older installs, hence
// createIgnoreAlreadyExists.
const gatewaySa = new gcp.serviceaccount.Account(
  `${namePrefix}-gateway-sa`,
  {
    accountId: gatewayServiceAccountId(env),
    displayName: `Caelo ${env} gateway`,
    createIgnoreAlreadyExists: true,
  },
  opts,
);
// #1328 — the MCP-Auth-Proxy's own SA and (below) its secretAccessor on its
// two secrets, nothing else. The proxy's service, NEG, backend and Cloud
// Armor policy are the CLI's (remote-mcp.ts ensureRemoteMcpEdge, after the
// first `up`), like the jobs: the converge creates the same on existing
// installs, and the URL map's path rules are the CLI's already.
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
// secret, so each service waits for its bindings (secretBindings below).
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

// v0.2.78 — admin Cloud Run is the deploy orchestrator. Stage uploads
// to the private staging bucket; Confirm-publish server-side copies
// objects from staging into the public static bucket. Both buckets get
// `objectAdmin` for the run SA.
//
// This relaxes the original architecture comment "admin Cloud Run can
// never accidentally write to the public-read bucket". Justification:
// the admin process IS the deploy orchestrator now (was: "operator
// runs gsutil rsync manually"). SA-isolation only protects against an
// admin-code bug that calls the GCS client incorrectly. The real
// defense — AI cannot reach the deploy.trigger op's filesystem side
// effects directly — stays intact (AI calls op; op runs the upload
// via its own code path, not via Bun.write or arbitrary fs).
new gcp.storage.BucketIAMMember(
  `${namePrefix}-admin-static-rw`,
  {
    bucket: staticBucket.name,
    role: "roles/storage.objectAdmin",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);
// #1454, contract 24 — Publish live patches the static backend bucket's page
// headers, and Compute lets only a caller that may read the referenced
// Cloud Storage bucket patch it (`storage.buckets.get`, which objectAdmin
// lacks). This bucket only (STATIC_BUCKET_METADATA_ROLE, gcp-names.ts).
new gcp.storage.BucketIAMMember(
  `${namePrefix}-admin-static-bucket-read`,
  {
    bucket: staticBucket.name,
    role: "roles/storage.bucketViewer",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);
new gcp.storage.BucketIAMMember(
  `${namePrefix}-admin-staging-rw`,
  {
    bucket: stagingBucket.name,
    role: "roles/storage.objectAdmin",
    member: pulumi.interpolate`serviceAccount:${runSa.email}`,
  },
  opts,
);

// Cloud Run telemetry IAM (the gcp-firebase stack has had these since
// v0.6.6). A Cloud Run service running as a CUSTOM SA gets no telemetry
// roles implicitly — only the default Compute SA does:
//   - roles/logging.logWriter: container stdout → Cloud Logging
//   - roles/monitoring.metricWriter: CPU/memory metrics → autoscaler
// Project-scoped (telemetry endpoints are project-level resources).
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

// `static-publisher` SA used by `bunx @caelo-cms/provisioning deploy` to
// upload the static-generator output to the bucket. Pre-v0.2.78 this
// was the only path; admin Cloud Run now does the publish in-process
// via the StaticPublisher adapter. Kept for operators who want to run
// a manual gsutil rsync from CI as a backup or for bulk re-uploads.
// Account-id max 30 chars; collapse "production" → "prod" so dev/staging/prod
// all fit within the budget.
const staticPublisherSa = new gcp.serviceaccount.Account(
  `${namePrefix}-static-publisher`,
  {
    accountId: staticPublisherServiceAccountId(env),
    displayName: `Caelo ${env} static publisher`,
  },
  opts,
);
new gcp.storage.BucketIAMMember(
  `${namePrefix}-static-publisher-rw`,
  {
    bucket: staticBucket.name,
    role: "roles/storage.objectAdmin",
    member: pulumi.interpolate`serviceAccount:${staticPublisherSa.email}`,
  },
  opts,
);

// =========================================================================
// Tier 2 + Tier 3 — Cloud Run services (admin + gateway only; workers share admin)
// =========================================================================

// §11.C: pre-built signed images on a public registry are the contract.
// The Caelo team publishes admin + gateway images to a public-pull AR
// repo at `europe-west1-docker.pkg.dev/<CAELO_PUBLIC_REGISTRY_PROJECT>
// /caelo-cms-images/<service>:<tag>`. Cloud Run reads it directly with
// no operator-side IAM binding (the repo's allUsers role grants
// anonymous pull). No per-install image copy, no operator-owned AR
// repo, no wizard step. Same shape per provider — AWS reads
// `public.ecr.aws/caelo-cms/...`, Azure reads the team-controlled ACR.
//
// Default points at the Caelo-team-managed registry. Operators who want
// to pull from their own copy override per-stack via
// `pulumi config set caelo-gcp:image-<service> <full-tag>` or
// `pulumi config set caelo-gcp:public-registry-project <other-project>`.
const publicRegistryProject = cfg.get("public-registry-project") ?? "caelo-website";
const publicRegistryRegion = cfg.get("public-registry-region") ?? "europe-west1";
const publicRegistryRepo = cfg.get("public-registry-repo") ?? "caelo-cms-images";
const imageTagSource = cfg.get("image-tag") ?? "latest";

function imageTag(service: string): pulumi.Output<string> {
  // Per-service digest pin (`image-digest-<service>`): operator can pin
  // an exact sha256 digest. The wizard resolves this at provision time
  // (resolves :latest → digest via the AR tags list) so each pulumi up
  // rolls Cloud Run to the newest release image even though the
  // `:latest` tag is mutable. Without this Cloud Run would silently
  // keep running an old image after a release.
  const override = cfg.get(`image-${service}`);
  if (override) return pulumi.output(override);
  const digest = cfg.get(`image-digest-${service}`);
  const base = `${publicRegistryRegion}-docker.pkg.dev/${publicRegistryProject}/${publicRegistryRepo}/${service}`;
  return pulumi.output(digest ? `${base}@${digest}` : `${base}:${imageTagSource}`);
}

interface CloudRunArgs {
  /** The MCP-Auth-Proxy and the staging gateway are CLI-owned on this stack (see their SAs). */
  readonly serviceName: Exclude<CloudRunSlug, "mcp-auth-proxy" | "staging-gateway">;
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
  /**
   * Per-request timeout. Cloud Run's default is 300s (5min), which is too
   * short for the admin's SSE chat-stream — a multi-tool compose-page session
   * regularly runs 5–15 min. Pass an explicit "<n>s" Pulumi-style duration
   * string.
   */
  readonly timeout?: string;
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
}

// Inputs of the admin + gateway env contracts. The contracts are shared with
// `cms-provision upgrade`, which applies them to installs it rolls — add new
// env vars and secrets there, not here.
const envContractInputs = {
  provider: "gcp",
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

// #1082 — the remote-MCP identity env (stack-contract.ts RemoteMcpIdentity):
// names generated identities no resource here can take as input, so the CLI
// resolves them from the live install and writes them as config before `up`.
// Declared here so the stack is their one owner and `up` keeps them.
const remoteMcpEnv = remoteMcpIdentityStackEnv(cfg.get(REMOTE_MCP_IDENTITY_CONFIG));

function cloudRunService(args: CloudRunArgs): gcp.cloudrunv2.Service {
  return new gcp.cloudrunv2.Service(
    `${namePrefix}-${args.serviceName}`,
    {
      location: region,
      // INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER means only the LB can reach
      // the gateway directly. Admin uses Cloud Run domain mapping +
      // IAP (set below) so its URL must be public-resolvable but
      // IAP gates every request.
      ingress:
        args.serviceName === "admin"
          ? "INGRESS_TRAFFIC_ALL"
          : "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER",
      // Cloud Run defaults deletionProtection=true, which blocks
      // `pulumi destroy` until the field is flipped + a separate up
      // applies the change. We default to false (operator-friendly
      // teardown); production deploys flip the `deletionProtection`
      // config knob to true.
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
        // the gateway's remote-MCP OAuth client) — both from the contract
        // upgrade applies to existing installs.
        volumes: [
          ...(args.mediaVolume?.volumes ?? []),
          ...secretFileVolumesTemplate(args.serviceName, env).volumes,
        ],
        containers: [
          {
            image: imageTag(args.serviceName),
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
        vpcAccess: {
          networkInterfaces: [{ network: network.name, subnetwork: subnet.name }],
          egress: "PRIVATE_RANGES_ONLY",
        },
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
        // The env contract names the buckets as strings; keep them ordered
        // before the services that use them.
        mediaBucket,
        staticBucket,
        stagingBucket,
        // Referenced secrets must have a version, and the service's SA
        // must be able to read them, before Cloud Run deploys a revision.
        pgSecret.version,
        kekSecret.version,
        ...secretBindings[args.serviceName],
      ],
    },
  );
}

const adminSvc = cloudRunService({
  serviceName: "admin",
  minInstances: adminMinInstances,
  maxInstances: adminMaxInstances,
  budgetLabels: poolBudget.recordLabels.admin,
  memory: adminMemory,
  // 1 hour — covers the longest realistic SSE chat session (multi-tool
  // compose-page runs that orchestrate 10+ tool calls). Cloud Run's
  // 300s default truncated mid-stream and surfaced to operators as
  // "request canceled" in the network panel + "Truncated response body"
  // in Cloud Run logs. 3600s is the platform max; no cost penalty for
  // unused timeout (Cloud Run bills running time, not allocated time).
  timeout: "3600s",
  contractEnv: [
    ...adminEnvContract(envContractInputs),
    ...remoteMcpEnv.admin,
    // #1254 — pool sizes from the connection budget.
    ...poolBudget.env.admin,
  ],
  mediaVolume: adminMediaVolumeTemplate(adminMediaVolume(project, env)),
});
// The first `up` of a fresh install withholds the gateway and everything
// that routes to it (stack-gateways.ts): it refuses to start until the
// migrations, which run after that `up`, have isolated its database login.
// The URL map goes with it because its `/api/*` rule must exist at creation
// (the stack ignores `pathRules` after that, gcp-url-map.ts).
const deployGateways = parseDeployGateways(cfg.get(DEPLOY_GATEWAYS_CONFIG));
const gatewaySvc = deployGateways
  ? cloudRunService({
      serviceName: "gateway",
      minInstances: gatewayMinInstances,
      maxInstances: gatewayMaxInstances,
      budgetLabels: poolBudget.recordLabels.gateway,
      // Epic #1644 — collection index files are cached in memory.
      memory: GATEWAY_MEMORY_DEFAULT,
      // Visitor requests only (#1328 moved remote MCP's long streams to the
      // MCP-Auth-Proxy): Cloud Run's default.
      timeout: "300s",
      // public_role on cms_public only: no cms_admin login of any role
      // (#613, #635, CLAUDE.md §2).
      contractEnv: [...gatewayEnvContract(envContractInputs), ...poolBudget.env.gateway],
    })
  : null;

// Cloud Run checks a caller's identity whatever the ingress, and a visitor
// has none: without this binding every /api/ call answers Cloud Run's 403.
// Public only through the load balancer: the service's ingress closes its
// run.app URL. The MCP-Auth-Proxy and the staging gateway are CLI-owned and
// deployed with --allow-unauthenticated.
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

// =========================================================================
// Tier 1 + Tier 2 + Tier 3 LB — single HTTPS LB serves three backends
// =========================================================================
//
// One global IP, one URL map, one managed cert covering caelo-cms.com +
// admin.caelo-cms.com. Three backends routed by Host header / path:
//   - host=caelo-cms.com, default          → static bucket (Cloud CDN)
//   - host=caelo-cms.com, path=/api/*      → gateway Cloud Run (Cloud Armor)
//   - host=caelo-cms.com, path=/api/mcp/*, /.well-known/oauth-*
//                                          → MCP-Auth-Proxy Cloud Run (its own
//                                            Cloud Armor; CLI-owned, #1328)
//   - host=admin.caelo-cms.com, default    → admin Cloud Run (IAP-gated)
//
// CLAUDE.md §11.B Tier 2: admin behind cloud-native identity proxy. IAP
// attaches to the admin BackendService directly (iap.enabled=true on the
// BackendService spec) — no DomainMapping (avoids GCP's Search Console
// verification gate that bites every operator), no post-up
// `gcloud run services update --iap` step. Operator just adds an A
// record for admin.<domain> pointing at the LB IP and the IAP allowlist
// gates access.

const lbIp = new gcp.compute.GlobalAddress(
  `${namePrefix}-lb-ip`,
  { addressType: "EXTERNAL", description: "Caelo public LB IP" },
  opts,
);

// Tier 3 — Cloud Armor security policy: per-path rate rules + OWASP packs
// (#1339, src/gateway-edge.ts says why each rule is what it is; the converge
// applies the same rules to existing installs, gateway-armor.ts). An extra
// layer: every protection also lives in the gateway itself (E3 of #763).
// #1328 — no remote-MCP rule here any more: the URL map sends /api/mcp/* to
// the MCP-Auth-Proxy's backend, whose own policy carries it
// (remote-mcp-edge.ts, created by the CLI).
const wafPolicy = new gcp.compute.SecurityPolicy(
  `${namePrefix}-waf`,
  {
    description: `Caelo ${env} Cloud Armor — per-path rate rules + OWASP`,
    rules: gatewayArmorRuleArgs(),
    ...(wafAdaptiveProtection
      ? { adaptiveProtectionConfig: { layer7DdosDefenseConfig: { enable: true } } }
      : {}),
  },
  opts,
);

// Tier 1 backend — static GCS bucket via Cloud CDN. The CDN policy (one-year
// client/edge TTL so immutable assets stay immutable, #555) and the response
// headers (#891: nosniff on every file; SVGs are stored as downloads by the
// publisher, see static-security-headers.ts) are shared with
// `cms-provision upgrade`, which applies them to existing installs.
const staticBackendBucket = new gcp.compute.BackendBucket(
  `${namePrefix}-static-backend`,
  {
    bucketName: staticBucket.name,
    enableCdn: true,
    cdnPolicy: { ...STATIC_CDN_POLICY },
    customResponseHeaders: [...GCP_STATIC_RESPONSE_HEADERS],
  },
  // #1454 — Publish live adds the live build's page headers to the list.
  { ...opts, ignoreChanges: ["customResponseHeaders"] },
);

// Tier 3 backend — gateway Cloud Run via serverless NEG
function gatewayBackend(service: gcp.cloudrunv2.Service): gcp.compute.BackendService {
  const gatewayNeg = new gcp.compute.RegionNetworkEndpointGroup(
    `${namePrefix}-gateway-neg`,
    {
      region,
      networkEndpointType: "SERVERLESS",
      cloudRun: { service: service.name },
    },
    opts,
  );
  return new gcp.compute.BackendService(
    `${namePrefix}-gateway-backend`,
    {
      protocol: "HTTPS",
      backends: [{ group: gatewayNeg.id }],
      loadBalancingScheme: "EXTERNAL_MANAGED",
      securityPolicy: wafPolicy.id,
      // Epic #1644 — a collection operation's answer for the release it
      // names is cacheable; everything else the gateway says is no-store
      // (stack-contract.ts GATEWAY_CDN_POLICY, converged by upgrade).
      enableCdn: true,
      cdnPolicy: {
        cacheMode: GATEWAY_CDN_POLICY.cacheMode,
        negativeCaching: GATEWAY_CDN_POLICY.negativeCaching,
        serveWhileStale: GATEWAY_CDN_POLICY.serveWhileStale,
        cacheKeyPolicy: { ...GATEWAY_CDN_POLICY.cacheKeyPolicy },
      },
    },
    opts,
  );
}
const gatewayBackendService = gatewaySvc ? gatewayBackend(gatewaySvc) : null;

// Tier 2 backend — admin Cloud Run via serverless NEG, IAP-gated.
const adminNeg = new gcp.compute.RegionNetworkEndpointGroup(
  `${namePrefix}-admin-neg`,
  {
    region,
    networkEndpointType: "SERVERLESS",
    cloudRun: { service: adminSvc.name },
  },
  opts,
);

// Google-managed IAP requires a GCP-managed service identity in the
// project. Pulumi's iap.enabled=true on a BackendService doesn't
// trigger this auto-provision (only the gcloud CLI does). Without it,
// IAP gets through OAuth but then errors with "The IAP service account
// is not provisioned" when forwarding to Cloud Run. ServiceIdentity
// creates `service-<project-number>@gcp-sa-iap.iam.gserviceaccount.com`
// idempotently.
const iapServiceIdentity = new gcp.projects.ServiceIdentity(
  `${namePrefix}-iap-sa`,
  { project, service: "iap.googleapis.com" },
  opts,
);

// IAP forwards authenticated requests to Cloud Run via this SA, which
// needs run.invoker on the admin service.
new gcp.cloudrunv2.ServiceIamMember(
  `${namePrefix}-iap-invoke-admin`,
  {
    location: region,
    name: adminSvc.name,
    role: "roles/run.invoker",
    member: pulumi.interpolate`serviceAccount:${iapServiceIdentity.email}`,
  },
  opts,
);

// Google-managed IAP: enabled=true with no OAuth client/secret means
// IAP auto-provisions and manages the OAuth credentials internally.
// The classic gcp.iap.Brand + Client resources are deprecated (the IAP
// OAuth Admin API shuts down March 19, 2026); Google-managed IAP is
// the documented replacement and Just Works for new projects.
const adminBackendService = new gcp.compute.BackendService(
  `${namePrefix}-admin-backend`,
  {
    protocol: "HTTPS",
    backends: [{ group: adminNeg.id }],
    loadBalancingScheme: "EXTERNAL_MANAGED",
    iap: { enabled: true },
  },
  { ...opts, dependsOn: [iapServiceIdentity] },
);

// IAP allowlist — bind iap.httpsResourceAccessor on the admin
// BackendService directly (resource-scoped, narrower than project-wide).
for (const principal of iapAllowlist) {
  new gcp.iap.WebBackendServiceIamMember(
    `${namePrefix}-admin-iap-allow-${principal.replace(/[^a-z0-9]/gi, "-").toLowerCase()}`,
    {
      project,
      webBackendService: adminBackendService.name,
      role: "roles/iap.httpsResourceAccessor",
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

new gcp.iap.WebBackendServiceIamMember(
  `${namePrefix}-admin-iap-mcp`,
  {
    project,
    webBackendService: adminBackendService.name,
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

// URL map: routes by host header.
//   admin.<domain>  → admin backend (IAP-gated)
//   <domain>        → default static bucket; /api/* → gateway
// #587 — the public path matcher also carries the redirects table as
// `urlRedirect` rules, written by the admin on every Confirm-publish; the
// stack ignores that field after creation (src/gcp-url-map.ts).
// Withheld with the gateway (see `deployGateways`), and the HTTPS proxy and
// forwarding rule below with it.
function siteUrlMap(gatewayBackendId: pulumi.Input<string>): gcp.compute.URLMap {
  return createSiteUrlMap(
    `${namePrefix}-url-map`,
    {
      domain,
      adminDomain,
      stagingHost,
      staticBackend: staticBackendBucket.id,
      gatewayBackend: gatewayBackendId,
      adminBackend: adminBackendService.id,
    },
    opts,
  );
}

// #587 — the admin's run SA may rewrite the URL map's redirect rules through
// a project custom role. The CLI owns that role, not this stack: the
// installer and `cms-provision upgrade` both run ensureUrlMapRedirectsAccess
// (url-map-redirects-access.ts). A role declared here would collide with the
// one upgrade creates on installs older than it (a role id exists once per
// project, and a create of an existing one fails).

// Managed TLS cert covering both hostnames.
const managedCert = new gcp.compute.ManagedSslCertificate(
  `${namePrefix}-cert`,
  { managed: { domains: [domain, adminDomain] } },
  opts,
);

// The admin's own certificate. A multi-domain managed certificate is only
// served once EVERY domain on it validates, and the main domain validates
// only after its A record points here — which an operator with a live site
// does at go-live, not during the install. With this one the admin gets
// HTTPS as soon as admin.<domain> resolves. The combined certificate above
// stays (replacing it would re-issue the live site's certificate); the load
// balancer picks whichever ACTIVE certificate matches the requested host.
const adminCert = new gcp.compute.ManagedSslCertificate(
  `${namePrefix}-admin-cert`,
  { managed: { domains: [adminDomain] } },
  opts,
);

// #1330 — the staging host's own certificate is the CLI's
// (staging-gateway-setup.ts, `caelo-<env>-staging-cert`), attached next to
// these two after the first `up` and by every converge, so the proxy's
// certificate list is left to it after creation.
if (gatewayBackendService) {
  const urlMap = siteUrlMap(gatewayBackendService.id);
  const httpsProxy = new gcp.compute.TargetHttpsProxy(
    `${namePrefix}-https-proxy`,
    { urlMap: urlMap.id, sslCertificates: [adminCert.id, managedCert.id] },
    { ...opts, ignoreChanges: ["sslCertificates"] },
  );

  new gcp.compute.GlobalForwardingRule(
    `${namePrefix}-https-fwd`,
    {
      target: httpsProxy.id,
      portRange: "443",
      ipAddress: lbIp.address,
      loadBalancingScheme: "EXTERNAL_MANAGED",
    },
    opts,
  );
}

// HTTP → HTTPS redirect: a tiny URLMap with no backend, just a 301
// redirect rule. Same LB IP, port 80, returns to the request's host
// over HTTPS preserving the path. Without this, http:// requests get
// ERR_EMPTY_RESPONSE.
const httpRedirectMap = new gcp.compute.URLMap(
  `${namePrefix}-http-redirect`,
  {
    defaultUrlRedirect: {
      httpsRedirect: true,
      redirectResponseCode: "MOVED_PERMANENTLY_DEFAULT",
      stripQuery: false,
    },
  },
  opts,
);

const httpProxy = new gcp.compute.TargetHttpProxy(
  `${namePrefix}-http-proxy`,
  { urlMap: httpRedirectMap.id },
  opts,
);

new gcp.compute.GlobalForwardingRule(
  `${namePrefix}-http-fwd`,
  {
    target: httpProxy.id,
    portRange: "80",
    ipAddress: lbIp.address,
    loadBalancingScheme: "EXTERNAL_MANAGED",
  },
  opts,
);

// =========================================================================
// Cloud Logging sink → BigQuery for the analytics plugin
// =========================================================================

const edgeLogDataset = new gcp.bigquery.Dataset(
  `${namePrefix}-edge-logs-ds`,
  {
    datasetId: `${namePrefix.replace(/-/g, "_")}_edge_logs`,
    location: region.toUpperCase(),
    description: `Caelo ${env} edge log sink (P12A analytics plugin).`,
  },
  opts,
);

const loggingSink = new gcp.logging.ProjectSink(
  `${namePrefix}-edge-log-sink`,
  {
    name: `${namePrefix}-edge-log-sink`,
    destination: pulumi.interpolate`bigquery.googleapis.com/projects/${project}/datasets/${edgeLogDataset.datasetId}`,
    // Capture all gateway request logs + admin warnings/errors (the
    // gateway's once it is declared).
    filter: gatewaySvc
      ? pulumi.interpolate`(resource.type="cloud_run_revision" AND resource.labels.service_name="${gatewaySvc.name}") OR (resource.type="cloud_run_revision" AND resource.labels.service_name="${adminSvc.name}" AND severity>=WARNING)`
      : pulumi.interpolate`resource.type="cloud_run_revision" AND resource.labels.service_name="${adminSvc.name}" AND severity>=WARNING`,
    uniqueWriterIdentity: true,
    // Epic #1644 — visitors' search queries ride in the URL of a gateway
    // request log; they are never exported (visitor-query-logs.ts; the CLI
    // puts the same exclusion on _Default).
    exclusions: [
      {
        name: visitorQueryLogExclusionName(env),
        description: VISITOR_QUERY_LOG_DESCRIPTION,
        filter: VISITOR_QUERY_LOG_FILTER,
      },
    ],
  },
  opts,
);

new gcp.bigquery.DatasetIamMember(
  `${namePrefix}-edge-log-sink-bq-perms`,
  {
    datasetId: edgeLogDataset.datasetId,
    role: "roles/bigquery.dataEditor",
    member: loggingSink.writerIdentity,
  },
  opts,
);

// =========================================================================
// Outputs
// =========================================================================

const dnsRecordsRequired: pulumi.Output<DnsRecord[]> = lbIp.address.apply((ip): DnsRecord[] => [
  {
    hostname: domain,
    type: "A",
    value: ip,
    purpose: "Public docs site → static GCS via Cloud CDN (Tier 1 LB backend)",
  },
  {
    hostname: adminDomain,
    type: "A",
    value: ip,
    purpose: "Admin app → Cloud Run via LB (Tier 2, IAP-gated by allowlist)",
  },
]);

const out: CloudAdapterOutputs = {
  // Password-less — the password lives only in Secret Manager.
  adminDatabaseUrl: dbUrls.admin as unknown as string,
  publicDatabaseUrl: dbUrls.public as unknown as string,
  publicStagingDatabaseUrl: dbUrls.publicStaging as unknown as string,
  mediaStorageUrl: pulumi.interpolate`gs://${mediaBucket.name}` as unknown as string,
  mediaCdnBaseUrl: pulumi.interpolate`https://${domain}/media` as unknown as string,
  // No token: the installer mints it at the end of the install and adds it to
  // the link (src/owner-setup-token.ts, #1476). Minted here, it would change
  // on every `pulumi up` and sit in the stack's state.
  bootstrapUrl: `https://${adminDomain}/setup`,
  dnsRecordsRequired: dnsRecordsRequired as unknown as DnsRecord[],
  edgeLogSinkUrl:
    pulumi.interpolate`bigquery://${project}/${edgeLogDataset.datasetId}` as unknown as string,
  provider: "gcp",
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
export const cloudSqlConnectionNameOut = sqlInstance.connectionName;
export const cloudSqlPrivateIpOut = sqlInstance.privateIpAddress;
export const adminCloudRunUrlOut = adminSvc.uri;
export const gatewayCloudRunUrlOut = gatewaySvc?.uri;
export const lbIpOut = lbIp.address;
export const adminDomainOut = adminDomain;
export const staticPublisherSaEmailOut = staticPublisherSa.email;
export const staticBucketNameOut = staticBucket.name;
// P15 self-hosted CDN-copy adapter ABI — kept for cross-stack compat.
export const selfHostedCdnCopy = { pin: {}, unpin: {} };
