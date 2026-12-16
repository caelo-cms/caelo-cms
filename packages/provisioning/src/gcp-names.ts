// SPDX-License-Identifier: MPL-2.0

/**
 * Deterministic names of the GCP resources the `gcp` and `gcp-firebase`
 * Pulumi stacks create. The stacks build these names with the helpers below
 * and `cms-provision upgrade` addresses the same resources through gcloud, so
 * the two can never disagree about which bucket, secret or service account
 * they mean.
 *
 * Only names that are fixed strings belong here. Pulumi auto-names (the
 * random suffix on Cloud Run services, backend buckets, ...) are discovered at
 * upgrade time instead.
 *
 * Pure module — the stacks import it from `dist/`, so it must not pull in
 * the CLI's dependencies.
 */

import { createHash } from "node:crypto";

/** The Pulumi stack name the wizard provisions and `upgrade` operates on. */
export const GCP_STACK_ENV = "production";

/** Account id of the service account external MCP clients sign as (issue #37). */
export const MCP_IAP_SERVICE_ACCOUNT_ID = "caelo-mcp";

/** Email of the MCP service account in `projectId`. */
export function mcpIapServiceAccountEmail(projectId: string): string {
  return `${MCP_IAP_SERVICE_ACCOUNT_ID}@${projectId}.iam.gserviceaccount.com`;
}

/** `caelo-<env>`: prefix of every stack resource name. */
export function gcpNamePrefix(env: string): string {
  return `caelo-${env}`;
}

