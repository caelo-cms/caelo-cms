// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #635 guardrail (c): on EVERY adapter, the API gateway's service
 * env holds no cms_admin credential of any role, AND its identity cannot
 * read a secret that unlocks one (CLAUDE.md §2: the public side has no path
 * to cms_admin). Env strings alone are not enough: a role that may read
 * admin_role's password is a path even when no env var names it.
 *
 *   gcp, gcp-firebase  the env contract (stack-contract.ts), every IAM
 *                      binding the gateway SA gets (contract + stack source)
 *   aws                the gateway's own ECS task role and the secrets its
 *                      policy covers (aws-task-roles.ts + stack source)
 *   azure              the gateway container app's env, and no identity or
 *                      Key Vault access for any container app
 *   self-hosted        the generated compose gateway service: env, secrets,
 *                      mounts
 *
 * Issue #1329 — the same crosswise between the two public databases: the
 * live gateway's env names nothing of the staging database
 * (cms_public_staging, public_staging_role, its password secret), and its
 * identity cannot read the staging login's password, on every adapter. The
 * staging gateway (#1330) gets the mirror-image checks with its service.
 *
 * The gateway itself refuses to boot on such an env
 * (apps/api-gateway `adminDatabaseAccessInEnv`); this catches it at review
 * time, before a release can ship it.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AWS_SERVICE_DATABASE_PASSWORDS,
  AWS_SERVICE_SECRETS,
  secretsReadPolicy,
} from "./aws-task-roles.js";
import { AZURE_SERVICE_DATABASE_SECRETS } from "./azure-secrets.js";
import { COLLECTION_STORE_GRANTS } from "./collections-setup.js";
import { generateDockerCompose } from "./compose.js";
import {
  databaseUrls,
  gatewayEnvContract,
  RETIRED_IAM_BINDINGS,
  RETIRED_SERVICE_ENV,
  runtimeSecretBindings,
  SERVICE_SECRET_ENV,
  SERVICE_SECRET_FILES,
  serviceSecrets,
  stackIamInvariants,
  stagingGatewayEnvContract,
} from "./stack-contract.js";

/** Anything in a gateway env value or name that reaches the authoring database. */
const ADMIN_ACCESS = /cms_admin|admin_role|gateway_role|ADMIN_DATABASE|GATEWAY_DATABASE/;

/** Secrets that unlock a cms_admin login. */
const ADMIN_SECRETS = ["postgres-password", "gateway-role-password"];

/** #1329 — anything in the live gateway's env that reaches the staging database. */
const STAGING_ACCESS = /cms_public_staging|public_staging_role|PUBLIC_STAGING/;

/** #1329 — the secret that unlocks the staging gateway's login. */
const STAGING_SECRETS = ["public-staging-role-password"];

/** The secrets the gateway reads on GCP: its own login and the staging gate key. */
const GCP_GATEWAY_SECRETS = [
  "public-role-password",
  "staging-gate-secret",
  // #806 — the remote-MCP broker: its Google OAuth client (a file) and seal
  // key. Neither is a cms_admin credential.
  "mcp-oauth-seal-key",
  "operator-oauth-client",
  // #1654 — the live site's visitor-AI key: a provider key of its own, never
  // the admin's AI key and no database credential.
  "visitor-ai-key",
  // #1896 — the live site's mail key: a send-only key of its own, never the
  // admin's mail key and no database credential.
  "gateway-mail-key",
];

/** The source of a stack program. */
function stack(provider: "aws" | "azure" | "gcp" | "gcp-firebase"): string {
  return readFileSync(resolve(import.meta.dir, "..", "stacks", provider, "index.ts"), "utf8");
}

