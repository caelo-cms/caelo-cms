// SPDX-License-Identifier: MPL-2.0

/**
 * Caelo Azure stack — Pulumi entry point.
 *
 * Resources provisioned per `pulumi up`:
 *  1. Resource group (created if missing).
 *  2. Azure Database for PostgreSQL flexible server, zone-redundant in
 *     production. Two databases (cms_admin + cms_public) created via
 *     post-create Container Apps job (bootstrap.sh).
 *  3. Storage account with a private `media` container and static-website
 *     hosting (the `$web` container the static generator publishes to).
 *  4. Azure Front Door Standard serving the static website on the primary
 *     domain with a managed certificate — files served as files, no compute
 *     on the request path (CLAUDE.md §11.B Tier 1).
 *  5. Azure Container Apps (admin/gateway/orchestrator/runner, and the
 *     MCP-Auth-Proxy without any secret, #1328). Database passwords are
 *     Key Vault references read through a user-assigned identity per
 *     service (#1339): the URLs carry no password.
 *  6. Key Vault entries (postgres-password, csrf-secret, cookie-secret,
 *     anthropic-api-key, resend-api-key).
 *  7. Log Analytics workspace receives Container Apps logs;
 *     P12A analytics plugin's Azure adapter queries via monitor-query.
 *  8. Azure DNS zone for the primary domain (operator may opt out via
 *     config + manage at their existing registrar).
 *
 * Constraints worth knowing:
 *   - Container Apps not in every region; the stack errors loudly at
 *     preview if the `region` is unsupported.
 *   - Front Door cert auto-management requires the apex domain to point
 *     at Front Door; if the operator manages DNS elsewhere they must
 *     publish the CNAME validation TXT record themselves.
 *
 * The Caelo runtime never knows it's on Azure — every Container App
 * consumes plain DATABASE_URL / MEDIA_STORAGE_URL / SECRETS_PROVIDER
 * env vars wired by this stack.
 */

import { verifyFullQuery } from "@caelo-cms/shared";
import * as azure from "@pulumi/azure-native";
import * as pulumi from "@pulumi/pulumi";
import type { CloudAdapterOutputs, DnsRecord } from "../../dist/adapter.js";
import { azureFrontDoorDnsRecords } from "../../dist/azure-front-door.js";
import {
  AZURE_SERVICE_DATABASE_SECRETS,
  type AzureDatabaseSecret,
  type AzureSecretReader,
} from "../../dist/azure-secrets.js";
import { azureFlexibleServerMemory, requireDatabaseMemory } from "../../dist/database-memory.js";
import {
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
  stackScaleOut,
} from "../../dist/pool-budget-stack.js";
import {
  ADMIN_MEMORY_DEFAULT,
  azureContainerAppResources,
  GATEWAY_ENVIRONMENT_ENV,
  GATEWAY_MEMORY_DEFAULT,
  GATEWAY_TRUSTED_PROXY_HOPS,
  MCP_AUTH_PROXY_TRUSTED_PROXY_HOPS,
  REMOTE_MCP_MODE,
  REMOTE_MCP_MODE_ENV,
  TRUSTED_PROXY_HOPS_ENV,
} from "../../dist/stack-contract.js";
import {
  FRONT_DOOR_SECURITY_RULE_SET,
  frontDoorSecurityRules,
} from "../../dist/static-security-headers.js";

