// SPDX-License-Identifier: MPL-2.0

/**
 * The real side effects of the converge job on Google Cloud (#819):
 * gcloud as the job's own identity (the install's caelo-provisioner), the
 * install's ops bucket for install.json, the state lock and the checkpoint,
 * the fixed release registry, cosign, and — for stage 2 — the terminal's
 * upgrade itself (upgrade/upgrade.ts) wired the way lifecycle.ts wires it,
 * minus the operator-identity step: this run IS the provisioner.
 * converge-job.ts takes them as {@link ConvergeJobDeps}; the database queue
 * and the job log come from `@caelo-cms/platform-updater`.
 *
 * Nothing here reads the process env or argv (CLOUD_RUN_EXECUTION, read by
 * the entry point, only names this run): what the job may install and from
 * where is compiled in (release-manifest.ts's registry + signer), and where
 * it runs comes from the metadata server.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAELO_VERSION, fetchReleaseVersions } from "@caelo-cms/shared";
import { readConvergeCheckpoint, writeConvergeCheckpoint } from "./converge-checkpoint.js";
import type { ConvergeJobDeps, ConvergeQueue, ConvergeUpgradeOutcome } from "./converge-job.js";
import { isSelfGrantableRole } from "./converge-job-preflight.js";
import { CONVERGE_TASK_TIMEOUT_MINUTES } from "./converge-job-setup.js";
import { gcloud } from "./gcloud.js";
import { type GcloudRunner, realSleep, runWithRetry } from "./gcloud-retry.js";
import {
  convergeJobName,
  GCP_STACK_ENV,
  gcpNamePrefix,
  operatorAccessJobName,
} from "./gcp-names.js";
import { INFRA_CONTRACT_VERSION } from "./infra-contract.js";
import {
  type InstallMetadata,
  installRoot,
  installStagingHost,
  readMetadata,
  recordInfraContractVersion,
} from "./install-state.js";
import { jobExecutionNameError, selfHandoverDeps } from "./job-handover-gcp.js";
import { runMigrationsViaCloudRunJob } from "./migration-runner.js";
import { deployedOwnerMismatch } from "./operator-access.js";
import { provisionerServiceAccountEmail } from "./provisioner-identity.js";
import { fetchVerifiedReleaseManifest, manifestServiceImages } from "./release-manifest.js";
import type { HttpFetch } from "./runtime-secrets.js";
import { publicSiteUrl, STAGING_HOST_ENV } from "./stack-contract.js";
import { attachInstall } from "./state-attach.js";
import { hasLocalPulumiState, opsBucketName } from "./state-backend.js";
import { acquireBucketStateLock, GcsStateStore, realSyncGcloud } from "./state-store.js";
import { lookupFailure, resolveGcpResourceName } from "./upgrade/gcp-lookup.js";
import { releaseImageRef, verifyCosignAll } from "./upgrade/release-images.js";
import { rollStoneKeepingConfiguration } from "./upgrade/stone-roll.js";
import { upgradeGcpInstallOutcome } from "./upgrade/upgrade.js";
import { gcloudIamTester, healthProbeFor, type UpgraderPlacement } from "./upgrader-gcp.js";
import type { JobLog } from "./upgrader-reporter.js";

/** The admin env var naming the public site (stack-contract.ts adminEnvContract). */
const SITE_URL_ENV = "CAELO_SITE_URL";

/**
 * Why install.json's site does not match what the admin serves today, or
 * null when it does (#883 review, round 2). install.json is writable by the
 * upgrader's account, and the converge hands its domain, staging host and
 * region to code running as the provisioner: a tampered record would have
 * the provisioner point the site, its certificate and its IAP gate at
 * another domain. So the job converges only onto the site the deployed
 * admin already serves (`CAELO_SITE_URL`, `CAELO_STAGING_HOST`, from
 * `gcloud run services describe --format=json`) in the region this job
 * runs in. A change of domain is a terminal upgrade by the Owner.
 *
 * @param adminJson the admin service's description (v1 or v2 shape)
 * @param region the region this job runs in (the metadata server's)
 */
