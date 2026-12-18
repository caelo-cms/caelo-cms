// SPDX-License-Identifier: MPL-2.0

/**
 * The upgrader job (upgrader-job.ts) against fakes: an in-memory request
 * queue, a fake gcloud for a healthy gcp-firebase install, a fake signed
 * manifest and health probe. Checks the two stages (#1029: stage 1 moves the
 * job onto the target's image, stage 2 does everything else), the order
 * (backup before migrations), what lands on the timeline, and how each
 * failure ends the request.
 */

import { describe, expect, it } from "bun:test";
import type { StoredUpdatePolicy } from "@caelo-cms/shared";
import type { GcloudResult } from "./gcloud.js";
import type { GcloudRunner } from "./gcloud-retry.js";
import type { InstallMetadata } from "./install-state.js";
import type { JobClaim } from "./job-handover.js";
import type { ReleaseManifest, ReleaseManifestResult } from "./release-manifest.js";
import { StateLockHeldError } from "./state-store.js";
import {
  ADMIN_AMD64,
  ADMIN_INDEX,
  fakeRegistryFetch,
  GATEWAY_AMD64,
  GATEWAY_INDEX,
} from "./upgrade/__tests__/live-indexes.js";
import type { HealthOutcome, HealthProbe } from "./upgrade/health.js";
import {
  createReleaseImageForms,
  type ImageFormsResult,
  type ReleaseImageForms,
} from "./upgrade/image-forms.js";
import { type IamTester, resourceName } from "./upgrader-iam-preflight.js";
import {
  type ClaimedUpdate,
  runUpgraderJob,
  type UpdateEnd,
  type UpdateFacts,
  type UpgraderJobDeps,
  type UpgraderQueue,
} from "./upgrader-job.js";

const ok = (stdout = ""): GcloudResult => ({ ok: true, stdout, stderr: "", exitCode: 0 });
const fail = (stderr: string): GcloudResult => ({ ok: false, stdout: "", stderr, exitCode: 1 });
const D = (c: string) => `sha256:${c.repeat(64)}`;
/**
 * The linux/amd64 platform manifest inside release index `D(c)`. Cloud Run
 * reports this one as a revision's `status.imageDigest` while the release
 * manifest and install.json name the index (#860 root cause).
 */
const P = (c: string) => `sha256:${"f".repeat(63)}${c}`;

const MIRROR = "europe-west1-docker.pkg.dev/caelo-website/caelo-cms-images/x";

/** `gcloud run revisions describe --format=json` of a revision deployed as `deployed` (null: by tag). */
const revisionJson = (deployed: string | null, resolved: string) =>
  JSON.stringify({
    spec: { containers: [{ image: deployed ? `${MIRROR}@${deployed}` : `${MIRROR}:0.10.45` }] },
    status: { imageDigest: `${MIRROR}@${resolved}` },
  });

/** Serving revisions deployed as `admin` / `gateway` (index digests); the proxy serves D("3"). */
const servingAs = (admin: string, gateway: string): [RegExp, Answer] => [
  /^run revisions describe (\S+)/,
  (l) =>
    ok(
      l.includes("-admin-")
        ? revisionJson(admin, `sha256:${"e".repeat(64)}`)
        : l.includes(PROXY)
          ? revisionJson(D("3"), P("3"))
          : revisionJson(gateway, `sha256:${"d".repeat(64)}`),
    ),
];

/** `gcloud artifacts docker tags list` of the mirror: `tags` maps release version → digest. */
const releaseTags = (slug: "admin" | "gateway", tags: Record<string, string>): [RegExp, Answer] => [
  new RegExp(`^artifacts docker tags list \\S+/${slug} `),
  ok(
    Object.entries(tags)
      .map(([v, d]) => `projects/p/locations/l/repositories/r/packages/${slug}/tags/${v}\t${d}`)
      .join("\n"),
  ),
];

const ADMIN = "caelo-production-admin-aaa";
// #1328 — gcp-firebase: the visitor gateway is the fixed-name data gateway,
// the MCP-Auth-Proxy the service that was the gateway (E13 a).
const GATEWAY = "caelo-production-data-gateway";
const PROXY = "caelo-production-gateway-bbb";

const MANIFEST: ReleaseManifest = {
  manifestVersion: 1,
  version: "0.11.0",
  channel: "stable",
  digests: { admin: D("a"), gateway: D("b"), ops: D("c"), "mcp-auth-proxy": D("d") },
  minFromVersion: "0.10.0",
  infraContractVersion: 2,
  migrations: { contract: false, lastContractVersion: null, head: "0267_platform_updates" },
  security: true,
  advisories: ["GHSA-abcd-efgh-ijkm"],
};

const POLICY: StoredUpdatePolicy = {
  mode: "notify",
  autoSecurity: false,
  autoPatch: false,
  autoMinor: false,
  autoConverge: false,
  channel: "stable",
  windowStart: null,
  windowEnd: null,
  windowTimezone: "UTC",
  soakHours: 24,
  securitySoakHours: 2,
  paused: false,
  pausedReason: null,
  pausedAt: null,
  pausedUntil: null,
  pausedByOwner: false,
  updatedAt: "2026-10-13T00:00:00Z",
};

const META: InstallMetadata = {
  installId: "gcp-firebase-acme",
  provider: "gcp-firebase",
  projectId: "acme",
  domain: "acme.com",
  ownerEmail: "owner@acme.com",
  region: "europe-west1",
  createdAt: "2026-01-01T00:00:00Z",
  imageDigests: { admin: D("1"), gateway: D("2"), "mcp-auth-proxy": D("3") },
  releaseVersion: "0.10.45",
  infraContractVersion: 2,
};

const manifestOf = (
  version: string,
  admin: string,
  gateway: string,
  proxy = D("3"),
): ReleaseManifestResult => ({
  ok: true,
  manifest: {
    ...MANIFEST,
    version,
    digests: { admin, gateway, ops: D("c"), "mcp-auth-proxy": proxy },
  },
});

const serviceJson = (image: string, env: unknown[]) =>
  JSON.stringify({ spec: { template: { spec: { containers: [{ image, env }] } } } });
const secretRef = (name: string, secret: string) => ({
  name,
  valueFrom: { secretKeyRef: { name: `caelo-production-${secret}`, key: "latest" } },
});
const ADMIN_JSON = serviceJson("registry/admin@sha256:old", [
  { name: "CAELO_FIREBASE_SITE", value: "caelo-production-site-abc123" },
  {
    name: "ADMIN_DATABASE_URL",
    value:
      "postgresql://admin_role@db1.p-label.europe-west1.sql-psa.goog:5432/cms_admin?sslmode=verify-full&sslrootcert=/etc/caelo/db-ca/cloudsql-global.pem",
  },
  secretRef("ADMIN_DATABASE_PASSWORD", "postgres-password"),
]);
const GATEWAY_JSON = serviceJson("registry/gateway@sha256:old", []);
const PROXY_JSON = serviceJson("registry/mcp-auth-proxy@sha256:old", []);

type Answer = GcloudResult | ((line: string) => GcloudResult);

function fakeGcloud(events: string[], overrides: [RegExp, Answer][] = []) {
  const rules: [RegExp, Answer][] = [
    ...overrides,
    [/^run services list .*caelo-production-admin/, ok(`${ADMIN}\n`)],
    [/^run services list .*caelo-production-data-gateway/, ok(`${GATEWAY}\n`)],
    [/^run services list .*caelo-production-gateway/, ok(`${PROXY}\n`)],
    // #1330 — the staging gateway, serving the gateway's image (below).
    [
      /^run services list .*caelo-production-staging-gateway/,
      ok("caelo-production-staging-gateway\n"),
    ],
    [/describe (\S+) .*revisionName/, (l) => ok(`${l.split(" ")[3]}-00001-old\n`)],
    [new RegExp(`describe ${ADMIN} .*--format=json`), ok(ADMIN_JSON)],
    [new RegExp(`describe ${GATEWAY} .*--format=json`), ok(GATEWAY_JSON)],
    [new RegExp(`describe ${PROXY} .*--format=json`), ok(PROXY_JSON)],
    [/describe (\S+) .*status\.url/, (l) => ok(`https://${l.split(" ")[3]}-xyz.a.run.app\n`)],
    [
      /^run revisions describe (\S+)/,
      (l) =>
        ok(
          l.includes("-admin-")
            ? revisionJson(D("1"), P("1"))
            : l.includes(PROXY)
              ? revisionJson(D("3"), P("3"))
              : revisionJson(D("2"), P("2")),
        ),
    ],
    [/^sql instances list/, ok("caelo-production-pg-abc\n")],
    // #1772 — the tier and flags the connection budget is computed from.
    [
      /^sql instances describe /,
      ok(
        JSON.stringify({
          settings: {
            tier: "db-f1-micro",
            databaseFlags: [{ name: "max_connections", value: "100" }],
          },
        }),
      ),
    ],
    [/^sql backups list/, ok("1760000000000\n")],
  ];
  const run: GcloudRunner = async (args) => {
    const line = args.join(" ");
    events.push(`gcloud ${line}`);
    const rule = rules.find(([re]) => re.test(line));
    if (!rule) return ok("{}");
    return typeof rule[1] === "function" ? rule[1](line) : rule[1];
  };
  return run;
}

/** An in-memory queue holding one pending request. */
function memoryQueue(request: ClaimedUpdate | null, over: Partial<JobClaim> = {}) {
  const events: { phase: string; level: string; message: string }[] = [];
  const facts: UpdateFacts[] = [];
  const handovers: { from: string | null; to: string | null }[] = [];
  let handedOver = true;
  let end: UpdateEnd | null = null;
  const queue: UpgraderQueue = {
    claimUpgrade: async (execution) =>
      request ? { request, resume: false, execution, ...over } : null,
    handover: async (_id, from, to) => {
      handovers.push({ from, to });
      return handedOver;
    },
    event: async (_id, phase, level, message) => {
      events.push({ phase, level, message });
    },
    record: async (_id, f) => {
      facts.push(f);
    },
    finish: async (_id, e) => {
      end = e;
      return true;
    },
  };
  return {
    queue,
    events,
    facts,
    handovers,
    refuseHandover: () => {
      handedOver = false;
    },
    end: () => end,
  };
}

