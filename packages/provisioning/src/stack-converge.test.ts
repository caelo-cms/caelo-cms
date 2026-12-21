// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import type { GcloudResult } from "./gcloud.js";
import {
  ABSENT_DEFAULT_FIREWALL_RULES,
  GATEWAY_CDN_POLICY,
  STATIC_CDN_POLICY,
  stackIamInvariants,
} from "./stack-contract.js";
import {
  ensureStackInvariants,
  type InstallTarget,
  type LiveEnvValue,
  liveContainerEnv,
  liveDatabaseHost,
  liveDirectVpc,
  liveLabels,
  liveMaxInstances,
  liveMinInstances,
  liveServiceAccount,
  planContractEnv,
  planEnvUpdate,
  planLabels,
  planMaxInstances,
  planNoVpc,
  policyGrants,
  removeRetiredIamBindings,
  rollService,
  serviceRollArgs,
} from "./stack-converge.js";
import { GCP_STATIC_RESPONSE_HEADERS } from "./static-security-headers.js";

const ok = (stdout = ""): GcloudResult => ({ ok: true, stdout, stderr: "", exitCode: 0 });
const fail = (stderr: string): GcloudResult => ({ ok: false, stdout: "", stderr, exitCode: 1 });

/**
 * Fake gcloud: answers by the longest matching command prefix (queue per
 * prefix, then the prefix's last answer repeats); records every call.
 */
function fakeGcloud(answers: Record<string, GcloudResult[]>, fallback: GcloudResult = ok("{}")) {
  const calls: string[] = [];
  const run = async (args: string[]) => {
    const line = args.join(" ");
    calls.push(line);
    const key = Object.keys(answers)
      .filter((k) => line.startsWith(k))
      .sort((a, b) => b.length - a.length)[0];
    const queue = key ? answers[key] : undefined;
    if (!queue || queue.length === 0) return fallback;
    return queue.length > 1 ? (queue.shift() as GcloudResult) : (queue[0] as GcloudResult);
  };
  return { run, calls };
}

/** A static backend bucket already at the stack's CDN policy + headers. */
const IN_SHAPE_BACKEND = {
  cdnPolicy: STATIC_CDN_POLICY,
  customResponseHeaders: GCP_STATIC_RESPONSE_HEADERS,
};

/** Epic #1644 — the gcp live gateway's backend already at {@link GATEWAY_CDN_POLICY}. */
const IN_SHAPE_GATEWAY_BACKEND = { enableCDN: true, cdnPolicy: GATEWAY_CDN_POLICY };

const policy = (bindings: { role: string; members: string[]; condition?: unknown }[]) =>
  ok(JSON.stringify({ bindings }));

const RUN_SA = "serviceAccount:caelo-production-run-sa@acme.iam.gserviceaccount.com";
const GW_SA = "serviceAccount:caelo-production-gateway-sa@acme.iam.gserviceaccount.com";
const PROXY_SA = "serviceAccount:caelo-production-mcp-proxy-sa@acme.iam.gserviceaccount.com";
/** #1330 — the staging gateway's run SA. */
const STG_SA = "serviceAccount:caelo-production-stg-gw-sa@acme.iam.gserviceaccount.com";
const GW_TELEMETRY = [
  { role: "roles/logging.logWriter", members: [GW_SA, STG_SA] },
  { role: "roles/monitoring.metricWriter", members: [GW_SA, STG_SA] },
];
const IAP_AGENT = "serviceAccount:service-42@gcp-sa-iap.iam.gserviceaccount.com";
/** #1764 — the admin reads the project's Cloud Run CPU quota. */
const RUN_QUOTA = { role: "roles/serviceusage.serviceUsageViewer", members: [RUN_SA] };

const firebase: InstallTarget = {
  provider: "gcp-firebase",
  projectId: "acme",
  region: "europe-west1",
  env: "production",
  services: {
    admin: "caelo-production-admin-aaa",
    gateway: "caelo-production-data-gateway",
    "staging-gateway": "caelo-production-staging-gateway",
    "mcp-auth-proxy": "caelo-production-gateway-bbb",
  },
};
const gcp: InstallTarget = { ...firebase, provider: "gcp" };

const ingressJson = (ingress: string) =>
  JSON.stringify({ metadata: { annotations: { "run.googleapis.com/ingress": ingress } } });

const serviceJson = (env: unknown[]) =>
  JSON.stringify({ spec: { template: { spec: { containers: [{ env }] } } } });

describe("liveContainerEnv", () => {
  it("reads plain values and secret references from a Knative service", () => {
    const env = liveContainerEnv(
      serviceJson([
        { name: "CAELO_ENV", value: "production" },
        {
          name: "CAELO_SECRET_KEK",
          valueFrom: { secretKeyRef: { name: "caelo-production-secret-kek", key: "latest" } },
        },
      ]),
    );
    expect(env.get("CAELO_ENV")).toEqual({ kind: "value", value: "production" });
    expect(env.get("CAELO_SECRET_KEK")).toEqual({
      kind: "secret",
      secret: "caelo-production-secret-kek",
      version: "latest",
    });
  });
});

describe("liveContainerEnv / liveServiceAccount / liveDatabaseHost", () => {
  it("normalises a fully qualified secret name to its id", () => {
    const env = liveContainerEnv(
      serviceJson([
        {
          name: "X",
          valueFrom: {
            secretKeyRef: { name: "projects/123/secrets/caelo-production-x", key: "latest" },
          },
        },
      ]),
    );
    expect(env.get("X")).toEqual({
      kind: "secret",
      secret: "caelo-production-x",
      version: "latest",
    });
  });

  it("reads the revision service account", () => {
    const json = JSON.stringify({
      spec: { template: { spec: { serviceAccountName: "a@p.iam.gserviceaccount.com" } } },
    });
    expect(liveServiceAccount(json)).toBe("a@p.iam.gserviceaccount.com");
    expect(liveServiceAccount("{}")).toBeUndefined();
  });

  it("finds the Cloud SQL host in ADMIN_DATABASE_URL with or without an inline password", () => {
    for (const url of [
      "postgresql://admin_role:pw@db1.p-label.europe-west1.sql-psa.goog:5432/cms_admin?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
      "postgresql://admin_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_admin?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
    ]) {
      const host = liveDatabaseHost(
        new Map([["ADMIN_DATABASE_URL", { kind: "value", value: url }]]),
      );
      expect(host).toEqual({ ok: true, host: "db1.p-label.europe-west1.sql-psa.goog" });
    }
    expect(liveDatabaseHost(new Map()).ok).toBe(false);
  });
});