const cfg = new pulumi.Config();
const domain = cfg.require("domain");
const _ownerEmail = cfg.require("ownerEmail");
const subscription = cfg.require("subscription");
const rgName = cfg.get("resourceGroup") ?? "caelo-rg";
// #607 — the region the operator chose (same key as every adapter, §11.B);
// no default, so a stack run without it fails instead of picking one.
// A stack configured with the pre-#607 key is told how to move, not
// silently mapped (no fallbacks pre-1.0).
const legacyLocation = cfg.get("location");
if (legacyLocation !== undefined) {
  throw new Error(
    `caelo-azure:location was renamed to caelo-azure:region. Run \`pulumi config set caelo-azure:region ${legacyLocation}\` and \`pulumi config rm caelo-azure:location\`, then re-run (keep the same value: the region is fixed after install).`,
  );
}
const location = cfg.require("region");
const flexibleServerSku = cfg.get("flexibleServerSku") ?? "Standard_B2s";
// #1254 — the server's max_connections, set explicitly below (the default
// Standard_B2s allows up to 429); every app's pool size is computed from it.
const maxConnections = Number.parseInt(
  cfg.get("maxConnections") ?? String(DEFAULT_MAX_CONNECTIONS.azure),
  10,
);
/** The most replicas a Container App may scale to (see containerApp). */
const MAX_REPLICAS = 10;
// The §11.B knob, same name and default as every adapter: the public API
// gateway scales to zero unless the operator keeps replicas warm (E14 a of
// #763: a public service is provisioned at zero minimum instances).
const gatewayMinInstances = Number.parseInt(cfg.get("gatewayMinInstances") ?? "0", 10);
// The admin, orchestrator and runner apps all open the admin's pools, so
// the budget counts their replicas together as admin instances. #1772 — it
// counts the SKU's memory too, and the three apps scale to the most the
// server holds: on the default Standard_B2s (4 GiB) two replicas each,
// not the ten its 429 connections alone would allow.
const ADMIN_SIDE_APPS = 3;
const poolBudget = stackScaleOut("azure", {
  maxConnections,
  database: requireDatabaseMemory(azureFlexibleServerMemory(flexibleServerSku)),
  // #1329 — the staging gateway joins the budget with the staging database.
  stagingGatewayMaxInstances: DEFAULT_STAGING_GATEWAY_MAX_INSTANCES,
  adminDefault: { ceiling: ADMIN_SIDE_APPS * MAX_REPLICAS, step: ADMIN_SIDE_APPS },
});
/** Replicas each admin-side app (admin, orchestrator, runner) may scale to. */
const adminSideMaxReplicas = poolBudget.adminMaxInstances / ADMIN_SIDE_APPS;
// #553 — the admin runs the Lighthouse quality audit; same knob + default
// as every adapter (stack-contract.ts). Container Apps only accepts fixed
// CPU/memory pairs (2 GiB per vCPU), so the admin's CPU follows its memory
// and an unsupported size is refused here.
const adminResources = azureContainerAppResources(cfg.get("adminMemory") ?? ADMIN_MEMORY_DEFAULT);

const env = pulumi.getStack() as "dev" | "staging" | "production";
const namePrefix = `caelo${env}`; // Azure resource names disallow hyphens in some types.

// === 1. Resource group ===
const rg = new azure.resources.ResourceGroup(`${namePrefix}-rg`, {
  resourceGroupName: rgName,
  location,
});

// === 2. Secrets ===
function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const postgresPassword = pulumi.secret(randomHex(32));
// #613 — one password per database role, so the gateway (public_role only,
// #635) never holds admin_role's. bootstrap.sh creates the roles with these
// (ADMIN_ROLE_PASSWORD / PUBLIC_ROLE_PASSWORD).
const publicRolePassword = pulumi.secret(randomHex(32));
// #1329 — the staging gateway's own login on cms_public_staging (created
// with the database by bootstrap.sh, PUBLIC_STAGING_ROLE_PASSWORD).
const publicStagingRolePassword = pulumi.secret(randomHex(32));
const csrfSecret = pulumi.secret(randomHex(32));
const cookieSecret = pulumi.secret(randomHex(32));
const anthropicApiKey = pulumi.secret(process.env.ANTHROPIC_API_KEY ?? "");
const resendApiKey = pulumi.secret(process.env.RESEND_API_KEY ?? "");

// Key Vault.
const vault = new azure.keyvault.Vault(`${namePrefix}-kv`, {
  resourceGroupName: rg.name,
  vaultName: `${namePrefix}kv`.slice(0, 24), // KV name max 24 chars
  properties: {
    tenantId: subscription, // operator passes their AAD tenant id via this config
    sku: { family: "A", name: "standard" },
    enableRbacAuthorization: true,
    enableSoftDelete: true,
    softDeleteRetentionInDays: env === "production" ? 90 : 7,
  },
});

function keyVaultSecret(shortName: string, value: pulumi.Output<string>): azure.keyvault.Secret {
  return new azure.keyvault.Secret(`${namePrefix}-${shortName}`, {
    resourceGroupName: rg.name,
    vaultName: vault.name,
    secretName: `${namePrefix}-${shortName}`,
    properties: { value },
  });
}

const pgSecret = keyVaultSecret("pg-password", postgresPassword);
const publicRoleSecret = keyVaultSecret("public-role-password", publicRolePassword);
// #1329 — read by nothing yet: the staging gateway's app (#750) will.
keyVaultSecret("public-staging-role-password", publicStagingRolePassword);
keyVaultSecret("csrf-secret", csrfSecret);
keyVaultSecret("cookie-secret", cookieSecret);
keyVaultSecret("anthropic-api-key", anthropicApiKey);
keyVaultSecret("resend-api-key", resendApiKey);

