// SPDX-License-Identifier: MPL-2.0

/**
 * `cms-provision upgrade` for one gcp / gcp-firebase install: converge, then
 * app-roll (epic #696). The order, and why:
 *
 *   1. plan: release digests, the services, the env contract — read-only
 *      but for what an older install lacks, all additive and serving
 *      nothing yet: the gateway's account and the CLI-generated secrets
 *      first (#1682, runtime-secrets.ts), then the services (#1328,
 *      mcp-auth-proxy-setup.ts), which are granted those secrets
 *   2. verify the images' signatures
 *   3. pre-upgrade Cloud SQL backup — the first change; if it fails, the
 *      install is exactly as it was
 *   4. converge, the part before the roll (keyless provisioner, IAM, MCP
 *      access)
 *   5. app-roll: health baseline, migrations, the converge steps that must
 *      follow migrations, admin, gateway and MCP-Auth-Proxy rolls, deep
 *      health check, rollback
 *      on failure, recorded digests
 *   6. converge, the part after the roll; a complete converge records the
 *      install's infrastructure contract version
 *
 * Every side effect goes through {@link GcpUpgradeDeps}, so the sequence runs
 * against a fake gcloud in tests. lifecycle.ts wires the real ones for the
 * terminal; converge-job-gcp.ts wires them for the converge job (#819),
 * which runs this same sequence from inside the install's project. The job
 * may be killed mid-way and started again, so the sequence reports its two
 * facts a resumed run must not recompute — the pre-upgrade backup and the
 * revisions that served before ({@link UpgradeCheckpoint}) — and accepts
 * them back: a resumed run neither backs up the half-migrated database
 * again nor rolls back onto a revision the interrupted run created.
 */

import type { GcloudRunner, Sleep } from "../gcloud-retry.js";
import type { ImageDigests } from "../install-state.js";
import { ensureReleaseServices } from "../mcp-auth-proxy-setup.js";
import { ensureRuntimeIdentities, type HttpFetch } from "../runtime-secrets.js";
import { SERVICE_IMAGE } from "../stack-contract.js";
import { liveContainerEnv } from "../stack-converge.js";
import {
  type AppRollPlan,
  BUDGET_REFUSED,
  describeLiveService,
  executeAppRoll,
  planAppRoll,
  type ReleaseImage,
  type RollSlug,
  readBudgetServer,
  reportPlan,
} from "./app-roll.js";
import { backupFailureHelp, restoreCommand, type SqlBackup, takeSqlBackup } from "./backup.js";
import { startConverge } from "./converge.js";
import type { GcloudCredentials } from "./gcp-lookup.js";
import type { HealthProbe } from "./health.js";
import type { UpgradeReporter } from "./reporter.js";

export interface GcpUpgradeTarget {
  readonly provider: "gcp" | "gcp-firebase";
  readonly projectId: string;
  readonly region: string;
  /** Pulumi stack name (`production`). */
  readonly env: string;
  readonly domain: string;
  readonly stagingHost: string;
  readonly ownerEmail: string;
  /**
   * #1140 — install.json's `schedulerIntervalMinutes` (absent: the default).
   * Bounded to 1–15 by the converge, so a tampered record can change only
   * how soon due work runs.
   */
  readonly schedulerIntervalMinutes?: number;
  /** The tag rolled to: a version (`0.11.0`) or a channel tag (`latest`, `rc`). */
  readonly targetTag: string;
  /** The infrastructure contract version this CLI converges to (infra-contract.ts). */
  readonly infraContractVersion: number;
  readonly skipVerify: boolean;
  readonly skipHealthCheck: boolean;
  /**
   * Whether the release's migrations are contract-type, from the signed
   * release manifest (the converge job knows it; the terminal does not).
   */
  readonly migrationsContract?: boolean | null;
  /** Whose gcloud credentials run the sequence: the Owner's, or the converge job's (#630). */
  readonly credentials: GcloudCredentials;
}

/**
 * What an upgrade run has fixed that a resumed run must reuse (#819): the
 * backup taken before anything changed, and the revisions that served
 * before — the rollback targets.
 */
export interface UpgradeCheckpoint {
  readonly backup?: SqlBackup;
  readonly priorRevisions?: PriorRevisions;
}

/**
 * The rollback target per service. The MCP-Auth-Proxy's is absent in a
 * checkpoint a release before #1328 wrote, the staging gateway's in one from
 * before #1330; their planned revisions are kept then.
 */
export type PriorRevisions = Readonly<Record<"admin" | "gateway", string>> & {
  readonly "staging-gateway"?: string;
  readonly "mcp-auth-proxy"?: string;
};