describe("planEnvUpdate", () => {
  const live = new Map<string, LiveEnvValue>([
    ["CAELO_ENV", { kind: "value", value: "production" }],
    ["CAELO_SECRET_KEK", { kind: "secret", secret: "kek", version: "latest" }],
  ]);

  it("touches only vars that differ", () => {
    const plan = planEnvUpdate(live, [
      { name: "CAELO_ENV", value: "production" },
      { name: "CAELO_SITE_URL", value: "https://acme.com" },
    ]);
    expect(plan).toEqual({
      ok: true,
      changes: [{ name: "CAELO_SITE_URL", from: undefined, to: "https://acme.com" }],
      flags: ["--update-env-vars=CAELO_SITE_URL=https://acme.com"],
    });
  });

  it("is empty when the service already matches", () => {
    expect(planEnvUpdate(live, [{ name: "CAELO_ENV", value: "production" }])).toEqual({
      ok: true,
      changes: [],
      flags: [],
    });
  });

  it("renders Secret Manager references as --update-secrets", () => {
    const plan = planEnvUpdate(live, [
      {
        name: "CAELO_SECRET_KEK",
        valueSource: { secretKeyRef: { secret: "kek", version: "latest" } },
      },
      { name: "CSRF", valueSource: { secretKeyRef: { secret: "csrf", version: "3" } } },
    ]);
    expect(plan.ok && plan.flags).toEqual(["--update-secrets=CSRF=csrf:3"]);
  });

  it("moves a plain var to a secret reference inside the same update, never printing the old value", () => {
    const withPlainSecret = new Map<string, LiveEnvValue>([
      ["CAELO_INTERNAL_SECRET", { kind: "value", value: "hand-set-plaintext" }],
    ]);
    const plan = planEnvUpdate(withPlainSecret, [
      {
        name: "CAELO_INTERNAL_SECRET",
        valueSource: { secretKeyRef: { secret: "internal", version: "latest" } },
      },
    ]);
    expect(plan).toEqual({
      ok: true,
      changes: [
        { name: "CAELO_INTERNAL_SECRET", from: "(plain value)", to: "secret:internal:latest" },
      ],
      flags: [
        "--remove-env-vars=CAELO_INTERNAL_SECRET",
        "--update-secrets=CAELO_INTERNAL_SECRET=internal:latest",
      ],
    });
    expect(JSON.stringify(plan)).not.toContain("hand-set-plaintext");
  });

  it("refuses to flip a secret reference to a plain value (gcloud can't do it in one revision)", () => {
    const toPlain = planEnvUpdate(live, [{ name: "CAELO_SECRET_KEK", value: "raw" }]);
    expect(toPlain.ok).toBe(false);
  });

  it("never prints a retired literal (a plain KEK)", () => {
    const plan = planEnvUpdate(
      new Map<string, LiveEnvValue>([
        ["CAELO_SECRET_KEK", { kind: "value", value: "kek-literal" }],
      ]),
      [],
      ["CAELO_SECRET_KEK"],
    );
    expect(JSON.stringify(plan)).not.toContain("kek-literal");
  });

  it("removes retired vars of either kind", () => {
    const plan = planEnvUpdate(
      new Map<string, LiveEnvValue>([
        ["OLD_PLAIN", { kind: "value", value: "x" }],
        ["CAELO_SECRET_KEK", { kind: "secret", secret: "kek", version: "latest" }],
      ]),
      [],
      ["OLD_PLAIN", "CAELO_SECRET_KEK", "NEVER_SET"],
    );
    expect(plan).toEqual({
      ok: true,
      changes: [
        { name: "OLD_PLAIN", from: "(plain value)", to: undefined },
        { name: "CAELO_SECRET_KEK", from: "secret:kek:latest", to: undefined },
      ],
      flags: ["--remove-env-vars=OLD_PLAIN", "--remove-secrets=CAELO_SECRET_KEK"],
    });
  });

  it("masks a password in a URL it reports as the old value", () => {
    const plan = planEnvUpdate(
      new Map<string, LiveEnvValue>([
        ["ADMIN_DATABASE_URL", { kind: "value", value: "postgres://admin_role:hunter2@h:5432/db" }],
      ]),
      [{ name: "ADMIN_DATABASE_URL", value: "postgresql://admin_role@h:5432/db" }],
    );
    expect(plan.ok && plan.changes[0]?.from).toBe("postgres://admin_role:***@h:5432/db");
    expect(JSON.stringify(plan)).not.toContain("hunter2");
  });

  it("escapes values containing commas", () => {
    const plan = planEnvUpdate(new Map(), [
      { name: "A", value: "x,y" },
      { name: "B", value: "z" },
    ]);
    expect(plan.ok && plan.flags).toEqual(["--update-env-vars=^@^A=x,y@B=z"]);
  });
});

/** The env a service carries once this contract applied (database + secrets). */
const secretRef = (name: string, secret: string) => ({
  name,
  valueFrom: { secretKeyRef: { name: `caelo-production-${secret}`, key: "latest" } },
});
const CONVERGED_ADMIN_DB = [
  {
    name: "ADMIN_DATABASE_URL",
    value:
      "postgresql://admin_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_admin?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
  },
  {
    name: "PUBLIC_ADMIN_DATABASE_URL",
    value:
      "postgresql://admin_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_public?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
  },
  secretRef("ADMIN_DATABASE_PASSWORD", "postgres-password"),
  secretRef("PUBLIC_ADMIN_DATABASE_PASSWORD", "postgres-password"),
  secretRef("CAELO_SECRET_KEK", "secret-kek"),
  secretRef("CAELO_INTERNAL_SECRET", "internal-secret"),
  secretRef("CAELO_TOOL_APPROVAL_SECRET", "tool-approval-secret"),
];
const CONVERGED_GATEWAY_DB = [
  {
    name: "PUBLIC_DATABASE_URL",
    value:
      "postgresql://public_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_public?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
  },
  secretRef("PUBLIC_DATABASE_PASSWORD", "public-role-password"),
];