// === 3. Postgres flexible server ===
const pgServer = new azure.dbforpostgresql.Server(`${namePrefix}-pg`, {
  resourceGroupName: rg.name,
  serverName: `${namePrefix}-pg`,
  location,
  version: "16",
  sku: {
    name: flexibleServerSku,
    tier: flexibleServerSku.startsWith("Standard_B") ? "Burstable" : "GeneralPurpose",
  },
  administratorLogin: "caelo_admin",
  administratorLoginPassword: postgresPassword,
  storage: { storageSizeGB: 32 },
  backup: {
    backupRetentionDays: env === "production" ? 14 : 7,
    geoRedundantBackup: env === "production" ? "Enabled" : "Disabled",
  },
  highAvailability: { mode: env === "production" ? "ZoneRedundant" : "Disabled" },
  network: { publicNetworkAccess: "Disabled" },
});

// #1254 — pinned so the pool budget never depends on the SKU's default.
const _pgMaxConnections = new azure.dbforpostgresql.Configuration(
  `${namePrefix}-pg-max-connections`,
  {
    resourceGroupName: rg.name,
    serverName: pgServer.name,
    configurationName: "max_connections",
    value: String(maxConnections),
    source: "user-override",
  },
);

const _pgAdmin = new azure.dbforpostgresql.Database(`${namePrefix}-cms-admin-db`, {
  resourceGroupName: rg.name,
  serverName: pgServer.name,
  databaseName: "cms_admin",
  charset: "UTF8",
});
const _pgPublic = new azure.dbforpostgresql.Database(`${namePrefix}-cms-public-db`, {
  resourceGroupName: rg.name,
  serverName: pgServer.name,
  databaseName: "cms_public",
  charset: "UTF8",
});
// #1329 — staging's own data, the twin of cms_public on the same server.
const _pgPublicStaging = new azure.dbforpostgresql.Database(`${namePrefix}-cms-public-staging-db`, {
  resourceGroupName: rg.name,
  serverName: pgServer.name,
  databaseName: "cms_public_staging",
  charset: "UTF8",
});

// #1338 — verify-full to the server's FQDN. Flexible Server's certificate chains
// to public roots (DigiCert Global Root G2, Microsoft RSA Root CA 2017) that
// Bun trusts out of the box, so no sslrootcert (shared database-tls.ts).
const AZURE_TLS = verifyFullQuery();

// #1339 (epic #763 L5) — password-less, like on GCP: the password is a Key
// Vault reference on the Container App (AZURE_SERVICE_DATABASE_SECRETS),
// never part of the URL, so it shows up neither in the app's env nor in its
// revision history (shared database-url.ts `<NAME>_PASSWORD`).
const dbUrl = (role: string, db: string) =>
  pulumi.interpolate`postgresql://${role}@${pgServer.fullyQualifiedDomainName}:5432/${db}?${AZURE_TLS}`;
const adminDatabaseUrl = dbUrl("caelo_admin", "cms_admin");
// What the admin connects to cms_public with (DDL, migrations, moderation).
const publicAdminDatabaseUrl = dbUrl("caelo_admin", "cms_public");
// The gateway's only login (#613, #635): public_role on cms_public. It has
// no cms_admin login at all (CLAUDE.md §2).
const publicDatabaseUrl = dbUrl("public_role", "cms_public");
// #1329 — the admin's pool on the staging database (plugin schemas, the
// staging half of the projection), and the staging gateway's only login.
const publicStagingAdminDatabaseUrl = dbUrl("caelo_admin", "cms_public_staging");
const publicStagingDatabaseUrl = dbUrl("public_staging_role", "cms_public_staging");

// === 4. Storage account + containers ===
const storage = new azure.storage.StorageAccount(`${namePrefix}-st`, {
  resourceGroupName: rg.name,
  accountName: `${namePrefix.slice(0, 18)}st`, // Storage account names are 3-24 lowercase
  location,
  sku: { name: "Standard_LRS" },
  kind: "StorageV2",
  enableHttpsTrafficOnly: true,
  minimumTlsVersion: "TLS1_2",
});

const _mediaContainer = new azure.storage.BlobContainer(`${namePrefix}-media`, {
  resourceGroupName: rg.name,
  accountName: storage.name,
  containerName: "media",
  publicAccess: "None",
});