function healthProbe(order: string[], deep: HealthOutcome): HealthProbe {
  return {
    baseline: async () => {
      order.push("health baseline");
      return { ok: true, detail: "reachable" };
    },
    deep: async () => {
      order.push("health deep");
      return deep;
    },
  };
}

function setup(
  opts: {
    request?: Partial<ClaimedUpdate>;
    manifest?: ReleaseManifestResult;
    /** Manifests of other versions than the target (the serving release's). */
    manifests?: Record<string, ReleaseManifestResult>;
    meta?: InstallMetadata | null;
    gcloud?: [RegExp, Answer][];
    deep?: HealthOutcome;
    migrate?: { ok: boolean; error?: string };
    locked?: boolean;
    lockDenied?: boolean;
    /** The lock broke a dead run's lock on the way, with this message. */
    brokeStaleLock?: string;
    /**
     * The release mirror (#1025): by default index `D(c)` lists platform
     * manifest `P(c)`; `down` makes every index read fail as an outage.
     */
    imageForms?: ReleaseImageForms | "down";
    /** IAM's answer: permissions withheld per resource name. */
    iamWithheld?: Record<string, readonly string[]>;
    /** A resource IAM cannot be asked about. */
    iamError?: string;
    /** The release this image belongs to; default the target's (stage 2). */
    ownVersion?: string;
    /** The image this run executes; default the target's ops image. */
    ownDigest?: string | null;
    claim?: Partial<JobClaim>;
    imageSigned?: boolean;
    pointError?: string;
    startError?: string;
    executionState?: "running" | "ended" | "unreadable";
    /** #1993 — the stable releases the registry lists; empty by default. */
    releases?: readonly string[] | "down";
  } = {},
) {
  const order: string[] = [];
  const request: ClaimedUpdate = {
    id: "req-1",
    targetVersion: "0.11.0",
    trigger: "manual",
    policy: POLICY,
    ...opts.request,
  };
  const q = memoryQueue(request, opts.claim);
  const written: InstallMetadata[] = [];
  const deps: UpgraderJobDeps = {
    queue: q.queue,
    run: fakeGcloud(order, opts.gcloud),
    sleep: async () => {},
    projectId: "acme",
    region: "europe-west1",
    env: "production",
    execution: "caelo-production-upgrader-x1",
    ownVersion: opts.ownVersion ?? request.targetVersion,
    verifyImage: async (slug, digest) => {
      order.push(`cosign ${slug}@${digest}`);
      return opts.imageSigned ?? true;
    },
    ownImageDigest: async () => (opts.ownDigest === undefined ? D("c") : opts.ownDigest),
    pointJobAt: async (digest) => {
      order.push(`point job at ${digest}`);
      return opts.pointError ? { ok: false, error: opts.pointError } : { ok: true };
    },
    startJob: async () => {
      order.push("start job");
      return opts.startError
        ? { ok: false, error: opts.startError }
        : { ok: true, execution: "caelo-production-upgrader-x2" };
    },
    executionState: async (execution) => {
      order.push(`state of ${execution}`);
      if (opts.executionState === "unreadable") throw new Error("Cloud Run answered 503");
      return opts.executionState === "running" ? "running" : "failed";
    },
    iam: fakeIam(order, opts.iamWithheld ?? {}, opts.iamError),
    fetchManifest: async (v) => {
      order.push(`manifest ${v}`);
      const other = opts.manifests?.[v];
      if (other) return other;
      if (v !== MANIFEST.version) {
        return { ok: false, error: { code: "registry", message: `no release manifest for v${v}` } };
      }
      return opts.manifest ?? { ok: true, manifest: MANIFEST };
    },
    listReleases: async () => {
      order.push("list releases");
      return opts.releases === "down"
        ? { ok: false, error: { code: "registry", message: "HTTP 503", transient: true } }
        : { ok: true, versions: opts.releases ?? [] };
    },
    imageForms:
      typeof opts.imageForms === "object"
        ? opts.imageForms
        : fakeImageForms(order, opts.imageForms === "down"),
    lockState: (onBreak) => {
      order.push("lock");
      if (opts.locked) throw new StateLockHeldError("held by caelo installer");
      if (opts.lockDenied) throw new Error("storage.objects.list denied");
      if (opts.brokeStaleLock) onBreak(opts.brokeStaleLock);
      return () => order.push("unlock");
    },
    readInstall: () => (opts.meta === undefined ? META : opts.meta),
    writeInstall: (m) => {
      written.push(m);
    },
    migrate: async (imageRef) => {
      order.push(`migrate ${imageRef}`);
      return opts.migrate ?? { ok: true };
    },
    healthProbe: async () => ({
      ok: true,
      probe: healthProbe(order, opts.deep ?? { ok: true, detail: "fine" }),
    }),
    now: () => new Date("2026-10-13T12:00:00Z"),
    log: () => {},
  };
  return { deps, order, q, written };
}

/**
 * The release mirror's indexes as {@link ReleaseImageForms}: index `D(c)`
 * lists platform manifest `P(c)` (#1025). Signed platform digests win, as
 * in createReleaseImageForms.
 */
function fakeImageForms(order: string[], down: boolean): ReleaseImageForms {
  const ofIndex = async (slug: string, index: string): Promise<ImageFormsResult> => {
    order.push(`index ${slug}@${index}`);
    if (down) return { ok: false, transient: true, message: "the mirror answered HTTP 503" };
    const platform = P(index.slice(-1));
    return { ok: true, digests: [index, platform], amd64: platform };
  };
  return {
    ofIndex,
    of: async (m, slug) => {
      const index = m.digests[slug];
      if (!index) return { ok: false, transient: false, message: `no ${slug} image` };
      const signed = m.platformDigests?.[slug];
      if (signed) return { ok: true, digests: [index, signed], amd64: signed };
      return ofIndex(slug, index);
    },
  };
}

/** IAM granting everything asked except `withheld` per resource; `error` names a resource it cannot be asked about. */
function fakeIam(
  order: string[],
  withheld: Record<string, readonly string[]>,
  error?: string,
): IamTester {
  return {
    granted: async (resource, permissions) => {
      const name = resourceName(resource);
      order.push(`iam ${name}`);
      if (error && name === error) return { ok: false, error: "HTTP 503 backend unavailable" };
      const no = withheld[name] ?? [];
      return { ok: true, granted: permissions.filter((p) => !no.includes(p)) };
    },
  };
}

const step = (order: string[], re: RegExp) => order.findIndex((l) => re.test(l));