describe("planContractEnv", () => {
  it("regression A1: an install without CAELO_SITE_URL gets it on the admin roll", () => {
    // What a pre-#551 gcp-firebase admin runs with.
    const adminLive = liveContainerEnv(
      serviceJson([
        { name: "CAELO_PROVIDER", value: "gcp-firebase" },
        { name: "CAELO_ENV", value: "production" },
        { name: "MEDIA_STORAGE_URL", value: "gs://acme-caelo-production-media" },
        { name: "CAELO_FIREBASE_SITE", value: "caelo-production-site-abc123" },
        { name: "CAELO_GENERATOR_CLI", value: "/app/apps/static-generator/src/cli.ts" },
        { name: "CAELO_GATEWAY_SERVICE", value: "caelo-production-gateway-bbb" },
        { name: "CAELO_GATEWAY_REGION", value: "europe-west1" },
        ...CONVERGED_ADMIN_DB,
      ]),
    );
    const gatewayLive = liveContainerEnv(
      serviceJson([
        { name: "CAELO_PROVIDER", value: "gcp-firebase" },
        { name: "CAELO_ENV", value: "production" },
        { name: "MEDIA_STORAGE_URL", value: "gs://acme-caelo-production-media" },
        ...CONVERGED_GATEWAY_DB,
      ]),
    );
    const plan = planContractEnv(
      {
        provider: "gcp-firebase",
        projectId: "acme",
        env: "production",
        domain: "acme.com",
        stagingHost: "staging.acme.com",
        region: "europe-west1",
      },
      {
        admin: { serviceName: "caelo-production-admin-aaa", liveEnv: adminLive },
        // #1328 — the data gateway, a copy of the old gateway service.
        gateway: { serviceName: "caelo-production-data-gateway", liveEnv: gatewayLive },
        // The old gateway service, which becomes the MCP-Auth-Proxy (E13 a).
        "staging-gateway": { serviceName: "caelo-production-staging-gateway", liveEnv: new Map() },
        "mcp-auth-proxy": { serviceName: "caelo-production-gateway-bbb", liveEnv: gatewayLive },
      },
    );
    if (!plan.ok) throw new Error(plan.error);
    // #650 — the same roll converges the protected staging domain's host
    // and gate key onto an install that predates it.
    expect(plan.services.admin.flags).toEqual([
      // #1329 — and the staging database's pool onto one that predates it.
      "--update-env-vars=PUBLIC_STAGING_ADMIN_DATABASE_URL=postgresql://admin_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_public_staging?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem,CAELO_SITE_URL=https://acme.com,MEDIA_ROOT_DIR=/app/apps/admin/data/media,CAELO_MCP_IAP_SERVICE_ACCOUNT=caelo-mcp@acme.iam.gserviceaccount.com,CAELO_OPERATOR_ACCESS_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-operator-access-sync,CAELO_UPGRADER_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-upgrader,CAELO_CONVERGE_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-converge,CAELO_AUDIT_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-audit,CAELO_AUDIT_RESULTS_BUCKET=acme-caelo-production-audit-results,CAELO_CAPTURE_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-capture,CAELO_CAPTURE_BUCKET=acme-caelo-production-capture,CAELO_MEDIA_BUCKET=acme-caelo-production-media,CAELO_RENDER_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-render,CAELO_PIPELINE_BUCKET=acme-caelo-production-pipeline,CAELO_AUDIT_RUNNER_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-audit-run,CAELO_AUDIT_RUNNER_SERVICE_ACCOUNT=caelo-production-audit-run@acme.iam.gserviceaccount.com,CAELO_IMPORT_CRAWL_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-import,CAELO_IMPORT_CRAWL_SERVICE_ACCOUNT=caelo-production-import@acme.iam.gserviceaccount.com,CAELO_BUILD_CARRIER_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-build,CAELO_BUILD_CARRIER_SERVICE_ACCOUNT=caelo-production-build@acme.iam.gserviceaccount.com,CAELO_COLLECTION_INDEX_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-index,CAELO_COLLECTION_INDEX_SERVICE_ACCOUNT=caelo-production-index@acme.iam.gserviceaccount.com,CAELO_PLUGIN_BATCH_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-plugin-batch,CAELO_PLUGIN_BATCH_JOB_M=projects/acme/locations/europe-west1/jobs/caelo-production-plugin-batch-m,CAELO_PLUGIN_BATCH_JOB_L=projects/acme/locations/europe-west1/jobs/caelo-production-plugin-batch-l,CAELO_PLUGIN_BATCH_SERVICE_ACCOUNT=caelo-production-plugin-batch@acme.iam.gserviceaccount.com,CAELO_COLLECTIONS_STAGING_STORE=gs://acme-caelo-production-coll-staging,CAELO_COLLECTIONS_LIVE_STORE=gs://acme-caelo-production-coll-live,CAELO_SCHEDULER_SERVICE_ACCOUNT=caelo-production-scheduler@acme.iam.gserviceaccount.com,CAELO_OPERATOR_OAUTH_CLIENT_STORE=projects/acme/secrets/caelo-production-operator-oauth-client,CAELO_VISITOR_AI_KEY_STORE=projects/acme/secrets/caelo-production-visitor-ai-key,CAELO_VISITOR_AI_STAGING_KEY_STORE=projects/acme/secrets/caelo-production-visitor-ai-staging-key,CAELO_GATEWAY_MAIL_KEY_STORE=projects/acme/secrets/caelo-production-gateway-mail-key,CAELO_GATEWAY_MAIL_STAGING_KEY_STORE=projects/acme/secrets/caelo-production-gateway-mail-staging-key,CAELO_STAGING_BUCKET=acme-caelo-production-staging,CAELO_FIREBASE_STAGING_SITE=caelo-production-stg-6eace1,CAELO_GATEWAY_SERVICE=caelo-production-data-gateway,CAELO_STAGING_HOST=staging.acme.com",
      "--update-secrets=PUBLIC_STAGING_ADMIN_DATABASE_PASSWORD=caelo-production-postgres-password:latest,CAELO_STAGING_GATE_SECRET=caelo-production-staging-gate-secret:latest",
    ]);
    // #1328 — the Firebase rewrite follows the data gateway (above), which
    // gets no remote-MCP env.
    expect(plan.services.gateway.flags).toEqual([
      // The gateway learns which forwarded address is the visitor (#845),
      // (#1329) that it is the live site's, and whose refresh pings it takes.
      "--update-env-vars=CAELO_GATEWAY_ENVIRONMENT=live,CAELO_TRUSTED_PROXY_HOPS=1,CAELO_COLLECTIONS_LIVE_STORE=gs://acme-caelo-production-coll-live,CAELO_GATEWAY_REFRESH_ACCOUNT=caelo-production-run-sa@acme.iam.gserviceaccount.com,CAELO_VISITOR_AI_KEY_FILE=/secrets/visitor-ai/key.json,CAELO_GATEWAY_MAIL_KEY_FILE=/secrets/gateway-mail/key.json",
    ]);
    // The old gateway service becomes the proxy in one revision: every
    // database and site var goes, its own contract arrives.
    expect(plan.services["mcp-auth-proxy"].flags).toEqual([
      "--remove-env-vars=PUBLIC_DATABASE_URL,CAELO_ENV,MEDIA_STORAGE_URL",
      "--update-env-vars=CAELO_REMOTE_MCP=available,CAELO_TRUSTED_PROXY_HOPS=1,CAELO_OPERATOR_OAUTH_CLIENT_FILE=/secrets/operator-oauth-client/client.json",
      "--remove-secrets=PUBLIC_DATABASE_PASSWORD",
      "--update-secrets=CAELO_MCP_OAUTH_SEAL_KEY=caelo-production-mcp-oauth-seal-key:latest",
    ]);
  });

  it("leaves the MCP service account untouched when upgrade couldn't set it up", () => {
    const live = liveContainerEnv(
      serviceJson([
        { name: "CAELO_FIREBASE_SITE", value: "caelo-production-site-abc123" },
        ...CONVERGED_ADMIN_DB,
      ]),
    );
    const plan = planContractEnv(
      {
        provider: "gcp-firebase",
        projectId: "acme",
        env: "production",
        domain: "acme.com",
        stagingHost: "staging.acme.com",
        region: "europe-west1",
      },
      {
        admin: { serviceName: "caelo-production-admin-aaa", liveEnv: live },
        gateway: {
          serviceName: "caelo-production-data-gateway",
          liveEnv: liveContainerEnv(serviceJson(CONVERGED_GATEWAY_DB)),
        },
        "staging-gateway": { serviceName: "caelo-production-staging-gateway", liveEnv: new Map() },
        "mcp-auth-proxy": { serviceName: "caelo-production-gateway-bbb", liveEnv: new Map() },
      },
      { leaveUntouched: ["CAELO_MCP_IAP_SERVICE_ACCOUNT", "CAELO_OPERATOR_ACCESS_JOB"] },
    );
    if (!plan.ok) throw new Error(plan.error);
    expect(plan.services.admin.changes.map((c) => c.name)).not.toContain(
      "CAELO_MCP_IAP_SERVICE_ACCOUNT",
    );
    // Nor the sync job's name when upgrade couldn't set the job up.
    expect(plan.services.admin.changes.map((c) => c.name)).not.toContain(
      "CAELO_OPERATOR_ACCESS_JOB",
    );
    expect(plan.services.admin.changes.map((c) => c.name)).toContain("CAELO_SITE_URL");
  });

  it("fails loudly when the Firebase site id can't be discovered", () => {
    const plan = planContractEnv(
      { provider: "gcp-firebase", projectId: "a", env: "production", domain: "a.com", region: "r" },
      {
        admin: { serviceName: "adm", liveEnv: liveContainerEnv(serviceJson(CONVERGED_ADMIN_DB)) },
        gateway: { serviceName: "gw", liveEnv: new Map() },
        "staging-gateway": { serviceName: "caelo-production-staging-gateway", liveEnv: new Map() },
        "mcp-auth-proxy": { serviceName: "px", liveEnv: new Map() },
      },
    );
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.error).toContain("CAELO_FIREBASE_SITE");
  });

  it("#1338: an install on the instance's IP plans its database URLs only with the converge's host", () => {
    const onIp = (db: { name: string; value?: string }[]) =>
      db.map((e) =>
        e.value
          ? {
              ...e,
              value: e.value
                .replace("db1.p-label.europe-west1.sql-psa.goog", "10.20.0.3")
                .replace(/\?.*$/, "?sslmode=require"),
            }
          : e,
      );
    const services = {
      admin: {
        serviceName: "adm",
        liveEnv: liveContainerEnv(serviceJson(onIp(CONVERGED_ADMIN_DB) as never)),
      },
      gateway: {
        serviceName: "gw",
        liveEnv: liveContainerEnv(serviceJson(onIp(CONVERGED_GATEWAY_DB) as never)),
      },
      // #1328 — no database URL, so the TLS step has nothing to move on it.
      "staging-gateway": { serviceName: "caelo-production-staging-gateway", liveEnv: new Map() },
      "mcp-auth-proxy": { serviceName: "px", liveEnv: new Map() },
    };
    const install = {
      provider: "gcp" as const,
      projectId: "a",
      env: "production",
      domain: "a.com",
      stagingHost: "staging.a.com",
      region: "r",
    };
    // Read-only plan: the URLs stay as they are and the plan says why.
    const pending = planContractEnv(install, services);
    if (!pending.ok) throw new Error(pending.error);
    expect(pending.databaseHostPending).toBe(true);
    for (const s of ["admin", "gateway"] as const) {
      expect(pending.services[s].changes.map((c) => c.name)).not.toContainEqual(
        expect.stringMatching(/DATABASE_URL$/),
      );
    }
    // After the converge's TLS step: verify-full URLs on the DNS name.
    const host = "db1.p-label.europe-west1.sql-psa.goog";
    const moved = planContractEnv(install, services, { databaseHost: host });
    if (!moved.ok) throw new Error(moved.error);
    expect(moved.databaseHostPending).toBe(false);
    const url = moved.services.gateway.changes.find((c) => c.name === "PUBLIC_DATABASE_URL");
    expect(url?.to).toBe(
      `postgresql://public_role@${host}:5432/cms_public?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem`,
    );
  });

  it("fails loudly when the Cloud SQL host can't be discovered", () => {
    const plan = planContractEnv(
      { provider: "gcp", projectId: "a", env: "production", domain: "a.com", region: "r" },
      {
        admin: { serviceName: "adm", liveEnv: new Map() },
        gateway: { serviceName: "gw", liveEnv: new Map() },
        "staging-gateway": { serviceName: "caelo-production-staging-gateway", liveEnv: new Map() },
        "mcp-auth-proxy": { serviceName: "px", liveEnv: new Map() },
      },
    );
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.error).toContain("ADMIN_DATABASE_URL");
  });
});