// The container the static generator publishes to. Managed explicitly (not
// left to static-website hosting, which would create it implicitly) so a
// stack created before Front Door keeps owning it — changing the resource
// type would make Pulumi delete the container and every published page.
const staticContainer = new azure.storage.BlobContainer(`${namePrefix}-static`, {
  resourceGroupName: rg.name,
  accountName: storage.name,
  containerName: "$web",
  publicAccess: "Blob",
});

// Static-website hosting serves `$web` on the account's web endpoint, which
// resolves `/path/` to `/path/index.html` — the URL shape the static
// generator emits. Front Door fronts that endpoint.
const staticWebsite = new azure.storage.StorageAccountStaticWebsite(
  `${namePrefix}-static-website`,
  {
    resourceGroupName: rg.name,
    accountName: storage.name,
    indexDocument: "index.html",
    error404Document: "404.html",
  },
  { dependsOn: [staticContainer] },
);

// === 4b. Front Door (static site on the primary domain) ===
const frontDoor = new azure.cdn.Profile(`${namePrefix}-fd`, {
  resourceGroupName: rg.name,
  profileName: `${namePrefix}-fd`,
  location: "Global",
  sku: { name: "Standard_AzureFrontDoor" },
});

const frontDoorEndpoint = new azure.cdn.AFDEndpoint(`${namePrefix}-fd-endpoint`, {
  resourceGroupName: rg.name,
  profileName: frontDoor.name,
  endpointName: `${namePrefix}-site`,
  location: "Global",
  enabledState: "Enabled",
});

const staticOriginGroup = new azure.cdn.AFDOriginGroup(`${namePrefix}-fd-static`, {
  resourceGroupName: rg.name,
  profileName: frontDoor.name,
  originGroupName: "static",
  loadBalancingSettings: { sampleSize: 4, successfulSamplesRequired: 3 },
  healthProbeSettings: {
    probePath: "/",
    probeProtocol: "Https",
    probeRequestType: "HEAD",
    probeIntervalInSeconds: 100,
  },
});

// `primaryEndpoints.web` is `https://<account>.z<n>.web.core.windows.net/`;
// Front Door wants the bare host.
const staticWebHost = storage.primaryEndpoints.apply((e) => new URL(e.web).host);
const staticOrigin = new azure.cdn.AFDOrigin(
  `${namePrefix}-fd-static-origin`,
  {
    resourceGroupName: rg.name,
    profileName: frontDoor.name,
    originGroupName: staticOriginGroup.name,
    originName: "static-website",
    hostName: staticWebHost,
    originHostHeader: staticWebHost,
    httpsPort: 443,
    enabledState: "Enabled",
  },
  { dependsOn: [staticWebsite] },
);

const siteDomain = new azure.cdn.AFDCustomDomain(`${namePrefix}-fd-domain`, {
  resourceGroupName: rg.name,
  profileName: frontDoor.name,
  customDomainName: domain.replace(/\./g, "-"),
  hostName: domain,
  tlsSettings: { certificateType: "ManagedCertificate", minimumTlsVersion: "TLS12" },
});

// #587 — the redirects table as rules-engine rules on the static route
// (redirect-emit-front-door.ts in @caelo-cms/shared): Front Door answers
// them at the edge before the Blob origin. The deploy owns the rules; the
// stack only creates the rule set and attaches it.
// FIXME(issue #750): the Blob static publisher is still a stub (#6); until
// it writes the rules, the set stays empty and no redirect is served.
const redirectRuleSet = new azure.cdn.RuleSet(`${namePrefix}-fd-redirects`, {
  resourceGroupName: rg.name,
  profileName: frontDoor.name,
  ruleSetName: "caeloRedirects",
});

// #891 — the security response headers: nosniff on every response, the
// sandboxing CSP on every SVG (src/static-security-headers.ts). A set of
// its own: the deploy replaces the redirects set's rules wholesale.
const securityRuleSet = new azure.cdn.RuleSet(`${namePrefix}-fd-security`, {
  resourceGroupName: rg.name,
  profileName: frontDoor.name,
  ruleSetName: FRONT_DOOR_SECURITY_RULE_SET,
});
for (const rule of frontDoorSecurityRules()) {
  new azure.cdn.Rule(`${namePrefix}-fd-security-${rule.ruleName}`, {
    resourceGroupName: rg.name,
    profileName: frontDoor.name,
    ruleSetName: securityRuleSet.name,
    ...rule,
  });
}