/** Account id of the runtime service account admin + gateway run as. */
export function runServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-run-sa`;
}

/** Email of the runtime service account admin + gateway run as. */
export function runServiceAccountEmail(projectId: string, env: string): string {
  return `${runServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * Account id of the service account the gateway runs as. Separate from the
 * admin's so the public-facing gateway can read only the secrets it needs
 * (stack-contract.ts `SERVICE_SECRET_ENV`), never the KEK or the admin-only
 * secrets.
 */
export function gatewayServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-gateway-sa`;
}

/** Email of the service account the gateway runs as. */
export function gatewayServiceAccountEmail(projectId: string, env: string): string {
  return `${gatewayServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * #1328 — account id of the service account the MCP-Auth-Proxy runs as. It
 * may read the Google sign-in client and the broker's seal key and nothing
 * else: no database password, no project role (stack-contract.ts
 * `SERVICE_SECRET_ENV` / `SERVICE_SECRET_FILES`). Shortened from the
 * service's name: account ids max out at 30 characters.
 */
export function mcpAuthProxyServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-mcp-proxy-sa`;
}

/**
 * #1328 — the `gcp` MCP-Auth-Proxy's load-balancer resources, CLI-owned
 * (remote-mcp.ts ensureRemoteMcpEdge): its serverless NEG, its backend
 * service and its own Cloud Armor policy. None matches a prefix the other
 * lookups use (`…-waf`, `…-admin-backend`, `…-gateway-backend`).
 */
export function mcpAuthProxyEdgeNames(env: string): {
  readonly neg: string;
  readonly backend: string;
  readonly policy: string;
} {
  const prefix = `${gcpNamePrefix(env)}-mcp-auth-proxy`;
  return { neg: `${prefix}-neg`, backend: `${prefix}-backend`, policy: `${prefix}-armor` };
}

/** Email of the service account the MCP-Auth-Proxy runs as. */
export function mcpAuthProxyServiceAccountEmail(projectId: string, env: string): string {
  return `${mcpAuthProxyServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * #1330 — account id of the service account the staging gateway runs as. It
 * may read the staging database's login password and the staging bucket,
 * and nothing else: no live data, no media, no gate key (the gate key
 * reaches it through the staging projection). Shortened: account ids max
 * out at 30 characters (`caelo-production-stg-gateway-sa` would be 31).
 */
export function stagingGatewayServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-stg-gw-sa`;
}

/** Email of the service account the staging gateway runs as. */
export function stagingGatewayServiceAccountEmail(projectId: string, env: string): string {
  return `${stagingGatewayServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * #1330 — the `gcp` staging gateway's load-balancer resources, CLI-owned
 * (staging-gateway-setup.ts): its serverless NEG, its backend service and
 * the managed certificate for the staging host. None matches a prefix the
 * other lookups use (`…-waf`, `…-admin-backend`, `…-gateway-backend`,
 * `…-mcp-auth-proxy-*`).
 */
export function stagingGatewayEdgeNames(env: string): {
  readonly neg: string;
  readonly backend: string;
  readonly cert: string;
  readonly pathMatcher: string;
} {
  const prefix = `${gcpNamePrefix(env)}-staging-gateway`;
  return {
    neg: `${prefix}-neg`,
    backend: `${prefix}-backend`,
    cert: `${gcpNamePrefix(env)}-staging-cert`,
    pathMatcher: "staging",
  };
}

/**
 * #1330 — the second Firebase Hosting site of a `gcp-firebase` install,
 * which serves the staging host through a `**` rewrite to the staging
 * gateway (E13 a of #763). Derived from the live site's id (Hosting site ids
 * are global, and the live one carries a random suffix): `caelo-<env>-stg-`
 * plus six hex characters of its SHA-256, so the admin and the converge,
 * which both know the live site id (`CAELO_FIREBASE_SITE`), name the same
 * site without storing it anywhere.
 */
export function firebaseStagingSiteId(env: string, liveSiteId: string): string {
  return `${gcpNamePrefix(env)}-stg-${createHash("sha256").update(liveSiteId).digest("hex").slice(0, 6)}`;
}

/**
 * Account id of the `gcp` stack's static-publisher service account. Account
 * ids max out at 30 chars, so the env is shortened.
 */
export function staticPublisherServiceAccountId(env: string): string {
  const short = env === "production" ? "prod" : env === "staging" ? "stg" : "dev";
  return `caelo-${short}-publisher`;
}

/**
 * A bucket of the install: the stacks' (media, static, staging) and the
 * CLI's (audit results, capture; epic #1644: the two collection stores,
 * `coll-staging` and `coll-live`, collections-setup.ts; epic #1872: the
 * Stage pipeline's `pipeline`, render-job-setup.ts). Kept short: a
 * bucket name has at most 63 characters, and a project id can take 30 of
 * them (`<project>-caelo-production-coll-staging` is 60 then).
 */
export type GcpBucketKind =
  | "media"
  | "static"
  | "staging"
  | "audit-results"
  | "capture"
  | "coll-staging"
  | "coll-live"
  | "pipeline";

/** Globally unique GCS bucket name the stacks give each bucket. */
export function gcpBucketName(projectId: string, env: string, bucket: GcpBucketKind): string {
  return `${projectId}-${gcpNamePrefix(env)}-${bucket}`;
}

/** Secret Manager secret id for one of the stack's runtime secrets. */
export function gcpSecretId(env: string, name: string): string {
  return `${gcpNamePrefix(env)}-${name}`;
}

/** Cloud Run job that keeps Google IAP operator access in sync (operator-access.ts). */
export function operatorAccessJobName(env: string): string {
  return `${gcpNamePrefix(env)}-operator-access-sync`;
}

/** Full resource name of the operator-access sync job, as the admin's env carries it. */
export function operatorAccessJobResource(projectId: string, region: string, env: string): string {
  return `projects/${projectId}/locations/${region}/jobs/${operatorAccessJobName(env)}`;
}

/**
 * Account id of the sync job's own service account — the only principal that
 * may change the admin's IAP binding and the caelo-mcp token-creator binding.
 */
export function operatorAccessServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-opaccess`;
}

/** Email of the sync job's service account. */
export function operatorAccessServiceAccountEmail(projectId: string, env: string): string {
  return `${operatorAccessServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/** Cloud Scheduler job that runs the sync job hourly (self-healing). */
export function operatorAccessScheduleName(env: string): string {
  return `${gcpNamePrefix(env)}-operator-access-hourly`;
}

/**
 * Cloud Run job that installs Caelo releases from the admin (epic #696):
 * the admin may only start it, without overrides (upgrader-setup.ts).
 */
export function upgraderJobName(env: string): string {
  return `${gcpNamePrefix(env)}-upgrader`;
}

/** Full resource name of the upgrader job, as the admin's env carries it. */
export function upgraderJobResource(projectId: string, region: string, env: string): string {
  return `projects/${projectId}/locations/${region}/jobs/${upgraderJobName(env)}`;
}

/**
 * Cloud Run job that installs releases which change the cloud setup (#819):
 * a one-shot job from the signed caelo-ops image that runs as the install's
 * `caelo-provisioner` account. The admin may only start it, without
 * overrides (converge-job-setup.ts).
 */
export function convergeJobName(env: string): string {
  return `${gcpNamePrefix(env)}-converge`;
}

/** Full resource name of the converge job, as the admin's env carries it. */
export function convergeJobResource(projectId: string, region: string, env: string): string {
  return `projects/${projectId}/locations/${region}/jobs/${convergeJobName(env)}`;
}

/**
 * #875 — Cloud Run job that runs the quality audit's Lighthouse runs in
 * parallel, one task per run (audit-job-setup.ts).
 */
export function auditJobName(env: string): string {
  return `${gcpNamePrefix(env)}-audit`;
}

/** Full resource name of the audit job, as the admin's env carries it. */
export function auditJobResource(projectId: string, region: string, env: string): string {
  return `projects/${projectId}/locations/${region}/jobs/${auditJobName(env)}`;
}

/**
 * Account id of the audit job's own service account: reads the staged
 * build, creates audit results, writes logs — nothing else
 * (audit-job-setup.ts).
 */
export function auditServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-audit`;
}

/** Email of the audit job's service account. */
export function auditServiceAccountEmail(projectId: string, env: string): string {
  return `${auditServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * #1359, #1360, #1574, epic #1644 — the reporting jobs (a Stage's quality
 * audit, a site import's crawl, a carried build, a Stage's collection
 * index, a plugin's batch run) each run as a Cloud Run job of their own
 * under an account of their own, both named `caelo-<env>-<kind name>`:
 * reporting-job-catalog.ts derives them from its one entry per kind.
 */
export function reportingJobAccountId(env: string, name: string): string {
  return `${gcpNamePrefix(env)}-${name}`;
}

/**
 * Epic #1644 (#1649) — the Cloud Logging exclusion that keeps visitors'
 * search queries out of the install's logs (visitor-query-logs.ts).
 */
export function visitorQueryLogExclusionName(env: string): string {
  return `${gcpNamePrefix(env)}-visitor-queries`;
}

/**
 * #1217 — Cloud Run job that runs every server-side browser render
 * (screenshots, rendered HTML) of the install, one execution per render, so
 * no Chromium runs in the admin (capture-job-setup.ts).
 */
export function captureJobName(env: string): string {
  return `${gcpNamePrefix(env)}-capture`;
}

/** Full resource name of the capture job, as the admin's env carries it. */
export function captureJobResource(projectId: string, region: string, env: string): string {
  return `projects/${projectId}/locations/${region}/jobs/${captureJobName(env)}`;
}

/**
 * Account id of the capture job's own service account: creates capture
 * results and writes logs — nothing else; it reads only through the signed
 * URLs the admin hands it (capture-job-setup.ts).
 */
export function captureServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-capture`;
}

/** Email of the capture job's service account. */
export function captureServiceAccountEmail(projectId: string, env: string): string {
  return `${captureServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * Epic #1872 — Cloud Run job whose tasks render a Stage's pages (the
 * pipeline's shards), one execution per Stage that renders enough pages
 * (render-job-setup.ts).
 */
export function renderJobName(env: string): string {
  return `${gcpNamePrefix(env)}-render`;
}

/** Full resource name of the render job, as the admin's env carries it. */
export function renderJobResource(projectId: string, region: string, env: string): string {
  return `projects/${projectId}/locations/${region}/jobs/${renderJobName(env)}`;
}

/**
 * Account id of the render job's own service account: reads the pipeline
 * bucket, creates a run's outputs in it and writes logs, nothing else
 * (render-job-setup.ts).
 */
export function renderServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-render`;
}

/** Email of the render job's service account. */
export function renderServiceAccountEmail(projectId: string, env: string): string {
  return `${renderServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * The network tag the render job's tasks carry in the install's VPC; the
 * firewall rule {@link renderEgressFirewallName} targets it
 * (render-job-egress.ts).
 */
export function renderNetworkTag(env: string): string {
  return `${gcpNamePrefix(env)}-render`;
}

/**
 * The VPC firewall rule that denies the render job's tasks every private
 * address (Cloud SQL's, the services'), so they reach Google's APIs only
 * (render-job-egress.ts).
 */
export function renderEgressFirewallName(env: string): string {
  return `${gcpNamePrefix(env)}-render-deny-private`;
}

/**
 * #1140 — account id of the scheduler tick's service account: signs its own
 * IAP credential and calls the admin's tick endpoint, nothing else
 * (scheduler-setup.ts). `caelo-production-scheduler` is 26 of the 30
 * characters an account id may have.
 */
export function schedulerServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-scheduler`;
}

/** Email of the scheduler tick's service account. */
export function schedulerServiceAccountEmail(projectId: string, env: string): string {
  return `${schedulerServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/** #1140 — the Cloud Workflows workflow one scheduler tick runs (scheduler-setup.ts). */
export function schedulerWorkflowName(env: string): string {
  return `${gcpNamePrefix(env)}-scheduler-tick`;
}

/** #1140 — the Cloud Scheduler job that starts the tick workflow every N minutes. */
export function schedulerJobName(env: string): string {
  return `${gcpNamePrefix(env)}-scheduler-tick`;
}

/**
 * Account id of the upgrader job's own service account: may roll the two
 * Cloud Run services, run the migration job and back up Cloud SQL, never
 * change IAM, service accounts or secrets (upgrader-setup.ts).
 */
export function upgraderServiceAccountId(env: string): string {
  return `${gcpNamePrefix(env)}-upgrader`;
}

/** Email of the upgrader job's service account. */
export function upgraderServiceAccountEmail(projectId: string, env: string): string {
  return `${upgraderServiceAccountId(env)}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * #587 — id of the project custom role that lets the admin write the
 * redirect rules into the `gcp` stack's URL map (url-map-redirects.ts).
 * Role ids allow letters, digits, `_` and `.`.
 */
export function urlMapRedirectsRoleId(env: string): string {
  return `caelo_${env.replace(/[^A-Za-z0-9]/g, "_")}_urlMapRedirects`;
}

/**
 * #587 — permissions of {@link urlMapRedirectsRoleId}: read-modify-write of
 * the URL map and waiting for the operation. A URL-map update must be
 * allowed to "use" every backend the map references, hence the `.use` pair.
 * #1454 — get and update of the static backend bucket: a build's page headers
 * are its custom response headers (admin-core gcp-site-headers.ts).
 */
export const URL_MAP_REDIRECTS_PERMISSIONS: readonly string[] = [
  "compute.urlMaps.list",
  "compute.urlMaps.get",
  "compute.urlMaps.update",
  "compute.backendBuckets.get",
  "compute.backendBuckets.update",
  "compute.backendBuckets.use",
  "compute.backendServices.use",
  "compute.globalOperations.get",
];

/**
 * #1454, contract 24 — the predefined role the admin's run SA holds on the
 * `gcp` static bucket, and on that bucket only, for `storage.buckets.get`.
 * Compute checks the Cloud Storage bucket a backend bucket references as the
 * caller on every `backendBuckets.patch`, also one that changes only the
 * custom response headers: without it the patch is accepted and its
 * operation ends in `GCS_BUCKET_ACCESS_DENIED` (a v0.12.1 install, contract
 * 23). `roles/storage.objectAdmin` covers objects, never the bucket itself.
 * The role's other permission, `storage.buckets.list`, is checked on the
 * project, so a bucket binding grants nothing by it; it reads no IAM policy.
 */
export const STATIC_BUCKET_METADATA_ROLE = "roles/storage.bucketViewer";

/**
 * #1454 — every permission the admin uses to put a build's page headers on
 * the static backend bucket (admin-core gcp-site-headers.ts), by where it is
 * granted: list the URL maps to find the bucket, read it, patch it and wait
 * for the operation; and read the Cloud Storage bucket the patch references.
 */
export const GCP_SITE_HEADERS_PERMISSIONS = {
  /** Through the project custom role {@link urlMapRedirectsRoleId}. */
  project: [
    "compute.urlMaps.list",
    "compute.backendBuckets.get",
    "compute.backendBuckets.update",
    "compute.globalOperations.get",
  ],
  /** Through {@link STATIC_BUCKET_METADATA_ROLE} on the static bucket. */
  staticBucket: ["storage.buckets.get"],
} as const;