describe("gcp + gcp-firebase: the gateway env contract (#635)", () => {
  const env = gatewayEnvContract({
    provider: "gcp",
    projectId: "acme",
    env: "production",
    domain: "example.com",
    region: "europe-west1",
    stagingHost: "staging.example.com",
    databaseUrls: databaseUrls("db1.p-label.europe-west1.sql-psa.goog"),
  });

  it("carries no cms_admin URL, role or credential name, and nothing of the staging database (#1329)", () => {
    for (const v of env) {
      expect(v.name).not.toMatch(ADMIN_ACCESS);
      expect(v.name).not.toMatch(STAGING_ACCESS);
      if ("value" in v && typeof v.value === "string") {
        expect(v.value).not.toMatch(ADMIN_ACCESS);
        expect(v.value).not.toMatch(STAGING_ACCESS);
      }
    }
    expect(env.find((v) => v.name === "CAELO_GATEWAY_ENVIRONMENT")).toEqual({
      name: "CAELO_GATEWAY_ENVIRONMENT",
      value: "live",
    });
    expect(env.find((v) => v.name === "PUBLIC_DATABASE_URL")).toEqual({
      name: "PUBLIC_DATABASE_URL",
      value:
        "postgresql://public_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_public?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
    });
  });

  it("references no secret that unlocks a cms_admin or the staging login", () => {
    for (const secret of Object.values(SERVICE_SECRET_ENV.gateway)) {
      expect(ADMIN_SECRETS).not.toContain(secret);
      expect(STAGING_SECRETS).not.toContain(secret);
    }
    const gatewayBindings = runtimeSecretBindings().filter((b) => b.service === "gateway");
    for (const b of gatewayBindings) {
      expect(ADMIN_SECRETS).not.toContain(b.secret);
      expect(STAGING_SECRETS).not.toContain(b.secret);
    }
  });

  for (const provider of ["gcp", "gcp-firebase"] as const) {
    it(`${provider}: the gateway SA's IAM bindings reach no cms_admin secret (review finding)`, () => {
      const gateway = stackIamInvariants(provider).filter((b) => b.member === "gateway-sa");
      for (const b of gateway) {
        if (b.role === "roles/secretmanager.secretAccessor") {
          // Per secret, never project-wide (that would cover every secret).
          expect(b.target.kind).toBe("secret");
          if (b.target.kind === "secret") expect(GCP_GATEWAY_SECRETS).toContain(b.target.name);
        } else {
          expect(["roles/logging.logWriter", "roles/monitoring.metricWriter"]).toContain(b.role);
        }
      }
      // The stack declares no other binding for the gateway SA: the secret
      // bindings go through runtimeSecretBindings, the two telemetry ones
      // name it directly.
      const direct = stack(provider).match(/serviceAccount:\$\{gatewaySa\.email\}/g) ?? [];
      expect(direct).toHaveLength(2);
      expect(stack(provider)).toContain("for (const binding of runtimeSecretBindings())");
    });
  }

  it("upgrade strips the old credentials and the gateway SA's access to them", () => {
    for (const name of [
      "ADMIN_DATABASE_URL",
      "ADMIN_DATABASE_PASSWORD",
      "GATEWAY_DATABASE_URL",
      "GATEWAY_DATABASE_PASSWORD",
    ]) {
      expect(RETIRED_SERVICE_ENV.gateway).toContain(name);
    }
    for (const secret of ADMIN_SECRETS) {
      expect(
        RETIRED_IAM_BINDINGS.some(
          (b) =>
            b.member === "gateway-sa" && b.target.kind === "secret" && b.target.name === secret,
        ),
      ).toBe(true);
    }
  });
});

