// SPDX-License-Identifier: MPL-2.0

/**
 * The upgrade split (epic #696) against a fake gcloud: the converge half and
 * the app-roll half each stay on their side, the backup is the first change
 * and stops everything when it fails, and a failed deep health check rolls
 * traffic back and prints the restore command.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ROLL_CONFIG_VERSION } from "@caelo-cms/shared";
import type { GcloudResult } from "../gcloud.js";
import type { GcloudRunner } from "../gcloud-retry.js";
import { resolveRemoteMcpIdentity } from "../remote-mcp.js";
import { MCP_ARMOR_RULE } from "../remote-mcp-edge.js";
import type { HttpFetch } from "../runtime-secrets.js";
import { remoteMcpIdentityEnv } from "../stack-contract.js";
import { serviceRollArgs } from "../stack-converge.js";
import { adminImageJobs } from "./admin-image-jobs.js";
import {
  type AppRollInstall,
  type AppRollPlan,
  adjustingEnv,
  executeAppRoll,
  planAppRoll,
  type ReleaseImage,
  type RollSlug,
  rollServiceAccount,
} from "./app-roll.js";
import { restoreCommand, takeSqlBackup } from "./backup.js";
import { needsConverge, startConverge } from "./converge.js";
import { createIapHealthProbe, type HealthOutcome, type HealthProbe } from "./health.js";
import type { UpgradeReporter } from "./reporter.js";
import { rollStoneKeepingConfiguration, type StoneRollDeps } from "./stone-roll.js";
import {
  type GcpUpgradeDeps,
  type GcpUpgradeTarget,
  upgradeGcpInstall,
  upgradeGcpInstallOutcome,
} from "./upgrade.js";

const ok = (stdout = ""): GcloudResult => ({ ok: true, stdout, stderr: "", exitCode: 0 });
const fail = (stderr: string): GcloudResult => ({ ok: false, stdout: "", stderr, exitCode: 1 });

const ADMIN = "caelo-production-admin-aaa";
/** gcp-firebase: the visitor gateway, under its fixed name since #1328. */
const GATEWAY = "caelo-production-data-gateway";
/** gcp-firebase: the service that was the gateway and is the MCP-Auth-Proxy (E13 a). */
const PROXY = "caelo-production-gateway-bbb";
/** gcp: the proxy's fixed name (the gateway keeps its auto-named service). */
const GCP_PROXY = "caelo-production-mcp-auth-proxy";
/** #1330 — the staging gateway, under its fixed name on both providers. */
const STAGING = "caelo-production-staging-gateway";
const SQL = "caelo-production-pg-abc";
const BACKUP_ID = "1760000000000";
const DIGEST = {
  admin: `sha256:${"a".repeat(64)}`,
  gateway: `sha256:${"b".repeat(64)}`,
  "mcp-auth-proxy": `sha256:${"d".repeat(64)}`,
};
const IMAGES: Record<RollSlug, ReleaseImage> = {
  admin: { digest: DIGEST.admin, imageRef: `registry/admin@${DIGEST.admin}` },
  gateway: { digest: DIGEST.gateway, imageRef: `registry/gateway@${DIGEST.gateway}` },
  // #1330 — the staging gateway runs the gateway's image.
  "staging-gateway": { digest: DIGEST.gateway, imageRef: `registry/gateway@${DIGEST.gateway}` },
  "mcp-auth-proxy": {
    digest: DIGEST["mcp-auth-proxy"],
    imageRef: `registry/mcp-auth-proxy@${DIGEST["mcp-auth-proxy"]}`,
  },
};

const secretRef = (name: string, secret: string) => ({
  name,
  valueFrom: { secretKeyRef: { name: `caelo-production-${secret}`, key: "latest" } },
});

/**
 * A described service, as `gcloud run services describe --format=json`
 * returns it. `ingress`: the service-level setting (#732). Always-on CPU,
 * as every install the stacks created before `cpuIdle` was set runs.
 */
const serviceJson = (image: string, env: unknown[], ingress = "all", vpc = true) =>
  JSON.stringify({
    metadata: { annotations: { "run.googleapis.com/ingress": ingress } },
    spec: {
      template: {
        metadata: {
          annotations: {
            "run.googleapis.com/cpu-throttling": "false",
            ...(vpc
              ? {
                  "run.googleapis.com/network-interfaces": JSON.stringify([
                    { network: "caelo-production-vpc", subnetwork: "caelo-production-subnet" },
                  ]),
                }
              : {}),
          },
        },
        spec: { containers: [{ image, env }] },
      },
    },
  });

/** The admin image the install runs before the upgrade (digest-pinned, as deployed). */
const OLD_ADMIN_IMAGE = `registry/admin@sha256:${"0".repeat(64)}`;
const ADMIN_JSON = serviceJson(OLD_ADMIN_IMAGE, [
  { name: "CAELO_FIREBASE_SITE", value: "caelo-production-site-abc123" },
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
]);
const GATEWAY_JSON = serviceJson("registry/gateway@sha256:old", [
  {
    name: "PUBLIC_DATABASE_URL",
    value:
      "postgresql://public_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_public?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
  },
  secretRef("PUBLIC_DATABASE_PASSWORD", "public-role-password"),
]);

/** #1330 — the staging gateway as the converge deployed it. */
const STAGING_JSON = serviceJson("registry/gateway@sha256:old", [
  {
    name: "PUBLIC_DATABASE_URL",
    value:
      "postgresql://public_staging_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_public_staging?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
  },
  secretRef("PUBLIC_DATABASE_PASSWORD", "public-staging-role-password"),
]);

/**
 * gcp-firebase: the service that was the gateway, before this upgrade turns
 * it into the MCP-Auth-Proxy — the visitor gateway's database login, the
 * staging gate key and the remote-MCP broker's env, on the VPC.
 */
const PROXY_JSON = serviceJson("registry/gateway@sha256:old", [
  {
    name: "PUBLIC_DATABASE_URL",
    value:
      "postgresql://public_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_public?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
  },
  secretRef("PUBLIC_DATABASE_PASSWORD", "public-role-password"),
  secretRef("CAELO_STAGING_GATE_SECRET", "staging-gate-secret"),
  secretRef("CAELO_MCP_OAUTH_SEAL_KEY", "mcp-oauth-seal-key"),
  { name: "CAELO_OPERATOR_OAUTH_CLIENT_FILE", value: "/secrets/operator-oauth-client/client.json" },
]);
/** gcp: the MCP-Auth-Proxy the converge deployed (no VPC, no database). */
const GCP_PROXY_JSON = serviceJson("registry/mcp-auth-proxy@sha256:old", [], "all", false);

/**
 * #1772 — the install's Cloud SQL instance as `gcloud sql instances describe
 * --format=json` returns it: the tier and flags both stacks deploy by default.
 */
const sqlInstanceJson = (tier: string, flags: Record<string, string>) =>
  JSON.stringify({
    name: SQL,
    settings: {
      tier,
      databaseFlags: Object.entries(flags).map(([name, value]) => ({ name, value })),
    },
  });
const SQL_INSTANCE_JSON = sqlInstanceJson("db-f1-micro", {
  max_connections: "100",
  "cloudsql.iam_authentication": "on",
});

type Answer = GcloudResult | ((line: string) => GcloudResult);

/**
 * A fake gcloud for a healthy gcp-firebase install: the first matching rule
 * answers; anything else succeeds with `{}` (an empty IAM policy, an empty
 * listing). Every call lands in `events` too, so tests can check the order
 * against the non-gcloud steps.
 */
function fakeInstall(events: string[], overrides: [RegExp, Answer][] = []) {
  const rules: [RegExp, Answer][] = [
    ...overrides,
    [/^run services list .*caelo-production-admin/, ok(`${ADMIN}\n`)],
    [/^run services list .*caelo-production-data-gateway/, ok(`${GATEWAY}\n`)],
    // On gcp this prefix is the gateway's, on gcp-firebase the proxy's.
    [/^run services list .*caelo-production-gateway/, ok(`${PROXY}\n`)],
    [/^run services list .*caelo-production-mcp-auth-proxy/, ok(`${GCP_PROXY}\n`)],
    [/^run services list .*caelo-production-staging-gateway/, ok(`${STAGING}\n`)],
    [new RegExp(`describe ${STAGING} .*--format=json`), ok(STAGING_JSON)],
    // #1330 — the gcp staging edge: one WAF policy, one HTTPS proxy, the site's URL map.
    [/^compute security-policies list/, ok("caelo-production-waf-1\n")],
    [
      /^compute target-https-proxies list/,
      ok(JSON.stringify([{ name: "caelo-production-https-proxy-1", sslCertificates: [] }])),
    ],
    [
      /^compute url-maps list/,
      ok(
        JSON.stringify([
          {
            name: "caelo-production-url-map-1",
            hostRules: [{ hosts: ["acme.com"], pathMatcher: "public" }],
            pathMatchers: [
              { name: "public", pathRules: [{ paths: ["/api/*"], service: "gw-backend" }] },
            ],
          },
        ]),
      ),
    ],
    [/describe (\S+) .*revisionName/, (l) => ok(`${l.split(" ")[3]}-00001-old\n`)],
    [new RegExp(`describe ${ADMIN} .*--format=json`), ok(ADMIN_JSON)],
    [new RegExp(`describe ${GATEWAY} .*--format=json`), ok(GATEWAY_JSON)],
    [new RegExp(`describe ${PROXY} .*--format=json`), ok(PROXY_JSON)],
    [new RegExp(`describe ${GCP_PROXY} .*--format=json`), ok(GCP_PROXY_JSON)],
    [/describe (\S+) .*status\.url/, (l) => ok(`https://${l.split(" ")[3]}-xyz.a.run.app\n`)],
    [
      /^run jobs describe caelo-production-(audit|audit-run|import|capture|render) .*containers\[0\]\.image/,
      ok(`${OLD_ADMIN_IMAGE}\n`),
    ],
    // Epic #1872 — the admin's subnet (Private Google Access on, as both
    // stacks create it), no Cloud Router, no render deny rule yet.
    [
      /^compute networks subnets describe caelo-production-subnet /,
      ok(
        JSON.stringify({
          name: "caelo-production-subnet",
          network:
            "https://www.googleapis.com/compute/v1/projects/acme/global/networks/caelo-production-vpc",
          privateIpGoogleAccess: true,
        }),
      ),
    ],
    [/^compute routers list /, ok("[]")],
    [/^compute firewall-rules list .*caelo-production-render-deny-private/, ok("[]")],
    [/^sql instances list/, ok(`${SQL}\n`)],
    [/^sql instances describe /, ok(SQL_INSTANCE_JSON)],
    [/^sql backups list/, ok(`${BACKUP_ID}\n`)],
    [
      /^secrets describe caelo-production-postgres-password .*json/,
      ok('{"replication":{"automatic":{}}}'),
    ],
    [/^secrets versions list/, ok("projects/acme/secrets/x/versions/1\n")],
    [/^secrets versions access/, ok("stored-password")],
    [/^secrets describe/, ok("name\n")],
    [/^projects describe/, ok("42\n")],
    [/^auth print-access-token/, ok("ya29.token\n")],
  ];
  const calls: string[] = [];
  const run: GcloudRunner = async (args) => {
    const line = args.join(" ");
    calls.push(line);
    events.push(`gcloud ${line}`);
    const rule = rules.find(([re]) => re.test(line));
    if (!rule) return ok("{}");
    const answer = rule[1];
    return typeof answer === "function" ? answer(line) : answer;
  };
  return { run, calls };
}

/**
 * Cloud SQL Admin API: every operation is done at once. Firebase Hosting: the
 * staging host's DNS already points at the staging site.
 */
const http: HttpFetch = async () => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({
      name: "op-1",
      status: "DONE",
      hostState: "HOST_ACTIVE",
      ownershipState: "OWNERSHIP_ACTIVE",
    }),
});

function recordingReporter() {
  const lines: string[] = [];
  const reporter: UpgradeReporter = {
    step: (label) => {
      lines.push(`step: ${label}`);
      return {
        done: (m) => lines.push(`done: ${m}`),
        failed: (m) => lines.push(`failed: ${m}`),
        warned: (m) => lines.push(`warned: ${m}`),
        progress: (m) => lines.push(`progress: ${m}`),
      };
    },
    info: (m) => lines.push(`info: ${m}`),
    warn: (m) => lines.push(`warn: ${m}`),
    error: (m) => lines.push(`error: ${m}`),
    success: (m) => lines.push(`success: ${m}`),
  };
  return { reporter, lines };
}

function fakeHealth(events: string[], deep: HealthOutcome = { ok: true, detail: "fine" }) {
  const probe: HealthProbe = {
    baseline: async () => {
      events.push("health baseline");
      return { ok: true, detail: "reachable" };
    },
    deep: async (expect) => {
      events.push(`health deep ${expect.version ?? "-"}`);
      return deep;
    },
  };
  return probe;
}

const noSleep = async () => {};

const TARGET: GcpUpgradeTarget = {
  provider: "gcp-firebase",
  projectId: "acme",
  region: "europe-west1",
  env: "production",
  domain: "acme.com",
  stagingHost: "staging.acme.com",
  ownerEmail: "owner@acme.com",
  targetTag: "0.11.0",
  infraContractVersion: 1,
  skipVerify: false,
  skipHealthCheck: false,
  credentials: "operator",
};

/** The same install on the `gcp` provider (load balancer + URL map). */
const GCP_TARGET: GcpUpgradeTarget = { ...TARGET, provider: "gcp" };

function upgradeDeps(
  events: string[],
  opts: { overrides?: [RegExp, Answer][]; deep?: HealthOutcome } = {},
) {
  const gcloud = fakeInstall(events, opts.overrides);
  const { reporter, lines } = recordingReporter();
  const recorded: { digests: unknown[]; contract: number[] } = { digests: [], contract: [] };
  const deps: GcpUpgradeDeps = {
    run: gcloud.run,
    reporter,
    sleep: noSleep,
    http,
    resolveImages: async () => ({ ok: true, images: IMAGES }),
    verifyImages: async () => {
      events.push("verify images");
      return true;
    },
    migrate: async (imageRef) => {
      events.push(`migrate ${imageRef}`);
      return { ok: true };
    },
    healthProbe: async () => ({ ok: true, probe: fakeHealth(events, opts.deep) }),
    resolveOpsImage: async () => `registry/ops@sha256:${"c".repeat(64)}`,
    recordDigests: async (d) => {
      events.push("record digests");
      recorded.digests.push(d);
    },
    recordInfraContractVersion: (v) => {
      events.push("record contract");
      recorded.contract.push(v);
    },
    now: () => new Date("2026-10-13T10:00:00Z"),
  };
  return { deps, calls: gcloud.calls, lines, recorded };
}

/** Calls that change IAM, service accounts, secrets or APIs — converge-only. */
const CONVERGE_WRITE =
  /add-iam-policy-binding|remove-iam-policy-binding|set-iam-policy|service-accounts create|secrets create|secrets versions add|services enable|roles create|roles update|roles undelete|firewall-rules delete|users assign-roles/;
/** Calls that move a service or run migrations — app-roll-only. */
const APP_ROLL_WRITE =
  /^run services update |^run services update-traffic|jobs execute caelo-migrate|^run jobs update caelo-production-(audit|audit-run|import|capture|render) /;
/** Any gcloud call that changes something. */
const ANY_WRITE =
  /\b(create|update|update-traffic|delete|add-iam-policy-binding|remove-iam-policy-binding|set-iam-policy|execute|enable|add|restore)\b/;

/**
 * #1328 — the only writes allowed before the backup: the gateway's account
 * and the CLI-generated secrets an older install lacks (#1682), the
 * MCP-Auth-Proxy's account, its secretAccessor on its two secrets, and the
 * services an older install lacks (mcp-auth-proxy-setup.ts), with the
 * staging gateway's read of its own visitor-AI (#1654) and mail key (#1896).
 * Additive; nothing serves on them.
 */
const PRE_PLAN_WRITE =
  /^(iam service-accounts create caelo-production-(gateway-sa|mcp-proxy-sa|stg-gw-sa) |secrets (create|versions add) caelo-production-\S+ |secrets add-iam-policy-binding caelo-production-(mcp-oauth-seal-key|operator-oauth-client) .*--member=serviceAccount:caelo-production-mcp-proxy-sa@|secrets add-iam-policy-binding caelo-production-(public-staging-role-password|visitor-ai-staging-key|gateway-mail-staging-key) .*--member=serviceAccount:caelo-production-stg-gw-sa@|storage buckets (create|add-iam-policy-binding) gs:\/\/acme-caelo-production-staging |run services replace |run deploy caelo-production-(mcp-auth-proxy|staging-gateway) |run services add-iam-policy-binding caelo-production-staging-gateway .*--member=allUsers )/;

const indexOf = (events: string[], pattern: RegExp): number => {
  const i = events.findIndex((e) => pattern.test(e));
  if (i < 0) throw new Error(`no event matches ${pattern}:\n${events.join("\n")}`);
  return i;
};

/**
 * #1682 — Secret Manager as on an install that predates the secrets `names`:
 * each is missing until `secrets create` makes it, and a grant on a missing
 * one answers 404, as gcloud does.
 */