describe("runUpgraderJob", () => {
  it("does nothing without a pending request", async () => {
    const { deps } = setup();
    const r = await runUpgraderJob({ ...deps, queue: memoryQueue(null).queue });
    expect(r).toEqual({ exitCode: 0, requestId: null, status: null });
  });

  it("happy path: verify, backup, migrate, roll, health, record — in that order", async () => {
    const { deps, order, q, written } = setup();
    const r = await runUpgraderJob(deps);
    expect(r).toEqual({ exitCode: 0, requestId: "req-1", status: "succeeded" });
    const manifest = step(order, /^manifest 0\.11\.0/);
    const backup = step(order, /^gcloud sql backups create/);
    const migrate = step(order, /^migrate .*admin@sha256:a{64}/);
    const roll = step(order, /^gcloud run services update caelo-production-admin-aaa/);
    const deep = step(order, /^health deep/);
    expect([manifest, backup, migrate, roll, deep].every((i) => i >= 0)).toBe(true);
    expect(manifest < backup && backup < migrate && migrate < roll && roll < deep).toBe(true);
    // Stage 2 runs the target's image already: the job stays where it is.
    expect(order.some((l) => /jobs update caelo-production-upgrader/.test(l))).toBe(false);
    expect(order).not.toContain("start job");
    // Images come from the signed manifest, pinned by digest, from the fixed mirror.
    expect(
      order.some((l) =>
        l.includes(`europe-west1-docker.pkg.dev/caelo-website/caelo-cms-images/admin@${D("a")}`),
      ),
    ).toBe(true);
    expect(written.at(-1)).toMatchObject({
      releaseVersion: "0.11.0",
      imageDigests: { admin: D("a"), gateway: D("b") },
    });
    expect(q.facts).toContainEqual(
      expect.objectContaining({ manifestSecurity: true, opsDigest: D("c") }),
    );
    expect(q.facts).toContainEqual({ backupId: "1760000000000" });
    expect(q.end()).toEqual({
      status: "succeeded",
      reason: null,
      codes: [],
      pauseAutoUpdates: false,
    });
    const phases = [...new Set(q.events.map((e) => e.phase))];
    expect(phases).toEqual([
      "start",
      "verify",
      "assess",
      "backup",
      "health-baseline",
      "migrations",
      "roll",
      "health",
      "record",
      "finish",
    ]);
  });

  it("#1772: an update from Settings → Updates brings the admin's pools and max instances to the budget", async () => {
    // An install from before #1254: no pool env, no maximum on the admin
    // (the fake's services carry none), on the default db-f1-micro. The
    // upgrader reads the instance with the rights its backup role holds.
    const { deps, order, q } = setup();
    const r = await runUpgraderJob(deps);
    expect(r).toMatchObject({ exitCode: 0, status: "succeeded" });
    // The timeline on Settings → Updates says what changed for the admin.
    expect(q.events).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message:
          "this update brings the services to the connection budget of their database server (db-f1-micro, 614 MB, max_connections 100): the admin's maximum: 1 instance (none set before, which is Cloud Run's 100); the admin's cms_admin pool: 4 (none set before, which is 10); the admin's cms_public pool: 4 (none set before, which is 10); the visitor gateway's maximum: 6 instances (none set before, which is Cloud Run's 100). Caelo sets these from the database server's size at every update, so a larger machine type brings more at the next one. A machine type changed in the Google Cloud console stays through every update; running the installer again would plan to move it back (#1859).",
      }),
    );
    const describe = step(
      order,
      /^gcloud sql instances describe caelo-production-pg-abc --project acme --format=json$/,
    );
    const backup = step(order, /^gcloud sql backups create/);
    expect(describe).toBeGreaterThanOrEqual(0);
    // Planned read-only, before the backup, the first write.
    expect(describe).toBeLessThan(backup);
    const roll = order.find((l) =>
      /^gcloud run services update caelo-production-admin-aaa/.test(l),
    );
    expect(roll).toContain("--image ");
    expect(roll).toContain("--max-instances=1");
    expect(roll).toMatch(/CAELO_DB_POOL_MAX=4,CAELO_DB_PUBLIC_POOL_MAX=4/);
    // What it set is recorded on the service in the same revision, with
    // the right the job holds to update that service: the next update
    // tells Caelo's values, which follow the database, from the Owner's.
    expect(roll).toContain(
      "--update-labels=caelo-budget-max-instances=1,caelo-budget-pool=4,caelo-budget-public-pool=4",
    );
    // The upgrader changes nothing on the database server.
    expect(order.some((l) => /^gcloud sql instances patch/.test(l))).toBe(false);
  });

  it("#1772: a database server whose settings cannot size the pools stops the run; nothing changed", async () => {
    const { deps, order, q, written } = setup({
      gcloud: [
        [
          /^sql instances describe /,
          ok(JSON.stringify({ settings: { tier: "db-f1-micro", databaseFlags: [] } })),
        ],
      ],
    });
    const r = await runUpgraderJob(deps);
    expect(r).toMatchObject({ exitCode: 1, status: "failed" });
    expect(q.end()?.codes).toEqual(["plan"]);
    expect(q.end()?.reason).toContain(
      "Nothing was changed: the connection budget can't be applied: the Cloud SQL instance caelo-production-pg-abc sets no max_connections flag",
    );
    expect(order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
    expect(written).toEqual([]);
  });

  it("#1328: a target manifest without an MCP-Auth-Proxy image stops before anything changes", async () => {
    const { "mcp-auth-proxy": _none, ...digests } = MANIFEST.digests;
    const { deps, order, q, written } = setup({
      manifest: { ok: true, manifest: { ...MANIFEST, digests } },
    });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("failed");
    expect(q.end()?.codes).toEqual(["manifest"]);
    expect(q.end()?.reason).toContain("names no mcp-auth-proxy image");
    expect(order.some((l) => l.startsWith("gcloud sql backups create"))).toBe(false);
    expect(order.some((l) => l.startsWith("migrate "))).toBe(false);
    expect(order.some((l) => l.startsWith("gcloud run services update"))).toBe(false);
    expect(written).toEqual([]);
  });

  it("#815: decides first, locks right before the backup, holds the lock to the end", async () => {
    const ok = setup();
    await runUpgraderJob(ok.deps);
    const lock = ok.order.indexOf("lock");
    expect(lock).toBeGreaterThan(step(ok.order, /^manifest 0\.11\.0/));
    expect(lock).toBeLessThan(step(ok.order, /^gcloud sql backups create/));
    expect(ok.order.indexOf("unlock")).toBeGreaterThan(
      step(ok.order, /jobs update caelo-production-upgrader/),
    );

    const busy = setup({ locked: true });
    const r = await runUpgraderJob(busy.deps);
    expect(r.status).toBe("failed");
    expect(busy.q.end()?.codes).toEqual(["state-locked"]);
    expect(busy.order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
    expect(busy.order).not.toContain("unlock");
  });

  it("#818: checks IAM after the decision and before the lock, the backup and the roll", async () => {
    const { deps, order } = setup();
    expect((await runUpgraderJob(deps)).status).toBe("succeeded");
    const firstIam = step(order, /^iam /);
    expect(firstIam).toBeGreaterThan(step(order, /^manifest 0\.11\.0/));
    expect(firstIam).toBeLessThan(order.indexOf("lock"));
    expect(firstIam).toBeLessThan(step(order, /^gcloud sql backups create/));
    // Every resource the run acts on is asked about, each once.
    expect(order.filter((l) => l.startsWith("iam ")).sort()).toEqual(
      [
        "iam gs://acme-caelo-ops",
        "iam gs://acme-caelo-ops/install/",
        "iam projects/acme",
        "iam projects/acme/locations/europe-west1/jobs/caelo-production-upgrader",
        "iam projects/acme/serviceAccounts/caelo-mcp@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-audit-run@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-audit@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-build@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-capture@acme.iam.gserviceaccount.com",
        // Epic #1872 — the render job.
        "iam projects/acme/serviceAccounts/caelo-production-render@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-gateway-sa@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-import@acme.iam.gserviceaccount.com",
        // Epic #1644 — the collection index job and the plugin batch job.
        "iam projects/acme/serviceAccounts/caelo-production-index@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-plugin-batch@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-mcp-proxy-sa@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-run-sa@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-stg-gw-sa@acme.iam.gserviceaccount.com",
        "iam projects/acme/serviceAccounts/caelo-production-upgrader@acme.iam.gserviceaccount.com",
        "iam projects/caelo-website/locations/europe-west1/repositories/caelo-cms-images",
      ].sort(),
    );
  });

  it("#1330: a staging gateway that serves another image than the gateway stops the run; nothing changed", async () => {
    const { deps, order, q, written } = setup({
      gcloud: [
        [
          /^run revisions describe caelo-production-staging-gateway/,
          ok(revisionJson(D("9"), P("9"))),
        ],
      ],
    });
    const r = await runUpgraderJob(deps);
    expect(r).toMatchObject({ exitCode: 1, status: "failed" });
    expect(q.end()?.reason).toContain(
      "the staging gateway (caelo-production-staging-gateway) serves",
    );
    expect(order.some((l) => /^gcloud run services update /.test(l))).toBe(false);
    expect(written).toEqual([]);
  });

  it("#818: missing grants end needs-Cloud-Shell with EVERY missing permission named; nothing changed", async () => {
    const { deps, order, q, written } = setup({
      iamWithheld: {
        "projects/acme": ["run.jobs.create", "cloudsql.backupRuns.create"],
        "gs://acme-caelo-ops/install/": ["storage.objects.delete"],
      },
    });
    const r = await runUpgraderJob(deps);
    expect(r).toMatchObject({ exitCode: 0, status: "needs_cloud_shell" });
    const end = q.end();
    expect(end?.codes).toEqual(["iam-preflight"]);
    for (const p of ["run.jobs.create", "cloudsql.backupRuns.create", "storage.objects.delete"]) {
      expect(end?.reason).toContain(p);
    }
    // In plain words, with the one next step.
    expect(end?.reason).toContain("back up the database before anything changes");
    expect(end?.reason).toContain("Run the upgrade once with Cloud Shell");
    expect(end?.reason?.startsWith("Nothing was changed")).toBe(true);
    expect(order).not.toContain("lock");
    expect(written).toEqual([]);
    expect(order.some((l) => /backups create|services update|jobs update|^migrate/.test(l))).toBe(
      false,
    );
  });

  it("#818: IAM that cannot be asked fails the run before anything changes (never assumed fine)", async () => {
    const { deps, order, q } = setup({ iamError: "projects/acme" });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("failed");
    expect(q.end()?.codes).toEqual(["iam-preflight"]);
    expect(q.end()?.reason).toContain("could not check its access");
    expect(order).not.toContain("lock");
    expect(order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
  });

  it("#818: a stop verdict never asks IAM (it changes nothing that needs it)", async () => {
    const { deps, order } = setup({ meta: { ...META, infraContractVersion: 1 } });
    expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
    expect(order.some((l) => l.startsWith("iam "))).toBe(false);
  });

  it("#815: a release that needs Cloud Shell says so even when the lock is held or denied", async () => {
    for (const lock of [{ locked: true }, { lockDenied: true }]) {
      const { deps, order, q } = setup({ meta: { ...META, infraContractVersion: 1 }, ...lock });
      expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
      expect(q.end()?.codes).toEqual(["infra-contract"]);
      // A verdict that changes nothing never even asks for the lock.
      expect(order).not.toContain("lock");
    }
  });

  it("does not call a lock it cannot take 'busy': an access failure asks for Cloud Shell", async () => {
    const denied = setup({ lockDenied: true });
    const r = await runUpgraderJob(denied.deps);
    expect(r.status).toBe("needs_cloud_shell");
    const end = denied.q.end();
    expect(end?.codes).toEqual(["state-access"]);
    expect(end?.reason).not.toContain("another install operation");
    expect(end?.reason).toContain("storage.objects.list denied");
    expect(denied.order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
  });

  it("#815: a dead run's lock broken on the way lands on the timeline", async () => {
    const { deps, q } = setup({
      brokeStaleLock: "Removed a stale state lock: caelo upgrader job (run x0) has failed.",
    });
    expect((await runUpgraderJob(deps)).status).toBe("succeeded");
    expect(q.events).toContainEqual({
      phase: "assess",
      level: "info",
      message: "Removed a stale state lock: caelo upgrader job (run x0) has failed.",
    });
  });

  it("#815: install.json changed by another writer before the lock: stops, writes nothing", async () => {
    const { deps, order, q, written } = setup();
    let reads = 0;
    const r = await runUpgraderJob({
      ...deps,
      readInstall: () => {
        reads += 1;
        return reads === 1 ? META : { ...META, releaseVersion: "0.10.46" };
      },
    });
    expect(r.status).toBe("failed");
    expect(q.end()?.codes).toEqual(["install-state-changed"]);
    expect(written).toEqual([]);
    expect(order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
    expect(order).toContain("unlock");
  });

  it("adversarial #815: two runs at once — one installs, the other finds the lock held", async () => {
    let holder: string | null = null;
    const runOf = (id: string) => {
      const s = setup({ request: { id } });
      const lockState = () => {
        if (holder) throw new StateLockHeldError(`held by ${holder}`);
        holder = id;
        return () => {
          holder = null;
        };
      };
      return { ...s, deps: { ...s.deps, lockState } };
    };
    const a = runOf("req-a");
    const b = runOf("req-b");
    const [ra, rb] = await Promise.all([runUpgraderJob(a.deps), runUpgraderJob(b.deps)]);
    const statuses = [ra.status, rb.status].sort();
    expect(statuses).toEqual(["failed", "succeeded"]);
    const loser = ra.status === "failed" ? a : b;
    expect(loser.q.end()?.codes).toEqual(["state-locked"]);
    expect(loser.order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
    expect(loser.written).toEqual([]);
    expect(holder).toBeNull();
  });

  it("retries recording the end, and fails the run when it cannot", async () => {
    const { deps, q } = setup();
    let calls = 0;
    const flaky: UpgraderQueue = {
      ...q.queue,
      finish: async (id, end) => {
        calls += 1;
        if (calls < 3) throw new Error("connection reset");
        return q.queue.finish(id, end);
      },
    };
    expect(await runUpgraderJob({ ...deps, queue: flaky })).toMatchObject({
      exitCode: 0,
      status: "succeeded",
    });
    expect(calls).toBe(3);

    const dead: UpgraderQueue = {
      ...q.queue,
      finish: async () => {
        throw new Error("database gone");
      },
    };
    expect((await runUpgraderJob({ ...deps, queue: dead })).exitCode).toBe(1);
  });

  it("an infrastructure change goes to Cloud Shell before anything changes", async () => {
    const { deps, order, q } = setup({ meta: { ...META, infraContractVersion: 1 } });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("needs_cloud_shell");
    expect(q.end()?.codes).toEqual(["infra-contract"]);
    expect(order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
    expect(q.facts[0]).toMatchObject({ infraContractRequired: 2, infraContractInstalled: 1 });
  });

  it("a bad signature is refused and changes nothing", async () => {
    const { deps, order, q } = setup({
      manifest: { ok: false, error: { code: "signature", message: "cert identity mismatch" } },
    });
    expect((await runUpgraderJob(deps)).status).toBe("refused");
    expect(q.end()?.codes).toEqual(["signature"]);
    // Only read-only lookups ran.
    expect(order.filter((l) => l.startsWith("gcloud") && !/ (list|describe) /.test(l))).toEqual([]);
  });

  it("install state outside the install's own cloud needs Cloud Shell", async () => {
    const { deps, q } = setup({ meta: null });
    expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
    expect(q.end()?.codes).toEqual(["install-state"]);
  });

  it("regression #860: Cloud Run's platform digest of the recorded index is no drift", async () => {
    // The fake reports status.imageDigest = P(…) (the platform manifest) and
    // the revision spec = D(…) (the index install.json and the manifest name).
    const { deps, order, q, written } = setup();
    expect((await runUpgraderJob(deps)).status).toBe("succeeded");
    expect(q.events.some((e) => e.message.includes("refreshed its install records"))).toBe(false);
    expect(order.filter((l) => l.startsWith("manifest"))).toEqual(["manifest 0.11.0"]);
    expect(order.some((l) => l.includes("artifacts docker tags list"))).toBe(false);
    expect(written).toHaveLength(1);
  });

  it("a revision deployed by tag matches by the digest Cloud Run resolved", async () => {
    const { deps, written } = setup({
      meta: {
        ...META,
        imageDigests: { admin: P("1"), gateway: D("2"), "mcp-auth-proxy": D("3") },
      },
      gcloud: [
        [
          /^run revisions describe (\S+)/,
          (l) =>
            ok(
              l.includes("-admin-")
                ? revisionJson(null, P("1"))
                : l.includes(PROXY)
                  ? revisionJson(D("3"), P("3"))
                  : revisionJson(D("2"), P("2")),
            ),
        ],
      ],
    });
    expect((await runUpgraderJob(deps)).status).toBe("succeeded");
    expect(written).toHaveLength(1);
  });

  it("drift to a signed release: refreshes install.json, says so, installs judged against it", async () => {
    // Recorded: 0.10.44 (digests 9/8). Serving: 0.10.45 (digests 1/2).
    const { deps, order, q, written } = setup({
      meta: {
        ...META,
        imageDigests: { admin: D("9"), gateway: D("8") },
        releaseVersion: "0.10.44",
      },
      manifests: {
        "0.10.44": manifestOf("0.10.44", D("9"), D("8")),
        "0.10.45": manifestOf("0.10.45", D("1"), D("2")),
      },
      gcloud: [releaseTags("admin", { "0.10.44": D("9"), "0.10.45": D("1") })],
    });
    const r = await runUpgraderJob(deps);
    expect(r).toMatchObject({ exitCode: 0, status: "succeeded" });
    expect(written[0]).toMatchObject({
      releaseVersion: "0.10.45",
      imageDigests: { admin: D("1"), gateway: D("2") },
      domain: "acme.com",
      infraContractVersion: 2,
    });
    expect(q.events).toContainEqual({
      phase: "assess",
      level: "success",
      message: "Caelo refreshed its install records: v0.10.45 serves.",
    });
    // Judged against the serving release, written once the lock is held (#815).
    expect(step(order, /^manifest 0\.10\.45/)).toBeLessThan(step(order, /^manifest 0\.11\.0/));
    expect(q.events.some((e) => e.message.startsWith("0.10.45 → 0.11.0"))).toBe(true);
    expect(written.at(-1)).toMatchObject({ releaseVersion: "0.11.0" });
  });

  it("#815: drift + a stop verdict: the records are corrected under the lock, the verdict stands", async () => {
    const drift = {
      meta: {
        ...META,
        imageDigests: { admin: D("9"), gateway: D("2"), "mcp-auth-proxy": D("3") },
        infraContractVersion: 1,
      },
      manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
    };
    const free = setup(drift);
    expect((await runUpgraderJob(free.deps)).status).toBe("needs_cloud_shell");
    expect(free.q.end()?.codes).toEqual(["infra-contract"]);
    expect(free.written).toEqual([
      expect.objectContaining({
        imageDigests: { admin: D("1"), gateway: D("2"), "mcp-auth-proxy": D("3") },
      }),
    ]);
    expect(free.order.indexOf("lock")).toBeGreaterThan(step(free.order, /^manifest 0\.11\.0/));
    expect(free.order).toContain("unlock");

    // A lock that cannot be taken (no access) only defers the correction;
    // it never replaces the verdict.
    const denied = setup({ ...drift, lockDenied: true });
    expect((await runUpgraderJob(denied.deps)).status).toBe("needs_cloud_shell");
    expect(denied.q.end()?.codes).toEqual(["infra-contract"]);
    expect(denied.written).toEqual([]);
    expect(
      denied.q.events.some(
        (e) => e.level === "warn" && e.message.includes("could not be corrected this time"),
      ),
    ).toBe(true);
  });

  it("#815 review: drift + a stop verdict while another run holds the lock ends state-locked", async () => {
    // The serving images were read without the lock; the run holding it may
    // be half-way through its own roll (or be the very Cloud Shell upgrade
    // the verdict would ask for). Its half-finished state is no verdict.
    const busy = setup({
      meta: { ...META, imageDigests: { admin: D("9"), gateway: D("2") }, infraContractVersion: 1 },
      manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
      locked: true,
    });
    expect((await runUpgraderJob(busy.deps)).status).toBe("failed");
    expect(busy.q.end()?.codes).toEqual(["state-locked"]);
    expect(busy.written).toEqual([]);
  });

  it("#815 review: images no release vouches for, while another run holds the lock, are not drift", async () => {
    // A run mid-roll serves the new admin next to the old gateway for a
    // moment: read without the lock that looks exactly like a mixed install.
    const mixed = {
      gcloud: [
        servingAs(D("9"), D("2")),
        releaseTags("admin", { "0.10.44": D("9") }),
        releaseTags("gateway", { "0.10.45": D("2") }),
      ],
      meta: {
        ...META,
        imageDigests: { admin: D("1"), gateway: D("2") },
        releaseVersion: "0.10.45",
      },
      manifests: {
        "0.10.44": manifestOf("0.10.44", D("9"), D("8")),
        "0.10.45": manifestOf("0.10.45", D("1"), D("2")),
      },
    };
    const busy = setup({ ...mixed, locked: true });
    expect((await runUpgraderJob(busy.deps)).status).toBe("failed");
    expect(busy.q.end()?.codes).toEqual(["state-locked"]);
    expect(busy.written).toEqual([]);

    // With the lock free (no run is rolling), it is drift.
    const free = setup(mixed);
    expect((await runUpgraderJob(free.deps)).status).toBe("needs_cloud_shell");
    expect(free.q.end()?.codes).toEqual(["install-state-drift"]);
    expect(free.order).toContain("lock");
    expect(free.order).toContain("unlock");
    expect(free.written).toEqual([]);
  });

  it("#815: drift + a stop verdict: a failed re-read under the lock keeps the verdict", async () => {
    const drift = setup({
      meta: { ...META, imageDigests: { admin: D("9"), gateway: D("2") }, infraContractVersion: 1 },
      manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
    });
    let reads = 0;
    const r = await runUpgraderJob({
      ...drift.deps,
      readInstall: () => {
        reads += 1;
        if (reads > 1) throw new Error("storage.objects.get timed out");
        return {
          ...META,
          imageDigests: { admin: D("9"), gateway: D("2") },
          infraContractVersion: 1,
        };
      },
    });
    expect(r.status).toBe("needs_cloud_shell");
    expect(drift.q.end()?.codes).toEqual(["infra-contract"]);
    expect(drift.written).toEqual([]);
    expect(drift.order).toContain("unlock");
    expect(
      drift.q.events.some(
        (e) => e.level === "warn" && e.message.includes("storage.objects.get timed out"),
      ),
    ).toBe(true);
  });

  it("#815: a failed re-read under the lock before the backup stops as install-state-read", async () => {
    const { deps, order, q, written } = setup();
    let reads = 0;
    const r = await runUpgraderJob({
      ...deps,
      readInstall: () => {
        reads += 1;
        if (reads > 1) throw new Error("storage.objects.get timed out");
        return META;
      },
    });
    expect(r.status).toBe("failed");
    expect(q.end()?.codes).toEqual(["install-state-read"]);
    expect(written).toEqual([]);
    expect(order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
    expect(order).toContain("unlock");
  });

  it("drift where the recorded version is the serving one needs no tag lookup", async () => {
    const { deps, order, written } = setup({
      meta: { ...META, imageDigests: { admin: D("9"), gateway: D("2") } },
      manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
    });
    expect((await runUpgraderJob(deps)).status).toBe("succeeded");
    expect(order.some((l) => l.includes("artifacts docker tags list"))).toBe(false);
    expect(written[0]).toMatchObject({ imageDigests: { admin: D("1"), gateway: D("2") } });
  });

  it("drift to images of no signed release is refused, says so, and changes nothing", async () => {
    const { deps, order, q, written } = setup({
      gcloud: [servingAs(D("7"), D("6"))],
      manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
    });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("needs_cloud_shell");
    const end = q.end();
    expect(end?.codes).toEqual(["install-state-drift"]);
    expect(end?.reason).toContain("do not belong to one signed Caelo release");
    expect(end?.reason).toContain(`admin ${D("7")}`);
    expect(written).toEqual([]);
    expect(order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
    expect(order).not.toContain("manifest 0.11.0");
  });

  describe("regression #1025: Cloud Run's revision spec names the platform manifest", () => {
    /** Serving revisions whose spec AND status name only the platform digests (the live shape). */
    const servingPlatform = (admin: string, gateway: string): [RegExp, Answer] => [
      /^run revisions describe (\S+)/,
      (l) => {
        // The MCP-Auth-Proxy serves its recorded index D("3") throughout.
        const d = l.includes("-admin-") ? admin : l.includes(PROXY) ? D("3") : gateway;
        return ok(revisionJson(d, d));
      },
    ];

    it("the live v0.10.64 shapes: identified by the signed indexes, records both forms, installs", async () => {
      const calls: string[] = [];
      const v064 = {
        ...MANIFEST,
        version: "0.10.64",
        digests: {
          admin: ADMIN_INDEX,
          gateway: GATEWAY_INDEX,
          ops: D("c"),
          "mcp-auth-proxy": D("3"),
        },
      };
      const { deps, q, written } = setup({
        meta: {
          ...META,
          imageDigests: { admin: ADMIN_INDEX, gateway: GATEWAY_INDEX, "mcp-auth-proxy": D("3") },
          releaseVersion: "0.10.64",
        },
        manifests: { "0.10.64": { ok: true, manifest: v064 } },
        gcloud: [servingPlatform(ADMIN_AMD64, GATEWAY_AMD64)],
        imageForms: createReleaseImageForms(fakeRegistryFetch(calls)),
      });
      expect((await runUpgraderJob(deps)).status).toBe("succeeded");
      expect(written[0]).toMatchObject({
        releaseVersion: "0.10.64",
        imageDigests: { admin: ADMIN_INDEX, gateway: GATEWAY_INDEX, "mcp-auth-proxy": D("3") },
        platformDigests: { admin: ADMIN_AMD64, gateway: GATEWAY_AMD64 },
      });
      expect(q.events.some((e) => e.message.startsWith("0.10.64 → 0.11.0"))).toBe(true);
      // Each index read once, by digest, from the fixed mirror.
      expect(calls.filter((c) => c.endsWith(`/admin/manifests/${ADMIN_INDEX}`))).toHaveLength(1);
      expect(calls.filter((c) => c.endsWith(`/gateway/manifests/${GATEWAY_INDEX}`))).toHaveLength(
        1,
      );
    });

    it("install.json with both forms matches directly: no drift, no lookup", async () => {
      const { deps, order, q } = setup({
        meta: { ...META, platformDigests: { admin: P("1"), gateway: P("2") } },
        gcloud: [servingPlatform(P("1"), P("2"))],
      });
      expect((await runUpgraderJob(deps)).status).toBe("succeeded");
      expect(order.filter((l) => l.startsWith("manifest"))).toEqual(["manifest 0.11.0"]);
      // Only the target's index is read (to record its platform forms), never the serving one's.
      expect(order.filter((l) => l.startsWith("index "))).toEqual([
        `index admin@${D("a")}`,
        `index gateway@${D("b")}`,
        `index mcp-auth-proxy@${D("d")}`,
      ]);
      expect(q.events.some((e) => e.message.includes("refreshed its install records"))).toBe(false);
    });

    it("the roll records the new release's platform forms, signed ones first", async () => {
      const signed = {
        ...MANIFEST,
        platformDigests: { admin: P("x"), gateway: P("y"), ops: P("z"), "mcp-auth-proxy": P("w") },
      };
      const { deps, order, written } = setup({ manifest: { ok: true, manifest: signed } });
      expect((await runUpgraderJob(deps)).status).toBe("succeeded");
      expect(written.at(-1)).toMatchObject({
        releaseVersion: "0.11.0",
        imageDigests: { admin: D("a"), gateway: D("b"), "mcp-auth-proxy": D("d") },
        platformDigests: { admin: P("x"), gateway: P("y"), "mcp-auth-proxy": P("w") },
      });
      expect(order.some((l) => l.startsWith("index "))).toBe(false);
    });

    it("a stale platform record is dropped when the platform forms cannot be read", async () => {
      const { deps, q, written } = setup({
        meta: { ...META, platformDigests: { admin: P("1"), gateway: P("2") } },
        imageForms: "down",
      });
      expect((await runUpgraderJob(deps)).status).toBe("succeeded");
      expect(written.at(-1)?.imageDigests).toEqual({
        admin: D("a"),
        gateway: D("b"),
        "mcp-auth-proxy": D("d"),
      });
      expect(written.at(-1)?.platformDigests).toBeUndefined();
      expect(q.events.some((e) => e.level === "warn" && e.message.includes("linux/amd64"))).toBe(
        true,
      );
    });

    it("a platform digest in no signed index is still refused with the current message", async () => {
      const { deps, q, written } = setup({
        gcloud: [servingPlatform(P("7"), P("6"))],
        manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
      });
      expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
      const end = q.end();
      expect(end?.codes).toEqual(["install-state-drift"]);
      expect(end?.reason).toContain("do not belong to one signed Caelo release");
      expect(end?.reason).toContain(`admin ${P("7")}`);
      expect(written).toEqual([]);
    });

    it("an index the mirror cannot serve fails retryably, never as drift", async () => {
      const { deps, q, written } = setup({
        gcloud: [servingPlatform(P("1"), P("2"))],
        manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
        imageForms: "down",
      });
      expect((await runUpgraderJob(deps)).status).toBe("failed");
      expect(q.end()?.codes).toEqual(["registry"]);
      expect(q.end()?.reason).toContain("HTTP 503");
      expect(written).toEqual([]);
    });
  });

  it("regression #865: drift whose release manifest the registry cannot serve fails retryably, not install-state-drift", async () => {
    const { deps, order, q, written } = setup({
      meta: {
        ...META,
        imageDigests: { admin: D("9"), gateway: D("8") },
        releaseVersion: "0.10.44",
      },
      manifests: {
        "0.10.44": manifestOf("0.10.44", D("9"), D("8")),
        "0.10.45": {
          ok: false,
          error: { code: "registry", message: "503 Service Unavailable", transient: true },
        },
      },
      gcloud: [releaseTags("admin", { "0.10.44": D("9"), "0.10.45": D("1") })],
    });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("failed");
    const end = q.end();
    expect(end?.codes).toEqual(["registry"]);
    expect(end?.reason).toContain("503 Service Unavailable");
    expect(end?.reason).toContain("Try again later");
    expect(end?.reason).not.toContain("Cloud Shell");
    expect(written).toEqual([]);
    expect(order).not.toContain("manifest 0.11.0");
  });

  it("regression #865: drift whose candidate manifest does not exist (404) ends in install-state-drift, not a retry", async () => {
    const { deps, q, written } = setup({
      meta: {
        ...META,
        imageDigests: { admin: D("9"), gateway: D("8") },
        releaseVersion: "0.10.44",
      },
      manifests: {
        "0.10.44": manifestOf("0.10.44", D("9"), D("8")),
        "0.10.45": {
          ok: false,
          error: { code: "registry", message: "no release manifest for v0.10.45 (HTTP 404)" },
        },
      },
      gcloud: [releaseTags("admin", { "0.10.44": D("9"), "0.10.45": D("1") })],
    });
    expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
    const end = q.end();
    expect(end?.codes).toEqual(["install-state-drift"]);
    expect(end?.reason).toContain("HTTP 404");
    expect(end?.reason).not.toContain("Try again later");
    expect(written).toEqual([]);
  });

  it("drift with a signature-rejected candidate still ends in install-state-drift", async () => {
    const { deps, q, written } = setup({
      meta: {
        ...META,
        imageDigests: { admin: D("9"), gateway: D("8") },
        releaseVersion: "0.10.44",
      },
      manifests: {
        "0.10.44": manifestOf("0.10.44", D("9"), D("8")),
        "0.10.45": { ok: false, error: { code: "signature", message: "not signed" } },
      },
      gcloud: [releaseTags("admin", { "0.10.44": D("9"), "0.10.45": D("1") })],
    });
    expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
    expect(q.end()?.codes).toEqual(["install-state-drift"]);
    expect(written).toEqual([]);
  });

  it("partial match (the admin of a release, the gateway not) is refused", async () => {
    const { deps, q, written } = setup({
      gcloud: [servingAs(D("1"), D("6"))],
      meta: { ...META, imageDigests: { admin: D("9"), gateway: D("8") } },
      manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
    });
    expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
    expect(q.end()?.reason).toContain(
      "The admin and the MCP-Auth-Proxy serve v0.10.45's image, the gateway does not",
    );
    expect(written).toEqual([]);
  });

  it("admin and gateway of two different signed releases are refused, naming both", async () => {
    // Each image is genuinely signed, but no ONE release names both: a mixed
    // deployment no release vouches for.
    const { deps, q, written } = setup({
      gcloud: [
        servingAs(D("9"), D("2")),
        releaseTags("admin", { "0.10.44": D("9") }),
        releaseTags("gateway", { "0.10.45": D("2") }),
      ],
      meta: {
        ...META,
        imageDigests: { admin: D("1"), gateway: D("2") },
        releaseVersion: "0.10.45",
      },
      manifests: {
        "0.10.44": manifestOf("0.10.44", D("9"), D("8")),
        "0.10.45": manifestOf("0.10.45", D("1"), D("2")),
      },
    });
    expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
    const end = q.end();
    expect(end?.codes).toEqual(["install-state-drift"]);
    expect(end?.reason).toContain(
      "The gateway and the MCP-Auth-Proxy serve v0.10.45's image, the admin does not",
    );
    expect(end?.reason).toContain(
      "the admin and the MCP-Auth-Proxy serve v0.10.44's image, the gateway does not",
    );
    expect(written).toEqual([]);
  });

  it("an older signed release serving is recorded as what it is, and the target judged from it", async () => {
    // install.json says 0.10.45, but someone put 0.10.44 back: the heal must
    // record the OLDER version, never keep claiming the newer one.
    const { deps, q, written } = setup({
      gcloud: [servingAs(D("9"), D("8")), releaseTags("admin", { "0.10.44": D("9") })],
      manifests: {
        "0.10.44": manifestOf("0.10.44", D("9"), D("8")),
        "0.10.45": manifestOf("0.10.45", D("1"), D("2")),
      },
    });
    expect((await runUpgraderJob(deps)).status).toBe("succeeded");
    expect(written[0]).toMatchObject({
      releaseVersion: "0.10.44",
      imageDigests: { admin: D("9"), gateway: D("8") },
    });
    expect(q.events.some((e) => e.message.startsWith("0.10.44 → 0.11.0"))).toBe(true);
  });

  it("a release whose manifest does not verify is never recorded", async () => {
    const { deps, q, written } = setup({
      meta: { ...META, imageDigests: { admin: D("9"), gateway: D("8") } },
      manifests: {
        "0.10.45": { ok: false, error: { code: "signature", message: "cert identity mismatch" } },
      },
    });
    expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
    expect(q.end()?.reason).toContain("could not be verified: v0.10.45 (cert identity mismatch)");
    expect(written).toEqual([]);
  });

  it("an install.json without digests is refreshed the same way", async () => {
    const { imageDigests: _none, ...bare } = META;
    const { deps, written } = setup({
      meta: bare,
      manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
    });
    expect((await runUpgraderJob(deps)).status).toBe("succeeded");
    expect(written[0]).toMatchObject({ imageDigests: { admin: D("1"), gateway: D("2") } });
  });

  it("a refresh that cannot be written stops before anything changes", async () => {
    const { deps, order, q } = setup({
      meta: { ...META, imageDigests: { admin: D("9"), gateway: D("2") } },
      manifests: { "0.10.45": manifestOf("0.10.45", D("1"), D("2")) },
    });
    const r = await runUpgraderJob({
      ...deps,
      writeInstall: () => {
        throw new Error("403 on the ops bucket");
      },
    });
    expect(r).toMatchObject({ exitCode: 1, status: "failed" });
    expect(q.end()?.codes).toEqual(["install-state-write"]);
    expect(q.end()?.reason).toContain("403 on the ops bucket");
    expect(order.some((l) => /backups create|services update|^migrate/.test(l))).toBe(false);
  });

  it("a failed install.json write after the roll fails the run instead of ending succeeded", async () => {
    const { deps, order, q } = setup();
    const r = await runUpgraderJob({
      ...deps,
      writeInstall: () => {
        throw new Error("403 on the ops bucket");
      },
    });
    expect(r).toMatchObject({ exitCode: 1, status: "failed" });
    expect(q.end()?.codes).toEqual(["record"]);
    expect(q.end()?.reason).toContain("0.11.0 serves");
    expect(q.events.some((e) => e.phase === "record" && e.level === "error")).toBe(true);
    // The new release keeps serving: no rollback.
    expect(order.some((l) => /--to-revisions/.test(l))).toBe(false);
  });

  it("a failed backup stops before migrations", async () => {
    const { deps, order, q } = setup({ gcloud: [[/^sql backups create/, fail("quota")]] });
    const r = await runUpgraderJob(deps);
    expect(r).toMatchObject({ exitCode: 1, status: "failed" });
    expect(q.end()?.codes).toEqual(["backup"]);
    expect(order.some((l) => l.startsWith("migrate"))).toBe(false);
  });

  it("failed migrations: failed, previous release keeps serving, backup named", async () => {
    const { deps, order, q } = setup({ migrate: { ok: false, error: "boom" } });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("failed");
    expect(q.end()?.reason).toContain("1760000000000");
    expect(order.some((l) => /services update caelo-production-admin/.test(l))).toBe(false);
  });

  it("an unhealthy release is rolled back; an automatic one pauses auto updates", async () => {
    const { deps, order, q } = setup({
      deep: { ok: false, error: "version mismatch" },
      request: { trigger: "auto", policy: { ...POLICY, mode: "auto", autoSecurity: true } },
    });
    const r = await runUpgraderJob(deps);
    expect(r).toMatchObject({ exitCode: 1, status: "rolled_back" });
    expect(q.end()).toMatchObject({ status: "rolled_back", pauseAutoUpdates: true });
    expect(
      order.some((l) => /update-traffic caelo-production-admin-aaa .*--to-revisions/.test(l)),
    ).toBe(true);
    expect(order.some((l) => /jobs update caelo-production-upgrader/.test(l))).toBe(false);
    expect(q.events.some((e) => e.phase === "rollback")).toBe(true);
  });

  it("an unexpected throw ends the request as failed", async () => {
    const { deps, q } = setup();
    const r = await runUpgraderJob({
      ...deps,
      fetchManifest: async () => {
        throw new Error("kaboom");
      },
    });
    expect(r.status).toBe("failed");
    expect(q.end()?.reason).toContain("kaboom");
  });
});

describe("runUpgraderJob — stage 1 (#1029: the image of an earlier release)", () => {
  const STAGE1 = { ownVersion: "0.10.45", ownDigest: D("e") };
  const WRITES =
    /sql backups create|services update|^migrate|jobs update|run jobs execute|lock|point job/;

  it("verifies, moves the job onto the target's image, releases the request, starts it", async () => {
    const { deps, order, q, written } = setup(STAGE1);
    const r = await runUpgraderJob(deps);
    expect(r).toEqual({ exitCode: 0, requestId: "req-1", status: null });
    const seq = ["manifest 0.11.0", `cosign ops@${D("c")}`, "lock", `point job at ${D("c")}`];
    const at = [...seq, "unlock", "start job"].map((l) => order.indexOf(l));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // Released to no run, from this one, before the next exists.
    expect(q.handovers).toEqual([{ from: "caelo-production-upgrader-x1", to: null }]);
    expect(q.end()).toBeNull();
    expect(q.events.at(-1)?.message).toContain("caelo-production-upgrader-x2");
    expect(q.facts).toContainEqual(expect.objectContaining({ opsDigest: D("c") }));
    expect(written).toEqual([]);
  });

  it("assesses and rolls nothing: the serving images are not even read", async () => {
    // The #1025 shape: the installed code's drift check would stop this.
    const { deps, order } = setup({
      ...STAGE1,
      meta: { ...META, imageDigests: { admin: D("7"), gateway: D("8") } },
    });
    await runUpgraderJob(deps);
    expect(order.some((l) => /run services|run revisions|sql |^migrate|health/.test(l))).toBe(
      false,
    );
    expect(order).toContain("start job");
  });

  it("a bug in the installed assessment stays behind: only the gate of stage 1 applies", async () => {
    // minFromVersion is the target's assessment, in the target's code.
    const { deps, order } = setup({
      ...STAGE1,
      manifest: { ok: true, manifest: { ...MANIFEST, minFromVersion: "0.10.99" } },
    });
    await runUpgraderJob(deps);
    expect(order).toContain("start job");
  });

  it("asks IAM only for the job's rights on itself", async () => {
    const { deps, order } = setup(STAGE1);
    await runUpgraderJob(deps);
    const asked = order.filter((l) => l.startsWith("iam "));
    expect(asked).toEqual([
      "iam projects/acme/locations/europe-west1/jobs/caelo-production-upgrader",
      "iam projects/acme",
      "iam projects/acme/serviceAccounts/caelo-production-upgrader@acme.iam.gserviceaccount.com",
    ]);
  });

  it("missing rights on itself end needs-Cloud-Shell; the job does not move", async () => {
    const { deps, order, q } = setup({
      ...STAGE1,
      iamWithheld: { "projects/acme": ["run.jobs.run"] },
    });
    expect((await runUpgraderJob(deps)).status).toBe("needs_cloud_shell");
    expect(q.end()?.codes).toEqual(["iam-preflight"]);
    expect(q.end()?.reason).toContain("run.jobs.run");
    expect(order.some((l) => WRITES.test(l))).toBe(false);
  });

  it("adversarial: a request for an older signed release never moves the job", async () => {
    const { deps, order, q } = setup({
      ...STAGE1,
      request: { targetVersion: "0.10.40" },
      manifests: { "0.10.40": manifestOf("0.10.40", D("a"), D("b")) },
    });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "refused" });
    expect(q.end()?.codes).toEqual(["not-newer"]);
    expect(order.some((l) => WRITES.test(l))).toBe(false);
    expect(q.handovers).toEqual([]);
  });

  it("adversarial: a bad manifest signature never moves the job", async () => {
    const { deps, order, q } = setup({
      ...STAGE1,
      manifest: { ok: false, error: { code: "signature", message: "bad identity" } },
    });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "refused" });
    expect(q.end()?.codes).toEqual(["signature"]);
    expect(order.some((l) => WRITES.test(l))).toBe(false);
  });

  it("adversarial: an ops image without Caelo's signature never moves the job", async () => {
    const { deps, order, q } = setup({ ...STAGE1, imageSigned: false });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "refused" });
    expect(q.end()?.codes).toEqual(["signature"]);
    expect(order.some((l) => WRITES.test(l))).toBe(false);
  });

  it("an automatic request the policy does not allow never moves the job", async () => {
    const { deps, order, q } = setup({ ...STAGE1, request: { trigger: "auto" } });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "refused" });
    expect(q.end()?.codes).toEqual(["policy"]);
    expect(order.some((l) => WRITES.test(l))).toBe(false);
  });

  it("an infrastructure change stays with the converge job", async () => {
    const { deps, order, q } = setup({ ...STAGE1, meta: { ...META, infraContractVersion: 1 } });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "needs_cloud_shell" });
    expect(q.end()?.codes).toEqual(["infra-contract"]);
    expect(order.some((l) => WRITES.test(l))).toBe(false);
  });

  it("the same release as install.json names still hands over: the records may be stale", async () => {
    const { deps, order } = setup({ ...STAGE1, meta: { ...META, releaseVersion: "0.11.0" } });
    await runUpgraderJob(deps);
    expect(order).toContain("start job");
  });

  it("a job left ahead of the install by a failed update still moves to the target", async () => {
    const { deps, order } = setup({ ...STAGE1, ownVersion: "0.12.0" });
    await runUpgraderJob(deps);
    expect(order).toContain(`point job at ${D("c")}`);
  });

  it("the state lock held: nothing moves, and it says so", async () => {
    const { deps, order, q } = setup({ ...STAGE1, locked: true });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "failed" });
    expect(q.end()?.codes).toEqual(["state-locked"]);
    expect(order.some((l) => l.startsWith("point job"))).toBe(false);
  });

  it("a job that cannot be moved fails the request, and releases the lock", async () => {
    const { deps, order, q } = setup({ ...STAGE1, pointError: "denied" });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "failed" });
    expect(q.end()?.codes).toEqual(["handover"]);
    expect(order).toContain("unlock");
    expect(q.handovers).toEqual([]);
  });

  it("a stage 2 that cannot be started fails the request; nothing on the site changed", async () => {
    const { deps, q } = setup({ ...STAGE1, startError: "quota" });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "failed" });
    expect(q.end()?.codes).toEqual(["handover"]);
    // The job already moved, so "nothing was changed" would not be true.
    expect(q.end()?.reason).toContain("Nothing on the site was changed");
  });

  it("a job update that throws still releases the lock", async () => {
    const { deps, order, q } = setup(STAGE1);
    const r = await runUpgraderJob({
      ...deps,
      pointJobAt: async () => {
        throw new Error("gcloud vanished");
      },
    });
    expect(r).toMatchObject({ status: "failed" });
    expect(q.end()?.codes).toEqual(["internal"]);
    expect(order).toContain("unlock");
  });

  it("a request that moved on before the release is left alone", async () => {
    const { deps, order, q } = setup(STAGE1);
    q.refuseHandover();
    expect(await runUpgraderJob(deps)).toMatchObject({ exitCode: 0, status: null });
    expect(order).not.toContain("start job");
    expect(q.end()).toBeNull();
  });

  it("regression: a target image that reports another version cannot hand over for ever", async () => {
    const { deps, order, q } = setup({ ownVersion: "0.10.45", ownDigest: D("c") });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "refused" });
    expect(q.end()?.codes).toEqual(["ops-image"]);
    expect(order).not.toContain("start job");
  });
});