describe("gcp + gcp-firebase: the visitor-AI keys (#1654)", () => {
  for (const provider of ["gcp", "gcp-firebase"] as const) {
    it(`${provider}: each gateway reads only its own environment's key, and the admin none`, () => {
      const inv = stackIamInvariants(provider);
      const readers = (secret: string) =>
        inv
          .filter(
            (i) =>
              i.role === "roles/secretmanager.secretAccessor" &&
              i.target.kind === "secret" &&
              i.target.name === secret,
          )
          .map((i) => i.member);
      expect(readers("visitor-ai-key")).toEqual(["gateway-sa"]);
      expect(readers("visitor-ai-staging-key")).toEqual(["staging-gateway-sa"]);
      // The admin may add a version (store or remove a key), on these two only.
      const adders = inv
        .filter((i) => i.role === "roles/secretmanager.secretVersionAdder")
        .map((i) => (i.target.kind === "secret" ? `${i.member} ${i.target.name}` : "project-wide"));
      expect(adders.sort()).toEqual([
        // #1896 — the gateway mail keys get the same add-version-only grant.
        "run-sa gateway-mail-key",
        "run-sa gateway-mail-staging-key",
        "run-sa operator-oauth-client",
        "run-sa visitor-ai-key",
        "run-sa visitor-ai-staging-key",
      ]);
    });
  }

  it("the live gateway's env names the live key file, the staging gateway's its own secret", () => {
    const inputs = {
      provider: "gcp" as const,
      projectId: "acme",
      env: "production",
      domain: "example.com",
      region: "europe-west1",
      stagingHost: "staging.example.com",
      databaseUrls: databaseUrls("db1.p-label.europe-west1.sql-psa.goog"),
    };
    const file = (env: readonly { name: string; value?: unknown }[]) =>
      env.find((v) => v.name === "CAELO_VISITOR_AI_KEY_FILE")?.value;
    expect(file(gatewayEnvContract(inputs) as never)).toBe("/secrets/visitor-ai/key.json");
    expect(file(stagingGatewayEnvContract(inputs) as never)).toBe("/secrets/visitor-ai/key.json");
    // #1896 — next to each gateway's mail key.
    expect(SERVICE_SECRET_FILES.gateway.map((f) => f.secret)).toEqual([
      "visitor-ai-key",
      "gateway-mail-key",
    ]);
    expect(SERVICE_SECRET_FILES["staging-gateway"].map((f) => f.secret)).toEqual([
      "visitor-ai-staging-key",
      "gateway-mail-staging-key",
    ]);
    expect(SERVICE_SECRET_FILES.admin).toEqual([]);
  });
});