function secretsMissing(names: readonly string[]): [RegExp, Answer][] {
  const ids = names.map((n) => `caelo-production-${n}`).join("|");
  const created = new Set<string>();
  const secretOf = (line: string) => line.split(" ")[line.startsWith("secrets versions") ? 3 : 2];
  const known = (line: string, answer: GcloudResult): GcloudResult =>
    created.has(secretOf(line) as string)
      ? answer
      : fail(
          `ERROR: (gcloud.secrets) Status code: 404. Secret [projects/42/secrets/${secretOf(line)}] not found.`,
        );
  return [
    [
      new RegExp(`^secrets create (${ids}) `),
      (l) => {
        created.add(secretOf(l) as string);
        return ok("");
      },
    ],
    [new RegExp(`^secrets describe (${ids}) `), (l) => known(l, ok("name\n"))],
    [
      new RegExp(`^secrets versions list (${ids}) `),
      (l) => known(l, ok(`projects/42/secrets/${secretOf(l)}/versions/1\n`)),
    ],
    [new RegExp(`^secrets add-iam-policy-binding (${ids}) `), (l) => known(l, ok("{}"))],
  ];
}

describe("upgradeGcpInstall — converge, then app-roll", () => {
  it("takes the backup first, migrates before rolling, checks health, records the digests", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);

    const backup = indexOf(events, /^gcloud sql backups create/);
    const firstConvergeWrite =
      backup + indexOf(events.slice(backup), /^gcloud .*(add-iam-policy-binding|secrets create)/);
    const baseline = indexOf(events, /^health baseline/);
    const migrate = indexOf(events, /^migrate registry\/admin@/);
    const adminRoll = indexOf(events, new RegExp(`^gcloud run services update ${ADMIN} `));
    const gatewayRoll = indexOf(events, new RegExp(`^gcloud run services update ${GATEWAY} `));
    const proxyRoll = indexOf(events, new RegExp(`^gcloud run services update ${PROXY} `));
    const deep = indexOf(events, /^health deep 0\.11\.0/);
    const digests = indexOf(events, /^record digests/);

    // Before the backup only the additive pre-plan step writes (#1328, #1682).
    for (const e of events.slice(0, backup)) expect(e).not.toMatch(/^(migrate|record)/);
    for (const e of events.slice(0, backup).filter((e) => e.startsWith("gcloud "))) {
      const call = e.slice("gcloud ".length);
      if (ANY_WRITE.test(call)) expect(call).toMatch(PRE_PLAN_WRITE);
    }
    expect(backup).toBeLessThan(firstConvergeWrite);
    expect(firstConvergeWrite).toBeLessThan(baseline);
    expect(baseline).toBeLessThan(migrate);
    expect(migrate).toBeLessThan(adminRoll);
    expect(adminRoll).toBeLessThan(gatewayRoll);
    // The proxy rolls last: on gcp-firebase it forwards to the new gateway.
    expect(gatewayRoll).toBeLessThan(proxyRoll);
    expect(proxyRoll).toBeLessThan(deep);
    expect(deep).toBeLessThan(digests);
    expect(recorded.digests).toEqual([DIGEST]);
    expect(lines).toContain(`done: Pre-upgrade backup ${BACKUP_ID} of ${SQL} taken`);
  });

  it("an install without the secrets a release adds gets them before anything is granted on them (#1682)", async () => {
    // caelo-cms.com updating 0.12.6 → 0.12.11: the staging gateway's grant
    // on its visitor-AI key ran in the pre-flight, the key was created after
    // the backup, and every update stopped on a 404. #1896's gateway mail
    // keys are added the same way.
    const added = [
      "visitor-ai-key",
      "visitor-ai-staging-key",
      "gateway-mail-key",
      "gateway-mail-staging-key",
    ];
    for (const target of [TARGET, GCP_TARGET]) {
      const events: string[] = [];
      const { deps } = upgradeDeps(events, { overrides: secretsMissing(added) });
      expect(await upgradeGcpInstall(target, deps)).toBe(true);
      const backup = indexOf(events, /^gcloud sql backups create/);
      for (const name of added) {
        const created = indexOf(
          events,
          new RegExp(`^gcloud secrets create caelo-production-${name} `),
        );
        const granted = indexOf(
          events,
          new RegExp(`^gcloud secrets add-iam-policy-binding caelo-production-${name} `),
        );
        expect(created).toBeLessThan(granted);
        expect(created).toBeLessThan(backup);
      }
    }
  });

  it("sets up the upgrader job after migrations, before operator access keeps its caelo-mcp grant (#696)", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(lines).toContain(
      "done: Upgrader job ready (the Owner can install updates from the admin)",
    );
    const migrate = indexOf(events, /^migrate /);
    const upgrader = indexOf(events, /^gcloud run jobs deploy caelo-production-upgrader /);
    const opAccess = indexOf(
      events,
      /^gcloud run jobs deploy caelo-production-operator-access-sync /,
    );
    expect(migrate < upgrader && upgrader < opAccess).toBe(true);
    expect(events[upgrader]).toContain(`--image=registry/ops@sha256:${"c".repeat(64)}`);
    expect(events[opAccess]).toContain(
      "CAELO_OPERATOR_ACCESS_MCP_SIGNERS=serviceAccount:caelo-production-upgrader@acme.iam.gserviceaccount.com",
    );
  });

  it("sets up the quality-audit job on the CURRENT admin image before the roll, then moves it with the admin (#875)", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const deploy = indexOf(events, /^gcloud run jobs deploy caelo-production-audit /);
    const adminRoll = indexOf(events, new RegExp(`^gcloud run services update ${ADMIN} `));
    const move = indexOf(events, /^gcloud run jobs update caelo-production-audit /);
    const deep = indexOf(events, /^health deep/);
    expect(events[deploy]).toContain(`--image=${OLD_ADMIN_IMAGE}`);
    expect(deploy < adminRoll && adminRoll < move && move < deep).toBe(true);
    expect(events[move]).toContain(`--image=${IMAGES.admin.imageRef}`);
    expect(lines).toContain("done: Quality-audit job ready (Stage audits run in parallel)");
  });

  it("a failed audit-job setup leaves the converge incomplete and the admin's audit env untouched", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [[/^run jobs deploy caelo-production-audit/, fail("PERMISSION_DENIED")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Quality-audit job not set up"))).toBe(true);
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_AUDIT_JOB=/.test(e)),
    ).toBe(false);
  });

  it("#1359 — sets up the quality-audit runner after the audit job, keeps it on IAP, tells the admin, then moves it with the admin", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const lighthouseJob = indexOf(events, /^gcloud run jobs deploy caelo-production-audit /);
    const runGrant = indexOf(
      events,
      /^gcloud run jobs add-iam-policy-binding caelo-production-audit .*--member=serviceAccount:caelo-production-audit-run@acme\.iam\.gserviceaccount\.com --role=roles\/run\.jobsExecutorWithOverrides/,
    );
    const deploy = indexOf(events, /^gcloud run jobs deploy caelo-production-audit-run /);
    const iap = indexOf(
      events,
      /^gcloud iap web add-iam-policy-binding .*--member=serviceAccount:caelo-production-audit-run@acme\.iam\.gserviceaccount\.com/,
    );
    const opAccess = indexOf(
      events,
      /^gcloud run jobs deploy caelo-production-operator-access-sync /,
    );
    const adminRoll = indexOf(events, new RegExp(`^gcloud run services update ${ADMIN} `));
    const move = indexOf(events, /^gcloud run jobs update caelo-production-audit-run /);
    expect(lighthouseJob < runGrant && runGrant < deploy).toBe(true);
    expect(iap < opAccess && opAccess < adminRoll && adminRoll < move).toBe(true);
    expect(events[deploy]).toContain(`--image=${OLD_ADMIN_IMAGE}`);
    expect(events[deploy]).toContain(
      "--service-account=caelo-production-audit-run@acme.iam.gserviceaccount.com",
    );
    expect(events[move]).toContain(`--image=${IMAGES.admin.imageRef}`);
    expect(events[opAccess]).toContain(
      "CAELO_OPERATOR_ACCESS_IAP_SERVICE_ACCOUNTS=caelo-production-scheduler@acme.iam.gserviceaccount.com,caelo-production-audit-run@acme.iam.gserviceaccount.com",
    );
    expect(events[adminRoll]).toContain(
      "CAELO_AUDIT_RUNNER_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-audit-run",
    );
    expect(events[adminRoll]).toContain(
      "CAELO_AUDIT_RUNNER_SERVICE_ACCOUNT=caelo-production-audit-run@acme.iam.gserviceaccount.com",
    );
    expect(lines).toContain("done: Quality-audit runner ready (Stage audits run in their own job)");
  });

  it("#1359 — a failed runner setup leaves the converge incomplete, the admin's runner env untouched, and an earlier runner on IAP", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [[/^run jobs deploy caelo-production-audit-run/, fail("PERMISSION_DENIED")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Quality-audit runner not set up"))).toBe(true);
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_AUDIT_RUNNER_JOB=/.test(e)),
    ).toBe(false);
    // Its account exists from this run's earlier steps: the sync keeps it.
    const opAccess = indexOf(
      events,
      /^gcloud run jobs deploy caelo-production-operator-access-sync /,
    );
    expect(events[opAccess]).toContain("caelo-production-audit-run@acme.iam.gserviceaccount.com");
  });

  it("#1360 — sets up the site-import crawler with no grant beyond reporting, keeps it on IAP, tells the admin, then moves it with the admin", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const crawler = "caelo-production-import@acme.iam.gserviceaccount.com";
    const deploy = indexOf(events, /^gcloud run jobs deploy caelo-production-import /);
    const iap = indexOf(
      events,
      /^gcloud iap web add-iam-policy-binding .*--member=serviceAccount:caelo-production-import@acme\.iam\.gserviceaccount\.com/,
    );
    const opAccess = indexOf(
      events,
      /^gcloud run jobs deploy caelo-production-operator-access-sync /,
    );
    const adminRoll = indexOf(events, new RegExp(`^gcloud run services update ${ADMIN} `));
    const move = indexOf(events, /^gcloud run jobs update caelo-production-import /);
    expect(iap < opAccess && opAccess < adminRoll && adminRoll < move).toBe(true);
    expect(events[deploy]).toContain(`--image=${OLD_ADMIN_IMAGE}`);
    expect(events[deploy]).toContain(`--service-account=${crawler}`);
    expect(events[move]).toContain(`--image=${IMAGES.admin.imageRef}`);
    // The crawler starts no job and reads no bucket: the admin renders.
    expect(
      events.some(
        (e) =>
          e.includes(`--member=serviceAccount:${crawler}`) &&
          /(run jobs|storage buckets) add-iam-policy-binding/.test(e),
      ),
    ).toBe(false);
    expect(events[opAccess]).toContain(crawler);
    expect(events[adminRoll]).toContain(
      "CAELO_IMPORT_CRAWL_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-import",
    );
    expect(events[adminRoll]).toContain(`CAELO_IMPORT_CRAWL_SERVICE_ACCOUNT=${crawler}`);
    expect(lines).toContain(
      "done: Site-import crawler ready (site imports crawl in their own job)",
    );
  });

  it("#1360 — a failed crawler setup leaves the converge incomplete and the admin's crawler env untouched", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [[/^run jobs deploy caelo-production-import/, fail("PERMISSION_DENIED")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Site-import crawler not set up"))).toBe(true);
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_IMPORT_CRAWL_JOB=/.test(e)),
    ).toBe(false);
  });

  it("#1574 — sets up the build carrier with no grant beyond reporting, keeps it on IAP, tells the admin, then moves it with the admin", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const carrier = "caelo-production-build@acme.iam.gserviceaccount.com";
    const deploy = indexOf(events, /^gcloud run jobs deploy caelo-production-build /);
    const iap = indexOf(
      events,
      /^gcloud iap web add-iam-policy-binding .*--member=serviceAccount:caelo-production-build@acme\.iam\.gserviceaccount\.com/,
    );
    const opAccess = indexOf(
      events,
      /^gcloud run jobs deploy caelo-production-operator-access-sync /,
    );
    const adminRoll = indexOf(events, new RegExp(`^gcloud run services update ${ADMIN} `));
    const move = indexOf(events, /^gcloud run jobs update caelo-production-build /);
    expect(iap < opAccess && opAccess < adminRoll && adminRoll < move).toBe(true);
    expect(events[deploy]).toContain(`--image=${OLD_ADMIN_IMAGE}`);
    expect(events[deploy]).toContain(`--service-account=${carrier}`);
    expect(events[move]).toContain(`--image=${IMAGES.admin.imageRef}`);
    // The carrier starts no job and reads no bucket: the build is the admin's.
    expect(
      events.some(
        (e) =>
          e.includes(`--member=serviceAccount:${carrier}`) &&
          /(run jobs|storage buckets) add-iam-policy-binding/.test(e),
      ),
    ).toBe(false);
    expect(events[opAccess]).toContain(carrier);
    expect(events[adminRoll]).toContain(
      "CAELO_BUILD_CARRIER_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-build",
    );
    expect(events[adminRoll]).toContain(`CAELO_BUILD_CARRIER_SERVICE_ACCOUNT=${carrier}`);
    expect(lines).toContain("done: Build carrier ready (a build nobody waits for still ends)");
  });

  it("#1574 — a failed carrier setup leaves the converge incomplete and the admin's carrier env untouched", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [[/^run jobs deploy caelo-production-build/, fail("PERMISSION_DENIED")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Build carrier not set up"))).toBe(true);
    expect(
      events.some((e) =>
        /services update caelo-production-admin.*CAELO_BUILD_CARRIER_JOB=/.test(e),
      ),
    ).toBe(false);
  });

  it("epic #1644 — creates the collection stores, then the index job that writes the staging one, keeps it on IAP, tells the admin and both gateways", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events, {
      overrides: [
        [/^storage buckets describe gs:\/\/acme-caelo-production-coll-/, fail("NOT_FOUND: 404")],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const index = "caelo-production-index@acme.iam.gserviceaccount.com";
    const created = indexOf(
      events,
      /^gcloud storage buckets create gs:\/\/acme-caelo-production-coll-staging /,
    );
    const exclusion = indexOf(
      events,
      /^gcloud logging sinks update _Default .*--add-exclusion=\^;\^name=caelo-production-visitor-queries;/,
    );
    const write = indexOf(
      events,
      new RegExp(
        `^gcloud storage buckets add-iam-policy-binding gs://acme-caelo-production-coll-staging --member=serviceAccount:${index} --role=roles/storage\\.objectCreator`,
      ),
    );
    const deploy = indexOf(events, /^gcloud run jobs deploy caelo-production-index /);
    const opAccess = indexOf(
      events,
      /^gcloud run jobs deploy caelo-production-operator-access-sync /,
    );
    const adminRoll = indexOf(events, new RegExp(`^gcloud run services update ${ADMIN} `));
    const gatewayRoll = indexOf(events, new RegExp(`^gcloud run services update ${GATEWAY} `));
    const move = indexOf(events, /^gcloud run jobs update caelo-production-index /);
    expect(created < exclusion && exclusion < write && write < deploy).toBe(true);
    expect(deploy < opAccess && opAccess < adminRoll && adminRoll < move).toBe(true);
    expect(events[opAccess]).toContain(index);
    expect(events[adminRoll]).toContain(
      "CAELO_COLLECTION_INDEX_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-index",
    );
    expect(events[adminRoll]).toContain(
      "CAELO_COLLECTIONS_STAGING_STORE=gs://acme-caelo-production-coll-staging",
    );
    expect(events[adminRoll]).toContain(
      "CAELO_COLLECTIONS_LIVE_STORE=gs://acme-caelo-production-coll-live",
    );
    // The live gateway learns the live store and nothing of staging.
    expect(events[gatewayRoll]).toContain(
      "CAELO_COLLECTIONS_LIVE_STORE=gs://acme-caelo-production-coll-live",
    );
    expect(events[gatewayRoll]).not.toContain("coll-staging");
    // #1646 — and the plugin batch job, which holds the shared line only.
    const batch = "caelo-production-plugin-batch@acme.iam.gserviceaccount.com";
    expect(
      indexOf(events, /^gcloud run jobs deploy caelo-production-plugin-batch /),
    ).toBeGreaterThan(-1);
    expect(
      events.some(
        (e) =>
          e.includes(`--member=serviceAccount:${batch}`) &&
          /(run jobs|storage buckets) add-iam-policy-binding/.test(e),
      ),
    ).toBe(false);
    expect(events[opAccess]).toContain(batch);
    expect(events[adminRoll]).toContain(`CAELO_PLUGIN_BATCH_SERVICE_ACCOUNT=${batch}`);
    expect(lines).toContain(
      "done: Collection stores ready (each gateway reads only its own index)",
    );
    expect(lines).toContain(
      "done: Collection index job ready (a Stage's plugin indexes build in their own job)",
    );
  });

  it("epic #1644 — failed collection stores skip the index job and leave every collection env untouched", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [
        [/^storage buckets describe gs:\/\/acme-caelo-production-coll-/, fail("NOT_FOUND: 404")],
        [
          /^storage buckets create gs:\/\/acme-caelo-production-coll-staging/,
          fail("PERMISSION_DENIED"),
        ],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Collection stores not set up"))).toBe(true);
    expect(events.some((e) => e.startsWith("gcloud run jobs deploy caelo-production-index "))).toBe(
      false,
    );
    expect(events.some((e) => /services update .*CAELO_COLLECTION/.test(e))).toBe(false);
    // The other reporting jobs are untouched by it.
    expect(
      events.some((e) => e.startsWith("gcloud run jobs deploy caelo-production-plugin-batch ")),
    ).toBe(true);
  });

  it("sets up the capture job on the CURRENT admin image before the roll, then moves it with the admin (#1217)", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const deploy = indexOf(events, /^gcloud run jobs deploy caelo-production-capture /);
    const adminRoll = indexOf(events, new RegExp(`^gcloud run services update ${ADMIN} `));
    const move = indexOf(events, /^gcloud run jobs update caelo-production-capture /);
    const deep = indexOf(events, /^health deep/);
    expect(events[deploy]).toContain(`--image=${OLD_ADMIN_IMAGE}`);
    expect(deploy < adminRoll && adminRoll < move && move < deep).toBe(true);
    expect(events[move]).toContain(`--image=${IMAGES.admin.imageRef}`);
    expect(events[adminRoll]).toContain(
      "CAELO_CAPTURE_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-capture",
    );
    expect(lines).toContain("done: Capture job ready (screenshots run outside the admin)");
  });

  it("a failed capture-job setup leaves the converge incomplete and the admin's capture env untouched", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [[/^run jobs deploy caelo-production-capture/, fail("PERMISSION_DENIED")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Capture job not set up"))).toBe(true);
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_CAPTURE_JOB=/.test(e)),
    ).toBe(false);
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_CAPTURE_BUCKET=/.test(e)),
    ).toBe(false);
  });

  it("sets up the render job on the CURRENT admin image before the roll, then moves it with the admin (#1872)", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const deploy = indexOf(events, /^gcloud run jobs deploy caelo-production-render /);
    const adminRoll = indexOf(events, new RegExp(`^gcloud run services update ${ADMIN} `));
    const move = indexOf(events, /^gcloud run jobs update caelo-production-render /);
    const deep = indexOf(events, /^health deep/);
    expect(events[deploy]).toContain(`--image=${OLD_ADMIN_IMAGE}`);
    expect(deploy < adminRoll && adminRoll < move && move < deep).toBe(true);
    // All its traffic goes through the admin's subnet, where the deny rule
    // is in place before the job is.
    expect(events[deploy]).toContain("--network=caelo-production-vpc");
    expect(events[deploy]).toContain("--subnet=caelo-production-subnet");
    expect(events[deploy]).toContain("--vpc-egress=all-traffic");
    const rule = indexOf(
      events,
      /^gcloud compute firewall-rules create caelo-production-render-deny-private .*--network=caelo-production-vpc/,
    );
    expect(rule).toBeGreaterThan(-1);
    expect(rule).toBeLessThan(deploy);
    // The app-roll moves the image only: the network stays as set up.
    expect(events[move]).not.toContain("--network");
    expect(events[move]).toContain(`--image=${IMAGES.admin.imageRef}`);
    expect(events[adminRoll]).toContain(
      "CAELO_RENDER_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-render",
    );
    expect(events[adminRoll]).toContain("CAELO_PIPELINE_BUCKET=acme-caelo-production-pipeline");
    expect(lines).toContain("done: Render job ready (large Stages render in its tasks)");
    // The bucket's grants come before the job that uses them.
    const grant = indexOf(
      events,
      /^gcloud storage buckets add-iam-policy-binding gs:\/\/acme-caelo-production-pipeline .*caelo-production-render@/,
    );
    expect(grant).toBeGreaterThan(-1);
    expect(grant).toBeLessThan(deploy);
  });

  it("a failed render-job setup leaves the converge incomplete and the admin's render env untouched", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [[/^run jobs deploy caelo-production-render/, fail("PERMISSION_DENIED")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Render job not set up"))).toBe(true);
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_RENDER_JOB=/.test(e)),
    ).toBe(false);
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_PIPELINE_BUCKET=/.test(e)),
    ).toBe(false);
  });

  it("#1140 — sets up the scheduler tick before operator access keeps its account on IAP, and tells the admin whom to trust", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall({ ...TARGET, schedulerIntervalMinutes: 2 }, deps)).toBe(true);
    const workflow = indexOf(events, /^gcloud workflows deploy caelo-production-scheduler-tick /);
    const schedule = indexOf(
      events,
      /^gcloud scheduler jobs (create|update) http caelo-production-scheduler-tick /,
    );
    const opAccess = indexOf(
      events,
      /^gcloud run jobs deploy caelo-production-operator-access-sync /,
    );
    const adminRoll = indexOf(events, new RegExp(`^gcloud run services update ${ADMIN} `));
    expect(workflow < schedule && schedule < opAccess && opAccess < adminRoll).toBe(true);
    expect(events[schedule]).toContain("--schedule=*/2 * * * *");
    expect(events[schedule]).toContain(
      "--oauth-service-account-email=caelo-production-scheduler@acme.iam.gserviceaccount.com",
    );
    expect(events[opAccess]).toContain(
      "CAELO_OPERATOR_ACCESS_IAP_SERVICE_ACCOUNTS=caelo-production-scheduler@acme.iam.gserviceaccount.com",
    );
    expect(events[adminRoll]).toContain(
      "CAELO_SCHEDULER_SERVICE_ACCOUNT=caelo-production-scheduler@acme.iam.gserviceaccount.com",
    );
    expect(lines).toContain("done: Scheduler tick ready (every 2 min)");
  });

  it("#1140 — a failed scheduler setup leaves the converge incomplete and the admin's trust env untouched", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [
        [/^workflows deploy caelo-production-scheduler-tick/, fail("PERMISSION_DENIED")],
        [/^iam service-accounts describe caelo-production-scheduler@/, fail("NOT_FOUND")],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Scheduler tick not set up"))).toBe(true);
    expect(
      events.some((e) =>
        /services update caelo-production-admin.*CAELO_SCHEDULER_SERVICE_ACCOUNT=/.test(e),
      ),
    ).toBe(false);
    expect(
      events.some((e) =>
        /^gcloud scheduler jobs (create|update) http caelo-production-scheduler-tick/.test(e),
      ),
    ).toBe(false);
  });

  it("#1140 — refuses an out-of-range interval in install.json without touching the scheduler", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall({ ...TARGET, schedulerIntervalMinutes: 60 }, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("between 1 and 15"))).toBe(true);
    expect(events.some((e) => /^gcloud workflows deploy/.test(e))).toBe(false);
  });

  it("an unreadable audit job is reported as an error, not as a missing job, and is not moved", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events, {
      overrides: [
        [
          /^run jobs describe caelo-production-audit .*containers\[0\]\.image/,
          fail("PERMISSION_DENIED"),
        ],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(
      lines.some((l) => l.includes("Could not read the quality-audit job (PERMISSION_DENIED)")),
    ).toBe(true);
    expect(lines.some((l) => l.includes("has no quality-audit job yet"))).toBe(false);
    expect(events.some((e) => /^gcloud run jobs update caelo-production-audit /.test(e))).toBe(
      false,
    );
  });

  it("a missing audit job is reported as missing", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events, {
      overrides: [
        [
          /^run jobs describe caelo-production-audit .*containers\[0\]\.image/,
          fail(
            "ERROR: (gcloud.run.jobs.describe) Cannot find job [caelo-production-audit]. NOT_FOUND",
          ),
        ],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(lines.some((l) => l.includes("has no quality-audit job yet"))).toBe(true);
  });

  it("without an ops image the upgrader step fails, the roll goes on, the converge is incomplete", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, { ...deps, resolveOpsImage: async () => null })).toBe(
      true,
    );
    expect(events.some((e) => /jobs deploy caelo-production-upgrader/.test(e))).toBe(false);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Upgrader job not set up"))).toBe(true);
    // The admin keeps whatever CAELO_UPGRADER_JOB it had.
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_UPGRADER_JOB=/.test(e)),
    ).toBe(false);
  });

  it("verifies the ops image's signature before the upgrader runs it; unverified = not set up", async () => {
    const events: string[] = [];
    const { deps } = upgradeDeps(events);
    const verified: string[] = [];
    expect(
      await upgradeGcpInstall(TARGET, {
        ...deps,
        verifyImages: async (images) => {
          verified.push(...images.map((i) => i.slug));
          return !images.some((i) => i.slug === "ops");
        },
      }),
    ).toBe(true);
    expect(verified).toContain("ops");
    expect(events.some((e) => /jobs deploy caelo-production-upgrader/.test(e))).toBe(false);
  });

  it("a failed upgrader setup keeps an existing upgrader's caelo-mcp signing grant", async () => {
    const events: string[] = [];
    const { deps } = upgradeDeps(events, {
      overrides: [
        [/^run jobs deploy caelo-production-upgrader/, fail("transient")],
        [/^iam service-accounts describe caelo-production-upgrader@/, ok("x\n")],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const opAccess = indexOf(
      events,
      /^gcloud run jobs deploy caelo-production-operator-access-sync /,
    );
    expect(events[opAccess]).toContain(
      "CAELO_OPERATOR_ACCESS_MCP_SIGNERS=serviceAccount:caelo-production-upgrader@",
    );
  });

  it("a failed backup stops the upgrade before any change", async () => {
    const events: string[] = [];
    const { deps, calls, lines, recorded } = upgradeDeps(events, {
      overrides: [
        [
          /^sql backups create/,
          fail("ERROR: (gcloud.sql.backups.insert) HTTPError 409: operation in progress"),
        ],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(false);

    // Only the additive pre-plan grants (#1328) came before it.
    const writes = calls.filter((c) => ANY_WRITE.test(c) && !PRE_PLAN_WRITE.test(c));
    expect(writes).toEqual([
      expect.stringMatching(/^sql backups create --instance caelo-production-pg-abc/),
    ]);
    expect(events.some((e) => /^(migrate|health|record)/.test(e))).toBe(false);
    expect(recorded.digests).toEqual([]);
    expect(
      lines.some((l) => l.startsWith("failed: Pre-upgrade backup failed") && l.includes("409")),
    ).toBe(true);
    expect(lines.some((l) => l.includes("Nothing was changed: no migrations ran"))).toBe(true);
  });

  it("a failed deep health check rolls both services back and prints the restore command", async () => {
    const events: string[] = [];
    const { deps, calls, lines, recorded } = upgradeDeps(events, {
      deep: { ok: false, error: "cms_admin is missing 1 migration(s)" },
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(false);

    const deep = indexOf(events, /^health deep/);
    const rollbacks = events
      .slice(deep)
      .filter((e) => e.includes("update-traffic") && e.includes("--to-revisions"));
    // Newest first: the proxy (back to the gateway release it was), the
    // staging gateway (#1330), the gateway, the admin.
    expect(rollbacks).toEqual([
      expect.stringContaining(
        `${PROXY} --region europe-west1 --project acme --to-revisions ${PROXY}-00001-old=100`,
      ),
      expect.stringContaining(
        `${STAGING} --region europe-west1 --project acme --to-revisions ${STAGING}-00001-old=100`,
      ),
      expect.stringContaining(
        `${GATEWAY} --region europe-west1 --project acme --to-revisions ${GATEWAY}-00001-old=100`,
      ),
      expect.stringContaining(
        `${ADMIN} --region europe-west1 --project acme --to-revisions ${ADMIN}-00001-old=100`,
      ),
    ]);
    // The audit job follows the admin back to its prior image (#875).
    const jobBack = events
      .slice(deep)
      .filter((e) => e.startsWith("gcloud run jobs update caelo-production-audit "));
    expect(jobBack).toEqual([expect.stringContaining(`--image=${OLD_ADMIN_IMAGE}`)]);
    // ... and so does the capture job (#1217).
    const captureBack = events
      .slice(deep)
      .filter((e) => e.startsWith("gcloud run jobs update caelo-production-capture "));
    expect(captureBack).toEqual([expect.stringContaining(`--image=${OLD_ADMIN_IMAGE}`)]);
    // ... and the render job (#1872).
    const renderBack = events
      .slice(deep)
      .filter((e) => e.startsWith("gcloud run jobs update caelo-production-render "));
    expect(renderBack).toEqual([expect.stringContaining(`--image=${OLD_ADMIN_IMAGE}`)]);
    expect(recorded.digests).toEqual([]);
    expect(recorded.contract).toEqual([]);
    const restore = `gcloud sql backups restore ${BACKUP_ID} --restore-instance=${SQL} --project=acme`;
    expect(lines.some((l) => l.startsWith("warn:") && l.includes(restore))).toBe(true);
    // The rollback is the end: retired bindings stay until a healthy roll.
    expect(calls.some((c) => c.includes("remove-iam-policy-binding"))).toBe(false);
  });

  it("#883 review: reports rolledBack structurally — true only when every pin back succeeded", async () => {
    const deep = { ok: false as const, error: "cms_admin is missing 1 migration(s)" };
    const back = upgradeDeps([], { deep });
    expect(await upgradeGcpInstallOutcome(TARGET, back.deps)).toEqual({
      ok: false,
      rolledBack: true,
    });

    // The gateway's pin back fails: the previous release does NOT serve.
    const stuck = upgradeDeps([], {
      deep,
      overrides: [[new RegExp(`update-traffic ${GATEWAY} .*--to-revisions`), fail("503")]],
    });
    expect(await upgradeGcpInstallOutcome(TARGET, stuck.deps)).toEqual({
      ok: false,
      rolledBack: false,
    });

    // Nothing rolled (migrations failed): no rollback, so not rolled back.
    const early = upgradeDeps([]);
    expect(
      await upgradeGcpInstallOutcome(TARGET, {
        ...early.deps,
        migrate: async () => ({ ok: false, error: "boom" }),
      }),
    ).toEqual({ ok: false, rolledBack: false });

    expect(await upgradeGcpInstallOutcome(TARGET, upgradeDeps([]).deps)).toEqual({ ok: true });
  });

  it("sets up the converge job as the install's provisioner after the upgrader (#819)", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const upgrader = indexOf(events, /^gcloud run jobs deploy caelo-production-upgrader /);
    const converge = indexOf(events, /^gcloud run jobs deploy caelo-production-converge /);
    expect(upgrader).toBeLessThan(converge);
    expect(events[converge]).toContain(
      "--service-account=caelo-provisioner@acme.iam.gserviceaccount.com",
    );
    expect(events[converge]).toContain(`--image=registry/ops@sha256:${"c".repeat(64)}`);
    expect(lines.some((l) => l.startsWith("done: Converge job ready"))).toBe(true);
  });

  it("a failed converge-job setup leaves the converge incomplete and CAELO_CONVERGE_JOB as it was", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [[/^run jobs deploy caelo-production-converge /, fail("PERMISSION_DENIED")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(recorded.contract).toEqual([]);
    expect(lines.some((l) => l.includes("Converge job not set up"))).toBe(true);
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_CONVERGE_JOB=/.test(e)),
    ).toBe(false);
  });

  it("#1463 — an existing install's gateways reach the budget in the revision that rolls their image", async () => {
    const before = (json: string) => {
      const svc = JSON.parse(json);
      svc.spec.template.metadata.annotations["autoscaling.knative.dev/maxScale"] = "100";
      return ok(JSON.stringify(svc));
    };
    const events: string[] = [];
    const { deps } = upgradeDeps(events, {
      overrides: [
        [new RegExp(`describe ${GATEWAY} .*--format=json`), before(GATEWAY_JSON)],
        [new RegExp(`describe ${STAGING} .*--format=json`), before(STAGING_JSON)],
        // A server with room: only the logins' CONNECTION LIMIT bounds them.
        [
          /^sql instances describe /,
          ok(sqlInstanceJson("db-custom-2-7680", { max_connections: "100" })),
        ],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const roll = (service: string) =>
      events.find((e) => e.startsWith(`gcloud run services update ${service} `)) ?? "";
    expect(roll(GATEWAY)).toContain("--image registry/gateway@");
    expect(roll(GATEWAY)).toContain("--max-instances=10");
    expect(roll(GATEWAY)).toContain("CAELO_DB_PUBLIC_POOL_MAX=2");
    expect(roll(STAGING)).toContain("--image registry/gateway@");
    expect(roll(STAGING)).toContain("--max-instances=1");
    expect(roll(STAGING)).toContain("CAELO_DB_PUBLIC_POOL_MAX=2");
    // The proxy opens no database connection: the budget does not size it.
    expect(roll(PROXY)).not.toContain("--max-instances");
    expect(roll(PROXY)).not.toContain("CAELO_DB_PUBLIC_POOL_MAX");
  });

  describe("#1772 — an existing install's admin reaches the budget in the revision that rolls its image", () => {
    /** A service as an install runs it: scaling annotations, extra env and labels set on it. */
    const serviceWith = (
      base: string,
      set: {
        readonly maxScale?: number;
        readonly minScale?: number;
        readonly serviceMinScale?: number;
        readonly env?: { name: string; value: string }[];
        readonly labels?: Record<string, string>;
      },
    ) => {
      const svc = JSON.parse(base);
      const annotations = svc.spec.template.metadata.annotations;
      if (set.maxScale !== undefined) {
        annotations["autoscaling.knative.dev/maxScale"] = String(set.maxScale);
      }
      if (set.minScale !== undefined) {
        annotations["autoscaling.knative.dev/minScale"] = String(set.minScale);
      }
      if (set.serviceMinScale !== undefined) {
        svc.metadata.annotations["run.googleapis.com/minScale"] = String(set.serviceMinScale);
      }
      svc.spec.template.spec.containers[0].env.push(...(set.env ?? []));
      if (set.labels) svc.metadata.labels = set.labels;
      return ok(JSON.stringify(svc));
    };
    const adminWith = (maxScale: number | null, env: { name: string; value: string }[] = []) =>
      serviceWith(ADMIN_JSON, { ...(maxScale === null ? {} : { maxScale }), env });
    const pools = (pool: number, publicPool = 4) => [
      { name: "CAELO_DB_POOL_MAX", value: String(pool) },
      { name: "CAELO_DB_PUBLIC_POOL_MAX", value: String(publicPool) },
    ];
    const describeAdmin = new RegExp(`describe ${ADMIN} .*--format=json`);
    const describeGateway = new RegExp(`describe ${GATEWAY} .*--format=json`);
    const sqlIs = (tier: string) =>
      [/^sql instances describe /, ok(sqlInstanceJson(tier, STACK_FLAGS))] as const;
    const rollOf = (events: string[], service: string) =>
      events.find((e) => e.startsWith(`gcloud run services update ${service} `)) ?? "";
    const STACK_FLAGS = { max_connections: "100", "cloudsql.iam_authentication": "on" };
    /** What an update leaves on a db-f1-micro: the values and their records. */
    const F1_MICRO_ADMIN = {
      maxScale: 1,
      env: pools(4),
      labels: {
        "caelo-budget-max-instances": "1",
        "caelo-budget-pool": "4",
        "caelo-budget-public-pool": "4",
      },
    } as const;
    const F1_MICRO_GATEWAY = {
      maxScale: 6,
      labels: { "caelo-budget-max-instances": "6" },
    } as const;

    it("an install from before #1254 on a db-f1-micro: one instance, pools of 4 and 4", async () => {
      // searchVIU, 2026-12-01: no pool env (Bun's 10 per pool), maxScale 5.
      // 32 cms_admin connections were open; the database swapped.
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, { overrides: [[describeAdmin, adminWith(5)]] });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      const admin = rollOf(events, ADMIN);
      expect(admin).toContain("--image registry/admin@");
      expect(admin).toContain("--max-instances=1");
      expect(admin).toMatch(/--update-env-vars=\S*CAELO_DB_POOL_MAX=4,CAELO_DB_PUBLIC_POOL_MAX=4/);
      // The same revision records what Caelo set, for the next update.
      expect(admin).toContain(
        "--update-labels=caelo-budget-max-instances=1,caelo-budget-pool=4,caelo-budget-public-pool=4",
      );
      // It read the server the budget is for, and changed nothing on it.
      expect(events).toContain(`gcloud sql instances describe ${SQL} --project acme --format=json`);
      expect(events.some((e) => /^gcloud sql instances patch/.test(e))).toBe(false);
      // The plan says why.
      expect(lines).toContain(
        "info: admin resources: max instances: 5 → 1 (what db-f1-micro with max_connections 100 holds)",
      );
      expect(lines).toContain("info: admin env CAELO_DB_POOL_MAX: (unset) → 4");
      expect(lines).toContain("info: admin env CAELO_DB_PUBLIC_POOL_MAX: (unset) → 4");
      // … and as the note Settings → Updates shows.
      expect(lines).toContain(
        "warn: this update brings the services to the connection budget of their database server (db-f1-micro, 614 MB, max_connections 100): the admin's maximum: 1 instance (5 before); the admin's cms_admin pool: 4 (none set before, which is 10); the admin's cms_public pool: 4 (none set before, which is 10); the visitor gateway's maximum: 6 instances (none set before, which is Cloud Run's 100). Caelo sets these from the database server's size at every update, so a larger machine type brings more at the next one. A machine type changed in the Google Cloud console stays through every update; running the installer again would plan to move it back (#1859).",
      );
      // … and six of the gateways' ten instances next to that one.
      const gateway = rollOf(events, GATEWAY);
      expect(gateway).toContain("--max-instances=6");
      expect(gateway).toContain("--update-labels=caelo-budget-max-instances=6");
      expect(lines).toContain(
        "info: gateway resources: max instances: (default 100) → 6 (what db-f1-micro with max_connections 100 holds next to the admin)",
      );
      expect(rollOf(events, STAGING)).toContain("--max-instances=1");
      expect(rollOf(events, STAGING)).not.toContain("--update-labels");
    });

    it("a larger tier keeps four instances with pools of 5 (five before #1329 become four)", async () => {
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [[describeAdmin, adminWith(5)], sqlIs("db-custom-2-7680")],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      const admin = rollOf(events, ADMIN);
      expect(admin).toContain("--max-instances=4");
      expect(admin).toMatch(/CAELO_DB_POOL_MAX=5,CAELO_DB_PUBLIC_POOL_MAX=4/);
      // #10 of the review: ten gateway instances are the login's limit, not the tier's.
      expect(lines).toContain(
        "info: gateway resources: max instances: (default 100) → 10 (what the gateway's database login has room for: public_role's CONNECTION LIMIT is 30)",
      );
      // Connections are the limit here: a larger machine type would bring no more.
      expect(lines.some((l) => l.includes("a larger machine type"))).toBe(false);
    });

    it("an install already inside the budget rolls without touching either", async () => {
      // What an earlier update left on a db-f1-micro, records included.
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [
          [describeAdmin, serviceWith(ADMIN_JSON, F1_MICRO_ADMIN)],
          [describeGateway, serviceWith(GATEWAY_JSON, F1_MICRO_GATEWAY)],
        ],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      const admin = rollOf(events, ADMIN);
      expect(admin).toContain("--image registry/admin@");
      expect(admin).not.toContain("--max-instances");
      expect(admin).not.toContain("CAELO_DB_POOL_MAX");
      expect(admin).not.toContain("--update-labels");
      expect(rollOf(events, GATEWAY)).not.toContain("--max-instances");
      expect(rollOf(events, GATEWAY)).not.toContain("--update-labels");
      expect(lines.some((l) => l.includes("resources: max instances: 1 →"))).toBe(false);
      expect(lines.some((l) => l.includes("connection budget"))).toBe(false);
    });

    it("an install an update lowered comes back up once its database is on a larger machine type", async () => {
      // The review's scenario: lowered to one instance on a db-f1-micro; the
      // Owner then moves the instance to a db-custom-1-3840 and updates.
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [
          [describeAdmin, serviceWith(ADMIN_JSON, F1_MICRO_ADMIN)],
          [describeGateway, serviceWith(GATEWAY_JSON, F1_MICRO_GATEWAY)],
          sqlIs("db-custom-1-3840"),
        ],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      const admin = rollOf(events, ADMIN);
      expect(admin).toContain("--max-instances=4");
      // The pool of four instances, not what one could have had alone.
      expect(admin).toMatch(/CAELO_DB_POOL_MAX=5\b/);
      expect(admin).toContain("--update-labels=caelo-budget-max-instances=4,caelo-budget-pool=5");
      expect(rollOf(events, GATEWAY)).toContain("--max-instances=10");
      expect(lines).toContain(
        "warn: this update brings the services to the connection budget of their database server (db-custom-1-3840, 3840 MB, max_connections 100): the admin's maximum: 4 instances (1 before); the admin's cms_admin pool: 5 (4 before); the visitor gateway's maximum: 10 instances (6 before).",
      );
    });

    it("one instance someone set stays one on a larger machine type, with the tier's pool and not all the rest", async () => {
      // After the update lowered it to one, a person keeps one by hand on
      // the larger server (the label says so, or no longer matches).
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [
          [
            describeAdmin,
            serviceWith(ADMIN_JSON, {
              ...F1_MICRO_ADMIN,
              labels: { ...F1_MICRO_ADMIN.labels, "caelo-budget-max-instances": "operator" },
            }),
          ],
          [describeGateway, serviceWith(GATEWAY_JSON, F1_MICRO_GATEWAY)],
          sqlIs("db-custom-1-3840"),
        ],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      const admin = rollOf(events, ADMIN);
      expect(admin).not.toContain("--max-instances");
      // 38 connections would fit the one instance (41 by the connections
      // alone). It gets 5.
      expect(admin).toMatch(/CAELO_DB_POOL_MAX=5\b/);
      expect(admin).not.toContain("CAELO_DB_POOL_MAX=41");
      expect(lines).toContain(
        "warn: this update brings the services to the connection budget of their database server (db-custom-1-3840, 3840 MB, max_connections 100): the admin's cms_admin pool: 5 (4 before); the visitor gateway's maximum: 10 instances (6 before). A value set outside Caelo that the server holds stays as it is.",
      );
    });

    it("says when only the gateway's maximum comes down", async () => {
      // The admin already runs inside the budget; the gateway still has ten.
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [
          [describeAdmin, serviceWith(ADMIN_JSON, F1_MICRO_ADMIN)],
          [describeGateway, serviceWith(GATEWAY_JSON, { maxScale: 10 })],
        ],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      expect(rollOf(events, GATEWAY)).toContain("--max-instances=6");
      expect(lines).toContain(
        "warn: this update brings the services to the connection budget of their database server (db-f1-micro, 614 MB, max_connections 100): the visitor gateway's maximum: 6 instances (10 before). Caelo sets these from the database server's size at every update, so a larger machine type brings more at the next one. A machine type changed in the Google Cloud console stays through every update; running the installer again would plan to move it back (#1859).",
      );
    });

    it("brings the eight gateway instances an earlier release left on a db-f1-micro down to six", async () => {
      // Maintainer decision 2026-12-04: what a pooled cms_admin connection is
      // counted at rose from 32 to 36 MB, so the tier holds two gateway
      // instances fewer. The eight an earlier update set are recorded as
      // Caelo's, so they follow the server at the next update.
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [
          [describeAdmin, serviceWith(ADMIN_JSON, F1_MICRO_ADMIN)],
          [
            describeGateway,
            serviceWith(GATEWAY_JSON, {
              maxScale: 8,
              labels: { "caelo-budget-max-instances": "8" },
            }),
          ],
        ],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      const gateway = rollOf(events, GATEWAY);
      expect(gateway).toContain("--max-instances=6");
      expect(gateway).toContain("--update-labels=caelo-budget-max-instances=6");
      expect(rollOf(events, ADMIN)).not.toContain("--max-instances");
      expect(lines).toContain(
        "warn: this update brings the services to the connection budget of their database server (db-f1-micro, 614 MB, max_connections 100): the visitor gateway's maximum: 6 instances (8 before). Caelo sets these from the database server's size at every update, so a larger machine type brings more at the next one. A machine type changed in the Google Cloud console stays through every update; running the installer again would plan to move it back (#1859).",
      );
    });

    it("the operator's own values stay: a smaller count, and a pool set by hand that the server holds", async () => {
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [
          [
            describeAdmin,
            serviceWith(ADMIN_JSON, {
              maxScale: 2,
              env: pools(10),
              labels: {
                "caelo-budget-max-instances": "4",
                "caelo-budget-pool": "5",
                "caelo-budget-public-pool": "4",
              },
            }),
          ],
          sqlIs("db-custom-2-7680"),
        ],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      const admin = rollOf(events, ADMIN);
      expect(admin).not.toContain("--max-instances");
      expect(admin).not.toContain("CAELO_DB_POOL_MAX");
      // Both are recorded as chosen, so no later update takes them for Caelo's.
      expect(admin).toContain(
        "--update-labels=caelo-budget-max-instances=operator,caelo-budget-pool=operator",
      );
      expect(lines.some((l) => l.includes("the admin's maximum"))).toBe(false);
    });

    it("a pool set by hand to more than the server holds is replaced, and the note says so", async () => {
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [
          [
            describeAdmin,
            serviceWith(ADMIN_JSON, {
              maxScale: 4,
              env: pools(12),
              labels: {
                "caelo-budget-max-instances": "4",
                "caelo-budget-pool": "5",
                "caelo-budget-public-pool": "4",
              },
            }),
          ],
          [
            describeGateway,
            serviceWith(GATEWAY_JSON, {
              maxScale: 10,
              labels: { "caelo-budget-max-instances": "10" },
            }),
          ],
          sqlIs("db-custom-2-7680"),
        ],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      expect(rollOf(events, ADMIN)).toMatch(/CAELO_DB_POOL_MAX=5\b/);
      expect(lines).toContain(
        "warn: this update brings the services to the connection budget of their database server (db-custom-2-7680, 7680 MB, max_connections 100): the admin's cms_admin pool was set outside Caelo to 12, more than the database server holds: now 5.",
      );
    });

    it("lowers an always-on count above the new maximum with it, so the roll is not refused", async () => {
      // adminMinInstances 2 on a db-f1-micro: Cloud Run takes no maximum below the minimum.
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [[describeAdmin, serviceWith(ADMIN_JSON, { maxScale: 5, minScale: 2 })]],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      const admin = rollOf(events, ADMIN);
      expect(admin).toContain("--max-instances=1");
      expect(admin).toContain("--min-instances=1");
      expect(lines).toContain(
        "info: admin resources: min instances: 2 → 1 (no more than the maximum)",
      );
    });

    it("leaves a service-level minimum set in the console alone", async () => {
      // `gcloud run services update --min` and the console's service scaling
      // write the service's own annotation. Cloud Run caps it at the
      // revision's maximum by itself, so the roll does not lower it: it
      // would stay lowered after the database grew again, and after a rollback.
      const events: string[] = [];
      const { deps, lines } = upgradeDeps(events, {
        overrides: [[describeAdmin, serviceWith(ADMIN_JSON, { maxScale: 5, serviceMinScale: 3 })]],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      const admin = rollOf(events, ADMIN);
      expect(admin).toContain("--max-instances=1");
      expect(admin).not.toMatch(/--min(-instances)?=/);
      expect(lines.some((l) => l.includes("min instances"))).toBe(false);
    });

    it("after a rollback, the retry finds its settings in place and only moves traffic", async () => {
      // A roll that fails its health check pins traffic back to the old
      // revisions. The service's template and labels stay at the new
      // values; the old revision serves with its old env and maximum.
      const failedRun: string[] = [];
      const first = upgradeDeps(failedRun, {
        overrides: [[describeAdmin, adminWith(5)]],
        deep: { ok: false, error: "unhealthy" },
      });
      expect(await upgradeGcpInstall(TARGET, first.deps)).toBe(false);
      const rolled = rollOf(failedRun, ADMIN);
      expect(rolled).toContain("--max-instances=1");
      expect(rolled).toContain("--update-labels=caelo-budget-max-instances=1");
      expect(
        failedRun.some(
          (e) => e.includes(`update-traffic ${ADMIN} `) && e.includes("--to-revisions"),
        ),
      ).toBe(true);

      // The retry reads the services as that run left them.
      const retry: string[] = [];
      const second = upgradeDeps(retry, {
        overrides: [
          [describeAdmin, serviceWith(ADMIN_JSON, F1_MICRO_ADMIN)],
          [describeGateway, serviceWith(GATEWAY_JSON, F1_MICRO_GATEWAY)],
        ],
      });
      expect(await upgradeGcpInstall(TARGET, second.deps)).toBe(true);
      const again = rollOf(retry, ADMIN);
      // Nothing of the budget is set twice …
      expect(again).toContain("--image registry/admin@");
      expect(again).not.toContain("--max-instances");
      expect(again).not.toContain("CAELO_DB_POOL_MAX");
      expect(again).not.toContain("--update-labels");
      expect(second.lines.some((l) => l.includes("connection budget"))).toBe(false);
      // … and traffic leaves the pinned old revision for the latest one.
      expect(retry).toContain(
        `gcloud run services update-traffic ${ADMIN} --region europe-west1 --project acme --to-latest --quiet`,
      );
      expect(retry.some((e) => e.includes("--to-revisions"))).toBe(false);
    });

    it("refuses before anything is set up when the server's settings cannot size the pools", async () => {
      for (const [json, message] of [
        [
          // An install of the gcp stack from before v0.2.49.
          sqlInstanceJson("db-f1-micro", { "cloudsql.iam_authentication": "on" }),
          `the connection budget can't be applied: the Cloud SQL instance ${SQL} sets no max_connections flag, so it allows the number Cloud SQL picks for its machine type, which this release cannot read. The connection pools are sized from that number. Set the flag max_connections to 100, the value Caelo's installer sets: Google Cloud console → SQL → ${SQL} → Edit → Flags.`,
        ],
        [
          sqlInstanceJson("db-zz-standard-4", STACK_FLAGS),
          `the connection budget can't be applied: this release does not know how much memory the Cloud SQL machine type "db-zz-standard-4" of ${SQL} has, so it cannot size the database connections for it. Nothing is wrong with the database, and nothing was changed. Report the machine type at https://github.com/caelo-cms/caelo-cms/issues`,
        ],
      ] as const) {
        const events: string[] = [];
        // An install that lacks a secret this release adds: the upgrade
        // creates it before it plans. Not before it knows the server.
        const { deps, lines, calls } = upgradeDeps(events, {
          overrides: [
            [/^sql instances describe /, ok(json)],
            ...secretsMissing(["visitor-ai-key"]),
          ],
        });
        expect(await upgradeGcpInstall(TARGET, deps)).toBe(false);
        expect(lines.some((l) => l.includes(message))).toBe(true);
        expect(lines).toContain("failed: Pre-flight failed. Nothing was changed.");
        expect(calls.filter((c) => ANY_WRITE.test(c))).toEqual([]);
        expect(events.some((e) => e.startsWith("migrate "))).toBe(false);
      }
    });

    it("refuses a server that cannot hold the smallest install: the flag that is the cause, and where to change it", async () => {
      const refusalFor = async (flags: Record<string, string>) => {
        const events: string[] = [];
        const { deps, lines, calls } = upgradeDeps(events, {
          overrides: [
            [/^sql instances describe /, ok(sqlInstanceJson("db-f1-micro", flags))],
            ...secretsMissing(["visitor-ai-key"]),
          ],
        });
        expect(await upgradeGcpInstall(TARGET, deps)).toBe(false);
        // Nothing was set up, backed up or rolled.
        expect(calls.filter((c) => ANY_WRITE.test(c))).toEqual([]);
        return lines.find((l) => l.includes("the connection budget can't be applied")) ?? "";
      };
      // max_connections too low: the number the smallest install needs (36,
      // not the 63 of ten gateway instances), and the flag, not a stack knob.
      const connections = await refusalFor({ max_connections: "30" });
      expect(connections).toContain(
        `the connection budget can't be applied: the Cloud SQL instance ${SQL} (db-f1-micro) allows 30 connections (its max_connections flag), and the smallest Caelo install, one admin instance next to one visitor gateway instance, needs 36: 4 for the admin's pool and 32 set aside (maintenance 5, migrations 2, jobs 4, generator 8, gateway 2, listen 1, gateway-listen 1, admin-public 4, staging-gateway 3, admin-public-staging 2). Set the flag max_connections to 100, the value Caelo's installer sets: Google Cloud console → SQL → ${SQL} → Edit → Flags. Saving restarts the database, so the admin and the site's forms do not answer until it is back. Then start the update again.`,
      );
      expect(connections).not.toMatch(/maxConnections|adminMaxInstances|gatewayMaxInstances/);
      // A shared_buffers flag that takes the memory the connections need:
      // the flag is named, not a larger tier.
      const buffers = await refusalFor({ max_connections: "100", shared_buffers: "256MB" });
      expect(buffers).toContain(
        `the connection budget can't be applied: the Cloud SQL instance ${SQL} (db-f1-micro, 614 MB) sets its shared_buffers flag to 256 MB. After shared_buffers (256 MB) and the headroom for the server itself (154 MB), 204 MB are left for connections, and those of the smallest Caelo install, one admin instance next to one visitor gateway instance, hold 280 MB (37 MB for each of the admin's 4 pooled connections). With the value Cloud SQL picks for this machine type by itself the install fits: remove the shared_buffers flag. Google Cloud console → SQL → ${SQL} → Edit → Flags.`,
      );
      expect(buffers).not.toContain("machine type with at least");
    });

    it("a read replica next to the instance does not stop the update", async () => {
      // `<primary>-replica` keeps the name prefix. The replica is on a
      // larger machine type; the pools follow the primary.
      const replica = JSON.stringify({
        ...JSON.parse(sqlInstanceJson("db-custom-2-7680", STACK_FLAGS)),
        instanceType: "READ_REPLICA_INSTANCE",
        masterInstanceName: `acme:${SQL}`,
      });
      const events: string[] = [];
      const { deps } = upgradeDeps(events, {
        overrides: [
          [describeAdmin, adminWith(5)],
          [/^sql instances list /, ok(`${SQL}\n${SQL}-replica\n`)],
          [new RegExp(`^sql instances describe ${SQL}-replica `), ok(replica)],
        ],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      // db-f1-micro's budget, not the replica's.
      expect(rollOf(events, ADMIN)).toContain("--max-instances=1");
    });

    it("refuses when two instances carry the install's name and the admin's address tells neither", async () => {
      const events: string[] = [];
      const { deps, lines, calls } = upgradeDeps(events, {
        overrides: [
          [/^sql instances list /, ok(`${SQL}\ncaelo-production-pg-clone\n`)],
          ...secretsMissing(["visitor-ai-key"]),
        ],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(false);
      expect(
        lines.some((l) =>
          l.includes(
            `the connection budget can't be applied: project acme has 2 Cloud SQL instances named caelo-production-pg* (${SQL}; caelo-production-pg-clone), and the admin connects to db1.p-label.europe-west1.sql-psa.goog, which is none of their addresses. The update sized no connection pool and changed nothing. The live one is the instance whose address the admin service's ADMIN_DATABASE_URL names`,
          ),
        ),
      ).toBe(true);
      expect(calls.filter((c) => ANY_WRITE.test(c))).toEqual([]);
    });

    it("reads the database server once, before the first write", async () => {
      const events: string[] = [];
      const { deps, calls } = upgradeDeps(events, {
        overrides: [[describeAdmin, adminWith(5)], ...secretsMissing(["visitor-ai-key"])],
      });
      expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
      // The budget's own read (the TLS step describes the instance too).
      const reads = calls.filter(
        (c) => c === `sql instances describe ${SQL} --project acme --format=json`,
      );
      expect(reads).toHaveLength(1);
      const firstWrite = calls.findIndex((c) => ANY_WRITE.test(c));
      expect(calls.indexOf(reads[0] as string)).toBeLessThan(firstWrite);
    });
  });

  it("#1455 — names the records and keeps the old route while the staging host's DNS has not moved", async () => {
    const events: string[] = [];
    const { deps, lines, recorded } = upgradeDeps(events, {
      overrides: [
        // The mapping leads to the service that is now the MCP-Auth-Proxy.
        [/^beta run domain-mappings describe/, ok(`${PROXY}\n`)],
        // Nothing else keeps this converge incomplete.
        [/^compute firewall-rules list/, ok("[]")],
      ],
    });
    const notMoved: HttpFetch = async (url) => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify(
          url.includes("/customDomains/")
            ? {
                hostState: "HOST_UNHOSTED",
                requiredDnsUpdates: {
                  desired: [
                    {
                      records: [
                        { domainName: "staging.acme.com.", type: "A", rdata: "199.36.158.100" },
                      ],
                    },
                  ],
                },
              }
            : { name: "op-1", status: "DONE" },
        ),
    });
    expect(await upgradeGcpInstall(TARGET, { ...deps, http: notMoved })).toBe(true);
    expect(events.some((e) => e.includes("domain-mappings delete"))).toBe(false);
    expect(lines.some((l) => l.includes("staging.acme.com  A  199.36.158.100"))).toBe(true);
    expect(lines.some((l) => l.includes("keeps that route"))).toBe(true);
    // v0.12.29 — the old route sends visitors on to the staging site instead
    // of the MCP-Auth-Proxy's 404 (staging.caelo-cms.com answered JSON).
    expect(lines.some((l) => l.includes("sends visitors on to the staging site"))).toBe(true);
    expect(
      events.some(
        (e) =>
          e.startsWith(`gcloud run services update ${PROXY} `) &&
          e.includes(
            "--update-env-vars=CAELO_STAGING_OLD_ROUTE=staging.acme.com https://caelo-production-stg-",
          ),
      ),
    ).toBe(true);
    // The Owner's DNS change must not hold every later update back.
    expect(recorded.contract).toEqual([TARGET.infraContractVersion]);
  });

  it("#883 review: an install without caelo-provisioner still records the contract; its admin keeps the terminal path", async () => {
    const events: string[] = [];
    const { deps, recorded, lines } = upgradeDeps(events, {
      overrides: [
        [
          /^iam service-accounts describe caelo-provisioner@/,
          fail("ERROR: NOT_FOUND: Unknown service account"),
        ],
        // A project without the default network's open rules: nothing
        // else keeps this converge incomplete.
        [/^compute firewall-rules list/, ok("[]")],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    // Not blocked forever: the converge is complete without the job.
    expect(recorded.contract).toEqual([TARGET.infraContractVersion]);
    expect(lines.some((l) => l.includes("no caelo-provisioner"))).toBe(true);
    expect(lines.some((l) => l.includes("Converge job not set up"))).toBe(false);
    // No job, so no CAELO_CONVERGE_JOB: the admin routes such releases to the terminal.
    expect(events.some((e) => /^gcloud run jobs deploy caelo-production-converge /.test(e))).toBe(
      false,
    );
    expect(
      events.some((e) => /services update caelo-production-admin.*CAELO_CONVERGE_JOB=/.test(e)),
    ).toBe(false);
  });

  it("reports its backup and rollback targets before relying on them (#819 checkpoint)", async () => {
    const events: string[] = [];
    const { deps } = upgradeDeps(events);
    const seen: string[] = [];
    expect(
      await upgradeGcpInstall(TARGET, {
        ...deps,
        onCheckpoint: (c) => {
          if (c.priorRevisions) events.push(`checkpoint revisions ${c.priorRevisions.admin}`);
          if (c.backup) events.push(`checkpoint backup ${c.backup.backupId}`);
          seen.push(Object.keys(c).join(","));
        },
      }),
    ).toBe(true);
    expect(seen).toEqual(["priorRevisions", "backup"]);
    const revisions = indexOf(events, /^checkpoint revisions caelo-production-admin-aaa-00001-old/);
    const backup = indexOf(events, /^gcloud sql backups create/);
    const saved = indexOf(events, new RegExp(`^checkpoint backup ${BACKUP_ID}`));
    const migrate = indexOf(events, /^migrate /);
    expect(revisions).toBeLessThan(backup);
    expect(backup).toBeLessThan(saved);
    expect(saved).toBeLessThan(migrate);
  });

  it("a resumed run keeps the interrupted run's backup and rolls back onto what served before it (#819)", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events, {
      deep: { ok: false, error: "unhealthy" },
    });
    const before = {
      admin: `${ADMIN}-00000-before`,
      gateway: `${GATEWAY}-00000-before`,
      "staging-gateway": `${STAGING}-00000-before`,
      "mcp-auth-proxy": `${PROXY}-00000-before`,
    };
    expect(
      await upgradeGcpInstall(TARGET, {
        ...deps,
        resume: {
          backup: { projectId: "acme", instance: SQL, backupId: "1759999999999" },
          priorRevisions: before,
        },
        onCheckpoint: () => events.push("checkpoint"),
      }),
    ).toBe(false);
    expect(events.some((e) => /sql backups create/.test(e))).toBe(false);
    expect(events).not.toContain("checkpoint");
    expect(lines).toContain(
      "info: Continuing an interrupted update: keeping its pre-upgrade backup 1759999999999.",
    );
    const rollbacks = events.filter((e) => e.includes("--to-revisions"));
    expect(rollbacks).toEqual([
      expect.stringContaining(`--to-revisions ${before["mcp-auth-proxy"]}=100`),
      expect.stringContaining(`--to-revisions ${before["staging-gateway"]}=100`),
      expect.stringContaining(`--to-revisions ${before.gateway}=100`),
      expect.stringContaining(`--to-revisions ${before.admin}=100`),
    ]);
  });

  it("#1328/#1330 — a checkpoint without the proxy's or staging gateway's revision (an older release wrote it) keeps the planned one", async () => {
    const events: string[] = [];
    const { deps } = upgradeDeps(events, { deep: { ok: false, error: "unhealthy" } });
    const before = { admin: `${ADMIN}-00000-before`, gateway: `${GATEWAY}-00000-before` };
    expect(
      await upgradeGcpInstall(TARGET, {
        ...deps,
        resume: {
          backup: { projectId: "acme", instance: SQL, backupId: "1759999999999" },
          priorRevisions: before,
        },
      }),
    ).toBe(false);
    expect(events.filter((e) => e.includes("--to-revisions"))).toEqual([
      expect.stringContaining(`--to-revisions ${PROXY}-00001-old=100`),
      expect.stringContaining(`--to-revisions ${STAGING}-00001-old=100`),
      expect.stringContaining(`--to-revisions ${before.gateway}=100`),
      expect.stringContaining(`--to-revisions ${before.admin}=100`),
    ]);
  });

  it("revokes public_role's Cloud SQL role memberships before the migrations audit them (#633)", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const revoke = indexOf(
      events,
      /^gcloud sql users assign-roles public_role --instance=caelo-production-pg-abc --type=BUILT_IN --revoke-existing-roles --project=acme/,
    );
    expect(indexOf(events, /^gcloud sql backups create/)).toBeLessThan(revoke);
    expect(revoke).toBeLessThan(indexOf(events, /^migrate /));
    expect(lines).toContain(
      "done: The gateway logins hold no database roles (public_role and public_staging_role hold no database roles on caelo-production-pg-abc)",
    );
  });

  it("creates the staging database and its login before the revoke and the migrations (#1329)", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const created = indexOf(events, /^gcloud sql databases (list|create)/);
    const revoke = indexOf(events, /^gcloud sql users assign-roles public_staging_role/);
    expect(created).toBeGreaterThan(-1);
    expect(created).toBeLessThan(revoke);
    expect(revoke).toBeLessThan(indexOf(events, /^migrate /));
    expect(lines).toContain("done: Staging database and its gateway login ready");
  });

  it("a staging database that cannot be created stops the upgrade before migrations and any roll (#1329)", async () => {
    const events: string[] = [];
    const { deps, calls, lines } = upgradeDeps(events, {
      overrides: [[/^sql databases list/, fail("PERMISSION_DENIED: no")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(false);
    expect(events.some((e) => e.startsWith("migrate"))).toBe(false);
    expect(calls.filter((c) => APP_ROLL_WRITE.test(c))).toEqual([]);
    expect(lines).toContain("failed: The staging database could not be set up. Aborting upgrade.");
  });

  it("a refused public_role revoke stops the upgrade before migrations and any roll (#633)", async () => {
    const events: string[] = [];
    const { deps, calls, lines } = upgradeDeps(events, {
      overrides: [[/^sql users assign-roles public_role/, fail("PERMISSION_DENIED: no")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(false);
    expect(events.some((e) => e.startsWith("migrate"))).toBe(false);
    expect(calls.filter((c) => APP_ROLL_WRITE.test(c))).toEqual([]);
    expect(lines).toContain(
      "failed: The gateway logins' role memberships could not be revoked. Aborting upgrade.",
    );
  });

  it("on gcp, runs both contract steps: the public_role revoke (3) and the URL-map redirects role (4)", async () => {
    const events: string[] = [];
    const { deps, lines } = upgradeDeps(events, {
      overrides: [[/^iam roles describe/, fail("NOT_FOUND: role")]],
    });
    expect(await upgradeGcpInstall({ ...GCP_TARGET, infraContractVersion: 4 }, deps)).toBe(true);
    const revoke = indexOf(events, /^gcloud sql users assign-roles public_role /);
    const role = indexOf(
      events,
      /^gcloud iam roles create caelo_production_urlMapRedirects --project=acme .*--permissions=compute\.urlMaps\.list,/,
    );
    const grant = indexOf(
      events,
      /^gcloud projects add-iam-policy-binding acme --member=serviceAccount:caelo-production-run-sa@acme\.iam\.gserviceaccount\.com --role=projects\/acme\/roles\/caelo_production_urlMapRedirects /,
    );
    expect(revoke).toBeLessThan(indexOf(events, /^migrate /));
    expect(role).toBeLessThan(grant);
    expect(grant).toBeLessThan(indexOf(events, /^migrate /));
    expect(lines).toContain(
      "done: URL-map redirects role ready (projects/acme/roles/caelo_production_urlMapRedirects)",
    );
    // (This fake models gcp-firebase's listings, so gcp-only steps such as
    // the default-firewall cleanup stay incomplete; the role step is not.)
    expect(lines.some((l) => l.includes("URL-map redirects role not set up"))).toBe(false);
  });

  it("on gcp, a refused redirects role leaves the converge incomplete: contract 4 is not recorded", async () => {
    const events: string[] = [];
    const { deps, lines, recorded } = upgradeDeps(events, {
      overrides: [
        [/^iam roles describe/, fail("NOT_FOUND: role")],
        [/^iam roles create/, fail("PERMISSION_DENIED: iam.roles.create")],
      ],
    });
    expect(await upgradeGcpInstall({ ...GCP_TARGET, infraContractVersion: 4 }, deps)).toBe(true);
    expect(lines.some((l) => l.startsWith("warned: URL-map redirects role not set up"))).toBe(true);
    expect(recorded.contract).toEqual([]);
  });

  it("#806/#1328 — the rolls carry remote MCP: identity env, the proxy's client file and timeout", async () => {
    const events: string[] = [];
    const { deps, calls } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const rolls = calls.filter((c) =>
      /^run services update \S+ --region europe-west1 .*--image/.test(c),
    );
    const admin = rolls.find((c) => c.startsWith(`run services update ${ADMIN} `)) ?? "";
    const gateway = rolls.find((c) => c.startsWith(`run services update ${GATEWAY} `)) ?? "";
    const proxy = rolls.find((c) => c.startsWith(`run services update ${PROXY} `)) ?? "";
    expect(admin).toContain(
      `CAELO_IAP_AUDIENCE=/projects/42/locations/europe-west1/services/${ADMIN}`,
    );
    // E13 a: the MCP address stays the run.app URL of the service that was the gateway.
    expect(admin).toContain(`CAELO_MCP_PUBLIC_URL=https://${PROXY}-xyz.a.run.app`);
    // The Firebase rewrite follows the data gateway.
    expect(admin).toContain(`CAELO_GATEWAY_SERVICE=${GATEWAY}`);
    expect(proxy).toContain(`--image ${IMAGES["mcp-auth-proxy"].imageRef}`);
    expect(proxy).toContain(`CAELO_ADMIN_URL=https://${ADMIN}-xyz.a.run.app`);
    expect(proxy).toContain(`CAELO_MCP_PUBLIC_URL=https://${PROXY}-xyz.a.run.app`);
    expect(proxy).toContain(
      "/secrets/operator-oauth-client/client.json=caelo-production-operator-oauth-client:latest",
    );
    expect(proxy).toContain("--timeout=3600");
    // The gateway carries none of it any more.
    expect(gateway).not.toContain("CAELO_MCP_PUBLIC_URL=");
    expect(gateway).not.toContain("operator-oauth-client");
    expect(gateway).not.toContain("--timeout");
    expect(admin).not.toContain("--timeout");
    // No extra revision: everything rides the image rolls (four services
    // since the staging gateway, #1330).
    expect(calls.filter((c) => /^run services update /.test(c))).toHaveLength(4);
  });

  it("#1328/#1331 — the gcp-firebase proxy roll leaves the VPC, drops every database login and forwards nothing", async () => {
    const events: string[] = [];
    const { deps, calls } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const proxy =
      calls.find((c) => new RegExp(`^run services update ${PROXY} .*--image`).test(c)) ?? "";
    expect(proxy).toContain(
      "--service-account=caelo-production-mcp-proxy-sa@acme.iam.gserviceaccount.com",
    );
    expect(proxy).toContain("--clear-network");
    expect(proxy).toContain("CAELO_REMOTE_MCP=available");
    // #1331 — the interim forwarder to the data gateway is gone.
    expect(proxy).not.toContain("CAELO_INTERIM_FORWARD_ORIGIN");
    const removedEnv = proxy.match(/--remove-env-vars=(\S+)/)?.[1]?.split(",") ?? [];
    const removedSecrets = proxy.match(/--remove-secrets=(\S+)/)?.[1]?.split(",") ?? [];
    expect(removedEnv).toContain("PUBLIC_DATABASE_URL");
    expect(removedSecrets).toEqual(
      expect.arrayContaining(["PUBLIC_DATABASE_PASSWORD", "CAELO_STAGING_GATE_SECRET"]),
    );
    // The gateway keeps its VPC route to Cloud SQL.
    const gateway =
      calls.find((c) => new RegExp(`^run services update ${GATEWAY} .*--image`).test(c)) ?? "";
    expect(gateway).not.toContain("--clear-network");
  });

  it("#1328 — gcp-firebase: the pre-plan step copies the data gateway from the old gateway when it is missing", async () => {
    const events: string[] = [];
    const { deps, calls, lines } = upgradeDeps(events, {
      overrides: [
        [
          new RegExp(`^run services describe ${GATEWAY} .*metadata\\.name`),
          fail(`ERROR: Cannot find service [${GATEWAY}]. NOT_FOUND`),
        ],
      ],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const replace = indexOf(events, /^gcloud run services replace /);
    expect(replace).toBeLessThan(indexOf(events, /^gcloud sql backups create/));
    expect(lines).toContain(
      `info:   created: Cloud Run service ${GATEWAY} (the visitor gateway) (copied from ${PROXY})`,
    );
    // Nothing else is deployed before the plan: the proxy is rolled later.
    expect(calls.some((c) => /^run deploy /.test(c))).toBe(false);
  });

  it("#1328 — gcp-firebase: an existing data gateway makes the pre-plan step a no-op", async () => {
    const events: string[] = [];
    const { deps, calls } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(calls.some((c) => /^run services replace |^run deploy /.test(c))).toBe(false);
  });

  it("#1328 — a failed pre-plan step stops before the backup, with nothing rolled", async () => {
    const events: string[] = [];
    const { deps, calls, lines } = upgradeDeps(events, {
      overrides: [[/^secrets add-iam-policy-binding/, fail("PERMISSION_DENIED: setIamPolicy")]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(false);
    expect(calls.some((c) => /^sql backups create/.test(c))).toBe(false);
    expect(calls.filter((c) => APP_ROLL_WRITE.test(c))).toEqual([]);
    expect(events.some((e) => e.startsWith("migrate"))).toBe(false);
    expect(
      lines.some((l) => l.startsWith("failed: The services this release runs could not be set up")),
    ).toBe(true);
  });

  it("#1328 — gcp: the proxy is deployed only after its image's signature verifies", async () => {
    const missingProxy: [RegExp, Answer] = [
      new RegExp(`^run services describe ${GCP_PROXY} .*metadata\\.name`),
      fail(`ERROR: Cannot find service [${GCP_PROXY}]. NOT_FOUND`),
    ];
    const events: string[] = [];
    const { deps } = upgradeDeps(events, { overrides: [missingProxy] });
    expect(
      await upgradeGcpInstall(GCP_TARGET, {
        ...deps,
        verifyImages: async (images) => {
          events.push(`verify ${images.map((i) => i.slug).join(",")}`);
          return true;
        },
      }),
    ).toBe(true);
    const verify = indexOf(events, /^verify mcp-auth-proxy$/);
    const deploy = indexOf(events, new RegExp(`^gcloud run deploy ${GCP_PROXY} `));
    expect(verify).toBeLessThan(deploy);
    expect(events[deploy]).toContain(`--image=${IMAGES["mcp-auth-proxy"].imageRef}`);
    expect(events[deploy]).toContain("--ingress=internal-and-cloud-load-balancing");
    expect(deploy).toBeLessThan(indexOf(events, /^gcloud sql backups create/));

    // A signature that does not verify: nothing is deployed, nothing backed up.
    const refused: string[] = [];
    const bad = upgradeDeps(refused, { overrides: [missingProxy] });
    expect(
      await upgradeGcpInstall(GCP_TARGET, {
        ...bad.deps,
        verifyImages: async (images) => !images.some((i) => i.slug === "mcp-auth-proxy"),
      }),
    ).toBe(false);
    expect(bad.calls.some((c) => /^run deploy /.test(c))).toBe(false);
    expect(bad.calls.some((c) => /^sql backups create/.test(c))).toBe(false);
  });

  it("moves every service to request-based CPU in its image roll, the admin included (#1361)", async () => {
    const events: string[] = [];
    const { deps, calls } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const rolls = calls.filter((c) =>
      /^run services update \S+ --region europe-west1 .*--image/.test(c),
    );
    const admin = rolls.find((c) => c.startsWith(`run services update ${ADMIN} `)) ?? "";
    const gateway = rolls.find((c) => c.startsWith(`run services update ${GATEWAY} `)) ?? "";
    const proxy = rolls.find((c) => c.startsWith(`run services update ${PROXY} `)) ?? "";
    const staging = rolls.find((c) => c.startsWith(`run services update ${STAGING} `)) ?? "";
    expect(gateway).toContain("--cpu-throttling");
    expect(staging).toContain("--cpu-throttling");
    expect(proxy).toContain("--cpu-throttling");
    // In the same revision as the new image: no extra update, no contract step.
    expect(admin).toContain("--cpu-throttling");
    expect(calls.filter((c) => /^run services update /.test(c))).toHaveLength(4);
  });

  it("#806/#1328 — on gcp, moves the remote-MCP paths and the Cloud Armor rule to the proxy's backend before the roll", async () => {
    const events: string[] = [];
    // The #806 shape: the discovery paths on the gateway's rule, the MCP
    // rule on the gateway's policy.
    const gatewayBackend =
      "https://www.googleapis.com/compute/v1/projects/acme/global/backendServices/caelo-production-gateway-backend-1";
    const urlMap = {
      name: "caelo-production-url-map-1",
      hostRules: [{ hosts: ["acme.com"], pathMatcher: "public" }],
      pathMatchers: [
        {
          name: "public",
          pathRules: [
            {
              paths: [
                "/api/*",
                "/.well-known/oauth-protected-resource/*",
                "/.well-known/oauth-authorization-server/*",
              ],
              service: gatewayBackend,
            },
          ],
        },
      ],
    };
    const r = MCP_ARMOR_RULE;
    const gatewayMcpRule = {
      priority: r.priority,
      action: r.action,
      match: { expr: { expression: r.expression } },
      rateLimitOptions: {
        rateLimitThreshold: { count: r.count, intervalSec: r.intervalSec },
        conformAction: r.conformAction,
        exceedAction: r.exceedAction,
        enforceOnKey: r.enforceOnKey,
      },
    };
    let proxyPolicyCreated = false;
    const puts: string[] = [];
    const { deps, lines } = upgradeDeps(events, {
      overrides: [
        [/^compute url-maps list/, ok(JSON.stringify([urlMap]))],
        [/^compute security-policies list/, ok("caelo-production-waf-1\n")],
        [
          /^compute security-policies describe caelo-production-mcp-auth-proxy-armor /,
          () =>
            proxyPolicyCreated
              ? ok(JSON.stringify({ rules: [] }))
              : fail("ERROR: The resource 'caelo-production-mcp-auth-proxy-armor' was not found"),
        ],
        [
          /^compute security-policies create caelo-production-mcp-auth-proxy-armor /,
          () => {
            proxyPolicyCreated = true;
            return ok();
          },
        ],
        [
          /^compute security-policies describe caelo-production-waf-1 /,
          ok(JSON.stringify({ rules: [gatewayMcpRule] })),
        ],
        [/^compute (network-endpoint-groups|backend-services) describe/, fail("NOT_FOUND")],
      ],
    });
    const recordingHttp: HttpFetch = async (url, init) => {
      if (init.method === "PUT" && url.includes("/urlMaps/")) puts.push(init.body ?? "");
      return http(url, init);
    };
    expect(await upgradeGcpInstall(GCP_TARGET, { ...deps, http: recordingHttp })).toBe(true);
    const armor = indexOf(
      events,
      /^gcloud compute security-policies rules create 900 --security-policy=caelo-production-mcp-auth-proxy-armor /,
    );
    const neg = indexOf(
      events,
      /^gcloud compute network-endpoint-groups create caelo-production-mcp-auth-proxy-neg .*--cloud-run-service=caelo-production-mcp-auth-proxy/,
    );
    const backend = indexOf(
      events,
      /^gcloud compute backend-services update caelo-production-mcp-auth-proxy-backend .*--security-policy=caelo-production-mcp-auth-proxy-armor/,
    );
    const retire = indexOf(
      events,
      /^gcloud compute security-policies rules delete 900 --security-policy=caelo-production-waf-1 /,
    );
    // The remote-MCP routes first, then (#1330) the staging host's own rule.
    expect(puts).toHaveLength(2);
    const staging = JSON.parse(puts[1] as string) as typeof urlMap;
    expect(staging.hostRules).toContainEqual({
      hosts: ["staging.acme.com"],
      pathMatcher: "staging",
    });
    const put = JSON.parse(puts[0] as string) as typeof urlMap;
    const rules = put.pathMatchers[0]?.pathRules ?? [];
    expect(rules).toEqual([
      { paths: ["/api/*"], service: gatewayBackend },
      {
        paths: [
          "/api/mcp/*",
          "/.well-known/oauth-protected-resource/*",
          "/.well-known/oauth-authorization-server/*",
        ],
        service:
          "https://www.googleapis.com/compute/v1/projects/acme/global/backendServices/caelo-production-mcp-auth-proxy-backend",
      },
    ]);
    expect(lines).toContain("done: Remote-MCP load-balancer route ready");
    // Proxy policy before its backend, the old gateway rule only once the
    // URL map no longer sends MCP there; all before the migrations.
    expect(armor).toBeLessThan(backend);
    expect(neg).toBeLessThan(backend);
    expect(backend).toBeLessThan(retire);
    expect(retire).toBeLessThan(indexOf(events, /^migrate /));
    // #1339 (contract 22) — the gateway policy's per-path rules, before the
    // migrations; the general ban is limited to /api/ paths.
    const general = indexOf(
      events,
      /^gcloud compute security-policies rules create 1001 --security-policy=caelo-production-waf-1 .*--expression=request\.path\.contains\('\/api\/'\)/,
    );
    expect(
      indexOf(events, /rules create 800 --security-policy=caelo-production-waf-1 /),
    ).toBeLessThan(general);
    expect(general).toBeLessThan(indexOf(events, /^migrate /));
    expect(lines).toContain("done: Cloud Armor rules of caelo-production-waf-1 in place");
  });

  it("on gcp-firebase there is no URL map: no redirects role", async () => {
    const events: string[] = [];
    const { deps, calls } = upgradeDeps(events);
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    expect(calls.some((c) => c.includes("urlMapRedirects"))).toBe(false);
  });

  it("runs the keyless-provisioner step as the first converge step; its failure stops before migrations", async () => {
    const events: string[] = [];
    const { deps, calls } = upgradeDeps(events);
    const ok = await upgradeGcpInstall(TARGET, {
      ...deps,
      provisionerIdentity: async () => {
        events.push("provisioner identity");
        return false;
      },
    });
    expect(ok).toBe(false);
    expect(indexOf(events, /^gcloud sql backups create/)).toBeLessThan(
      indexOf(events, /^provisioner identity/),
    );
    expect(events.some((e) => e.startsWith("migrate"))).toBe(false);
    expect(
      calls.filter(
        (c) => (CONVERGE_WRITE.test(c) && !PRE_PLAN_WRITE.test(c)) || APP_ROLL_WRITE.test(c),
      ),
    ).toEqual([]);
  });

  it("a deep health probe that throws still rolls back", async () => {
    const events: string[] = [];
    const { deps, recorded } = upgradeDeps(events);
    const throwing: HealthProbe = {
      baseline: async () => ({ ok: true, detail: "" }),
      deep: async () => {
        throw new Error("socket hang up");
      },
    };
    expect(
      await upgradeGcpInstall(TARGET, {
        ...deps,
        healthProbe: async () => ({ ok: true, probe: throwing }),
      }),
    ).toBe(false);
    expect(events.filter((e) => e.includes("--to-revisions"))).toHaveLength(4);
    expect(recorded.digests).toEqual([]);
  });

  it("a health baseline that can't reach the install stops before the migrations", async () => {
    const events: string[] = [];
    const { deps, calls } = upgradeDeps(events);
    const unreachable: HealthProbe = {
      baseline: async () => ({ ok: false, error: "admin unreachable at https://admin.acme.com" }),
      deep: async () => ({ ok: true, detail: "" }),
    };
    expect(
      await upgradeGcpInstall(TARGET, {
        ...deps,
        healthProbe: async () => ({ ok: true, probe: unreachable }),
      }),
    ).toBe(false);
    expect(events.some((e) => e.startsWith("migrate"))).toBe(false);
    expect(calls.some((c) => APP_ROLL_WRITE.test(c))).toBe(false);
  });

  it("#732 — opens a load-balancer-only gcp-firebase gateway in converge, before the baseline and migrations", async () => {
    const events: string[] = [];
    const internalGateway = serviceJson(
      "registry/gateway@sha256:old",
      JSON.parse(GATEWAY_JSON).spec.template.spec.containers[0].env,
      "internal-and-cloud-load-balancing",
    );
    const { deps, lines } = upgradeDeps(events, {
      overrides: [[new RegExp(`describe ${GATEWAY} .*--format=json`), ok(internalGateway)]],
    });
    expect(await upgradeGcpInstall(TARGET, deps)).toBe(true);
    const ingress = indexOf(
      events,
      new RegExp(`^gcloud run services update ${GATEWAY} .*--ingress=all`),
    );
    expect(ingress).toBeLessThan(indexOf(events, /^health baseline/));
    expect(ingress).toBeLessThan(indexOf(events, /^migrate /));
    // Its own update: the image roll does not carry it (no new revision).
    expect(events.filter((e) => e.includes("--ingress=all"))).toHaveLength(1);
    expect(lines).toContain(
      `info:   applied: ingress internal-and-cloud-load-balancing → all on ${GATEWAY} (the gcp-firebase stack's gateway ingress (#650); Firebase Hosting and the health check reach its run.app URL)`,
    );
  });

  it("#732 — leaves a gateway that is already open alone, and never touches the gcp gateway's ingress", async () => {
    for (const target of [TARGET, GCP_TARGET]) {
      const events: string[] = [];
      const { deps } = upgradeDeps(events);
      await upgradeGcpInstall(target, deps);
      expect(events.some((e) => e.includes("--ingress"))).toBe(false);
    }
  });

  it("#734 — tells the health probe when converge just changed access, so its baseline waits", async () => {
    const seen: boolean[] = [];
    const events: string[] = [];
    const { deps } = upgradeDeps(events);
    await upgradeGcpInstall(TARGET, {
      ...deps,
      healthProbe: async (_plan, context) => {
        seen.push(context.accessJustChanged);
        return { ok: true, probe: fakeHealth(events) };
      },
    });
    // The fake install's empty IAM policies make converge add every binding.
    expect(seen).toEqual([true]);
  });

  it("#733 — a gateway answering Google's HTML 404 stops the upgrade before migrations and any roll", async () => {
    const events: string[] = [];
    const { deps, calls, lines } = upgradeDeps(events);
    const htmlGateway: HttpFetch = async (url) => {
      const [status, text] = url.includes(":signJwt")
        ? [200, JSON.stringify({ signedJwt: "signed.jwt" })]
        : url.includes("admin")
          ? [200, JSON.stringify({ ok: true, version: "0.10.20" })]
          : [404, "<html><title>Error 404 (Not Found)!!1</title></html>"];
      return { ok: status < 400, status, text: async () => text };
    };
    expect(
      await upgradeGcpInstall(TARGET, {
        ...deps,
        healthProbe: async () => ({
          ok: true,
          probe: createIapHealthProbe(
            {
              provider: "gcp-firebase",
              projectId: "acme",
              domain: "acme.com",
              adminServiceUrl: `https://${ADMIN}-xyz.a.run.app`,
              gatewayServiceUrl: `https://${GATEWAY}-xyz.a.run.app`,
              mcpAuthProxyServiceUrl: `https://${PROXY}-xyz.a.run.app`,
            },
            {
              run: deps.run,
              http: htmlGateway,
              loadBalancerGet: async () => {
                throw new Error("gcp-firebase never uses the load balancer path");
              },
              sleep: noSleep,
              accessJustChanged: false,
            },
          ),
        }),
      }),
    ).toBe(false);
    expect(events.some((e) => e.startsWith("migrate"))).toBe(false);
    expect(calls.some((c) => APP_ROLL_WRITE.test(c))).toBe(false);
    expect(lines.some((l) => l.includes("answered HTTP 404 without JSON"))).toBe(true);
  });

  it("--skip-health-check rolls without a probe", async () => {
    const events: string[] = [];
    const { deps } = upgradeDeps(events);
    let asked = false;
    const ok = await upgradeGcpInstall(
      { ...TARGET, skipHealthCheck: true },
      {
        ...deps,
        healthProbe: async () => {
          asked = true;
          return { ok: false, error: "never" };
        },
      },
    );
    expect(ok).toBe(true);
    expect(asked).toBe(false);
  });
});

const INSTALL: AppRollInstall = {
  provider: "gcp-firebase",
  projectId: "acme",
  region: "europe-west1",
  env: "production",
  domain: "acme.com",
  stagingHost: "staging.acme.com",
  credentials: "operator",
};

async function plannedRoll(run: GcloudRunner): Promise<AppRollPlan> {
  const planned = await planAppRoll(INSTALL, IMAGES, run, { secretVolumes: true });
  if (!planned.ok) throw new Error(planned.error);
  return planned.plan;
}

const BACKUP = { projectId: "acme", instance: SQL, backupId: BACKUP_ID };

describe("app-roll and converge stay on their side", () => {
  it("app-roll alone (the upgrader job's path) never changes IAM, secrets or APIs", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events);
    const plan = await plannedRoll(run);
    const result = await executeAppRoll(
      { plan, backup: BACKUP, targetVersion: "0.11.0", migrationsContract: false },
      {},
      {
        run,
        sleep: noSleep,
        reporter: recordingReporter().reporter,
        migrate: async () => ({ ok: true }),
        health: fakeHealth(events),
        resolveOpsImage: async () => `registry/ops@sha256:${"c".repeat(64)}`,
        recordDigests: async () => {},
      },
    );
    expect(result).toEqual({ ok: true, digests: DIGEST });
    expect(calls.filter((c) => CONVERGE_WRITE.test(c))).toEqual([]);
    expect(calls.filter((c) => /^run services update /.test(c))).toHaveLength(4);
  });

  it("#1338: without a converge, a plan whose services dial the database's IP stops before migrations", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events);
    const plan = { ...(await plannedRoll(run)), databaseHostPending: true };
    const { reporter, lines } = recordingReporter();
    let migrated = false;
    const result = await executeAppRoll(
      { plan, backup: BACKUP, targetVersion: "0.11.0", migrationsContract: false },
      {},
      {
        run,
        sleep: noSleep,
        reporter,
        migrate: async () => {
          migrated = true;
          return { ok: true };
        },
        health: fakeHealth(events),
        resolveOpsImage: async () => `registry/ops@sha256:${"c".repeat(64)}`,
        recordDigests: async () => {},
      },
    );
    expect(result).toEqual({ ok: false, phase: "migrations", migrated: false, rolledBack: false });
    expect(migrated).toBe(false);
    expect(calls.filter((c) => APP_ROLL_WRITE.test(c))).toEqual([]);
    expect(lines.join("\n")).toContain("verify-full TLS");
  });

  it("converge alone never rolls a service or runs migrations", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events);
    const plan = await plannedRoll(run);
    const session = startConverge(plan, "owner@acme.com", {
      run,
      sleep: noSleep,
      http,
      reporter: recordingReporter().reporter,
    });
    expect(await session.beforeAppRoll()).toBe(true);
    const between = await session.hooks.afterMigrations?.();
    expect(between?.ok).toBe(true);
    expect((await session.hooks.beforeRoll?.("gateway"))?.ok).toBe(true);
    await session.afterAppRoll();
    expect(calls.filter((c) => APP_ROLL_WRITE.test(c))).toEqual([]);
    // It did converge something: the stack's IAM bindings, and the API the
    // health check signs its IAP credential through.
    expect(calls.some((c) => CONVERGE_WRITE.test(c))).toBe(true);
    expect(calls).toContain("services enable iamcredentials.googleapis.com --project=acme");
  });

  it("a failed gateway roll goes back to the prior admin revision and undoes the gateway hook", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events, [
      [new RegExp(`^run services update ${GATEWAY} `), fail("Revision failed to become ready")],
    ]);
    const plan = await plannedRoll(run);
    const undone: string[] = [];
    const result = await executeAppRoll(
      { plan, backup: BACKUP, targetVersion: null, migrationsContract: null },
      { afterRollback: async (slug) => void undone.push(slug) },
      {
        run,
        sleep: noSleep,
        reporter: recordingReporter().reporter,
        migrate: async () => ({ ok: true }),
        health: fakeHealth(events),
        resolveOpsImage: async () => `registry/ops@sha256:${"c".repeat(64)}`,
        recordDigests: async () => {
          throw new Error("must not record");
        },
      },
    );
    expect(result).toEqual({ ok: false, phase: "roll", migrated: true, rolledBack: true });
    expect(calls).toContain(
      `run services update-traffic ${ADMIN} --region europe-west1 --project acme --to-revisions ${ADMIN}-00001-old=100 --quiet`,
    );
    expect(undone).toEqual(["gateway", "admin"]);
  });

  it("a migration failure moves no traffic and names the backup", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events);
    const plan = await plannedRoll(run);
    const { reporter, lines } = recordingReporter();
    const result = await executeAppRoll(
      { plan, backup: BACKUP, targetVersion: null, migrationsContract: true },
      {},
      {
        run,
        reporter,
        migrate: async () => ({ ok: false, error: "migrate-admin-exec: exit 1" }),
        health: fakeHealth(events),
        resolveOpsImage: async () => `registry/ops@sha256:${"c".repeat(64)}`,
        recordDigests: async () => {},
      },
    );
    expect(result).toEqual({ ok: false, phase: "migrations", migrated: true, rolledBack: false });
    expect(calls.filter((c) => APP_ROLL_WRITE.test(c))).toEqual([]);
    expect(
      lines.some((l) => l.includes("contract-type") && l.includes(restoreCommand(BACKUP))),
    ).toBe(true);
  });
});

describe("needsConverge", () => {
  it("is true for an install that never recorded a contract version", () => {
    expect(needsConverge({}, 1)).toBe(true);
  });
  it("is true while the recorded version is behind the release's", () => {
    expect(needsConverge({ infraContractVersion: 1 }, 2)).toBe(true);
  });
  it("is false once the install is at (or past) the release's version", () => {
    expect(needsConverge({ infraContractVersion: 2 }, 2)).toBe(false);
    expect(needsConverge({ infraContractVersion: 3 }, 2)).toBe(false);
  });
});

describe("takeSqlBackup", () => {
  it("backs up a gcp-firebase install's Cloud SQL instance and returns the backup id", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events);
    const r = await takeSqlBackup(
      run,
      { projectId: "acme", env: "production", credentials: "operator" },
      "backup",
      () => new Date("2026-10-13T10:00:00Z"),
    );
    expect(r).toEqual({ ok: true, backup: BACKUP });
    expect(calls).toEqual([
      "sql instances list --project acme --filter name~^caelo-production-pg --format=value(name)",
      "sql backups create --instance caelo-production-pg-abc --project acme --description caelo-cms backup 2026-10-13T10:00:00.000Z",
      'sql backups list --instance caelo-production-pg-abc --project acme --filter=description="caelo-cms backup 2026-10-13T10:00:00.000Z" --format=value(id)',
    ]);
    expect(restoreCommand(BACKUP)).toBe(
      `gcloud sql backups restore ${BACKUP_ID} --restore-instance=${SQL} --project=acme`,
    );
  });

  it("fails loudly when the backup's id can't be found", async () => {
    const { run } = fakeInstall([], [[/^sql backups list/, ok("")]]);
    const r = await takeSqlBackup(
      run,
      { projectId: "acme", env: "production", credentials: "operator" },
      "backup",
    );
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.error).toContain("gcloud sql backups list --instance=caelo-production-pg-abc");
  });

  it("fails when the install has no Cloud SQL instance", async () => {
    const { run } = fakeInstall([], [[/^sql instances list/, ok("")]]);
    const r = await takeSqlBackup(
      run,
      { projectId: "acme", env: "production", credentials: "operator" },
      "backup",
    );
    expect(r).toEqual({
      ok: false,
      error: "Could not find the caelo-production-pg* Cloud SQL instance in project acme",
    });
  });

  it("reports expired credentials instead of a missing instance (#630)", async () => {
    const { run } = fakeInstall(
      [],
      [
        [
          /^sql instances list/,
          fail(
            "ERROR: (gcloud.sql.instances.list) Reauthentication failed. cannot prompt during non-interactive execution.",
          ),
        ],
      ],
    );
    const operator = await takeSqlBackup(
      run,
      { projectId: "acme", env: "production", credentials: "operator" },
      "backup",
    );
    expect(operator.ok).toBe(false);
    if (operator.ok) return;
    expect(operator.error).toContain("gcloud credentials expired");
    expect(operator.error).toContain("gcloud auth login");
    expect(operator.error).not.toContain("Could not find");
    const job = await takeSqlBackup(
      run,
      { projectId: "acme", env: "production", credentials: "job" },
      "backup",
    );
    expect(job.ok).toBe(false);
    if (job.ok) return;
    expect(job.error).toContain("rejected this job's credentials");
    expect(job.error).not.toContain("gcloud auth login");
  });
});

/**
 * #1993 — a stepping stone whose infrastructure contract is the one the
 * services were configured for (stone-roll.ts): its images, its migrations,
 * the deep health check, and nothing of this code's own contract.
 */
describe("rollStoneKeepingConfiguration (#1993)", () => {
  const stone = { version: "0.12.28", images: IMAGES, migrationsContract: false };
  const deps = (
    events: string[],
    run: GcloudRunner,
    over: Partial<StoneRollDeps> = {},
  ): StoneRollDeps & { checkpoints: unknown[]; recorded: unknown[] } => {
    const checkpoints: unknown[] = [];
    const recorded: unknown[] = [];
    return {
      run,
      sleep: noSleep,
      reporter: recordingReporter().reporter,
      verifyImages: async (images) => {
        events.push(`verify ${images.map((i) => i.slug).join(",")}`);
        return true;
      },
      migrate: async (imageRef) => {
        events.push(`migrate ${imageRef}`);
        return { ok: true };
      },
      healthProbe: async () => ({ ok: true, probe: fakeHealth(events) }),
      recordDigests: async (d) => {
        recorded.push(d);
      },
      onCheckpoint: (c) => checkpoints.push(c),
      checkpoints,
      recorded,
      ...over,
    };
  };

  it("rolls the images with the connection budget: no other env, secret, volume, resource or IAM change", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events);
    const d = deps(events, run);
    const r = await rollStoneKeepingConfiguration(INSTALL, stone, d);
    expect(r).toEqual({ ok: true });
    const rolls = calls.filter((c) => c.startsWith("run services update "));
    expect(rolls).toHaveLength(4);
    for (const roll of rolls) {
      expect(roll).not.toMatch(
        /--memory|--cpu|--timeout|--update-secrets|--remove-secrets|--remove-env-vars|--set-env-vars|--add-volume|--remove-volume|--vpc|--network|--cpu-throttling/,
      );
      for (const env of roll.match(/--update-env-vars=(\S+)/g) ?? []) {
        expect(env).toMatch(
          /^--update-env-vars=CAELO_DB_(PUBLIC_)?POOL_MAX=\d+(,CAELO_DB_(PUBLIC_)?POOL_MAX=\d+)*$/,
        );
      }
    }
    // The budget of the database server as it runs (#1854): the admin's pools
    // and maximum instances, which a release's own roll sets since v0.12.26.
    const admin = rolls.find((c) => c.includes(ADMIN)) ?? "";
    expect(admin).toMatch(/--update-env-vars=CAELO_DB_POOL_MAX=\d+,CAELO_DB_PUBLIC_POOL_MAX=\d+/);
    expect(admin).toMatch(/--max-instances=\d+/);
    expect(calls.filter((c) => CONVERGE_WRITE.test(c))).toEqual([]);
    // Verified first, then the backup, then its own migrations.
    expect(indexOf(events, /^verify /)).toBeLessThan(indexOf(events, /sql backups create/));
    expect(indexOf(events, /sql backups create/)).toBeLessThan(
      indexOf(events, /^migrate registry\/admin@/),
    );
    expect(events).toContain("health deep 0.12.28");
    expect(d.recorded).toEqual([
      { admin: DIGEST.admin, gateway: DIGEST.gateway, "mcp-auth-proxy": DIGEST["mcp-auth-proxy"] },
    ]);
    // The rollback targets, then the backup, for a run killed half-way.
    expect(d.checkpoints.map((c) => Object.keys(c as object)[0])).toEqual([
      "priorRevisions",
      "backup",
    ]);
  });

  it("a resumed run keeps the interrupted run's backup and rollback targets", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events);
    const priorRevisions = {
      admin: "admin-before",
      gateway: "gateway-before",
      "staging-gateway": "staging-before",
      "mcp-auth-proxy": "proxy-before",
    };
    const d = deps(events, run, { resume: { backup: BACKUP, priorRevisions } });
    expect(await rollStoneKeepingConfiguration(INSTALL, stone, d)).toEqual({ ok: true });
    expect(calls.some((c) => c.startsWith("sql backups create"))).toBe(false);
    expect(d.checkpoints).toEqual([]);
  });

  it("unsigned images change nothing", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events);
    const d = deps(events, run, { verifyImages: async () => false });
    expect(await rollStoneKeepingConfiguration(INSTALL, stone, d)).toEqual({
      ok: false,
      rolledBack: false,
    });
    expect(calls.filter((c) => ANY_WRITE.test(c))).toEqual([]);
  });

  it("a failed deep health check puts the services back on what served before", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events);
    const d = deps(events, run, {
      healthProbe: async () => ({
        ok: true,
        probe: fakeHealth(events, { ok: false, error: "admin answered 503" }),
      }),
    });
    expect(await rollStoneKeepingConfiguration(INSTALL, stone, d)).toEqual({
      ok: false,
      rolledBack: true,
    });
    expect(calls.some((c) => /update-traffic \S+ .*--to-revisions/.test(c))).toBe(true);
    expect(d.recorded).toEqual([]);
  });
});

describe("rollStoneKeepingConfiguration pre-flights (#1993 review)", () => {
  it("refuses with nothing changed when the database server cannot be budgeted", async () => {
    const events: string[] = [];
    const { run, calls } = fakeInstall(events, [
      [/^sql instances describe /, ok(sqlInstanceJson("db-f1-micro", { max_connections: "6" }))],
    ]);
    const r = await rollStoneKeepingConfiguration(
      INSTALL,
      { version: "0.12.28", images: IMAGES, migrationsContract: false },
      {
        run,
        sleep: noSleep,
        reporter: recordingReporter().reporter,
        verifyImages: async () => true,
        migrate: async () => ({ ok: true }),
        healthProbe: async () => ({ ok: true, probe: fakeHealth(events) }),
        recordDigests: async () => {},
      },
    );
    expect(r).toEqual({ ok: false, rolledBack: false });
    expect(calls.filter((c) => ANY_WRITE.test(c))).toEqual([]);
  });
});

/**
 * #1993 — the roll golden: the exact arguments app-roll produces for fixed
 * installs, recorded with the roll configuration they belong to. Any
 * difference fails here. Changing what a roll applies therefore means
 * re-recording the golden (CAELO_UPDATE_ROLL_GOLDEN=1 bun test
 * packages/provisioning/src/upgrade/upgrade.test.ts), which only passes with
 * ROLL_CONFIG_VERSION raised to the golden's number, and CI
 * (scripts/roll-config-check.ts) refuses a changed golden without a raise
 * against the main it lands on. A refactor leaves the golden alone and
 * raises nothing (RELEASING.md, "Roll configuration").
 *
 * The installs cover what a roll can change:
 *   - never budgeted (services as an older install left them: only the env
 *     a roll needs to find the database and the site, no pool env, no
 *     budget labels, no secret files), on both Google Cloud providers and
 *     three database tiers, so every var and setting a roll would add
 *     shows;
 *   - converged on a roll configuration: the live state is the first
 *     install's roll of that configuration applied to its services
 *     (labels, pool env, secrets), with what an operator or an older
 *     contract left — the admin's memory raised above the floor and its
 *     maximum instances raised outside Caelo, the visitor gateway still
 *     mounting a retired secret file — so the logic that only runs on live
 *     values shows too. One install per configuration whose env contract
 *     grew: its recorded live state is frozen, so the install converged on
 *     an older configuration shows what a roll adds to it, and the one
 *     converged on the current configuration that nothing is left to add;
 *   - the converge route: the converge's hooks (upgrade/converge.ts
 *     `afterMigrations`) feed adjustingEnv the remote-MCP identity env
 *     (resolveRemoteMcpIdentity) and the database's DNS host, here for an
 *     install whose services still dial the instance's private IP.
 *
 * The golden also keeps the gcloud answers each install was recorded with
 * (`answers`) and replays them, so an edit to this file's shared fixtures
 * for another test cannot change it. Those answers are frozen: CI counts a
 * changed or dropped answer of a recorded install like a changed argument
 * (it could make a changed roll look the same). A call the recording does
 * not have is answered by the fixtures and added at the next re-recording,
 * which CI takes as coverage; new live state goes in a new install.
 */
describe("the roll golden (#1993)", () => {
  const GOLDEN = new URL("./__tests__/roll-config.golden.json", import.meta.url);

  type Recorded = Record<string, { readonly stdout: string; readonly exitCode: number }>;
  interface Golden {
    readonly rollConfigVersion: number;
    readonly installs: Record<string, Record<string, readonly string[]>>;
    readonly answers: Record<string, Recorded>;
  }
  interface GoldenInstall {
    readonly install: AppRollInstall;
    /** Fixture answers before the shared ones, built only when a call is not recorded. */
    readonly overrides?: () => Promise<[RegExp, Answer][]>;
    /** The converge route: what the converge's hooks hand adjustingEnv. */
    readonly converge?: { readonly databaseHost: string };
  }

  const tier =
    (name: string): (() => Promise<[RegExp, Answer][]>) =>
    async () => [
      [/^sql instances describe /, ok(sqlInstanceJson(name, { max_connections: "100" }))],
    ];

  const installs: Record<string, GoldenInstall> = {
    "gcp-firebase on db-f1-micro": { install: INSTALL },
    "gcp-firebase on db-custom-1-3840": { install: INSTALL, overrides: tier("db-custom-1-3840") },
    "gcp-firebase on db-custom-2-7680": { install: INSTALL, overrides: tier("db-custom-2-7680") },
    "gcp on db-f1-micro": { install: { ...INSTALL, provider: "gcp" } },
    "gcp-firebase on db-f1-micro, converged on roll configuration 4": {
      install: INSTALL,
      overrides: convergedInstall,
    },
    "gcp-firebase on db-f1-micro, converged on roll configuration 5": {
      install: INSTALL,
      overrides: convergedInstall,
    },
    "gcp-firebase on db-f1-micro, converge route, services on the private IP": {
      install: INSTALL,
      overrides: async () => [
        [
          new RegExp(`describe ${ADMIN} .*--format=json`),
          ok(ADMIN_JSON.replaceAll("db1.p-label.europe-west1.sql-psa.goog", "10.20.0.3")),
        ],
        [
          new RegExp(`describe ${GATEWAY} .*--format=json`),
          ok(GATEWAY_JSON.replaceAll("db1.p-label.europe-west1.sql-psa.goog", "10.20.0.3")),
        ],
        [
          new RegExp(`describe ${STAGING} .*--format=json`),
          ok(STAGING_JSON.replaceAll("db1.p-label.europe-west1.sql-psa.goog", "10.20.0.3")),
        ],
      ],
      converge: { databaseHost: "db1.p-label.europe-west1.sql-psa.goog" },
    },
  };

  /**
   * The live services after the first install's roll ran: its arguments
   * applied to the fixture services (applyRollArgs), plus what an operator
   * or an older contract left.
   */
  async function convergedInstall(): Promise<[RegExp, Answer][]> {
    const { run } = fakeInstall([]);
    const planned = await planAppRoll(INSTALL, IMAGES, run, { secretVolumes: true });
    if (!planned.ok) throw new Error(planned.error);
    const live: Record<string, string> = {
      [ADMIN]: ADMIN_JSON,
      [GATEWAY]: GATEWAY_JSON,
      [STAGING]: STAGING_JSON,
      [PROXY]: PROXY_JSON,
    };
    const out: [RegExp, Answer][] = [];
    for (const p of planned.plan.services) {
      const args = [...p.envFlags, ...p.resourceFlags, ...p.volumeFlags];
      let json = applyRollArgs(live[p.serviceName] as string, ["--image", p.imageRef, ...args]);
      if (p.slug === "admin") {
        // Raised by the operator: above the floor, and set outside Caelo.
        json = patchService(json, (svc) => {
          svc.spec.template.spec.containers[0].resources = { limits: { memory: "4Gi" } };
          svc.spec.template.metadata.annotations["autoscaling.knative.dev/maxScale"] = "3";
        });
      }
      if (p.slug === "gateway") {
        // An older contract's mount nothing reads any more (#1328).
        json = patchService(json, (svc) => {
          svc.spec.template.spec.volumes.push({
            name: "operator-oauth-client",
            secret: {
              secretName: "caelo-production-operator-oauth-client",
              items: [{ key: "latest", path: "client.json" }],
            },
          });
          svc.spec.template.spec.containers[0].volumeMounts.push({
            name: "operator-oauth-client",
            mountPath: "/secrets/operator-oauth-client",
          });
        });
      }
      out.push([new RegExp(`describe ${p.serviceName} .*--format=json`), ok(json)]);
    }
    return out;
  }

  /** The arguments of every install, replaying `answers` first; returns what it was answered. */
  async function rollArguments(
    answers: Golden["answers"],
  ): Promise<Pick<Golden, "installs" | "answers">> {
    const out: Golden["installs"] = {};
    const used: Golden["answers"] = {};
    for (const [name, { install, overrides, converge }] of Object.entries(installs)) {
      let fixtures: GcloudRunner | null = null;
      const recorded = answers[name] ?? {};
      const seen: Recorded = {};
      const run: GcloudRunner = async (args) => {
        const line = args.join(" ");
        const replay = recorded[line];
        if (!replay) fixtures ??= fakeInstall([], overrides ? await overrides() : []).run;
        const answer = replay
          ? {
              ok: replay.exitCode === 0,
              stdout: replay.stdout,
              stderr: "",
              exitCode: replay.exitCode,
            }
          : await (fixtures as GcloudRunner)(args);
        seen[line] = { stdout: answer.stdout, exitCode: answer.exitCode };
        return answer;
      };
      const planned = await planAppRoll(install, IMAGES, run, { secretVolumes: true });
      if (!planned.ok) throw new Error(`${name}: ${planned.error}`);
      let plan = planned.plan;
      if (converge) {
        const services = Object.fromEntries(
          plan.services.map((p) => [p.slug, p.serviceName]),
        ) as Record<RollSlug, string>;
        const identity = await resolveRemoteMcpIdentity({ ...install, services }, { run });
        if (!identity.ok) throw new Error(`${name}: ${identity.error}`);
        plan = adjustingEnv(plan, {
          leaveUntouched: [],
          extraEnv: remoteMcpIdentityEnv(identity.identity),
          databaseHost: converge.databaseHost,
        });
      }
      const services: Record<string, readonly string[]> = {};
      for (const p of plan.services) {
        services[p.slug] = serviceRollArgs({
          serviceName: p.serviceName,
          region: install.region,
          projectId: install.projectId,
          imageRef: p.imageRef,
          serviceAccount: rollServiceAccount(p.slug, install.projectId, install.env),
          envFlags: p.envFlags,
          resourceFlags: p.resourceFlags,
          volumeFlags: p.volumeFlags,
        });
      }
      services["jobs moved onto the admin's image"] = adminImageJobs(install.env).map(
        (j) => j.name,
      );
      out[name] = services;
      used[name] = Object.fromEntries(Object.entries(seen).sort(([a], [b]) => a.localeCompare(b)));
    }
    return { installs: out, answers: used };
  }

  it("app-roll applies exactly what the golden records, for the roll configuration it names", async () => {
    const record = process.env.CAELO_UPDATE_ROLL_GOLDEN === "1";
    const golden = (
      record && !existsSync(GOLDEN) ? { answers: {} } : JSON.parse(readFileSync(GOLDEN, "utf8"))
    ) as Golden;
    const actual = await rollArguments(golden.answers ?? {});
    if (record) {
      const next: Golden = { rollConfigVersion: ROLL_CONFIG_VERSION, ...actual };
      writeFileSync(GOLDEN, `${JSON.stringify(next, null, 2)}\n`);
      return;
    }
    // A roll that applies something else is a new roll configuration: raise
    // ROLL_CONFIG_VERSION with its step, then re-record (see above).
    expect(actual.installs).toEqual(golden.installs);
    expect(golden.rollConfigVersion).toBe(ROLL_CONFIG_VERSION);
  });

  it("the converged install rolls what only live values decide", async () => {
    const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Golden;
    const converged = golden.installs[
      "gcp-firebase on db-f1-micro, converged on roll configuration 5"
    ] as Record<string, readonly string[]>;
    const admin = (converged.admin ?? []).join(" ");
    // Never lowers the memory the operator raised; no contract var to add.
    expect(admin).not.toContain("--memory=");
    expect(admin).not.toContain("--update-env-vars=");
    // The retired secret file goes with its volume (#954).
    expect((converged.gateway ?? []).join(" ")).toContain("--remove-volume=operator-oauth-client");
    // An install converged on configuration 4 gets exactly what
    // configuration 5 added to the admin's env (epic #1872), and still
    // keeps the operator's memory.
    const older = golden.installs[
      "gcp-firebase on db-f1-micro, converged on roll configuration 4"
    ] as Record<string, readonly string[]>;
    expect((older.admin ?? []).filter((a) => a.startsWith("--update-env-vars="))).toEqual([
      "--update-env-vars=CAELO_RENDER_JOB=projects/acme/locations/europe-west1/jobs/caelo-production-render,CAELO_PIPELINE_BUCKET=acme-caelo-production-pipeline",
    ]);
    expect((older.admin ?? []).join(" ")).not.toContain("--memory=");
    const route = golden.installs[
      "gcp-firebase on db-f1-micro, converge route, services on the private IP"
    ] as Record<string, readonly string[]>;
    const routeAdmin = (route.admin ?? []).join(" ");
    expect(routeAdmin).toContain("CAELO_ADMIN_URL=");
    expect(routeAdmin).toContain("db1.p-label.europe-west1.sql-psa.goog");
    expect(routeAdmin).not.toContain("10.20.0.3");
  });
});

interface ServiceEnv {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef: { name: string; key: string } };
}
interface ServiceContainer {
  image?: string;
  env: ServiceEnv[];
  volumeMounts: { name: string; mountPath: string }[];
  resources?: { limits: Record<string, string> };
}
interface ServiceVolume {
  name: string;
  secret?: { secretName: string; items: { key: string; path: string }[] };
  csi?: { driver: string; volumeAttributes: { bucketName: string } };
}
/** The parts of a described Cloud Run service the golden's live states touch. */
interface ServiceDoc {
  metadata: { labels?: Record<string, string> };
  spec: {
    template: {
      metadata: { annotations: Record<string, string> };
      spec: {
        timeoutSeconds?: number;
        volumes: ServiceVolume[];
        containers: [ServiceContainer, ...ServiceContainer[]];
      };
    };
  };
}