describe("serviceRollArgs", () => {
  it("rolls the image and applies env changes in one services update (one revision)", () => {
    expect(
      serviceRollArgs({
        serviceName: "caelo-production-admin-aaa",
        region: "europe-west1",
        projectId: "acme",
        imageRef: "img@sha256:1",
        serviceAccount: "caelo-production-run-sa@acme.iam.gserviceaccount.com",
        envFlags: ["--update-env-vars=CAELO_SITE_URL=https://acme.com"],
      }),
    ).toEqual([
      "run",
      "services",
      "update",
      "caelo-production-admin-aaa",
      "--region",
      "europe-west1",
      "--project",
      "acme",
      "--image",
      "img@sha256:1",
      "--service-account=caelo-production-run-sa@acme.iam.gserviceaccount.com",
      "--update-env-vars=CAELO_SITE_URL=https://acme.com",
      "--quiet",
    ]);
  });
});

describe("rollService", () => {
  it("retries while a fresh secret binding has not propagated, then succeeds", async () => {
    const { run, calls } = fakeGcloud({
      "run services update": [
        fail(
          "ERROR: (gcloud.run.services.update) spec.template.spec.containers[0].env[3].value_from.secret_key_ref.name: Permission denied on secret: projects/1/secrets/caelo-production-postgres-password/versions/latest for Revision service account caelo-production-gateway-sa@acme.iam.gserviceaccount.com.",
        ),
        ok(),
      ],
    });
    const slept: number[] = [];
    const r = await rollService(["run", "services", "update", "gw"], {
      run,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([10_000]);
  });

  it("returns any other failure at once", async () => {
    const { run, calls } = fakeGcloud({
      "run services update": [fail("ERROR: revision failed readiness check")],
    });
    const r = await rollService(["run", "services", "update", "gw"], {
      run,
      sleep: async () => {},
    });
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("policyGrants", () => {
  it("matches unconditional bindings only", () => {
    const json = JSON.stringify({
      bindings: [
        { role: "roles/a", members: ["user:x"] },
        { role: "roles/b", members: ["user:x"], condition: { title: "t" } },
      ],
    });
    expect(policyGrants(json, "roles/a", "user:x")).toBe(true);
    expect(policyGrants(json, "roles/b", "user:x")).toBe(false);
    expect(policyGrants("{}", "roles/a", "user:x")).toBe(false);
  });
});

describe("ensureStackInvariants", () => {
  /** Policies that already hold every gcp-firebase invariant. */
  const fullFirebase = () => ({
    "projects describe": [ok("42\n")],
    "projects get-iam-policy": [
      policy([
        { role: "roles/firebasehosting.admin", members: [RUN_SA] },
        { role: "roles/logging.logWriter", members: [RUN_SA] },
        { role: "roles/monitoring.metricWriter", members: [RUN_SA] },
        RUN_QUOTA,
        ...GW_TELEMETRY,
      ]),
    ],
    "secrets get-iam-policy": [
      policy([
        { role: "roles/secretmanager.secretAccessor", members: [RUN_SA, GW_SA, STG_SA, PROXY_SA] },
        // #806 — the admin adds remote-MCP OAuth client versions.
        { role: "roles/secretmanager.secretVersionAdder", members: [RUN_SA] },
      ]),
    ],
    "storage buckets get-iam-policy": [
      policy([{ role: "roles/storage.objectAdmin", members: [RUN_SA] }]),
    ],
    // #1328 — the data gateway: the Firebase rewrite target.
    "run services get-iam-policy caelo-production-data-gateway": [
      policy([
        { role: "roles/run.invoker", members: ["allUsers"] },
        { role: "roles/run.viewer", members: [RUN_SA] },
      ]),
    ],
    // The MCP-Auth-Proxy: public for MCP clients.
    "run services get-iam-policy caelo-production-gateway-bbb": [
      policy([{ role: "roles/run.invoker", members: ["allUsers"] }]),
    ],
    "run services get-iam-policy caelo-production-admin-aaa": [
      policy([{ role: "roles/run.invoker", members: [IAP_AGENT] }]),
    ],
    "compute firewall-rules list": [ok("[]")],
    "run services describe caelo-production-gateway-bbb": [ok(ingressJson("all"))],
    "run services describe caelo-production-data-gateway": [ok(ingressJson("all"))],
  });

  it("is a read-only no-op on an install that is already in shape", async () => {
    const { run, calls } = fakeGcloud(fullFirebase());
    const report = await ensureStackInvariants(firebase, { run, sleep: async () => {} });
    expect(report.mustAbort).toBe(false);
    expect(report.outcomes.every((o) => o.status === "present")).toBe(true);
    expect(report.outcomes).toHaveLength(
      // The two public services' ingress (#732, #1328).
      stackIamInvariants("gcp-firebase").length + ABSENT_DEFAULT_FIREWALL_RULES.length + 2,
    );
    expect(calls.some((c) => c.startsWith("compute firewall-rules delete"))).toBe(false);
    expect(calls.some((c) => c.includes("add-iam-policy-binding"))).toBe(false);
    expect(calls.some((c) => c.startsWith("run services update"))).toBe(false);
  });

  describe("gcp-firebase gateway ingress (#732)", () => {
    it("opens a load-balancer-only gateway to all traffic, and a re-run is a no-op", async () => {
      const answers = fullFirebase();
      answers["run services describe caelo-production-gateway-bbb"] = [
        ok(ingressJson("internal-and-cloud-load-balancing")),
      ];
      const { run, calls } = fakeGcloud(answers);
      const report = await ensureStackInvariants(firebase, { run, sleep: async () => {} });
      expect(report.mustAbort).toBe(false);
      expect(calls).toContain(
        "run services update caelo-production-gateway-bbb --region=europe-west1 --project=acme --ingress=all --quiet",
      );
      expect(report.outcomes.filter((o) => o.status === "applied").map((o) => o.id)).toEqual([
        "ingress internal-and-cloud-load-balancing → all on caelo-production-gateway-bbb",
      ]);

      const again = fakeGcloud(fullFirebase());
      const rerun = await ensureStackInvariants(firebase, {
        run: again.run,
        sleep: async () => {},
      });
      expect(rerun.outcomes.every((o) => o.status === "present")).toBe(true);
      expect(again.calls.some((c) => c.includes("--ingress"))).toBe(false);
    });

    it("aborts the upgrade when the ingress can't be changed", async () => {
      const { run } = fakeGcloud({
        ...fullFirebase(),
        "run services describe caelo-production-gateway-bbb": [
          ok(ingressJson("internal-and-cloud-load-balancing")),
        ],
        "run services update": [fail("PERMISSION_DENIED: run.services.update")],
      });
      const report = await ensureStackInvariants(firebase, { run, sleep: async () => {} });
      expect(report.mustAbort).toBe(true);
      expect(report.outcomes.find((o) => o.status === "failed")?.error).toBe(
        "PERMISSION_DENIED: run.services.update",
      );
    });

    it("never reads or changes the gcp gateway's ingress (its stack declares load-balancer-only)", async () => {
      const { run, calls } = fakeGcloud({ "projects describe": [ok("42")] });
      await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      expect(calls.some((c) => c.startsWith("run services describe"))).toBe(false);
      expect(calls.some((c) => c.includes("--ingress"))).toBe(false);
    });
  });

  it("upgrade deletes GCP's pre-populated default-network firewall rules without aborting", async () => {
    const stock = (
      name: string,
      allowed: { IPProtocol: string; ports?: string[] }[],
      sourceRanges = ["0.0.0.0/0"],
    ) => ({
      name,
      network: "https://www.googleapis.com/compute/v1/projects/acme/global/networks/default",
      direction: "INGRESS",
      priority: 65534,
      sourceRanges,
      allowed,
    });
    const answers = {
      ...fullFirebase(),
      "compute firewall-rules list": [
        ok(
          JSON.stringify([
            stock("default-allow-ssh", [{ IPProtocol: "tcp", ports: ["22"] }]),
            stock("default-allow-rdp", [{ IPProtocol: "tcp", ports: ["3389"] }]),
            stock("default-allow-icmp", [{ IPProtocol: "icmp" }]),
            stock(
              "default-allow-internal",
              [
                { IPProtocol: "tcp", ports: ["0-65535"] },
                { IPProtocol: "udp", ports: ["0-65535"] },
                { IPProtocol: "icmp" },
              ],
              ["10.128.0.0/9"],
            ),
          ]),
        ),
      ],
      "compute instances list": [ok("[]")],
      "compute project-info describe": [ok("UNSPECIFIED_XPN_PROJECT_STATUS")],
    };
    const { run, calls } = fakeGcloud(answers);
    const report = await ensureStackInvariants(firebase, { run, sleep: async () => {} });
    expect(report.mustAbort).toBe(false);
    for (const name of [
      "default-allow-ssh",
      "default-allow-rdp",
      "default-allow-icmp",
      "default-allow-internal",
    ]) {
      expect(calls).toContain(`compute firewall-rules delete ${name} --project=acme --quiet`);
    }
    expect(report.outcomes.filter((o) => o.status === "applied").map((o) => o.id)).toEqual([
      "firewall rule default-allow-ssh (tcp:22 from 0.0.0.0/0)",
      "firewall rule default-allow-rdp (tcp:3389 from 0.0.0.0/0)",
      "firewall rule default-allow-icmp (icmp from 0.0.0.0/0)",
      "firewall rule default-allow-internal (tcp:0-65535 udp:0-65535 icmp from 10.128.0.0/9)",
    ]);
  });

  it("regression A5: adds the gateway run.viewer + telemetry roles an older install lacks", async () => {
    const answers = fullFirebase();
    answers["projects get-iam-policy"] = [
      policy([
        { role: "roles/firebasehosting.admin", members: [RUN_SA] },
        RUN_QUOTA,
        ...GW_TELEMETRY,
      ]),
    ];
    answers["run services get-iam-policy caelo-production-data-gateway"] = [
      policy([{ role: "roles/run.invoker", members: ["allUsers"] }]),
    ];
    const { run, calls } = fakeGcloud(answers);
    const report = await ensureStackInvariants(firebase, { run, sleep: async () => {} });

    expect(report.mustAbort).toBe(false);
    expect(calls).toContain(
      `run services add-iam-policy-binding caelo-production-data-gateway --region=europe-west1 --project=acme --member=${RUN_SA} --role=roles/run.viewer --quiet --format=none`,
    );
    for (const role of ["roles/logging.logWriter", "roles/monitoring.metricWriter"]) {
      expect(calls).toContain(
        `projects add-iam-policy-binding acme --member=${RUN_SA} --role=${role} --condition=None --quiet --format=none`,
      );
    }
    expect(report.outcomes.filter((o) => o.status === "applied")).toHaveLength(3);
    // One policy read per resource, not per invariant.
    expect(calls.filter((c) => c.startsWith("projects get-iam-policy"))).toHaveLength(1);
  });

  it("aborts when a binding the install needs can't be added", async () => {
    const answers = fullFirebase();
    answers["run services get-iam-policy caelo-production-data-gateway"] = [
      policy([{ role: "roles/run.invoker", members: ["allUsers"] }]),
    ];
    answers["run services add-iam-policy-binding"] = [
      fail("PERMISSION_DENIED: run.services.setIamPolicy"),
    ];
    const { run } = fakeGcloud(answers);
    const report = await ensureStackInvariants(firebase, { run, sleep: async () => {} });
    expect(report.mustAbort).toBe(true);
    const failed = report.outcomes.filter((o) => o.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.id).toContain("roles/run.viewer");
    expect(failed[0]?.error).toContain("PERMISSION_DENIED");
  });

  it("points a binding on a resource the install predates at the installer", async () => {
    const answers = fullFirebase();
    answers["secrets get-iam-policy caelo-production-secret-kek"] = [
      fail("NOT_FOUND: Secret [caelo-production-secret-kek] not found"),
    ];
    answers["secrets add-iam-policy-binding caelo-production-secret-kek"] = [
      fail("NOT_FOUND: Secret [caelo-production-secret-kek] not found"),
    ];
    const { run } = fakeGcloud(answers);
    const report = await ensureStackInvariants(firebase, { run, sleep: async () => {} });
    expect(report.mustAbort).toBe(true);
    const failed = report.outcomes.find((o) => o.status === "failed");
    expect(failed?.error).toContain("Re-run the installer");
  });

  it("#1764 — gives an older install's admin the quota read, and aborts when it cannot", async () => {
    const without = () => {
      const answers = fullFirebase();
      answers["projects get-iam-policy"] = [
        policy([
          { role: "roles/firebasehosting.admin", members: [RUN_SA] },
          { role: "roles/logging.logWriter", members: [RUN_SA] },
          { role: "roles/monitoring.metricWriter", members: [RUN_SA] },
          ...GW_TELEMETRY,
        ]),
      ];
      return answers;
    };
    const added = fakeGcloud(without());
    const report = await ensureStackInvariants(firebase, { run: added.run, sleep: async () => {} });
    expect(report.mustAbort).toBe(false);
    expect(added.calls).toContain(
      `projects add-iam-policy-binding acme --member=${RUN_SA} --role=roles/serviceusage.serviceUsageViewer --condition=None --quiet --format=none`,
    );

    const refused = without();
    refused["projects add-iam-policy-binding"] = [fail("PERMISSION_DENIED: setIamPolicy")];
    const r = fakeGcloud(refused);
    const aborted = await ensureStackInvariants(firebase, { run: r.run, sleep: async () => {} });
    // Without it every Stage audit and large index build fails to start.
    expect(aborted.mustAbort).toBe(true);
  });

  it("only warns when a telemetry role can't be added", async () => {
    const answers = fullFirebase();
    answers["projects get-iam-policy"] = [
      policy([
        { role: "roles/firebasehosting.admin", members: [RUN_SA] },
        RUN_QUOTA,
        ...GW_TELEMETRY,
      ]),
    ];
    answers["projects add-iam-policy-binding"] = [fail("PERMISSION_DENIED: setIamPolicy")];
    const { run } = fakeGcloud(answers);
    const report = await ensureStackInvariants(firebase, { run, sleep: async () => {} });
    expect(report.mustAbort).toBe(false);
    expect(report.outcomes.filter((o) => o.status === "failed")).toHaveLength(2);
  });

  it("retries a binding that loses a concurrent policy write", async () => {
    const answers = fullFirebase();
    answers["projects get-iam-policy"] = [
      policy([
        { role: "roles/firebasehosting.admin", members: [RUN_SA] },
        { role: "roles/monitoring.metricWriter", members: [RUN_SA] },
        RUN_QUOTA,
        ...GW_TELEMETRY,
      ]),
    ];
    answers["projects add-iam-policy-binding"] = [
      fail("ERROR: (gcloud.projects.add-iam-policy-binding) ABORTED: concurrent policy changes"),
      ok(),
    ];
    const { run, calls } = fakeGcloud(answers);
    const slept: number[] = [];
    const report = await ensureStackInvariants(firebase, {
      run,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(report.mustAbort).toBe(false);
    expect(calls.filter((c) => c.startsWith("projects add-iam-policy-binding"))).toHaveLength(2);
    expect(slept).toEqual([2_000]);
  });

  it("fails the IAP-agent invariants (abort) when the project number is unreadable", async () => {
    const answers = fullFirebase();
    answers["projects describe"] = [fail("PERMISSION_DENIED")];
    const { run } = fakeGcloud(answers);
    const report = await ensureStackInvariants(firebase, { run, sleep: async () => {} });
    expect(report.mustAbort).toBe(true);
    expect(report.outcomes.filter((o) => o.status === "failed")).toHaveLength(1);
  });

  describe("gcp CDN policy (regression C3)", () => {
    const fullGcp = () => ({
      "projects describe": [ok("42")],
      "projects get-iam-policy": [
        policy([
          { role: "roles/logging.logWriter", members: [RUN_SA] },
          { role: "roles/monitoring.metricWriter", members: [RUN_SA] },
          RUN_QUOTA,
          ...GW_TELEMETRY,
        ]),
      ],
      "secrets get-iam-policy": [
        policy([
          {
            role: "roles/secretmanager.secretAccessor",
            members: [RUN_SA, GW_SA, STG_SA, PROXY_SA],
          },
          { role: "roles/secretmanager.secretVersionAdder", members: [RUN_SA] },
        ]),
      ],
      "storage buckets get-iam-policy": [
        policy([
          {
            role: "roles/storage.objectAdmin",
            members: [RUN_SA, "serviceAccount:caelo-prod-publisher@acme.iam.gserviceaccount.com"],
          },
          { role: "roles/storage.objectViewer", members: ["allUsers"] },
          // #1454, contract 24 — the static bucket's settings, for the header patch.
          { role: "roles/storage.bucketViewer", members: [RUN_SA] },
        ]),
      ],
      "run services get-iam-policy": [
        policy([{ role: "roles/run.invoker", members: [IAP_AGENT, "allUsers"] }]),
      ],
      "compute backend-buckets list": [ok("caelo-production-static-backend-9f8e7d6\n")],
      // Epic #1644 — the live gateway's backend, already at its CDN policy.
      "compute backend-services list": [ok("caelo-production-gateway-backend-1a2b3c4\n")],
      "compute backend-services describe": [ok(JSON.stringify(IN_SHAPE_GATEWAY_BACKEND))],
      "compute firewall-rules list": [ok("[]")],
      // #891 — every live SVG already served as a download.
      "storage objects list": [
        ok(
          JSON.stringify([
            {
              storage_url: "gs://acme-caelo-production-static/_assets/a.0123456789abcdef.svg",
              content_disposition: "attachment",
            },
          ]),
        ),
      ],
    });

    it("raises the pre-#555 1h/24h TTLs to a year", async () => {
      const answers = {
        ...fullGcp(),
        "compute backend-buckets describe": [
          ok(
            JSON.stringify({
              cdnPolicy: {
                cacheMode: "CACHE_ALL_STATIC",
                defaultTtl: 3600,
                maxTtl: 86400,
                clientTtl: 3600,
              },
            }),
          ),
        ],
      };
      const { run, calls } = fakeGcloud(answers);
      const report = await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      expect(report.mustAbort).toBe(false);
      expect(calls).toContain(
        `compute backend-buckets update caelo-production-static-backend-9f8e7d6 --project=acme --cache-mode=CACHE_ALL_STATIC --default-ttl=3600 --max-ttl=${STATIC_CDN_POLICY.maxTtl} --client-ttl=${STATIC_CDN_POLICY.clientTtl} --custom-response-header=X-Content-Type-Options: nosniff --quiet`,
      );
      expect(report.outcomes.find((o) => o.id.startsWith("Cloud CDN"))?.status).toBe("applied");
      // Every IAM invariant was already present.
      expect(calls.some((c) => c.includes("add-iam-policy-binding"))).toBe(false);
    });

    it("leaves a backend bucket already at the stack's policy alone", async () => {
      const answers = {
        ...fullGcp(),
        "compute backend-buckets describe": [ok(JSON.stringify(IN_SHAPE_BACKEND))],
      };
      const { run, calls } = fakeGcloud(answers);
      const report = await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      expect(calls.some((c) => c.startsWith("compute backend-buckets update"))).toBe(false);
      expect(report.outcomes.every((o) => o.status === "present")).toBe(true);
    });

    // #891 regression: the backend bucket served every file without nosniff.
    it("adds the nosniff response header to a bucket already at the CDN policy", async () => {
      const answers = {
        ...fullGcp(),
        "compute backend-buckets describe": [ok(JSON.stringify({ cdnPolicy: STATIC_CDN_POLICY }))],
      };
      const { run, calls } = fakeGcloud(answers);
      const report = await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      const update = calls.find((c) => c.startsWith("compute backend-buckets update"));
      expect(update).toContain("--custom-response-header=X-Content-Type-Options: nosniff");
      expect(report.outcomes.find((o) => o.id.startsWith("Cloud CDN"))?.status).toBe("applied");
    });

    // Epic #1644 — visitors' repeated searches answered at the edge.
    it("turns Cloud CDN on for the live gateway's backend, caching only what the gateway marks cacheable", async () => {
      const answers = {
        ...fullGcp(),
        "compute backend-buckets describe": [ok(JSON.stringify(IN_SHAPE_BACKEND))],
        "compute backend-services describe": [ok(JSON.stringify({ enableCDN: false }))],
      };
      const { run, calls } = fakeGcloud(answers);
      const report = await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      expect(report.mustAbort).toBe(false);
      expect(calls).toContain(
        "compute backend-services list --project=acme --global --filter=name~^caelo-production-gateway-backend --format=value(name)",
      );
      expect(calls).toContain(
        "compute backend-services update caelo-production-gateway-backend-1a2b3c4 --project=acme --global --enable-cdn --cache-mode=USE_ORIGIN_HEADERS --no-negative-caching --serve-while-stale=0 --cache-key-include-host --cache-key-include-protocol --cache-key-include-query-string --quiet",
      );
      expect(
        report.outcomes.find((o) =>
          o.id.startsWith("Cloud CDN on caelo-production-gateway-backend"),
        )?.status,
      ).toBe("applied");
    });

    it("re-applies the gateway CDN policy when the cache key lost the query string", async () => {
      const drifted = {
        enableCDN: true,
        cdnPolicy: {
          ...GATEWAY_CDN_POLICY,
          cacheKeyPolicy: { includeHost: true, includeProtocol: true },
        },
      };
      const answers = {
        ...fullGcp(),
        "compute backend-buckets describe": [ok(JSON.stringify(IN_SHAPE_BACKEND))],
        "compute backend-services describe": [ok(JSON.stringify(drifted))],
      };
      const { run, calls } = fakeGcloud(answers);
      await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      expect(calls.some((c) => c.startsWith("compute backend-services update"))).toBe(true);
    });

    it("leaves an install without a deployed gateway alone, and refuses to guess between two backends", async () => {
      const none = fakeGcloud({
        ...fullGcp(),
        "compute backend-buckets describe": [ok(JSON.stringify(IN_SHAPE_BACKEND))],
        "compute backend-services list": [ok("")],
      });
      const r1 = await ensureStackInvariants(gcp, { run: none.run, sleep: async () => {} });
      expect(none.calls.some((c) => c.startsWith("compute backend-services update"))).toBe(false);
      expect(r1.outcomes.every((o) => o.status === "present")).toBe(true);
      const two = fakeGcloud({
        ...fullGcp(),
        "compute backend-buckets describe": [ok(JSON.stringify(IN_SHAPE_BACKEND))],
        "compute backend-services list": [
          ok("caelo-production-gateway-backend-a\ncaelo-production-gateway-backend-b\n"),
        ],
      });
      const r2 = await ensureStackInvariants(gcp, { run: two.run, sleep: async () => {} });
      expect(two.calls.some((c) => c.startsWith("compute backend-services update"))).toBe(false);
      const outcome = r2.outcomes.find((o) =>
        o.id.startsWith("Cloud CDN on caelo-production-gateway-backend"),
      );
      expect(outcome?.status).toBe("failed");
      expect(r2.mustAbort).toBe(false);
    });

    it("warns (no abort) when the CDN update fails", async () => {
      const answers = {
        ...fullGcp(),
        "compute backend-buckets describe": [ok(JSON.stringify({ cdnPolicy: {} }))],
        "compute backend-buckets update": [fail("PERMISSION_DENIED")],
      };
      const { run } = fakeGcloud(answers);
      const report = await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      expect(report.mustAbort).toBe(false);
      expect(report.outcomes.find((o) => o.id.startsWith("Cloud CDN"))?.status).toBe("failed");
    });

    // #1454 regression: contract 23 gave the admin the Compute rights for the
    // header patch, but the patch's operation ended in GCS_BUCKET_ACCESS_DENIED
    // because the admin may not read the static bucket it references.
    it("grants a contract-23 install's admin storage.buckets.get on the static bucket only", async () => {
      const contract23Storage = policy([
        {
          role: "roles/storage.objectAdmin",
          members: [RUN_SA, "serviceAccount:caelo-prod-publisher@acme.iam.gserviceaccount.com"],
        },
        { role: "roles/storage.objectViewer", members: ["allUsers"] },
      ]);
      const answers = {
        ...fullGcp(),
        "storage buckets get-iam-policy": [contract23Storage],
        "compute backend-buckets describe": [ok(JSON.stringify(IN_SHAPE_BACKEND))],
      };
      const { run, calls } = fakeGcloud(answers);
      const report = await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      expect(report.mustAbort).toBe(false);
      expect(calls.filter((c) => c.includes("add-iam-policy-binding"))).toEqual([
        `storage buckets add-iam-policy-binding gs://acme-caelo-production-static --project=acme --member=${RUN_SA} --role=roles/storage.bucketViewer --quiet --format=none`,
      ]);
    });

    it("aborts before any traffic shift when the static bucket read cannot be granted", async () => {
      const answers = {
        ...fullGcp(),
        "storage buckets get-iam-policy": [
          policy([
            {
              role: "roles/storage.objectAdmin",
              members: [RUN_SA, "serviceAccount:caelo-prod-publisher@acme.iam.gserviceaccount.com"],
            },
            { role: "roles/storage.objectViewer", members: ["allUsers"] },
          ]),
        ],
        "storage buckets add-iam-policy-binding": [fail("PERMISSION_DENIED")],
        "compute backend-buckets describe": [ok(JSON.stringify(IN_SHAPE_BACKEND))],
      };
      const { run } = fakeGcloud(answers);
      const report = await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      expect(report.mustAbort).toBe(true);
    });

    it("addresses buckets, secrets and the static-publisher SA by the stack's names", async () => {
      const answers = {
        ...fullGcp(),
        "storage buckets get-iam-policy": [policy([])],
        "secrets get-iam-policy": [policy([])],
        "compute backend-buckets describe": [ok(JSON.stringify(IN_SHAPE_BACKEND))],
      };
      const { run, calls } = fakeGcloud(answers);
      await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      expect(calls).toContain(
        "storage buckets add-iam-policy-binding gs://acme-caelo-production-staging --project=acme --member=" +
          `${RUN_SA} --role=roles/storage.objectAdmin --quiet --format=none`,
      );
      expect(calls).toContain(
        "storage buckets add-iam-policy-binding gs://acme-caelo-production-static --project=acme --member=allUsers --role=roles/storage.objectViewer --quiet --format=none",
      );
      expect(calls).toContain(
        `secrets add-iam-policy-binding caelo-production-secret-kek --project=acme --member=${RUN_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
      );
    });

    it("grants the gateway SA its own role passwords and nothing admin-only", async () => {
      const answers = {
        ...fullGcp(),
        "secrets get-iam-policy": [policy([])],
        "compute backend-buckets describe": [ok(JSON.stringify(IN_SHAPE_BACKEND))],
      };
      const { run, calls } = fakeGcloud(answers);
      await ensureStackInvariants(gcp, { run, sleep: async () => {} });
      const gatewayGrants = calls.filter(
        (c) => c.startsWith("secrets add-iam-policy-binding") && c.includes(GW_SA),
      );
      // #613 — never admin_role's postgres-password; #635 — nor
      // gateway_role's; #1330 — nor the staging gate key: its own login
      // password only.
      expect(gatewayGrants).toEqual([
        `secrets add-iam-policy-binding caelo-production-public-role-password --project=acme --member=${GW_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
        // #1654 — and the live site's visitor-AI key, which no admin reads.
        `secrets add-iam-policy-binding caelo-production-visitor-ai-key --project=acme --member=${GW_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
        // #1896 — and the live site's mail key, which no admin reads either.
        `secrets add-iam-policy-binding caelo-production-gateway-mail-key --project=acme --member=${GW_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
      ]);
      // #1328 — the remote-MCP broker's seal key and OAuth client file are
      // the MCP-Auth-Proxy's, and those two secrets are all its SA reads.
      expect(
        calls.filter((c) => c.startsWith("secrets add-iam-policy-binding") && c.includes(PROXY_SA)),
      ).toEqual([
        `secrets add-iam-policy-binding caelo-production-mcp-oauth-seal-key --project=acme --member=${PROXY_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
        `secrets add-iam-policy-binding caelo-production-operator-oauth-client --project=acme --member=${PROXY_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
      ]);
      // …and it holds no project role.
      expect(
        calls.some((c) => c.startsWith("projects add-iam-policy-binding") && c.includes(PROXY_SA)),
      ).toBe(false);
      // #806 — the admin may add versions to the OAuth client secret,
      // (#1654) the two visitor-AI keys and (#1896) the two gateway mail
      // keys, and to no other.
      const adders = calls.filter((c) => c.includes("roles/secretmanager.secretVersionAdder"));
      expect(adders).toEqual([
        `secrets add-iam-policy-binding caelo-production-operator-oauth-client --project=acme --member=${RUN_SA} --role=roles/secretmanager.secretVersionAdder --quiet --format=none`,
        `secrets add-iam-policy-binding caelo-production-visitor-ai-key --project=acme --member=${RUN_SA} --role=roles/secretmanager.secretVersionAdder --quiet --format=none`,
        `secrets add-iam-policy-binding caelo-production-visitor-ai-staging-key --project=acme --member=${RUN_SA} --role=roles/secretmanager.secretVersionAdder --quiet --format=none`,
        `secrets add-iam-policy-binding caelo-production-gateway-mail-key --project=acme --member=${RUN_SA} --role=roles/secretmanager.secretVersionAdder --quiet --format=none`,
        `secrets add-iam-policy-binding caelo-production-gateway-mail-staging-key --project=acme --member=${RUN_SA} --role=roles/secretmanager.secretVersionAdder --quiet --format=none`,
      ]);
      for (const secret of ["internal-secret", "tool-approval-secret", "secret-kek"]) {
        expect(calls).toContain(
          `secrets add-iam-policy-binding caelo-production-${secret} --project=acme --member=${RUN_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
        );
      }
    });
  });
});

describe("removeRetiredIamBindings (#613)", () => {
  const REMOVE = `secrets remove-iam-policy-binding caelo-production-postgres-password --project=acme --member=${GW_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`;

  it("takes the gateway SA off admin_role's password", async () => {
    const { run, calls } = fakeGcloud({
      "secrets get-iam-policy caelo-production-postgres-password": [
        policy([{ role: "roles/secretmanager.secretAccessor", members: [RUN_SA, GW_SA] }]),
      ],
    });
    const outcomes = await removeRetiredIamBindings(gcp, { run, sleep: async () => {} });
    // postgres-password removed; gateway-role-password (#635) already clean.
    expect(outcomes.map((o) => o.status)).toEqual([
      "removed",
      "absent",
      "absent",
      "absent",
      "absent",
      "absent",
    ]);
    expect(calls).toContain(REMOVE);
    // The admin's own binding on the same secret is never touched.
    expect(calls.some((c) => c.includes("remove") && c.includes(RUN_SA))).toBe(false);
  });

  it("is a read-only no-op on an install that is already clean", async () => {
    const { run, calls } = fakeGcloud({
      "secrets get-iam-policy caelo-production-postgres-password": [
        policy([{ role: "roles/secretmanager.secretAccessor", members: [RUN_SA] }]),
      ],
    });
    const outcomes = await removeRetiredIamBindings(firebase, { run, sleep: async () => {} });
    expect(outcomes.map((o) => o.status)).toEqual([
      "absent",
      "absent",
      "absent",
      "absent",
      "absent",
      "absent",
    ]);
    expect(calls.filter((c) => c.includes("remove-iam-policy-binding"))).toEqual([]);
  });

  it("takes the gateway SA off gateway_role's password (#635)", async () => {
    const { run, calls } = fakeGcloud({
      "secrets get-iam-policy caelo-production-gateway-role-password": [
        policy([{ role: "roles/secretmanager.secretAccessor", members: [GW_SA] }]),
      ],
    });
    const outcomes = await removeRetiredIamBindings(gcp, { run, sleep: async () => {} });
    expect(outcomes.map((o) => o.status)).toEqual([
      "absent",
      "removed",
      "absent",
      "absent",
      "absent",
      "absent",
    ]);
    expect(calls).toContain(
      `secrets remove-iam-policy-binding caelo-production-gateway-role-password --project=acme --member=${GW_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
    );
  });

  it("#1328: takes the gateway SA off the broker's secrets and the admin's viewer off the proxy", async () => {
    const { run, calls } = fakeGcloud({
      "secrets get-iam-policy caelo-production-mcp-oauth-seal-key": [
        policy([{ role: "roles/secretmanager.secretAccessor", members: [GW_SA, PROXY_SA] }]),
      ],
      "secrets get-iam-policy caelo-production-operator-oauth-client": [
        policy([{ role: "roles/secretmanager.secretAccessor", members: [GW_SA, PROXY_SA] }]),
      ],
      "run services get-iam-policy caelo-production-gateway-bbb": [
        policy([
          { role: "roles/run.invoker", members: ["allUsers"] },
          { role: "roles/run.viewer", members: [RUN_SA] },
        ]),
      ],
    });
    const outcomes = await removeRetiredIamBindings(firebase, { run, sleep: async () => {} });
    expect(outcomes.map((o) => o.status)).toEqual([
      "absent",
      "absent",
      "removed",
      "removed",
      "absent",
      "removed",
    ]);
    for (const secret of ["mcp-oauth-seal-key", "operator-oauth-client"]) {
      expect(calls).toContain(
        `secrets remove-iam-policy-binding caelo-production-${secret} --project=acme --member=${GW_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
      );
    }
    // The proxy keeps its own access and its public invoker.
    expect(calls.some((c) => c.includes("remove") && c.includes(PROXY_SA))).toBe(false);
    expect(calls.some((c) => c.includes("remove") && c.includes("allUsers"))).toBe(false);
  });

  it("#1330: takes the live gateway SA off the staging gate key", async () => {
    const { run, calls } = fakeGcloud({
      "secrets get-iam-policy caelo-production-staging-gate-secret": [
        policy([{ role: "roles/secretmanager.secretAccessor", members: [RUN_SA, GW_SA] }]),
      ],
    });
    const outcomes = await removeRetiredIamBindings(firebase, { run, sleep: async () => {} });
    expect(outcomes.map((o) => o.status)[4]).toBe("removed");
    expect(calls).toContain(
      `secrets remove-iam-policy-binding caelo-production-staging-gate-secret --project=acme --member=${GW_SA} --role=roles/secretmanager.secretAccessor --quiet --format=none`,
    );
    // The admin keeps it: it signs the open links and publishes the key.
    expect(calls.some((c) => c.includes("remove") && c.includes(RUN_SA))).toBe(false);
  });

  it("reports a failed removal instead of throwing", async () => {
    const { run } = fakeGcloud({
      "secrets get-iam-policy caelo-production-postgres-password": [
        policy([{ role: "roles/secretmanager.secretAccessor", members: [GW_SA] }]),
      ],
      "secrets remove-iam-policy-binding": [fail("PERMISSION_DENIED: setIamPolicy")],
    });
    const [o] = await removeRetiredIamBindings(gcp, { run, sleep: async () => {} });
    expect(o?.status).toBe("failed");
    expect(o?.error).toContain("PERMISSION_DENIED");
  });
});

describe("liveDirectVpc / planNoVpc (#1328)", () => {
  const withNetwork = JSON.stringify({
    spec: {
      template: {
        metadata: {
          annotations: {
            "run.googleapis.com/network-interfaces": '[{"network":"caelo-production-vpc"}]',
            "run.googleapis.com/vpc-access-egress": "private-ranges-only",
          },
        },
      },
    },
  });

  it("reads Direct VPC egress from the revision template", () => {
    expect(liveDirectVpc(withNetwork)).toBe(true);
    expect(liveDirectVpc(JSON.stringify({ spec: { template: { metadata: {} } } }))).toBe(false);
  });

  it("takes a service off the VPC in its roll, and leaves one that is off alone", () => {
    expect(planNoVpc(true)).toEqual({
      ok: true,
      flags: ["--clear-network"],
      changes: ["VPC egress (private ranges) → none"],
    });
    expect(planNoVpc(false)).toEqual({ ok: true, flags: [], changes: [] });
  });
});

describe("planMaxInstances (#1463)", () => {
  const described = (annotations: Record<string, string>) =>
    JSON.stringify({ spec: { template: { metadata: { annotations } } } });

  it("reads the revision template's scale-out, null when unset", () => {
    expect(liveMaxInstances(described({ "autoscaling.knative.dev/maxScale": "100" }))).toBe(100);
    expect(liveMaxInstances(described({}))).toBeNull();
  });

  it("lowers a value above the budget, an unset one included", () => {
    expect(planMaxInstances(100, 10)).toEqual({
      ok: true,
      flags: ["--max-instances=10"],
      changes: ["max instances: 100 → 10"],
    });
    expect(planMaxInstances(null, 10).flags).toEqual(["--max-instances=10"]);
    expect(planMaxInstances(Number.NaN, 10).flags).toEqual(["--max-instances=10"]);
  });

  it("never raises what an operator lowered", () => {
    expect(planMaxInstances(3, 10).flags).toEqual([]);
    expect(planMaxInstances(10, 10).flags).toEqual([]);
  });

  it("#1772 — says what set the ceiling", () => {
    expect(planMaxInstances(5, 1, { why: "the most db-f1-micro holds" }).changes).toEqual([
      "max instances: 5 → 1 (the most db-f1-micro holds)",
    ]);
  });

  it("#1772 — brings a minimum above the ceiling down in the same update", () => {
    // Cloud Run refuses a maximum below the minimum: the roll would fail.
    expect(liveMinInstances(described({ "autoscaling.knative.dev/minScale": "2" }))).toBe(2);
    expect(liveMinInstances(described({}))).toBeNull();
    expect(planMaxInstances(5, 1, { liveMin: 2 })).toEqual({
      ok: true,
      flags: ["--max-instances=1", "--min-instances=1"],
      changes: ["max instances: 5 → 1", "min instances: 2 → 1 (no more than the maximum)"],
    });
    // A minimum within the ceiling stays, and so does one of a service that is not lowered.
    expect(planMaxInstances(5, 1, { liveMin: 1 }).flags).toEqual(["--max-instances=1"]);
    expect(planMaxInstances(5, 1, { liveMin: null }).flags).toEqual(["--max-instances=1"]);
    expect(planMaxInstances(1, 1, { liveMin: 1 }).flags).toEqual([]);
  });

  it("#1772 — leaves a service-level minimum alone", () => {
    // The console's service scaling and `--min` write the service's own
    // annotation. Cloud Run caps it at the revision's maximum by itself
    // ("If service min is 10 but revision max is 5, the revision is strictly
    // capped at 5 instances"), so the roll neither reads nor lowers it: a
    // lowered one would stay lowered after the database grew again.
    const service = JSON.stringify({
      metadata: { annotations: { "run.googleapis.com/minScale": "3" } },
      spec: { template: { metadata: { annotations: {} } } },
    });
    expect(liveMinInstances(service)).toBeNull();
    const plan = planMaxInstances(5, 1, { liveMin: liveMinInstances(service) });
    expect(plan).toEqual({
      ok: true,
      flags: ["--max-instances=1"],
      changes: ["max instances: 5 → 1"],
    });
    expect(JSON.stringify(plan)).not.toContain("--min");
  });

  it("#1772 — sets exactly the count when the caller decided whose value it is", () => {
    // Caelo's own value follows the database both ways.
    expect(planMaxInstances(1, 4, { exact: true, why: "what the server holds" })).toEqual({
      ok: true,
      flags: ["--max-instances=4"],
      changes: ["max instances: 1 → 4 (what the server holds)"],
    });
    expect(planMaxInstances(4, 4, { exact: true }).flags).toEqual([]);
    expect(planMaxInstances(null, 4, { exact: true }).flags).toEqual(["--max-instances=4"]);
    // Raising the maximum leaves a minimum below it alone.
    expect(planMaxInstances(1, 4, { exact: true, liveMin: 1 }).flags).toEqual([
      "--max-instances=4",
    ]);
  });
});

describe("the budget's record labels (#1772)", () => {
  it("reads a service's own labels", () => {
    const service = JSON.stringify({
      metadata: { labels: { "caelo-budget-pool": "4", "cloud.googleapis.com/location": "eu" } },
    });
    expect(liveLabels(service).get("caelo-budget-pool")).toBe("4");
    expect(liveLabels("{}").size).toBe(0);
  });

  it("updates only the labels that are missing or different, in one flag", () => {
    const live = new Map([
      ["caelo-budget-pool", "4"],
      ["caelo-budget-max-instances", "5"],
    ]);
    expect(
      planLabels(live, {
        "caelo-budget-max-instances": "1",
        "caelo-budget-pool": "4",
        "caelo-budget-public-pool": "4",
      }),
    ).toEqual(["--update-labels=caelo-budget-max-instances=1,caelo-budget-public-pool=4"]);
    expect(planLabels(live, { "caelo-budget-pool": "4" })).toEqual([]);
  });
});