export function deployedSiteMismatch(
  adminJson: string,
  meta: Pick<InstallMetadata, "domain" | "stagingDomain" | "region">,
  region: string,
): string | null {
  if (meta.region !== region) {
    return `the records name region ${meta.region ?? "none"}, the converge job runs in ${region}`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(adminJson);
  } catch {
    return "the admin's description is not JSON";
  }
  const p = parsed as {
    spec?: {
      template?: { spec?: { containers?: { env?: { name?: string; value?: string }[] }[] } };
    };
    template?: { containers?: { env?: { name?: string; value?: string }[] }[] };
  };
  const env =
    p.spec?.template?.spec?.containers?.[0]?.env ?? p.template?.containers?.[0]?.env ?? [];
  const value = (name: string) => env.find((e) => e.name === name)?.value;
  const site = value(SITE_URL_ENV);
  if (site === undefined) return `the admin sets no ${SITE_URL_ENV}`;
  if (site !== publicSiteUrl(meta.domain)) {
    return `the admin serves ${site}, the records would make it ${publicSiteUrl(meta.domain)}`;
  }
  // An admin from before #650 has no staging host yet; this converge adds
  // it, but only the default one derived from the domain.
  const staging = value(STAGING_HOST_ENV);
  const want = installStagingHost(meta);
  const defaultHost = installStagingHost({ domain: meta.domain });
  if (staging === undefined ? want !== defaultHost : staging !== want) {
    return `the admin's staging host is ${staging ?? "unset"}, the records would make it ${want}`;
  }
  return null;
}

/** Why `CLOUD_RUN_EXECUTION` cannot name a run of the converge job, or null when it can. */
export function convergeExecutionNameError(execution: string | null): string | null {
  return jobExecutionNameError(convergeJobName(GCP_STACK_ENV), execution);
}

/**
 * The `gcloud` argv that grants the install's provisioner — this job's
 * own identity, never another principal — `role` on the project, or null
 * when `role` is not on the self-grant allowlist (converge-job-preflight.ts).
 * Exported for the tests that pin the boundary.
 */
export function selfGrantArgs(projectId: string, role: string): string[] | null {
  if (!isSelfGrantableRole(role)) return null;
  return [
    "projects",
    "add-iam-policy-binding",
    projectId,
    `--member=serviceAccount:${provisionerServiceAccountEmail(projectId)}`,
    `--role=${role}`,
    "--condition=None",
    "--quiet",
    "--format=none",
  ];
}

/**
 * Every dependency of {@link runConvergeJob} except the database (the queue
 * and how it is secured, #1373) and the log.
 */