/** `json` with `edit` applied to its parsed service (missing parts filled in). */
function patchService(json: string, edit: (svc: ServiceDoc) => void): string {
  const raw = JSON.parse(json) as {
    metadata?: ServiceDoc["metadata"];
    spec: {
      template: {
        metadata?: { annotations?: Record<string, string> };
        spec: {
          timeoutSeconds?: number;
          volumes?: ServiceVolume[];
          containers: Partial<ServiceContainer>[];
        };
      };
    };
  };
  const [first = {}, ...rest] = raw.spec.template.spec.containers;
  const svc: ServiceDoc = {
    ...raw,
    metadata: raw.metadata ?? {},
    spec: {
      ...raw.spec,
      template: {
        ...raw.spec.template,
        metadata: { annotations: raw.spec.template.metadata?.annotations ?? {} },
        spec: {
          ...raw.spec.template.spec,
          volumes: raw.spec.template.spec.volumes ?? [],
          containers: [
            { ...first, env: first.env ?? [], volumeMounts: first.volumeMounts ?? [] },
            ...rest.map((c) => ({ ...c, env: c.env ?? [], volumeMounts: c.volumeMounts ?? [] })),
          ],
        },
      },
    },
  };
  edit(svc);
  return JSON.stringify(svc);
}

/** gcloud's list value: `a,b` or the `^<d>^a<d>b` escape (stack-converge.ts `listFlag`). */
function listValue(raw: string): string[] {
  const escaped = /^\^(.)\^(.*)$/s.exec(raw);
  return escaped ? (escaped[2] as string).split(escaped[1] as string) : raw.split(",");
}