new azure.cdn.Route(
  `${namePrefix}-fd-route`,
  {
    resourceGroupName: rg.name,
    profileName: frontDoor.name,
    endpointName: frontDoorEndpoint.name,
    routeName: "static",
    originGroup: { id: staticOriginGroup.id },
    customDomains: [{ id: siteDomain.id }],
    ruleSets: [{ id: redirectRuleSet.id }, { id: securityRuleSet.id }],
    patternsToMatch: ["/*"],
    // Without a cache configuration Front Door does not cache the route at
    // all; static files are edge-cached per their Cache-Control (§11.B
    // Tier 1). The generated site has no query-string-dependent content.
    cacheConfiguration: {
      queryStringCachingBehavior: "IgnoreQueryString",
      compressionSettings: {
        isCompressionEnabled: true,
        contentTypesToCompress: [
          "text/html",
          "text/css",
          "text/plain",
          "text/xml",
          "application/javascript",
          "application/json",
          "application/xml",
          "image/svg+xml",
        ],
      },
    },
    supportedProtocols: ["Http", "Https"],
    forwardingProtocol: "HttpsOnly",
    httpsRedirect: "Enabled",
    linkToDefaultDomain: "Enabled",
  },
  // A route needs an origin in its group before Front Door accepts it.
  { dependsOn: [staticOrigin] },
);

// === 5. Log Analytics workspace ===
const logWorkspace = new azure.operationalinsights.Workspace(`${namePrefix}-logs`, {
  resourceGroupName: rg.name,
  workspaceName: `${namePrefix}-logs`,
  location,
  sku: { name: "PerGB2018" },
  retentionInDays: env === "production" ? 90 : 30,
});

// === 6. Container Apps environment + apps ===
//
// FIXME(issue #750): no quality-audit Container Apps job yet. On GCP every
// Lighthouse run of a Stage audit runs in its own container (#875,
// src/audit-job-setup.ts); the Azure equivalent is a Container Apps job
// with one replica per run (admin-core quality/parallel-runner.ts
// `AuditTaskLauncher`). Until it exists the admin records every Lighthouse
// audit as failed with that gap (quality/lighthouse-runner-select.ts)
// instead of measuring on its own shared CPU. Nothing is staged on Azure
// before #750 either.
//
// FIXME(issue #750): no reporting-job Container Apps job yet (#1359, #1360,
// #1574, epic #1644). On GCP a Stage's whole quality audit, a site import's
// crawl, a Stage's collection index and a plugin's batch run each run in
// their own job that reports back to the admin, and the build carrier holds
// the request a build nobody else waits for runs in
// (src/reporting-job-catalog.ts); the Azure equivalent is a Container Apps
// job execution per kind behind admin-core reporting-jobs/launcher.ts
// `JobLauncher`, reporting through Easy Auth. Until it exists the admin
// records every such run as failed with that gap instead of running it on
// its own CPU.
//
// FIXME(issue #750): no collection store yet (epic #1644). On GCP plugin
// collections (a site search's index) live in two private buckets, staging
// and live, each gateway reading only its own (src/collections-setup.ts);
// the Azure equivalent is two private Blob containers with the same
// per-app role assignments and CAELO_COLLECTIONS_{STAGING,LIVE}_STORE on the
// apps. Until it exists no app gets a store: a plugin's collection write
// fails with this gap (plugin-host collections-host.ts), the Stage records
// its collections as failed, and Publish live refuses until the plugin is
// deactivated.
//
// FIXME(issue #750): no gateway mail key yet (#1896). On GCP each gateway
// sends the mails a visitor triggers with its own environment's send-only
// key, a secret only that gateway's account reads and the admin may only add
// versions to (src/stack-contract.ts GATEWAY_MAIL_KEY_FILE); the Azure
// equivalent is one Key Vault secret per environment with the same split
// and CAELO_GATEWAY_MAIL_KEY_FILE on each gateway app. Until it exists no
// app gets a key, and visitor-triggered mail is refused with this gap.
//
// FIXME(issue #750): no capture Container Apps job yet. On GCP every
// server-side browser render (screenshots, external page renders, the
// site-import crawl) runs in its own short-lived container (#1217,
// src/capture-job-setup.ts) so the admin never starts Chromium; the Azure
// equivalent is a Container Apps job execution per render behind admin-core
// capture/capture-client.ts `CaptureLauncher`. Until it exists the admin
// refuses every server-side render with that gap
// (capture/capture-backend.ts) instead of running a browser in its own app.
//
// FIXME(issue #750): no render Container Apps job and no pipeline container
// yet (epic #1872). On GCP a Stage that renders enough pages runs them in 3
// to 5 tasks of a Cloud Run job, which exchange the run's objects with the
// admin through a private bucket (src/render-job-setup.ts); the Azure
// equivalent is a Container Apps job with a replica per shard and a Blob
// Storage container behind admin-core stage/pipeline `ShardLauncher` and
// `PipelineStore`. Until it exists the admin renders every Stage itself, in
// its own child process (stage/pipeline/install-backend.ts says so):
// correct, and slow on a large site.
//
// FIXME(issue #750): no scheduler tick yet (#1140). On GCP one Cloud
// Scheduler job calls the admin's /api/internal/scheduler/tick every
// `schedulerIntervalMinutes` (src/scheduler-setup.ts), and the admin runs
// its periodic work and plugin workers only on that tick; self-hosted has a
// scheduler container. The Azure equivalent is a scheduled Container Apps
// job (or Logic App recurrence) POSTing the same endpoint behind Easy Auth,
// with the same 1–15 minute knob. Nothing calls the tick here because no
// admin app exists on Azure yet; it lands with the admin in #750.
//
// FIXME(issue #696): no in-cloud upgrader or converge job (#819) yet. On
// GCP Settings → Updates hands app-roll releases to the upgrader job and
// cloud-setup releases to the converge job; on Azure the admin refuses a
// cloud-setup release with the CLI command that installs it (admin-core
// platform-updates/update-route.ts) until this adapter gains both jobs.
const cappEnv = new azure.app.ManagedEnvironment(`${namePrefix}-capp-env`, {
  resourceGroupName: rg.name,
  environmentName: `${namePrefix}-capp-env`,
  location,
  appLogsConfiguration: {
    destination: "log-analytics",
    logAnalyticsConfiguration: pulumi
      .all([logWorkspace.customerId, logWorkspace.name, rg.name])
      .apply(([cid, name, rgName_]) => ({
        customerId: cid ?? "",
        sharedKey: pulumi
          .output(
            azure.operationalinsights.getSharedKeys({
              resourceGroupName: rgName_,
              workspaceName: name,
            }),
          )
          .apply((k) => k.primarySharedKey ?? ""),
      })),
  },
});