export interface GcpUpgradeDeps {
  readonly run: GcloudRunner;
  readonly reporter: UpgradeReporter;
  readonly sleep?: Sleep;
  /** Cloud SQL Admin API calls (database role passwords). */
  readonly http?: HttpFetch;
  readonly resolveImages: (
    tag: string,
  ) => Promise<
    | { readonly ok: true; readonly images: Record<RollSlug, ReleaseImage> }
    | { readonly ok: false; readonly error: string }
  >;
  readonly verifyImages: (images: readonly { slug: string; digest: string }[]) => Promise<boolean>;
  readonly migrate: (
    imageRef: string,
  ) => Promise<{ readonly ok: boolean; readonly error?: string }>;
  /**
   * The health probe for `plan`'s install. `accessJustChanged`: the
   * converge before it changed access the probe relies on, so its baseline
   * waits for that to take effect (health.ts, #734).
   */
  readonly healthProbe: (
    plan: AppRollPlan,
    context: { readonly accessJustChanged: boolean },
  ) => Promise<
    | { readonly ok: true; readonly probe: HealthProbe }
    | { readonly ok: false; readonly error: string }
  >;
  readonly recordDigests: (digests: ImageDigests) => Promise<void>;
  /**
   * The release's caelo-ops image (`…/ops@sha256:…`) for the upgrader job
   * the converge sets up (#696), or null when the tag has none.
   */
  readonly resolveOpsImage: (tag: string) => Promise<string | null>;
  readonly recordInfraContractVersion: (version: number) => void;
  /** The operator-identity converge step (keyless provisioner); see ConvergeDeps. */
  readonly provisionerIdentity?: () => Promise<boolean>;
  /** Today, for the backup's description. */
  readonly now?: () => Date;
  /** #819 — what an interrupted run of this same upgrade already fixed. */
  readonly resume?: UpgradeCheckpoint;
  /** #819 — called once each checkpoint fact is known (before it is relied on). */
  readonly onCheckpoint?: (checkpoint: UpgradeCheckpoint) => void;
}

/** How {@link upgradeGcpInstallOutcome} ended. */
export type GcpUpgradeOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /**
       * The roll failed AND every rolled service was pinned back to the
       * revision that served before (app-roll.ts AppRollResult): the
       * previous release serves again. Structural, never read from text.
       */
      readonly rolledBack: boolean;
    };

/** Upgrade one install; true on success. See the file comment for the order. */
export async function upgradeGcpInstall(
  target: GcpUpgradeTarget,
  deps: GcpUpgradeDeps,
): Promise<boolean> {
  return (await upgradeGcpInstallOutcome(target, deps)).ok;
}

/**
 * {@link upgradeGcpInstall} with how a failure ended: whether the previous
 * release serves again after a rollback (the converge job reports
 * rolled_back only then, #819 review).
 */