describe("runUpgraderJob — stage 2 (#1029: the target's own image)", () => {
  it("takes over the request stage 1 released, then runs the whole update", async () => {
    const { deps, order, q } = setup({ claim: { resume: true, execution: null } });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "succeeded" });
    // Nobody was named, so there is no run to wait for.
    expect(order.some((l) => l.startsWith("state of"))).toBe(false);
    expect(q.handovers).toEqual([{ from: null, to: "caelo-production-upgrader-x1" }]);
    expect(q.events.some((e) => e.message.includes("own upgrader took over"))).toBe(true);
    expect(order.some((l) => /sql backups create/.test(l))).toBe(true);
  });

  it("stage 1 → hand-over → stage 2, end to end over one request", async () => {
    let claim: JobClaim | null = null;
    const first = setup({ ownVersion: "0.10.45", ownDigest: D("e") });
    const request = (await first.deps.queue.claimUpgrade("caelo-production-upgrader-x1"))?.request;
    const stage1 = await runUpgraderJob({
      ...first.deps,
      startJob: async () => {
        claim = { request: request as ClaimedUpdate, resume: true, execution: null };
        return { ok: true, execution: "caelo-production-upgrader-x2" };
      },
    });
    expect(stage1.status).toBeNull();
    expect(claim).not.toBeNull();

    const second = setup({ claim: claim as unknown as JobClaim });
    const stage2 = await runUpgraderJob({
      ...second.deps,
      execution: "caelo-production-upgrader-x2",
    });
    expect(stage2.status).toBe("succeeded");
    expect(second.q.end()?.status).toBe("succeeded");
    expect(second.written.at(-1)).toMatchObject({ releaseVersion: "0.11.0" });
  });

  it("adversarial: an image the manifest does not sign changes nothing", async () => {
    const { deps, order, q, written } = setup({ ownDigest: D("9") });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "refused" });
    expect(q.end()?.codes).toEqual(["ops-image"]);
    expect(order.some((l) => /sql backups create|services update|^migrate|^lock/.test(l))).toBe(
      false,
    );
    expect(written).toEqual([]);
  });

  it("an unreadable own image is refused, never assumed right", async () => {
    const { deps, q } = setup({ ownDigest: null });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "refused" });
    expect(q.end()?.codes).toEqual(["ops-image"]);
  });

  it("the platform form of the image, which Cloud Run records, is the signed image (#1025)", async () => {
    const { deps } = setup({
      ownDigest: P("c"),
      manifest: {
        ok: true,
        manifest: {
          ...MANIFEST,
          platformDigests: { admin: P("a"), gateway: P("b"), ops: P("c") },
        },
      },
    });
    expect((await runUpgraderJob(deps)).status).toBe("succeeded");
  });

  it("the policy is judged again here, from the policy this claim read", async () => {
    const { deps, q } = setup({ request: { trigger: "auto" } });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "refused" });
    expect(q.end()?.codes).toEqual(["policy"]);
  });
});