describe("gcp + gcp-firebase: the gateway mail keys (#1896)", () => {
  for (const provider of ["gcp", "gcp-firebase"] as const) {
    it(`${provider}: each gateway reads only its own environment's mail key, and the admin none`, () => {
      const inv = stackIamInvariants(provider);
      const readers = (secret: string) =>
        inv
          .filter(
            (i) =>
              i.role === "roles/secretmanager.secretAccessor" &&
              i.target.kind === "secret" &&
              i.target.name === secret,
          )
          .map((i) => i.member);
      expect(readers("gateway-mail-key")).toEqual(["gateway-sa"]);
      expect(readers("gateway-mail-staging-key")).toEqual(["staging-gateway-sa"]);
      // The admin may only add a version (store or remove a key), on each.
      const adders = (secret: string) =>
        inv
          .filter(
            (i) =>
              i.role === "roles/secretmanager.secretVersionAdder" &&
              i.target.kind === "secret" &&
              i.target.name === secret,
          )
          .map((i) => i.member);
      expect(adders("gateway-mail-key")).toEqual(["run-sa"]);
      expect(adders("gateway-mail-staging-key")).toEqual(["run-sa"]);
      // No other role reaches either secret: no project-wide accessor, no
      // version manager, no IAM admin.
      for (const i of inv) {
        if (i.target.kind !== "secret" || !i.target.name.startsWith("gateway-mail")) continue;
        expect([
          "roles/secretmanager.secretAccessor",
          "roles/secretmanager.secretVersionAdder",
        ]).toContain(i.role);
      }
      expect(
        inv.some((i) => i.target.kind === "project" && i.role.startsWith("roles/secretmanager.")),
      ).toBe(false);
    });
  }

  it("each gateway's env names its own mail key file, mounted from its own secret", () => {
    const inputs = {
      provider: "gcp" as const,
      projectId: "acme",
      env: "production",
      domain: "example.com",
      region: "europe-west1",
      stagingHost: "staging.example.com",
      databaseUrls: databaseUrls("db1.p-label.europe-west1.sql-psa.goog"),
    };
    const file = (env: readonly { name: string; value?: unknown }[]) =>
      env.find((v) => v.name === "CAELO_GATEWAY_MAIL_KEY_FILE")?.value;
    expect(file(gatewayEnvContract(inputs) as never)).toBe("/secrets/gateway-mail/key.json");
    expect(file(stagingGatewayEnvContract(inputs) as never)).toBe("/secrets/gateway-mail/key.json");
    const mailFiles = (service: "gateway" | "staging-gateway") =>
      SERVICE_SECRET_FILES[service]
        .filter((f) => f.mountDir === "/secrets/gateway-mail")
        .map((f) => f.secret);
    expect(mailFiles("gateway")).toEqual(["gateway-mail-key"]);
    expect(mailFiles("staging-gateway")).toEqual(["gateway-mail-staging-key"]);
    // The admin mounts no key: it stores keys by adding versions only.
    expect(SERVICE_SECRET_FILES.admin).toEqual([]);
    expect(serviceSecrets("admin")).not.toContain("gateway-mail-key");
    expect(serviceSecrets("admin")).not.toContain("gateway-mail-staging-key");
  });

  it("self-hosted: each gateway mounts only its own mail key directory, read-only; the admin both", () => {
    const out = generateDockerCompose({
      domain: "example.com",
      postgresPassword: "superpw",
      rolePasswords: { admin: "adminpw", public: "publicpw", publicStaging: "stagingpw" },
      caeloSecretKek: "0".repeat(64),
      dbTlsServerCertSha256: "ab".repeat(32),
      internalSecret: "i".repeat(48),
      stagingHost: "staging.example.com",
      stagingGateSecret: "g".repeat(64),
      diskSize: "20Gi",
      images: {
        mode: "release" as const,
        admin: `ghcr.io/caelo-cms/admin@sha256:${"a".repeat(64)}`,
        gateway: `ghcr.io/caelo-cms/gateway@sha256:${"b".repeat(64)}`,
      },
      ports: { http: 80, https: 443 },
      project: "caelo-example-com",
    });
    const service = (name: string) => {
      const start = out.indexOf(`  ${name}:`);
      const end = out.indexOf("\n  caelo-", start + 1);
      return out.slice(start, end === -1 ? undefined : end);
    };
    const live = service("caelo-gateway");
    const staging = service("caelo-staging-gateway");
    expect(live).toContain("- ./gateway-mail/live:/secrets/gateway-mail:ro");
    expect(live).toContain('CAELO_GATEWAY_MAIL_KEY_FILE: "/secrets/gateway-mail/key.json"');
    expect(live).not.toContain("gateway-mail/staging");
    expect(staging).toContain("- ./gateway-mail/staging:/secrets/gateway-mail:ro");
    expect(staging).toContain('CAELO_GATEWAY_MAIL_KEY_FILE: "/secrets/gateway-mail/key.json"');
    expect(staging).not.toContain("gateway-mail/live");
    // The admin writes both files (it stores or removes a key) and reads none.
    const admin = service("caelo-admin");
    expect(admin).toContain("- ./gateway-mail:/data/gateway-mail\n");
    expect(admin).toContain('CAELO_GATEWAY_MAIL_KEY_FILE: "/data/gateway-mail/live/key.json"');
    expect(admin).toContain(
      'CAELO_GATEWAY_MAIL_STAGING_KEY_FILE: "/data/gateway-mail/staging/key.json"',
    );
  });
});