// #1339 — one user-assigned identity per secret reader, with "Key Vault
// Secrets User" on exactly the secrets AZURE_SERVICE_DATABASE_SECRETS gives
// it (RBAC on the secret, not the vault): the gateway's identity can read
// public_role's password and nothing else.
const KEY_VAULT_SECRETS_USER_ROLE = "4633458b-17de-408a-b874-0445c86b69e6";
const clientConfig = azure.authorization.getClientConfigOutput();
const keyVaultSecrets: Record<AzureDatabaseSecret, azure.keyvault.Secret> = {
  "pg-password": pgSecret,
  "public-role-password": publicRoleSecret,
};

interface SecretReader {
  readonly identity: azure.managedidentity.UserAssignedIdentity;
  readonly reader: AzureSecretReader;
  /**
   * Its grants on the secrets. A Container App resolves its Key Vault
   * references when it is created, so it must wait for them (Azure: grant
   * the identity access before referencing the secret).
   */
  readonly grants: readonly azure.authorization.RoleAssignment[];
}

function secretReader(reader: AzureSecretReader): SecretReader {
  const identity = new azure.managedidentity.UserAssignedIdentity(`${namePrefix}-${reader}-id`, {
    resourceGroupName: rg.name,
    resourceName: `${namePrefix}-${reader}-id`,
    location,
  });
  const grants: azure.authorization.RoleAssignment[] = [];
  for (const name of new Set(Object.values(AZURE_SERVICE_DATABASE_SECRETS[reader]))) {
    const grant = new azure.authorization.RoleAssignment(`${namePrefix}-${reader}-reads-${name}`, {
      principalId: identity.principalId,
      principalType: "ServicePrincipal",
      roleDefinitionId: pulumi.interpolate`/subscriptions/${clientConfig.subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${KEY_VAULT_SECRETS_USER_ROLE}`,
      scope: keyVaultSecrets[name].id,
    });
    grants.push(grant);
  }
  return { identity, reader, grants };
}

const adminSecretReader = secretReader("admin");
const gatewaySecretReader = secretReader("gateway");