export function gcpConvergeDeps(
  placement: UpgraderPlacement,
  queue: ConvergeQueue,
  secureDatabase: ConvergeJobDeps["secureDatabase"],
  log: JobLog,
): ConvergeJobDeps {
  const run: GcloudRunner = gcloud;
  const http = fetch as unknown as HttpFetch;
  const { projectId, region } = placement;
  const location = [`--region=${region}`, `--project=${projectId}`];
  const bucket = opsBucketName(projectId);
  // Peeks only (uncached); the upgrade writes through install-state.ts.
  const store = new GcsStateStore(bucket, mkdtempSync(join(tmpdir(), "caelo-converge-")));

  /**
   * What every stage-2 step starts with: the install mirrored from its
   * bucket, and its records confirmed against what is deployed. Null (with
   * the reason on the timeline) when they cannot be trusted.
   */
  const prepare = async (
    reporter: Parameters<ConvergeJobDeps["upgrade"]>[0]["reporter"],
  ): Promise<{
    readonly installId: string;
    readonly meta: InstallMetadata & { provider: "gcp" | "gcp-firebase"; region: string };
    readonly recordRolledRelease: typeof import("./lifecycle.js").recordRolledRelease;
  } | null> => {
    // The container starts empty: mirror the install from its bucket, as
    // the install job does, so install-state.ts reads and writes it there.
    const attached = attachInstall(projectId, {
      run: realSyncGcloud,
      rootFor: installRoot,
      hasLocalState: hasLocalPulumiState,
    });
    if (!attached.ok) {
      reporter.error(`Could not read the install's records: ${attached.error}`);
      return null;
    }
    const installId = attached.installId;
    // Lazily: the CLI's lifecycle module (clack, the wizards' Pulumi
    // helpers) is only needed by stage 2, never by the package's importers.
    const { recordRolledRelease } = await import("./lifecycle.js");
    const meta = readMetadata(installId) as InstallMetadata;
    if ((meta.provider !== "gcp" && meta.provider !== "gcp-firebase") || !meta.region) {
      reporter.error(`install.json of ${installId} is not a Google Cloud install with a region.`);
      return null;
    }
    // #883 review — install.json is writable by the upgrader's account
    // (install/ in the ops bucket), and this job runs as the provisioner:
    // the Owner email it hands the converge decides who passes the admin's
    // IAP gate. Converge only when it matches what is deployed today; a
    // change of Owner is a terminal upgrade by the Owner.
    const access = await run([
      "run",
      "jobs",
      "describe",
      operatorAccessJobName(GCP_STACK_ENV),
      ...location,
      "--format=json",
    ]);
    const ownerCheck = access.ok
      ? deployedOwnerMismatch(access.stdout, meta.ownerEmail)
      : `the deployed operator-access job could not be read (${access.stderr.trim()})`;
    if (ownerCheck) {
      reporter.error(
        `Nothing was changed: the install's records name ${meta.ownerEmail} as Owner, which this update could not confirm against the admin's current access settings (${ownerCheck}). Run the update once from Cloud Shell or the computer you installed from.`,
      );
      return null;
    }
    const admin = await resolveGcpResourceName(
      run,
      "run-service",
      `${gcpNamePrefix(GCP_STACK_ENV)}-admin`,
      projectId,
      region,
    );
    const described =
      admin.status === "found"
        ? await run(["run", "services", "describe", admin.name, ...location, "--format=json"])
        : null;
    const siteCheck =
      admin.status !== "found"
        ? lookupFailure(admin, `${gcpNamePrefix(GCP_STACK_ENV)}-admin* Cloud Run service`, "job")
        : described?.ok
          ? deployedSiteMismatch(described.stdout, meta, region)
          : `the admin's description could not be read (${described?.stderr.trim() ?? ""})`;
    if (siteCheck) {
      reporter.error(
        `Nothing was changed: the install's records name ${meta.domain} in ${meta.region}, which this update could not confirm against what the admin serves today (${siteCheck}). Run the update once from Cloud Shell or the computer you installed from.`,
      );
      return null;
    }
    return {
      installId,
      meta: meta as InstallMetadata & { provider: "gcp" | "gcp-firebase"; region: string },
      recordRolledRelease,
    };
  };

  const upgrade: ConvergeJobDeps["upgrade"] = async ({
    manifest: m,
    reporter,
    resume,
    onCheckpoint,
  }) => {
    const prepared = await prepare(reporter);
    if (!prepared) return { ok: false, rolledBack: false, unrecorded: null };
    const { installId, meta, recordRolledRelease } = prepared;
    // Why install.json is unrecorded, or null once it records the release.
    let unrecorded: string | null = null;
    let converged = false;
    const outcome = await upgradeGcpInstallOutcome(
      {
        provider: meta.provider,
        projectId,
        region: meta.region,
        env: GCP_STACK_ENV,
        domain: meta.domain,
        stagingHost: installStagingHost(meta),
        ownerEmail: meta.ownerEmail,
        ...(meta.schedulerIntervalMinutes !== undefined
          ? { schedulerIntervalMinutes: meta.schedulerIntervalMinutes }
          : {}),
        targetTag: m.version,
        // This code is the target release's (stage 2), so its contract is it.
        infraContractVersion: INFRA_CONTRACT_VERSION,
        skipVerify: false,
        skipHealthCheck: false,
        migrationsContract: m.migrations.contract,
        credentials: "job",
      },
      {
        run,
        http,
        sleep: realSleep,
        reporter,
        // The signed manifest's digests — never a registry tag lookup.
        resolveImages: async () => manifestServiceImages(m),
        verifyImages: verifyCosignAll,
        migrate: (imageRef) =>
          runMigrationsViaCloudRunJob(
            { projectId, region: meta.region as string, imageOverride: imageRef },
            { run },
          ),
        healthProbe: (plan, context) => healthProbeFor(run, http, plan, context),
        // install.json only, like the upgrader job. The Pulumi stack config
        // is a file in the stack work dir, and this job's work dir is in its
        // container: a pin there dies with the container, and no later run
        // reads it (the ops bucket keeps no stack settings). The installer
        // sets the digests itself before every `pulumi up` it runs.
        recordDigests: async (digests) => {
          const records = await recordRolledRelease(
            installId,
            meta.provider as "gcp" | "gcp-firebase",
            digests,
            m.version,
            { runsIn: "job-container", manifest: m },
          );
          unrecorded = records.installJson.ok ? null : records.installJson.reason;
        },
        resolveOpsImage: async () => releaseImageRef("ops", m.digests.ops),
        recordInfraContractVersion: (version) => {
          recordInfraContractVersion(installId, version);
          converged = true;
        },
        ...(resume ? { resume } : {}),
        onCheckpoint,
      },
    );
    // rolled_back only when the rollback really put the previous release
    // back (app-roll.ts reports it structurally), never from log text.
    const result: ConvergeUpgradeOutcome =
      outcome.ok && unrecorded === null
        ? { ok: true, converged }
        : {
            ok: false,
            rolledBack: !outcome.ok && outcome.rolledBack,
            unrecorded: outcome.ok ? unrecorded : null,
          };
    return result;
  };

  // #1993 — a stepping stone that keeps the services' configuration
  // (upgrade/stone-roll.ts): the same prologue, no converge.
  const rollKeepingConfiguration: ConvergeJobDeps["rollKeepingConfiguration"] = async ({
    manifest: m,
    reporter,
    resume,
    onCheckpoint,
  }) => {
    const prepared = await prepare(reporter);
    if (!prepared) return { ok: false, rolledBack: false, unrecorded: null };
    const { installId, meta, recordRolledRelease } = prepared;
    const images = manifestServiceImages(m);
    if (!images.ok) {
      reporter.error(`Nothing was changed: ${images.error}`);
      return { ok: false, rolledBack: false, unrecorded: null };
    }
    let unrecorded: string | null = null;
    const outcome = await rollStoneKeepingConfiguration(
      {
        provider: meta.provider,
        projectId,
        region: meta.region,
        env: GCP_STACK_ENV,
        domain: meta.domain,
        stagingHost: installStagingHost(meta),
        credentials: "job",
      },
      { version: m.version, images: images.images, migrationsContract: m.migrations.contract },
      {
        run,
        sleep: realSleep,
        reporter,
        verifyImages: verifyCosignAll,
        migrate: (imageRef) =>
          runMigrationsViaCloudRunJob(
            { projectId, region: meta.region, imageOverride: imageRef },
            { run },
          ),
        healthProbe: (plan) => healthProbeFor(run, http, plan, { accessJustChanged: false }),
        recordDigests: async (digests) => {
          const records = await recordRolledRelease(installId, meta.provider, digests, m.version, {
            runsIn: "job-container",
            manifest: m,
          });
          unrecorded = records.installJson.ok ? null : records.installJson.reason;
        },
        ...(resume ? { resume } : {}),
        onCheckpoint,
      },
    );
    return outcome.ok && unrecorded === null
      ? { ok: true, converged: false }
      : {
          ok: false,
          rolledBack: !outcome.ok && outcome.rolledBack,
          unrecorded: outcome.ok ? unrecorded : null,
        };
  };

  return {
    queue,
    secureDatabase,
    projectId,
    region,
    rollKeepingConfiguration,
    // #1993 — the fixed registry's tag list; each release it names is
    // verified through fetchManifest before the job uses it.
    listReleases: () => fetchReleaseVersions({ fetch: (url, init) => fetch(url, init) }),
    iam: gcloudIamTester(run, http),
    grantOwnRole: async (role) => {
      const args = selfGrantArgs(projectId, role);
      if (!args)
        return { ok: false, error: `${role} is not a role the converge job may grant itself` };
      const r = await runWithRetry(run, realSleep, args);
      return r.ok
        ? { ok: true }
        : { ok: false, error: r.stderr.trim() || `gcloud exited ${r.exitCode}` };
    },
    sleep: realSleep,
    ...selfHandoverDeps(run, {
      job: convergeJobName(GCP_STACK_ENV),
      projectId,
      region,
      execution: placement.execution,
    }),
    ownVersion: CAELO_VERSION,
    // The default deps: the fixed registry and signer, never overridden.
    fetchManifest: (version) => fetchVerifiedReleaseManifest(version),
    readInstall: () => {
      const text = store.peek("install.json");
      return text === null ? null : (JSON.parse(text) as InstallMetadata);
    },
    // #815 — the lock names this execution; a later run breaks it once
    // Cloud Run says this one has ended (killed at its task timeout).
    lockState: (onBreak) =>
      acquireBucketStateLock(bucket, "caelo converge job", realSyncGcloud, {
        onBreak,
        ...(placement.execution
          ? {
              holder: {
                execution: { projectId, region, name: placement.execution },
                maxRuntimeMs: CONVERGE_TASK_TIMEOUT_MINUTES * 60_000,
              },
            }
          : {}),
      }),
    readCheckpoint: () => readConvergeCheckpoint(bucket, realSyncGcloud),
    writeCheckpoint: (checkpoint) => writeConvergeCheckpoint(bucket, checkpoint, realSyncGcloud),
    upgrade,
    now: () => new Date(),
    log,
  };
}