export async function upgradeGcpInstallOutcome(
  target: GcpUpgradeTarget,
  deps: GcpUpgradeDeps,
): Promise<GcpUpgradeOutcome> {
  const failed: GcpUpgradeOutcome = { ok: false, rolledBack: false };
  const { reporter: r, run } = deps;
  const { projectId } = target;

  // 1. Plan. Nothing changes until every lookup succeeded.
  const sPre = r.step("Pre-flight: resolving services + image digests + current revisions...");
  const images = await deps.resolveImages(target.targetTag);
  if (!images.ok) {
    sPre.failed("Couldn't resolve the release images");
    r.error(images.error);
    return failed;
  }
  // #1328 — the services the plan must find: the MCP-Auth-Proxy's account
  // and, on an install whose stack predates it, the data gateway
  // (gcp-firebase) or the proxy's own service (gcp). Additive, serving
  // nothing yet, so the install keeps running as it is when this or
  // anything after it fails. The gcp proxy runs the new release's image,
  // so that image's signature is checked before it is deployed.
  //
  // #1330 — and the staging gateway (both providers), deployed with the new
  // release's gateway image when the install has none yet, so that image's
  // signature is checked first too.
  const proxyImage = images.images["mcp-auth-proxy"];
  const gatewayImage = images.images.gateway;
  if (
    target.provider === "gcp" &&
    !target.skipVerify &&
    !(await deps.verifyImages([{ slug: "mcp-auth-proxy", digest: proxyImage.digest }]))
  ) {
    sPre.failed("The MCP-Auth-Proxy image's signature did not verify");
    return failed;
  }
  if (
    !target.skipVerify &&
    !(await deps.verifyImages([{ slug: "gateway", digest: gatewayImage.digest }]))
  ) {
    sPre.failed("The gateway image's signature did not verify");
    return failed;
  }
  // #1682 — the gateway's account and every CLI-generated secret first:
  // the services set up next are granted the secrets they read, a secret
  // a release adds included (#1654's visitor-AI keys, #1896's gateway mail
  // keys). A secret the admin still runs as a plain env var keeps that value.
  const install = {
    provider: target.provider,
    projectId,
    region: target.region,
    env: target.env,
    domain: target.domain,
    stagingHost: target.stagingHost,
    credentials: target.credentials,
  };
  const admin = await describeLiveService(install, "admin", run);
  if (!admin.ok) {
    sPre.failed("Pre-flight failed");
    r.error(admin.error);
    return failed;
  }
  // #1772 — the database server, before the first write below: one whose
  // settings cannot size the pools, or that holds not even one admin
  // instance, stops the update with nothing set up.
  const server = await readBudgetServer(install, run, {
    liveEnv: liveContainerEnv(admin.json),
  });
  if (!server.ok) {
    sPre.failed("Pre-flight failed. Nothing was changed.");
    r.error(`${BUDGET_REFUSED}: ${server.error}`);
    return failed;
  }
  const identities = await ensureRuntimeIdentities(install, liveContainerEnv(admin.json), {
    run,
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
  });
  const ensured = identities.some((o) => o.status === "failed")
    ? identities
    : [
        ...identities,
        ...(await ensureReleaseServices(
          {
            ...install,
            mcpAuthProxyImageRef: proxyImage.imageRef,
            gatewayImageRef: gatewayImage.imageRef,
          },
          { run, ...(deps.sleep ? { sleep: deps.sleep } : {}) },
        )),
      ];
  const ensureFailed = ensured.filter((o) => o.status === "failed");
  if (ensureFailed.length > 0) {
    sPre.failed("The services this release runs could not be set up. Nothing was changed.");
    for (const o of ensureFailed) r.error(`  FAILED: ${o.id}\n    ${o.error ?? ""}`);
    return failed;
  }
  for (const o of ensured.filter((o) => o.status === "applied")) {
    r.info(`  created: ${o.id}${o.detail ? ` (${o.detail})` : ""}`);
  }
  const planned = await planAppRoll(install, images.images, run, {
    secretVolumes: true,
    database: server.database,
  });
  if (!planned.ok) {
    sPre.failed("Pre-flight failed");
    r.error(planned.error);
    return failed;
  }
  const plan = withPriorRevisions(planned.plan, deps.resume, deps.onCheckpoint, r);
  sPre.done(`Pre-flight ok — ${plan.services.length} services planned`);
  reportPlan(plan, r);

  // 2. P21 ship 4 — signatures against the Caelo release workflow's
  // identity: refuses a compromised registry, a typosquat or a fork's image.
  if (!target.skipVerify) {
    // One check per release image: the staging gateway (#1330) runs the
    // gateway's, which has no repository of its own to verify against.
    const images = [
      ...new Map(
        plan.services.map((s) => [
          `${SERVICE_IMAGE[s.slug]}@${s.digest}`,
          { slug: SERVICE_IMAGE[s.slug], digest: s.digest },
        ]),
      ).values(),
    ];
    if (!(await deps.verifyImages(images))) return failed;
  } else {
    r.warn("--skip-verify set — image signatures NOT verified.");
  }

  // 3. The first change: a failure leaves the install exactly as it was.
  //    A resumed run keeps the interrupted run's backup: a new one could
  //    already hold the half-migrated schema.
  let backup: { readonly ok: true; readonly backup: SqlBackup };
  if (deps.resume?.backup) {
    backup = { ok: true, backup: deps.resume.backup };
    r.info(
      `Continuing an interrupted update: keeping its pre-upgrade backup ${backup.backup.backupId}.`,
    );
  } else {
    const sBak = r.step("Taking a pre-upgrade Cloud SQL backup...");
    const taken = await takeSqlBackup(
      run,
      { projectId, env: target.env, credentials: target.credentials },
      `pre-upgrade to ${target.targetTag}`,
      deps.now,
    );
    if (!taken.ok) {
      sBak.failed(`Pre-upgrade backup failed: ${taken.error}`);
      r.warn(backupFailureHelp({ projectId }));
      return failed;
    }
    sBak.done(`Pre-upgrade backup ${taken.backup.backupId} of ${taken.backup.instance} taken`);
    backup = taken;
    deps.onCheckpoint?.({ backup: taken.backup });
  }

  // 4. Converge, the part before the roll. The upgrader job runs the ops
  //    image with rights over the whole app, so it is deployed only when its
  //    signature checks out (an unverified image is never set up).
  const opsImageRef = await verifiedOpsImage(target, deps);
  const converge = startConverge(plan, target.ownerEmail, {
    opsImageRef,
    ...(target.schedulerIntervalMinutes !== undefined
      ? { schedulerIntervalMinutes: target.schedulerIntervalMinutes }
      : {}),
    run,
    reporter: r,
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.http ? { http: deps.http } : {}),
    ...(deps.provisionerIdentity ? { provisionerIdentity: deps.provisionerIdentity } : {}),
  });
  if (!(await converge.beforeAppRoll())) return failed;

  // 5. App-roll, with the converge steps that sit between its own.
  let health: HealthProbe | null = null;
  if (!target.skipHealthCheck) {
    const probe = await deps.healthProbe(plan, {
      accessJustChanged: converge.accessJustChanged(),
    });
    if (!probe.ok) {
      r.error(probe.error);
      r.warn("No migrations ran and no traffic moved.");
      return failed;
    }
    health = probe.probe;
  }
  const rolled = await executeAppRoll(
    {
      plan,
      backup: backup.backup,
      targetVersion: /^\d+\.\d+\.\d+/.test(target.targetTag) ? target.targetTag : null,
      // Unknown on the terminal path until the signed release manifest names it.
      migrationsContract: target.migrationsContract ?? null,
    },
    converge.hooks,
    {
      run,
      reporter: r,
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      migrate: deps.migrate,
      health,
      recordDigests: deps.recordDigests,
    },
  );
  if (!rolled.ok) return { ok: false, rolledBack: rolled.rolledBack };
  r.success(
    `Upgrade to ${target.targetTag} complete (admin, gateway and MCP-Auth-Proxy revisions serving).`,
  );
  r.info(
    `Pre-upgrade backup: ${backup.backup.backupId} (restore: ${restoreCommand(backup.backup)})`,
  );

  // 6. Converge, the part after the roll.
  await converge.afterAppRoll();
  if (converge.complete()) {
    try {
      deps.recordInfraContractVersion(target.infraContractVersion);
    } catch (e) {
      r.warn(
        `Could not record the infrastructure contract version (${e instanceof Error ? e.message : String(e)}); the next upgrade converges again.`,
      );
    }
  } else {
    r.warn(
      "Some converge steps did not succeed (see above); the install is not marked as converged, so in-product updates stay unavailable until a re-run of upgrade completes them.",
    );
  }
  return { ok: true };
}