interface ContainerAppArgs {
  readonly serviceName: string;
  /**
   * #1339 — the identity whose Key Vault references become the app's
   * `<NAME>_PASSWORD` env vars; none for an app that reads no secret.
   */
  readonly secrets?: SecretReader;
  /**
   * The service's database connection env. The admin-side services get
   * admin_role's URLs; the gateway gets only its own two logins (#613,
   * CLAUDE.md §2 — never an admin_role credential).
   */
  readonly databaseEnv: ReadonlyArray<{ name: string; value: pulumi.Input<string> }>;
  readonly extraEnv?: ReadonlyArray<{ name: string; value: pulumi.Input<string> }>;
  /** Defaults to 0.5 vCPU / 1 GiB. */
  readonly resources?: { readonly cpu: number; readonly memory: string };
  /**
   * #1328 — a service that reads nothing of the install: no CAELO_ENV, no
   * media URL, only `CAELO_PROVIDER` plus {@link extraEnv}, and zero
   * minimum replicas in every environment (E14 a of #763).
   */
  readonly isolated?: true;
  /** Minimum replicas; unset: 0 outside production, 1 in production. */
  readonly minReplicas?: number;
  /**
   * #1772 — the most replicas; unset: {@link MAX_REPLICAS}. An app that
   * opens database pools gets its count from the connection budget.
   */
  readonly maxReplicas?: number;
}

function containerApp(args: ContainerAppArgs): azure.app.ContainerApp {
  const passwords = args.secrets
    ? Object.entries(AZURE_SERVICE_DATABASE_SECRETS[args.secrets.reader])
    : [];
  const secretNames = [...new Set(passwords.map(([, name]) => name))];
  return new azure.app.ContainerApp(
    `${namePrefix}-${args.serviceName}`,
    {
      resourceGroupName: rg.name,
      containerAppName: `${namePrefix}-${args.serviceName}`,
      location,
      managedEnvironmentId: cappEnv.id,
      ...(args.secrets
        ? {
            identity: {
              type: "UserAssigned",
              userAssignedIdentities: [args.secrets.identity.id],
            },
          }
        : {}),
      configuration: {
        activeRevisionsMode: "Single",
        ...(args.secrets
          ? {
              secrets: secretNames.map((name) => ({
                name,
                keyVaultUrl: keyVaultSecrets[name].properties.apply((p) => p.secretUri ?? ""),
                identity: (args.secrets as SecretReader).identity.id,
              })),
            }
          : {}),
        ingress: {
          external: false,
          targetPort: 8080,
          transport: "Auto",
        },
      },
      template: {
        scale: {
          minReplicas: args.isolated ? 0 : (args.minReplicas ?? (env !== "production" ? 0 : 1)),
          maxReplicas: args.maxReplicas ?? MAX_REPLICAS,
        },
        containers: [
          {
            name: args.serviceName,
            // Image pushed via `az acr build` for v1 (operator's job).
            image:
              cfg.get(`image-${args.serviceName}`) ??
              `${namePrefix}.azurecr.io/${args.serviceName}:latest`,
            env: args.isolated
              ? [{ name: "CAELO_PROVIDER", value: "azure" }, ...(args.extraEnv ?? [])]
              : [
                  { name: "CAELO_PROVIDER", value: "azure" },
                  { name: "CAELO_ENV", value: env },
                  ...args.databaseEnv,
                  ...passwords.map(([envName, name]) => ({ name: envName, secretRef: name })),
                  {
                    name: "MEDIA_STORAGE_URL",
                    value: pulumi.interpolate`https://${storage.name}.blob.core.windows.net/media`,
                  },
                  ...(args.extraEnv ?? []),
                ],
            resources: args.resources ?? { cpu: 0.5, memory: "1.0Gi" },
          },
        ],
      },
    },
    // Its Key Vault references resolve at creation: the grants come first.
    { dependsOn: [...(args.secrets?.grants ?? [])] },
  );
}