/** `k=v` pairs of a list value. */
function listPairs(raw: string): Record<string, string> {
  return Object.fromEntries(
    listValue(raw).map((pair) => {
      const at = pair.indexOf("=");
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
}

/** `name=value` split at the first `=`. */
function splitPair(pair: string): [string, string] {
  const at = pair.indexOf("=");
  return [pair.slice(0, at), pair.slice(at + 1)];
}

/**
 * A described service after `gcloud run services update` ran with `args`:
 * the subset of flags app-roll emits. An unknown flag throws, so a roll
 * that learns a new one extends this before the golden can record it.
 */
function applyRollArgs(json: string, args: readonly string[]): string {
  return patchService(json, (svc) => {
    const template = svc.spec.template;
    const container = template.spec.containers[0];
    const annotations = template.metadata.annotations;
    const setEnv = (name: string, entry: Omit<ServiceEnv, "name">) => {
      container.env = [...container.env.filter((e) => e.name !== name), { name, ...entry }];
    };
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] as string;
      const [flag, value] = arg.includes("=") ? splitPair(arg) : [arg, ""];
      switch (flag) {
        case "--image":
          container.image = args[++i];
          break;
        case "--update-env-vars":
          for (const [name, v] of Object.entries(listPairs(value))) setEnv(name, { value: v });
          break;
        case "--remove-env-vars":
        case "--remove-secrets":
          for (const name of listValue(value)) {
            if (name.startsWith("/")) {
              const dir = name.slice(0, name.lastIndexOf("/"));
              container.volumeMounts = container.volumeMounts.filter((m) => m.mountPath !== dir);
            } else {
              container.env = container.env.filter((e) => e.name !== name);
            }
          }
          break;
        case "--update-secrets":
          for (const [target, ref] of Object.entries(listPairs(value))) {
            const [secretName = "", key = ""] = ref.split(":");
            if (target.startsWith("/")) {
              const dir = target.slice(0, target.lastIndexOf("/"));
              const volume = `secret-${template.spec.volumes.length}`;
              template.spec.volumes.push({
                name: volume,
                secret: { secretName, items: [{ key, path: target.slice(dir.length + 1) }] },
              });
              container.volumeMounts.push({ name: volume, mountPath: dir });
            } else {
              setEnv(target, { valueFrom: { secretKeyRef: { name: secretName, key } } });
            }
          }
          break;
        case "--memory":
          container.resources = { limits: { ...container.resources?.limits, memory: value } };
          break;
        case "--cpu":
          container.resources = { limits: { ...container.resources?.limits, cpu: value } };
          break;
        case "--cpu-throttling":
          annotations["run.googleapis.com/cpu-throttling"] = "true";
          break;
        case "--max-instances":
          annotations["autoscaling.knative.dev/maxScale"] = value;
          break;
        case "--min-instances":
          annotations["autoscaling.knative.dev/minScale"] = value;
          break;
        case "--timeout":
          template.spec.timeoutSeconds = Number(value);
          break;
        case "--execution-environment":
          annotations["run.googleapis.com/execution-environment"] = value;
          break;
        case "--clear-network":
          delete annotations["run.googleapis.com/network-interfaces"];
          break;
        case "--update-labels":
          svc.metadata.labels = { ...svc.metadata.labels, ...listPairs(value) };
          break;
        case "--add-volume": {
          const opts = listPairs(value);
          if (opts.type !== "cloud-storage")
            throw new Error(`applyRollArgs: volume type ${opts.type}`);
          template.spec.volumes.push({
            name: opts.name ?? "",
            csi: {
              driver: "gcsfuse.run.googleapis.com",
              volumeAttributes: { bucketName: opts.bucket ?? "" },
            },
          });
          break;
        }
        case "--add-volume-mount": {
          const opts = listPairs(value);
          container.volumeMounts.push({
            name: opts.volume ?? "",
            mountPath: opts["mount-path"] ?? "",
          });
          break;
        }
        case "--remove-volume":
          template.spec.volumes = template.spec.volumes.filter((v) => v.name !== value);
          break;
        case "--remove-volume-mount":
          container.volumeMounts = container.volumeMounts.filter((m) => m.mountPath !== value);
          break;
        default:
          throw new Error(
            `applyRollArgs does not know ${arg}: teach it before recording the golden`,
          );
      }
    }
  });
}