describe("self-hosted: the generated compose gateway service (#635)", () => {
  it("holds public_role on cms_public and nothing else", () => {
    const out = generateDockerCompose({
      domain: "example.com",
      postgresPassword: "superpw",
      rolePasswords: { admin: "adminpw", public: "publicpw", publicStaging: "stagingpw" },
      caeloSecretKek: "0".repeat(64),
      dbTlsServerCertSha256: "abababababababababababababababababababababababababababababababab",
      internalSecret: "i".repeat(48),
      stagingHost: "staging.example.com",
      stagingGateSecret: "g".repeat(64),
      diskSize: "20Gi",
      images: {
        mode: "release" as const,
        admin: `ghcr.io/caelo-cms/admin@sha256:${"a".repeat(64)}`,
        gateway: `ghcr.io/caelo-cms/gateway@sha256:${"b".repeat(64)}`,
      },
      ports: { http: 80, https: 443 },
      project: "caelo-example-com",
    });
    const start = out.indexOf("  caelo-gateway:");
    const end = out.indexOf("\n  caelo-", start + 1);
    const gateway = out.slice(start, end === -1 ? undefined : end);
    expect(gateway).toContain("PUBLIC_DATABASE_URL:");
    expect(gateway).not.toMatch(ADMIN_ACCESS);
    expect(gateway).not.toMatch(STAGING_ACCESS);
    expect(gateway).not.toMatch(/superpw|adminpw|gatewaypw|stagingpw/);
    expect(gateway).toContain('CAELO_GATEWAY_ENVIRONMENT: "live"');
    // No other way in: no Compose secrets, no env file, and four read-only
    // mounts — the database CA certificate (#1338), public, no credential,
    // the live collection store (epic #1644), never the staging one, and
    // the live site's visitor-AI (#1654) and mail key (#1896) directories,
    // never staging's.
    expect(gateway).not.toMatch(/^ {4}(secrets|env_file):/m);
    expect(gateway).toContain(
      "    volumes:\n      - ./postgres-tls/ca.crt:/etc/caelo/db-ca/self-hosted-ca.pem:ro\n      - ./collections/live:/srv/collections/live:ro\n      - ./visitor-ai/live:/secrets/visitor-ai:ro\n      - ./gateway-mail/live:/secrets/gateway-mail:ro\n    restart:",
    );
    const env = gateway.slice(gateway.indexOf("    environment:"));
    const keys = [...env.matchAll(/^ {6}([A-Z_][A-Z0-9_]*):/gm)].map((m) => m[1]);
    expect(keys.sort()).toEqual([
      // #1254 — its cms_public pool size (pool-budget-stack.ts).
      "CAELO_COLLECTIONS_LIVE_STORE",
      "CAELO_DB_PUBLIC_POOL_MAX",
      // #1329 — the live site's gateway.
      "CAELO_GATEWAY_ENVIRONMENT",
      // #1896 — the live site's mail key file (its own directory, read-only).
      "CAELO_GATEWAY_MAIL_KEY_FILE",
      "CAELO_TRUSTED_PROXY_HOPS",
      // #1654 — the live site's visitor-AI key file (its own directory, read-only).
      "CAELO_VISITOR_AI_KEY_FILE",
      "GATEWAY_PORT",
      "NODE_ENV",
      "PUBLIC_DATABASE_URL",
    ]);
    expect(out).not.toMatch(/^secrets:/m);
  });
});