const adminDatabaseEnv = [
  { name: "ADMIN_DATABASE_URL", value: adminDatabaseUrl },
  { name: "PUBLIC_ADMIN_DATABASE_URL", value: publicAdminDatabaseUrl },
  { name: "PUBLIC_STAGING_ADMIN_DATABASE_URL", value: publicStagingAdminDatabaseUrl },
  ...poolBudget.env.admin,
];
const adminApp = containerApp({
  serviceName: "admin",
  databaseEnv: adminDatabaseEnv,
  secrets: adminSecretReader,
  resources: adminResources,
  maxReplicas: adminSideMaxReplicas,
  // #551 — the public site URL; the admin seeds site_defaults.site_base_url
  // from it (canonical, og:url, sitemap) when it is not configured yet.
  extraEnv: [{ name: "CAELO_SITE_URL", value: `https://${domain}` }],
});
const _gatewayApp = containerApp({
  serviceName: "gateway",
  secrets: gatewaySecretReader,
  minReplicas: gatewayMinInstances,
  maxReplicas: poolBudget.gatewayMaxInstances,
  // Epic #1644 — the gateway keeps search indexes and the query model in
  // memory: the same size as every adapter (stack-contract.ts).
  resources: azureContainerAppResources(GATEWAY_MEMORY_DEFAULT),
  databaseEnv: [
    { name: "PUBLIC_DATABASE_URL", value: publicDatabaseUrl },
    ...poolBudget.env.gateway,
  ],
  // Which X-Forwarded-For entry is the visitor (api-gateway client-ip.ts),
  // and (#1329) that this is the live site's gateway.
  extraEnv: [
    { name: TRUSTED_PROXY_HOPS_ENV, value: String(GATEWAY_TRUSTED_PROXY_HOPS.azure) },
    { name: GATEWAY_ENVIRONMENT_ENV, value: "live" },
  ],
});
// #1328 — the MCP-Auth-Proxy, its own Container App and so its own FQDN:
// remote MCP's sign-in pages never share an origin with the site's module
// JS. Remote MCP needs the admin behind Google IAP, which Azure does not
// have, so it runs with CAELO_REMOTE_MCP=unavailable and answers everything
// but its health check (`/api/mcp/health`) with one fixed 404; the admin
// reports remote MCP as not available here. No database URL, no secret
// and no managed identity, because there is nothing it may read. Same
// shape as on every provider (E11 of #763), at zero replicas until a
// request comes.
const _mcpAuthProxyApp = containerApp({
  serviceName: "mcp-auth-proxy",
  databaseEnv: [],
  isolated: true,
  resources: { cpu: 0.25, memory: "0.5Gi" },
  extraEnv: [
    { name: REMOTE_MCP_MODE_ENV, value: REMOTE_MCP_MODE.azure },
    { name: TRUSTED_PROXY_HOPS_ENV, value: String(MCP_AUTH_PROXY_TRUSTED_PROXY_HOPS.azure) },
    // The app's ingress targets 8080 (containerApp above).
    { name: "PORT", value: "8080" },
  ],
});
const _orchestratorApp = containerApp({
  serviceName: "orchestrator",
  databaseEnv: adminDatabaseEnv,
  secrets: adminSecretReader,
  maxReplicas: adminSideMaxReplicas,
});
const _runnerApp = containerApp({
  serviceName: "runner",
  databaseEnv: adminDatabaseEnv,
  secrets: adminSecretReader,
  maxReplicas: adminSideMaxReplicas,
});
// === 7. CloudAdapterOutputs ===
const dnsRecordsRequired = pulumi
  .all([frontDoorEndpoint.hostName, siteDomain.validationProperties])
  .apply(([endpointHostName, validation]) =>
    azureFrontDoorDnsRecords({
      domain,
      endpointHostName,
      validationToken: validation.validationToken,
    }),
  );

const out: CloudAdapterOutputs = {
  // Password-less — the passwords live only in Key Vault (#1339).
  adminDatabaseUrl: adminDatabaseUrl as unknown as string,
  publicDatabaseUrl: publicDatabaseUrl as unknown as string,
  publicStagingDatabaseUrl: publicStagingDatabaseUrl as unknown as string,
  mediaStorageUrl:
    pulumi.interpolate`https://${storage.name}.blob.core.windows.net/media` as unknown as string,
  mediaCdnBaseUrl: pulumi.interpolate`https://${domain}/media` as unknown as string,
  // No token: nothing would bring it to the admin, and /setup refuses until
  // something does (#1483, #1476).
  bootstrapUrl: `https://${domain}/setup`,
  dnsRecordsRequired: dnsRecordsRequired as unknown as DnsRecord[],
  edgeLogSinkUrl: pulumi.interpolate`loganalytics://${logWorkspace.name}` as unknown as string,
  provider: "azure",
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
export const pgServerFqdnOut = pgServer.fullyQualifiedDomainName;
export const storageAccountNameOut = storage.name;
export const adminContainerAppFqdnOut = adminApp.configuration.apply((c) => c?.ingress?.fqdn);
export const frontDoorEndpointHostNameOut = frontDoorEndpoint.hostName;