describe("runUpgraderJob — a run that died (#1029)", () => {
  const dead = { resume: true, execution: "caelo-production-upgrader-x0" };

  it("waits while the named run lives; two runs at once never happen", async () => {
    const { deps, order, q } = setup({ claim: dead, executionState: "running" });
    expect(await runUpgraderJob(deps)).toMatchObject({ exitCode: 0, status: null });
    expect(q.handovers).toEqual([]);
    expect(q.end()).toBeNull();
    expect(order.some((l) => /sql backups create/.test(l))).toBe(false);
  });

  it("regression: Cloud Run not answering never ends a run that may be alive", async () => {
    const { deps, order, q } = setup({ claim: dead, executionState: "unreadable" });
    expect(await runUpgraderJob(deps)).toEqual({
      exitCode: 1,
      requestId: "req-1",
      status: null,
    });
    expect(q.end()).toBeNull();
    expect(q.handovers).toEqual([]);
    expect(order.some((l) => /run services/.test(l))).toBe(false);
  });

  it("adopts the request once Cloud Run says that run ended, and starts over from its checks", async () => {
    const { deps, q } = setup({ claim: dead });
    expect(await runUpgraderJob(deps)).toMatchObject({ status: "succeeded" });
    expect(q.handovers).toEqual([
      { from: "caelo-production-upgrader-x0", to: "caelo-production-upgrader-x1" },
    ]);
    expect(q.events.some((e) => e.message.startsWith("Continuing the update"))).toBe(true);
  });

  it("a stage 1 that died before it moved the job is continued by an earlier-release run", async () => {
    const { deps, order } = setup({ claim: dead, ownVersion: "0.10.45", ownDigest: D("e") });
    await runUpgraderJob(deps);
    expect(order).toContain("start job");
  });

  it("two adopters: the loser does nothing", async () => {
    const { deps, order, q } = setup({ claim: dead });
    q.refuseHandover();
    expect(await runUpgraderJob(deps)).toMatchObject({ exitCode: 0, status: null });
    expect(order.some((l) => /run services/.test(l))).toBe(false);
    expect(q.end()).toBeNull();
  });

  it("outside Cloud Run a running request is never adopted", async () => {
    const { deps, q } = setup({ claim: { resume: true, execution: null } });
    const r = await runUpgraderJob({ ...deps, execution: null });
    expect(r).toMatchObject({ exitCode: 0, status: null });
    expect(q.handovers).toEqual([]);
  });
});