describe("azure: the gateway container app (#635)", () => {
  it("gets PUBLIC_DATABASE_URL only", () => {
    const src = stack("azure");
    const start = src.indexOf('serviceName: "gateway"');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, src.indexOf("});", start));
    expect(block).toContain('{ name: "PUBLIC_DATABASE_URL", value: publicDatabaseUrl }');
    expect(block).not.toMatch(/adminDatabase|gatewayDatabase|ADMIN_DATABASE|GATEWAY_DATABASE/);
    // #1329 — nothing of the staging database, and it says it is the live one.
    expect(block).not.toMatch(/publicStaging|PUBLIC_STAGING/);
    expect(block).toContain('{ name: GATEWAY_ENVIRONMENT_ENV, value: "live" }');
  });

  it("builds no cms_admin URL for any role but the admin's", () => {
    expect(stack("azure")).not.toMatch(/gateway_role:\$\{/);
  });

  it("the gateway's identity reads public_role's password and no other secret (#1339, review finding)", () => {
    // #1339 — the passwords left the URLs for Key Vault references. The vault
    // uses RBAC authorisation, so an identity reads only the secrets it holds
    // a role assignment on: one assignment per (reader, secret) from
    // AZURE_SERVICE_DATABASE_SECRETS, scoped to the secret, never the vault.
    const src = stack("azure");
    expect(src).toContain("enableRbacAuthorization: true");
    expect(src).not.toMatch(/accessPolicies/);
    expect(src.match(/new azure\.authorization\.RoleAssignment\(/g)).toHaveLength(1);
    expect(src).toContain("scope: keyVaultSecrets[name].id,");
    // An app resolves its Key Vault references at creation: grants first (#1429 review).
    expect(src).toContain("{ dependsOn: [...(args.secrets?.grants ?? [])] }");
    expect(src).toContain(
      "for (const name of new Set(Object.values(AZURE_SERVICE_DATABASE_SECRETS[reader]))) {",
    );
    expect(AZURE_SERVICE_DATABASE_SECRETS.gateway).toEqual({
      PUBLIC_DATABASE_PASSWORD: "public-role-password",
    });
    const start = src.indexOf('serviceName: "gateway"');
    const block = src.slice(start, src.indexOf("});", start));
    expect(block).toContain("secrets: gatewaySecretReader,");
    // The proxy reads nothing (#1328).
    const proxy = src.slice(src.indexOf('serviceName: "mcp-auth-proxy"'));
    expect(proxy.slice(0, proxy.indexOf("});"))).not.toContain("secrets:");
  });

  it("puts no password into a database URL (#1339)", () => {
    const src = stack("azure");
    expect(src).not.toMatch(/postgresql:\/\/[a-z_]+:\$\{/);
  });
});

describe("aws: the stack (#635)", () => {
  it("builds no gateway_role URL and exports no gateway cms_admin DSN", () => {
    const src = stack("aws");
    expect(src).not.toMatch(/gateway_role:\$\{/);
    expect(src).not.toMatch(/gatewayDatabaseUrl/);
  });

  it("the gateway's task role reads only the public_role password (review finding)", () => {
    expect(AWS_SERVICE_SECRETS.gateway).toEqual(["public-role-password"]);
    for (const secret of [...ADMIN_SECRETS, ...STAGING_SECRETS]) {
      expect(AWS_SERVICE_SECRETS.gateway).not.toContain(secret);
    }
  });

  it("each service gets its own task role whose policy is built from that table", () => {
    const src = stack("aws");
    expect(src).toContain('gateway: taskRole("gateway")');
    expect(src).toContain('admin: taskRole("admin")');
    // One RolePolicy, inside taskRole, scoped by AWS_SERVICE_SECRETS[service]:
    // no policy anywhere lists secret ARNs by hand.
    expect(src.match(/new aws\.iam\.RolePolicy\(/g)).toHaveLength(1);
    expect(src).toContain(".all(AWS_SERVICE_SECRETS[service].map((name) => secretArns[name]))");
    expect(src).not.toMatch(/GetSecretValue/);
  });

  it("secretsReadPolicy grants GetSecretValue on exactly the given ARNs", () => {
    expect(JSON.parse(secretsReadPolicy(["arn:a", "arn:b"]))).toEqual({
      Version: "2012-10-17",
      Statement: [
        { Effect: "Allow", Action: "secretsmanager:GetSecretValue", Resource: ["arn:a", "arn:b"] },
      ],
    });
    expect(() => secretsReadPolicy([])).toThrow();
  });

  it("database passwords come from Secrets Manager, never inside a URL (#1339)", () => {
    expect(stack("aws")).not.toMatch(/postgresql:\/\/[a-z_]+:\$\{/);
    expect(AWS_SERVICE_DATABASE_PASSWORDS.gateway).toEqual({
      PUBLIC_DATABASE_PASSWORD: "public-role-password",
    });
    for (const [service, vars] of Object.entries(AWS_SERVICE_DATABASE_PASSWORDS)) {
      for (const secret of Object.values(vars)) {
        expect(AWS_SERVICE_SECRETS[service as keyof typeof AWS_SERVICE_SECRETS]).toContain(secret);
      }
    }
  });
});

/**
 * Epic #1644 — the collection stores follow the same split: the live
 * gateway reads only the live index, the staging gateway only the staging
 * one (staged content never reaches the live side, and a staging gateway
 * cannot serve what is live), and neither writes.
 */
describe("collection stores: each gateway reads only its own environment's (#1644)", () => {
  const inputs = {
    projectId: "acme",
    env: "production",
    domain: "example.com",
    region: "europe-west1",
    stagingHost: "staging.example.com",
    databaseUrls: databaseUrls("db1.p-label.europe-west1.sql-psa.goog"),
  };
  const STAGING_STORE = /coll-staging|COLLECTIONS_STAGING|collections\/staging/;
  const LIVE_STORE = /coll-live|COLLECTIONS_LIVE|collections\/live/;
  const flat = (env: { name: string; value?: unknown }[]) =>
    env.map((v) => `${v.name}=${typeof v.value === "string" ? v.value : ""}`).join("\n");

  for (const provider of ["gcp", "gcp-firebase"] as const) {
    it(`${provider}: the env contracts name only the gateway's own store`, () => {
      const live = flat(gatewayEnvContract({ ...inputs, provider }));
      const staging = flat(stagingGatewayEnvContract({ ...inputs, provider }));
      expect(live).toMatch(LIVE_STORE);
      expect(live).not.toMatch(STAGING_STORE);
      expect(staging).toMatch(STAGING_STORE);
      expect(staging).not.toMatch(LIVE_STORE);
    });
  }

  it("Google Cloud: the gateways' accounts get read access to their own store and nothing else", () => {
    const byMember = (m: string) =>
      COLLECTION_STORE_GRANTS.filter((g) => g.member === m).map((g) => [g.bucket, g.role]);
    expect(byMember("gateway")).toEqual([["coll-live", "roles/storage.objectViewer"]]);
    expect(byMember("staging-gateway")).toEqual([["coll-staging", "roles/storage.objectViewer"]]);
  });

  it("self-hosted: each gateway mounts its own store read-only and is told only that one", () => {
    const out = generateDockerCompose({
      domain: "example.com",
      postgresPassword: "superpw",
      rolePasswords: { admin: "adminpw", public: "publicpw", publicStaging: "stagingpw" },
      caeloSecretKek: "0".repeat(64),
      dbTlsServerCertSha256: "ab".repeat(32),
      internalSecret: "i".repeat(48),
      stagingHost: "staging.example.com",
      stagingGateSecret: "g".repeat(64),
      diskSize: "20Gi",
      images: {
        mode: "release" as const,
        admin: `ghcr.io/caelo-cms/admin@sha256:${"a".repeat(64)}`,
        gateway: `ghcr.io/caelo-cms/gateway@sha256:${"b".repeat(64)}`,
      },
      ports: { http: 80, https: 443 },
      project: "caelo-example-com",
    });
    const service = (name: string) => {
      const start = out.indexOf(`  ${name}:`);
      const end = out.indexOf("\n  caelo-", start + 1);
      return out.slice(start, end === -1 ? undefined : end);
    };
    const live = service("caelo-gateway");
    const staging = service("caelo-staging-gateway");
    expect(live).toContain("- ./collections/live:/srv/collections/live:ro");
    expect(live).toContain('CAELO_COLLECTIONS_LIVE_STORE: "file:///srv/collections/live"');
    expect(live).not.toMatch(STAGING_STORE);
    expect(staging).toContain("- ./collections/staging:/srv/collections/staging:ro");
    expect(staging).toContain('CAELO_COLLECTIONS_STAGING_STORE: "file:///srv/collections/staging"');
    expect(staging).not.toMatch(LIVE_STORE);
    // The admin writes both (it builds a Stage's index in-process here).
    const admin = service("caelo-admin");
    expect(admin).toContain("- ./collections:/data/collections\n");
    expect(admin).toContain('CAELO_COLLECTIONS_STAGING_STORE: "file:///data/collections/staging"');
    expect(admin).toContain('CAELO_COLLECTIONS_LIVE_STORE: "file:///data/collections/live"');
  });
});