/**
 * The plan with the rollback targets an interrupted run recorded (#819): it
 * may have rolled a service already, so the revision serving NOW would be
 * the new release's. A fresh run records the planned ones instead.
 */
export function withPriorRevisions(
  plan: AppRollPlan,
  resume: UpgradeCheckpoint | undefined,
  onCheckpoint: ((checkpoint: UpgradeCheckpoint) => void) | undefined,
  r: UpgradeReporter,
): AppRollPlan {
  const recorded = resume?.priorRevisions;
  if (!recorded) {
    const prior = Object.fromEntries(plan.services.map((s) => [s.slug, s.priorRevision])) as Record<
      RollSlug,
      string
    >;
    onCheckpoint?.({ priorRevisions: prior });
    return plan;
  }
  return {
    ...plan,
    services: plan.services.map((s) => {
      const before: string | undefined = recorded[s.slug];
      if (before === undefined || before === s.priorRevision) return s;
      r.info(
        `Continuing an interrupted update: ${s.slug} goes back to ${before} (what served before it started) if the new release fails its checks.`,
      );
      return { ...s, priorRevision: before };
    }),
  };
}

/**
 * The release's caelo-ops image for the upgrader job, signature-verified
 * like the admin and gateway images; null (with the reason printed) when
 * there is none, it does not verify, or verification was skipped.
 */
async function verifiedOpsImage(
  target: GcpUpgradeTarget,
  deps: GcpUpgradeDeps,
): Promise<string | null> {
  const r = deps.reporter;
  const ref = await deps.resolveOpsImage(target.targetTag);
  const digest = ref ? /@(sha256:[0-9a-f]{64})$/.exec(ref)?.[1] : undefined;
  if (!ref || !digest) {
    r.warn(
      `The release ${target.targetTag} has no caelo-ops image in the registry, so the upgrader job (in-product updates) cannot be set up this time.`,
    );
    return null;
  }
  if (target.skipVerify) {
    r.warn(
      "--skip-verify set — the upgrader job is not set up or updated without a verified image.",
    );
    return null;
  }
  if (!(await deps.verifyImages([{ slug: "ops", digest }]))) {
    r.warn(
      "The caelo-ops image's signature did not verify, so the upgrader job is not set up or updated.",
    );
    return null;
  }
  return ref;
}