/**
 * #1993 — the v0.12.29 dead end: an install on v0.12.22 asks for v0.12.33,
 * which applies directly only over v0.12.25. The target's upgrader installs
 * v0.12.28 first (keeping the services' configuration: same contract as
 * v0.12.22's) and then v0.12.33, in one run.
 */
/** What a stone's roll must never change: everything of the contract but the budget. */
const STONE_FORBIDDEN_FLAGS =
  /--memory|--cpu|--timeout|--update-secrets|--remove-secrets|--remove-env-vars|--set-env-vars|--add-volume|--remove-volume|--vpc|--network|--clear-network|--no-cpu-throttling|--cpu-throttling/;

describe("runUpgraderJob — stepping stones (#1993)", () => {
  const release = (
    version: string,
    digests: { admin: string; gateway: string; proxy: string },
    over: Partial<ReleaseManifest> = {},
  ): ReleaseManifestResult => ({
    ok: true,
    manifest: {
      ...MANIFEST,
      version,
      security: false,
      advisories: [],
      digests: {
        admin: digests.admin,
        gateway: digests.gateway,
        ops: version === "0.12.33" ? D("c") : D("9"),
        "mcp-auth-proxy": digests.proxy,
      },
      minFromVersion: "0.10.0",
      infraContractVersion: 2,
      ...over,
    },
  });
  const MANIFESTS: Record<string, ReleaseManifestResult> = {
    "0.12.22": release("0.12.22", { admin: D("1"), gateway: D("2"), proxy: D("3") }),
    "0.12.28": release("0.12.28", { admin: D("4"), gateway: D("5"), proxy: D("6") }),
    "0.12.29": release(
      "0.12.29",
      { admin: D("7"), gateway: D("8"), proxy: D("0") },
      { minFromVersion: "0.12.25" },
    ),
    "0.12.33": release(
      "0.12.33",
      { admin: D("a"), gateway: D("b"), proxy: D("d") },
      // Signed, as every release after the legacy record signs it.
      { directFromVersion: "0.12.25", rollConfigVersion: 4 },
    ),
  };
  const RELEASES = ["0.12.20", "0.12.22", "0.12.28", "0.12.29", "0.12.33"];
  const ON_22: InstallMetadata = { ...META, releaseVersion: "0.12.22" };
  const hop = (over: Parameters<typeof setup>[0] = {}) =>
    setup({
      request: { targetVersion: "0.12.33" },
      manifests: MANIFESTS,
      meta: ON_22,
      releases: RELEASES,
      ...over,
    });
  const ref = (slug: string, digest: string) =>
    `europe-west1-docker.pkg.dev/caelo-website/caelo-cms-images/${slug}@${digest}`;

  it("installs the stepping stone, then the target: one click, one run", async () => {
    const { deps, order, q, written } = hop();
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("succeeded");
    expect(q.end()?.status).toBe("succeeded");
    // Each step: its own backup, its own admin image running its migrations.
    const steps = order.filter(
      (l) => l.startsWith("migrate ") || l.startsWith("gcloud sql backups create"),
    );
    expect(steps).toEqual([
      expect.stringContaining("gcloud sql backups create"),
      `migrate ${ref("admin", D("4"))}`,
      expect.stringContaining("gcloud sql backups create"),
      `migrate ${ref("admin", D("a"))}`,
    ]);
    // install.json moves through the stone: a killed run continues from it.
    expect(written.map((w) => w.releaseVersion)).toEqual(["0.12.28", "0.12.33"]);
    const messages = q.events.map((e) => e.message);
    expect(messages).toContainEqual(expect.stringContaining("v0.12.28 first, then v0.12.33"));
    expect(messages).toContainEqual(
      expect.stringContaining("Step 1 of 2: installing Caelo 0.12.28"),
    );
    expect(messages).toContainEqual(
      expect.stringContaining("Step 2 of 2: installing Caelo 0.12.33"),
    );
    expect(messages).toContainEqual(
      "Caelo 0.12.28 is installed and healthy; continuing with 0.12.33.",
    );
    // Taken once, before the first write; held through both steps.
    expect(order.filter((l) => l === "lock")).toHaveLength(1);
  });

  it("rolls the stone's images with the connection budget, and nothing else of this code's contract", async () => {
    const { deps, order } = hop();
    await runUpgraderJob(deps);
    const stoneRolls = order.filter(
      (l) =>
        l.startsWith("gcloud run services update ") && (l.includes(D("4")) || l.includes(D("5"))),
    );
    // admin (D4), gateway and staging gateway (D5); the proxy rolls D6.
    expect(stoneRolls).toHaveLength(3);
    for (const roll of stoneRolls) {
      expect(roll).not.toMatch(STONE_FORBIDDEN_FLAGS);
      for (const env of roll.match(/--update-env-vars=(\S+)/g) ?? []) {
        expect(env).toMatch(
          /^--update-env-vars=CAELO_DB_(PUBLIC_)?POOL_MAX=\d+(,CAELO_DB_(PUBLIC_)?POOL_MAX=\d+)*$/,
        );
      }
    }
    // #1854's budget on a db-f1-micro: the stone does not run on the pools
    // of the release before it (B1 of the #1993 review).
    const admin = stoneRolls.find((l) => l.includes(D("4"))) ?? "";
    expect(admin).toContain("--update-env-vars=CAELO_DB_POOL_MAX=4,CAELO_DB_PUBLIC_POOL_MAX=4");
    expect(admin).toContain("--max-instances=1");
  });

  it("failure in the middle: the target rolls back onto the stone, which keeps serving", async () => {
    const { deps, q, written } = hop();
    // The probe of each step answers in turn: the stone's passes, the target's not.
    let deepChecks = 0;
    const probeFor = async () => ({
      ok: true as const,
      probe: {
        baseline: async () => ({ ok: true as const, detail: "reachable" }),
        deep: async () =>
          ++deepChecks === 1
            ? { ok: true as const, detail: "fine" }
            : { ok: false as const, error: "admin answered 503" },
      },
    });
    const r = await runUpgraderJob({ ...deps, healthProbe: probeFor });
    expect(r.status).toBe("rolled_back");
    expect(written.map((w) => w.releaseVersion)).toEqual(["0.12.28"]);
    const reason = q.end()?.reason ?? "";
    expect(reason).toContain("Caelo 0.12.33 did not pass its checks");
    expect(reason).toContain("Caelo 0.12.28 (installed on the way) serves again");
    expect(reason).toContain("Start the update again from Settings → Updates");
  });

  it("resume: a run after the stone was recorded installs only the target", async () => {
    const { deps, order, written } = hop({ meta: { ...META, releaseVersion: "0.12.28" } });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("succeeded");
    expect(order).not.toContain("list releases");
    expect(order.filter((l) => l.startsWith("migrate "))).toEqual([
      `migrate ${ref("admin", D("a"))}`,
    ]);
    expect(written.map((w) => w.releaseVersion)).toEqual(["0.12.33"]);
  });

  it("a release list it cannot read changes nothing and can be retried", async () => {
    const { deps, order, q } = hop({ releases: "down" });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("failed");
    expect(q.end()?.codes).toEqual(["registry"]);
    expect(order.some((l) => l.includes("sql backups create"))).toBe(false);
  });

  it("no stepping stone: refused before any change, without a step the Owner has no button for", async () => {
    const { deps, order, q } = hop({ releases: ["0.12.29", "0.12.33"] });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("refused");
    expect(q.end()?.codes).toEqual(["min-from-version"]);
    expect(q.end()?.reason).not.toMatch(/Install v\d+\.\d+\.\d+ first/);
    expect(order.some((l) => l.includes("sql backups create"))).toBe(false);
  });

  it("stops after the stone when the target changes shipped plugins, and says so", async () => {
    const plugin = (digest: string) => ({
      slug: "search",
      version: "2.0.0",
      manifestDigest: digest.repeat(64),
      manifest: { slug: "search" },
    });
    const withPlugins = (r: ReleaseManifestResult, digest: string): ReleaseManifestResult =>
      r.ok ? { ok: true, manifest: { ...r.manifest, plugins: [plugin(digest)] } } : r;
    const { deps, order, q, written } = hop({
      manifests: {
        ...MANIFESTS,
        "0.12.28": withPlugins(MANIFESTS["0.12.28"] as ReleaseManifestResult, "a"),
        "0.12.33": withPlugins(MANIFESTS["0.12.33"] as ReleaseManifestResult, "b"),
      },
    });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("refused");
    expect(written.map((w) => w.releaseVersion)).toEqual(["0.12.28"]);
    expect(order.filter((l) => l.startsWith("migrate "))).toEqual([
      `migrate ${ref("admin", D("4"))}`,
    ]);
    expect(q.end()?.codes).toEqual(["plugin-approval"]);
    expect(q.end()?.reason).toContain("Caelo 0.12.28 is installed and serves");
    expect(q.events.some((e) => e.message.includes("Step 1 of 1: installing Caelo 0.12.28"))).toBe(
      true,
    );
    expect(q.events.filter((e) => e.level === "error")).toEqual([]);
  });

  it("continuing a request that already installed the stone stops there again (Codex review)", async () => {
    const plugin = (digest: string) => ({
      slug: "search",
      version: "2.0.0",
      manifestDigest: digest.repeat(64),
      manifest: { slug: "search" },
    });
    const withPlugins = (r: ReleaseManifestResult, digest: string): ReleaseManifestResult =>
      r.ok ? { ok: true, manifest: { ...r.manifest, plugins: [plugin(digest)] } } : r;
    const manifests = {
      ...MANIFESTS,
      "0.12.28": withPlugins(MANIFESTS["0.12.28"] as ReleaseManifestResult, "a"),
      "0.12.33": withPlugins(MANIFESTS["0.12.33"] as ReleaseManifestResult, "b"),
    };
    // The run died after install.json named the stone: the request was made
    // from 0.12.22, the install runs 0.12.28.
    const continued = hop({
      request: { targetVersion: "0.12.33", fromVersion: "0.12.22" },
      meta: { ...META, releaseVersion: "0.12.28" },
      manifests,
    });
    const r = await runUpgraderJob(continued.deps);
    expect(r.status).toBe("refused");
    expect(continued.q.end()?.codes).toEqual(["plugin-approval"]);
    expect(continued.order.some((l) => l.startsWith("migrate "))).toBe(false);
    expect(continued.written).toEqual([]);
    // The Owner's new request from the stone's admin, after the approvals.
    const fresh = hop({
      request: { targetVersion: "0.12.33", fromVersion: "0.12.28" },
      meta: { ...META, releaseVersion: "0.12.28" },
      manifests,
    });
    expect((await runUpgraderJob(fresh.deps)).status).toBe("succeeded");
  });

  it("an automatic run judges each step against the policy", async () => {
    const auto = { ...POLICY, mode: "auto" as const, autoPatch: false, autoSecurity: true };
    const { deps, q } = hop({
      request: { targetVersion: "0.12.33", trigger: "auto", policy: auto },
      manifests: {
        ...MANIFESTS,
        "0.12.33": release(
          "0.12.33",
          { admin: D("a"), gateway: D("b"), proxy: D("d") },
          {
            directFromVersion: "0.12.25",
            rollConfigVersion: 4,
            security: true,
            advisories: ["GHSA-abcd-efgh-ijkm"],
          },
        ),
      },
    });
    const r = await runUpgraderJob(deps);
    expect(r.status).toBe("refused");
    expect(q.end()?.reason).toContain("0.12.28, which this update installs on the way");
  });
});
