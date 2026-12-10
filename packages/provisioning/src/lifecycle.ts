// SPDX-License-Identifier: MPL-2.0

/**
 * Lifecycle commands per CLAUDE.md §11.C: every install gets a
 * `caelo-cms` CLI binary with first-class `upgrade / backup / restore
 * / rotate-secret / status / destroy` operations. These are the
 * day-2 operations operators do regularly — they shouldn't drop
 * into provider tools for any of them.
 *
 * Each command:
 *   - acts on the install named by `--install <install-id or domain>`, or
 *     on the only install on this machine; with several and no flag it
 *     stops and lists them (selectInstall in install-state.ts)
 *   - dispatches to provider-specific implementations (gcp / aws /
 *     azure / self-hosted)
 *   - emits human-readable progress + a final summary
 */

import { join } from "node:path";
import { provisioningUpgradeCommand } from "@caelo-cms/shared";
import { cancel, confirm, isCancel, log, note, select, spinner } from "@clack/prompts";
import { bold, cyan, dim, green, red, yellow } from "kleur/colors";
import { activeAccount, checkGcloudAuth, gcloud } from "./gcloud.js";
import { type GcloudRunner, realSleep } from "./gcloud-retry.js";
import { GCP_STACK_ENV } from "./gcp-names.js";
import { INFRA_CONTRACT_VERSION } from "./infra-contract.js";
import {
  currentMetadata,
  type ImageDigests,
  type InstallMetadata,
  installFlag,
  installRoot,
  installStagingHost,
  listInstalls,
  readLocalMetadata,
  readMetadata,
  readSecret,
  recordImageDigests,
  recordInfraContractVersion,
  scrubInstallProgress,
  selectInstall,
  stackWorkDir,
  writeMetadata,
} from "./install-state.js";
import { runMigrationsViaCloudRunJob } from "./migration-runner.js";
import {
  convergeKeylessProvisioner,
  provisionerServiceAccountEmail,
} from "./provisioner-identity.js";
import { assertRegionUnchanged } from "./regions.js";
import { confirmReleaseCandidate, resolveChannelVersion } from "./release-candidate.js";
import type { ReleaseManifest } from "./release-manifest.js";
import {
  type HttpFetch,
  ROTATABLE_SECRETS,
  type RotatableSecret,
  rolesOfSecret,
  rotateRuntimeSecret,
  rotationRefusal,
  SEAL_KEY_SECRET,
} from "./runtime-secrets.js";
import { finishSealKeyRotation, startSealKeyRotation } from "./seal-key-rotation.js";
import { selfCommand } from "./self-command.js";
import { CLOUD_RUN_SLUGS, type CloudRunSlug, cloudRunServicePrefix } from "./stack-contract.js";
import {
  backendShellEnv,
  localStateNotice,
  OPS_INSTALL_PREFIX,
  type ResolvedBackend,
  resolveBackend,
} from "./state-backend.js";
import { acquireStateLock, realSyncGcloud, releaseOnSignal } from "./state-store.js";
import type { AppRollPlan, RollSlug } from "./upgrade/app-roll.js";
import { restoreCommand, takeSqlBackup } from "./upgrade/backup.js";
import { findServiceUrl, lookupFailure, resolveGcpResourceName } from "./upgrade/gcp-lookup.js";
import { createIapHealthProbe, type HealthProbe } from "./upgrade/health.js";
import { createReleaseImageForms, platformDigestsOf } from "./upgrade/image-forms.js";
import { httpsLoadBalancerGet } from "./upgrade/load-balancer-get.js";
import {
  type RecordRolledOutcome,
  recordRolledDigests,
  unrecordedRecords,
} from "./upgrade/record-rolled.js";
import {
  canonicalReleaseTag,
  ensureCosignAvailable,
  fetchLatestReleaseTag,
  releaseTag,
  releaseVersionForDigest,
  resolveOpsImageRef,
  resolveReleaseImages,
  verifyCosignAll,
} from "./upgrade/release-images.js";
import { clackReporter } from "./upgrade/reporter.js";
import { upgradeGcpInstall } from "./upgrade/upgrade.js";

/**
 * The installs a command acts on. `--install <id or domain>` names one
 * (`--install all` every one, where the command allows it). Without the flag:
 * the only install on this machine; with several, an interactive terminal
 * asks which one (or all), and a non-interactive run stops with the list.
 * Never guesses — acting on the wrong install upgrades or wipes the wrong
 * site (see selectInstall).
 */
async function chooseInstalls(opts: {
  readonly verb: string;
  readonly allowAll: boolean;
}): Promise<InstallMetadata[]> {
  const installs = listInstalls();
  let wanted: string | undefined;
  try {
    wanted = installFlag(process.argv);
  } catch (e) {
    log.error(red(e instanceof Error ? e.message : String(e)));
    process.exit(2);
  }
  if (wanted === "all") {
    if (!opts.allowAll) {
      log.error(
        red(`${opts.verb} runs on one install at a time; pass --install <install-id or domain>.`),
      );
      process.exit(2);
    }
    if (installs.length === 0) return exitNoInstall("No Caelo install found on this machine.");
    return installs.map(currentMetadata);
  }
  if (wanted === undefined && installs.length > 1 && process.stdin.isTTY) {
    const choice = await select<string>({
      message: `Which install should ${opts.verb} act on?`,
      options: [
        ...installs.map((m) => ({
          value: m.installId,
          label: m.domain,
          hint: `${m.installId}, ${m.provider}`,
        })),
        ...(opts.allowAll
          ? [{ value: "all", label: `All ${installs.length} installs`, hint: "one after another" }]
          : []),
      ],
    });
    if (isCancel(choice)) {
      cancel("Aborted.");
      process.exit(1);
    }
    if (choice === "all") return installs.map(currentMetadata);
    wanted = choice;
  }
  const selected = selectInstall(installs, wanted);
  if (!selected.ok) return exitNoInstall(selected.message);
  return [currentMetadata(selected.meta)];
}

function exitNoInstall(message: string): never {
  log.error(red(message));
  log.warn(noInstallHint());
  process.exit(1);
}

/**
 * What to do when this machine has no copy of the install. A Google Cloud
 * install keeps its records in its own project, so the fix is `attach`, not
 * the installer: the installer would provision a new site (#816).
 */
export function noInstallHint(): string {
  return [
    `A Google Cloud install keeps its records in its own project: run ${bold(selfCommand("attach", "--project", "<gcp-project-id>"))} once on this machine (or pass ${bold("--project <gcp-project-id>")} to upgrade, which attaches it first).`,
    `A self-hosted install is managed on its own server. To create a new install instead, run ${bold(selfCommand())}.`,
  ].join("\n");
}

/** The one install a single-install command (rotate-secret, truncate, destroy) acts on. */
async function requireInstall(verb: string): Promise<{ installId: string; meta: InstallMetadata }> {
  const [meta] = await chooseInstalls({ verb, allowAll: false });
  if (!meta) return exitNoInstall("No Caelo install found on this machine.");
  return { installId: meta.installId, meta };
}

/**
 * Run `run` for each chosen install in turn, with a header when there are
 * several. `run` reports whether the install succeeded; the first failure
 * stops the batch (the installs after it are left untouched) and sets a
 * non-zero exit code, so scripts see it too.
 *
 * @param check validates the chosen set before anything runs (e.g. a
 *   --region that cannot match several installs); returns an error or null
 */
async function forEachInstall(
  verb: string,
  run: (installId: string, meta: InstallMetadata) => Promise<boolean>,
  check?: (chosen: readonly InstallMetadata[]) => string | null,
): Promise<void> {
  const chosen = await chooseInstalls({ verb, allowAll: true });
  const problem = check?.(chosen) ?? null;
  if (problem) {
    log.error(red(problem));
    process.exit(2);
  }
  for (const [i, meta] of chosen.entries()) {
    if (chosen.length > 1) {
      note(`${meta.domain} ${dim(`(${meta.installId})`)}`, `${verb} ${i + 1}/${chosen.length}`);
    }
    if (await run(meta.installId, meta)) continue;
    process.exitCode = 1;
    const skipped = chosen.slice(i + 1);
    if (skipped.length > 0) {
      log.warn(
        `${verb} failed for ${meta.domain}; stopped before ${skipped.map((m) => m.domain).join(", ")}.`,
      );
    }
    return;
  }
}

/**
 * The install's recorded region (#607); exits with the actionable reason
 * when install.json has none, or when `requested` names a different one.
 */
function installRegion(meta: InstallMetadata, requested?: string): string {
  try {
    return assertRegionUnchanged(meta, requested);
  } catch (e) {
    log.error(red(e instanceof Error ? e.message : String(e)));
    process.exit(1);
  }
}

/**
 * Pre-flight for a lifecycle command on a GCP install, before any lock,
 * lookup or change: gcloud can mint a token now (#630: expired credentials
 * otherwise surface as "service not found" half-way through) and, for an
 * upgrade that verifies signatures, cosign is on PATH (#816).
 *
 * @returns false when the command must stop (the reason is printed)
 */
async function gcpPreflight(opts: { readonly cosign: boolean }): Promise<boolean> {
  const auth = await checkGcloudAuth();
  if (!auth.ok) {
    log.error(red(`Nothing was changed: ${auth.error}`));
    return false;
  }
  if (opts.cosign && !(await ensureCosignAvailable())) {
    log.error(red("Nothing was changed: the release images cannot be verified without cosign."));
    return false;
  }
  return true;
}

// =========================================================================
// status — health check + monthly cost
// =========================================================================

export async function statusCommand(): Promise<void> {
  await forEachInstall("status", statusOf);
}

async function statusOf(installId: string, meta: InstallMetadata): Promise<boolean> {
  log.info(`Install: ${bold(installId)} ${dim(`(${meta.provider})`)}`);
  log.info(`Domain:  ${bold(meta.domain)}`);
  log.info(`Project: ${bold(meta.projectId ?? "<self-hosted>")}`);

  // #696 — an install made (or resumed) through the install job: how that
  // job stands, from the same record the installer attaches with.
  if (
    (meta.provider === "gcp" || meta.provider === "gcp-firebase") &&
    meta.stateBackend?.kind === "gcs"
  ) {
    const { installJobStatusLines } = await import("./wizards/gcp-install-job.js");
    for (const line of await installJobStatusLines(meta)) log.info(line);
  }

  if (meta.provider === "gcp") {
    await gcpStatus(meta);
  } else {
    log.warn(`status command for provider ${meta.provider} not yet implemented.`);
  }
  return true;
}

/**
 * P20 — fetch the latest stable Caelo release tag from GitHub.
 * Returns null on any failure (network, rate limit, no releases yet)
 * — status output skips the "newer available" line in that case.
 * Caches in-process for 10 minutes to keep repeated `status` calls
 * polite to GitHub's unauthenticated rate limit (60 req/hr).
 */
let releaseCheckCache: { fetchedAt: number; latest: string | null } | null = null;
async function getLatestReleaseTag(): Promise<string | null> {
  const now = Date.now();
  if (releaseCheckCache && now - releaseCheckCache.fetchedAt < 10 * 60 * 1000) {
    return releaseCheckCache.latest;
  }
  const r = await fetchLatestReleaseTag();
  const latest = r.ok ? r.tag : null;
  releaseCheckCache = { fetchedAt: now, latest };
  return latest;
}

async function gcpStatus(meta: InstallMetadata): Promise<void> {
  if (!meta.projectId) return;
  if (!(await gcpPreflight({ cosign: false }))) return;
  const s = spinner();
  s.start("Resolving deployed resources + checking health...");

  const region = installRegion(meta);
  const admin = await resolveGcpResourceName(
    gcloud,
    "run-service",
    "caelo-production-admin",
    meta.projectId,
    region,
  );
  const sql = await resolveGcpResourceName(
    gcloud,
    "sql-instance",
    "caelo-production-pg",
    meta.projectId,
  );
  if (admin.status !== "found") {
    s.stop(red(lookupFailure(admin, "caelo-production-admin* Cloud Run service", "operator")));
    return;
  }
  if (sql.status !== "found") {
    s.stop(red(lookupFailure(sql, "caelo-production-pg* Cloud SQL instance", "operator")));
    return;
  }
  const adminName = admin.name;
  const sqlName = sql.name;

  const adminUri = await gcloud([
    "run",
    "services",
    "describe",
    adminName,
    "--region",
    region,
    "--project",
    meta.projectId,
    "--format=value(status.url)",
  ]);
  const sqlState = await gcloud([
    "sql",
    "instances",
    "describe",
    sqlName,
    "--project",
    meta.projectId,
    "--format=value(state)",
  ]);
  s.stop(green("Health check complete"));

  // P20 — show running version vs latest available release. Pulled
  // from @caelo-cms/shared (kept in lockstep by scripts/release.ts).
  const { CAELO_VERSION } = await import("@caelo-cms/shared");
  const latestTag = await getLatestReleaseTag();
  const latestStable = latestTag?.replace(/^v/, "") ?? null;
  // #696 — the upgrade runs as the new release's CLI and rolls exactly that
  // release, on exactly this install (same command Settings → Updates shows).
  const upgradeHint =
    latestStable && latestStable !== CAELO_VERSION
      ? `${yellow(`v${latestStable} available`)} — run \`${provisioningUpgradeCommand({ version: latestStable, install: meta.domain })}\``
      : latestStable === CAELO_VERSION
        ? green("up to date")
        : dim("(latest unknown)");

  note(
    [
      `${dim("Admin Cloud Run URL")}  ${adminUri.ok ? bold(adminUri.stdout.trim()) : red("error")}`,
      `${dim("Cloud SQL state")}     ${sqlState.ok ? bold(sqlState.stdout.trim()) : red("error")}`,
      `${dim("Public site")}          ${cyan(`https://${meta.domain}`)}`,
      `${dim("Admin (IAP-gated)")}    ${cyan(`https://admin.${meta.domain}`)}`,
      `${dim("CLI version")}          v${CAELO_VERSION}  ${upgradeHint}`,
    ].join("\n"),
    "Status",
  );
}

// =========================================================================
// upgrade — converge the infrastructure, then roll Cloud Run to a release
// =========================================================================

interface UpgradeOpts {
  /** Explicit semver to roll to (e.g. "0.5.3"). Defaults to "latest". */
  readonly version?: string;
  /** Pre-release channel: "stable" (default), "rc", "beta". */
  readonly channel?: "stable" | "rc" | "beta";
  /**
   * P21 ship 4 — escape hatch for forks / staging environments using
   * unsigned images. Default = verify with cosign; refuse to roll on
   * mismatch.
   */
  readonly skipVerify?: boolean;
  /**
   * #696 — roll with Cloud Run's readiness check only, without the deep
   * health check (for installs the probe cannot reach, or a roll to a
   * release that predates the deep health endpoint).
   */
  readonly skipHealthCheck?: boolean;
  /**
   * #607 — the region the operator expects the install in. Optional; when
   * given it must match install.json, because upgrade never moves regions.
   */
  readonly region?: string;
  /**
   * The install to upgrade, already chosen by the caller (the wizard's
   * "Upgrade <install>" entry). Without it the install comes from
   * `--install` or the picker (chooseInstalls).
   */
  readonly installId?: string;
  /**
   * #816 — the GCP project the install lives in. The upgrade attaches it
   * from the project's ops bucket first (state-command.ts attachProject),
   * so it works on a machine (or a fresh Cloud Shell) with no local copy.
   */
  readonly project?: string;
  /**
   * #1558 — `--accept-release-candidate`: an upgrade to a release candidate
   * goes ahead without the prompt (where none can ask, it needs this).
   */
  readonly acceptReleaseCandidate?: boolean;
}

/** {@link UpgradeOpts} once the target is an exact version or `latest` (#1558). */
type SettledUpgradeOpts = Omit<UpgradeOpts, "channel">;

/**
 * Settle the release an upgrade rolls to, before any install is touched:
 * `--channel rc|beta` becomes its newest release (the registry has no moving
 * channel tag), and a release candidate needs the operator's confirmation
 * (release-candidate.ts). Null when the upgrade must not start; the reason
 * is printed and the exit code set.
 */
async function settleUpgradeTarget(opts: UpgradeOpts): Promise<SettledUpgradeOpts | null> {
  const { channel, ...settled } = opts;
  let version = settled.version;
  if (version === undefined && (channel === "rc" || channel === "beta")) {
    const newest = await resolveChannelVersion(channel);
    if (!newest.ok) {
      log.error(
        red(
          `Could not look up the newest ${channel} release (${newest.reason}). Nothing was changed; pass --version x.y.z instead.`,
        ),
      );
      process.exitCode = 1;
      return null;
    }
    log.info(
      `--channel ${channel}: the newest ${channel} or stable release is v${newest.version}.`,
    );
    version = newest.version;
  }
  if (version !== undefined) {
    const decision = await confirmReleaseCandidate(
      {
        version,
        action: "upgrade",
        interactive: process.stdin.isTTY === true,
        accepted: opts.acceptReleaseCandidate === true,
      },
      {
        warn: (lines) => log.warn(yellow(lines.join("\n"))),
        confirm: async (message) => {
          const answer = await confirm({ message, initialValue: false });
          return !isCancel(answer) && answer === true;
        },
      },
    );
    if (!decision.ok) {
      cancel(decision.message);
      process.exitCode = decision.reason === "declined" ? 0 : 1;
      return null;
    }
  }
  return { ...settled, ...(version !== undefined ? { version } : {}) };
}

export async function upgradeCommand(options: UpgradeOpts = {}): Promise<void> {
  const opts = await settleUpgradeTarget(options);
  if (!opts) return;
  if (opts.project) {
    if (!(await gcpPreflight({ cosign: false }))) {
      process.exitCode = 1;
      return;
    }
    const { attachProject } = await import("./state-command.js");
    const attached = attachProject(opts.project);
    let wanted: string | undefined;
    try {
      wanted = installFlag(process.argv);
    } catch (e) {
      log.error(red(e instanceof Error ? e.message : String(e)));
      process.exit(2);
    }
    const selected = selectInstall(listInstalls(), wanted ?? attached);
    if (!selected.ok) return exitNoInstall(selected.message);
    if (selected.meta.installId !== attached) {
      log.error(
        red(
          `--install ${wanted} is not the install in project ${opts.project} (${attached}). Drop one of the two flags.`,
        ),
      );
      process.exit(2);
    }
    const meta = currentMetadata(selected.meta);
    if (!(await upgradeInstall(meta.installId, meta, opts))) process.exitCode = 1;
    return;
  }
  if (opts.installId) {
    const selected = selectInstall(listInstalls(), opts.installId);
    if (!selected.ok) return exitNoInstall(selected.message);
    const meta = currentMetadata(selected.meta);
    if (!(await upgradeInstall(meta.installId, meta, opts))) process.exitCode = 1;
    return;
  }
  await forEachInstall(
    "upgrade",
    (installId, meta) => upgradeInstall(installId, meta, opts),
    // Each install has its own recorded region (#607); one --region can't
    // match several, and finding out halfway would leave a partial batch.
    (chosen) =>
      opts.region && chosen.length > 1
        ? "--region names one install's region; drop it when upgrading several installs."
        : null,
  );
}

/**
 * `upgrade`'s step of the keyless provisioner migration (#696,
 * provisioner-identity.ts) — a converge step (upgrade/converge.ts runs it
 * first). Idempotent: on an install that already runs keyless it only
 * confirms the grant.
 *
 * @returns false when the upgrade must stop (the message is printed)
 */
async function upgradeKeylessProvisioner(installId: string, projectId: string): Promise<boolean> {
  const account = await activeAccount();
  if (!account) {
    log.error(red("No active gcloud account. Run `gcloud auth login`, then re-run upgrade."));
    return false;
  }
  const s = spinner();
  s.start("Ensuring the provisioner service account is used without a key...");
  const r = await convergeKeylessProvisioner({
    projectId,
    secretsDir: join(installRoot(installId), "secrets"),
    operatorAccount: account,
  });
  if (!r.ok) {
    s.stop(red("Could not move the provisioner to impersonation. Aborting upgrade."));
    log.error(r.error);
    log.warn("Nothing was rolled and no migrations ran. Fix the above and re-run.");
    return false;
  }
  if (r.grant === "no-provisioner") {
    s.stop(
      green(`No ${provisionerServiceAccountEmail(projectId)} in this project — nothing to do`),
    );
    return true;
  }
  s.stop(
    green(
      r.legacyKey === "removed"
        ? "Provisioner moved to impersonation; its long-lived key is deleted"
        : `Provisioner keyless ok ${dim(`(${account} may impersonate it)`)}`,
    ),
  );
  if (r.legacyKey === "removed") {
    note(
      [
        `This install no longer keeps a service-account key on your machine (#696).`,
        ...r.lines.map((l) => `  ${l}`),
        "",
        `Infrastructure runs (re-running the installer) now use your own Google login:`,
        `${account} impersonates ${provisionerServiceAccountEmail(projectId)} with short-lived tokens.`,
        `They need Application Default Credentials once on this machine: ${bold("gcloud auth application-default login")}`,
      ].join("\n"),
      "Service-account key removed",
    );
  }
  return true;
}

/**
 * Upgrade one install: converge, then app-roll (upgrade/upgrade.ts holds the
 * sequence; this wires it to gcloud, the registry, cosign and install.json).
 */
async function upgradeInstall(
  installId: string,
  meta: InstallMetadata,
  opts: SettledUpgradeOpts,
): Promise<boolean> {
  // #656 — earlier installers checkpointed database URLs with role
  // passwords (and the setup link) into progress.json. Scrub them first,
  // on every provider and whether or not the roll below succeeds.
  for (const line of scrubInstallProgress(installId)) log.warn(yellow(line));

  // gcp and gcp-firebase share the admin + gateway shape on Cloud Run; only
  // the static-site layer differs, which upgrade doesn't touch.
  if (meta.provider !== "gcp" && meta.provider !== "gcp-firebase") {
    log.warn(`upgrade for provider ${meta.provider} not yet implemented.`);
    return false;
  }
  if (!meta.projectId) return false;
  const provider = meta.provider;
  const projectId = meta.projectId;
  if (!(await gcpPreflight({ cosign: opts.skipVerify !== true }))) return false;

  // #815 — the install's state lock, the one the in-app upgrader job,
  // `pulumi up` and `state migrate` take: a Cloud Shell upgrade must not
  // race an Owner-started or automatic job run. The local copy always
  // names where the state lives (install-state.ts stateStoreFor). A lock
  // left by a job whose run has ended, by a CLI whose process is gone on
  // this machine, or by one that stopped renewing its lease is broken
  // automatically. This run's own lock carries host + pid and a lease its
  // heartbeat renews, and is given back on Ctrl-C / SIGTERM — a killed CLI
  // or a closed Cloud Shell never blocks in-app updates for good.
  const backend = readLocalMetadata(installId)?.stateBackend;
  let releaseLock: () => void;
  try {
    releaseLock = acquireStateLock(
      backend?.kind === "gcs" ? { kind: "gcs", bucket: backend.bucket } : { kind: "local" },
      installRoot(installId),
      "cms-provision upgrade",
      realSyncGcloud,
      {
        onBreak: (message) => log.info(message),
        onLost: (message) => log.error(red(message)),
      },
    );
  } catch (e) {
    log.error(red(`Nothing was changed: ${e instanceof Error ? e.message : String(e)}`));
    return false;
  }
  const disposeSignals = releaseOnSignal(releaseLock, (message) => log.warn(yellow(message)));
  try {
    return await upgradeLockedInstall(installId, meta, opts, provider, projectId);
  } finally {
    disposeSignals();
    try {
      releaseLock();
    } catch (e) {
      log.warn(yellow(e instanceof Error ? e.message : String(e)));
    }
  }
}

/** {@link upgradeInstall} once it holds the install's state lock. */
async function upgradeLockedInstall(
  installId: string,
  meta: InstallMetadata,
  opts: SettledUpgradeOpts,
  provider: "gcp" | "gcp-firebase",
  projectId: string,
): Promise<boolean> {
  // #607 — upgrade never moves an install: a `--region` other than the
  // recorded one is refused before anything rolls.
  const region = installRegion(meta, opts.region);
  const targetTag = releaseTag(opts);
  log.info(`Upgrading admin + gateway to ${bold(targetTag)}`);
  // #650 — an install from before the staging host setting converges to
  // the default (staging.<domain>) without operator action: recorded here,
  // handed to the admin as CAELO_STAGING_HOST, which seeds its setting.
  const stagingHost = installStagingHost(meta);
  if (!meta.stagingDomain) writeMetadata(installId, { ...meta, stagingDomain: stagingHost });

  const run: GcloudRunner = gcloud;
  const http = fetch as unknown as HttpFetch;
  // #860 — a roll whose records could not be written is a failed upgrade.
  let unrecorded: readonly string[] = [];
  const rolled = await upgradeGcpInstall(
    {
      provider,
      projectId,
      region,
      env: GCP_STACK_ENV,
      domain: meta.domain,
      stagingHost,
      ownerEmail: meta.ownerEmail,
      ...(meta.schedulerIntervalMinutes !== undefined
        ? { schedulerIntervalMinutes: meta.schedulerIntervalMinutes }
        : {}),
      targetTag,
      infraContractVersion: INFRA_CONTRACT_VERSION,
      skipVerify: opts.skipVerify === true,
      skipHealthCheck: opts.skipHealthCheck === true,
      credentials: "operator",
    },
    {
      run,
      http,
      reporter: clackReporter(),
      resolveImages: resolveReleaseImages,
      verifyImages: verifyCosignAll,
      migrate: (imageRef) =>
        runMigrationsViaCloudRunJob({ projectId, region, imageOverride: imageRef }, { run }),
      healthProbe: (plan, context) => gcpHealthProbe(run, http, plan, context),
      recordDigests: async (digests) => {
        const records = await recordRolledRelease(
          installId,
          provider,
          digests,
          // #696 — the version the upgrader job judges later updates by.
          canonicalReleaseTag(targetTag)?.replace(/^v/, "") ??
            (await releaseVersionForDigest(run, "admin", digests.admin)),
          // This machine's install dir and stack work dir persist.
          { runsIn: "operator-machine" },
        );
        unrecorded = unrecordedRecords(records);
      },
      resolveOpsImage: resolveOpsImageRef,
      recordInfraContractVersion: (version) => recordInfraContractVersion(installId, version),
      provisionerIdentity: () => upgradeKeylessProvisioner(installId, projectId),
    },
  );
  if (rolled && unrecorded.length > 0) {
    log.error(red(unrecordedUpgradeMessage(unrecorded)));
  }
  const ok = rolled && unrecorded.length === 0;
  // #696 — upgrade never moves Pulumi state; it says how to.
  const stateNotice = localStateNotice(meta);
  if (stateNotice) note(stateNotice, "Pulumi state is on this machine");
  if (ok) {
    // #1330 — the converge routed the staging host to the staging gateway
    // and printed its DNS records (Settings → Updates shows them as well).
    log.info(
      `Protected staging site: https://${stagingHost}/ — served by the staging gateway behind the staging gate. Password protection and other access: admin → Settings → Staging access (or ${bold("cms-provision staging-domain enable")}).`,
    );
  }
  return ok;
}

/** The deep health probe for `plan`'s install, through IAP. */
async function gcpHealthProbe(
  run: GcloudRunner,
  http: HttpFetch,
  plan: AppRollPlan,
  context: { readonly accessJustChanged: boolean },
): Promise<{ ok: true; probe: HealthProbe } | { ok: false; error: string }> {
  const { install } = plan;
  const urls: Partial<Record<RollSlug, string>> = {};
  for (const s of plan.services) {
    const url = await findServiceUrl(run, install.projectId, install.region, s.serviceName);
    if (!url) {
      return {
        ok: false,
        error: `Could not read the ${s.slug} service's URL for the health check.`,
      };
    }
    urls[s.slug] = url;
  }
  return {
    ok: true,
    probe: createIapHealthProbe(
      {
        provider: install.provider,
        projectId: install.projectId,
        domain: install.domain,
        adminServiceUrl: urls.admin as string,
        gatewayServiceUrl: urls.gateway as string,
        mcpAuthProxyServiceUrl: urls["mcp-auth-proxy"] as string,
      },
      {
        run,
        http,
        loadBalancerGet: httpsLoadBalancerGet,
        sleep: realSleep,
        accessJustChanged: context.accessJustChanged,
      },
    ),
  };
}

/**
 * The terminal upgrade's last line when the release serves but `unrecorded`
 * (upgrade/record-rolled.ts `unrecordedRecords`) could not be written: it
 * names each record, so the operator applies the fix printed for that one.
 */
function unrecordedUpgradeMessage(unrecorded: readonly string[]): string {
  return `The new release serves, but the upgrade could not record it in ${unrecorded.join(" and ")}. Apply the fix printed above for each; until then this upgrade counts as failed.`;
}

/**
 * Record the digests just rolled (upgrade/record-rolled.ts), wired to this
 * install's install.json and, on the operator's machine, its Pulumi stack
 * config in that machine's work dir. The converge job (#819,
 * converge-job-gcp.ts) records through the same function from its
 * container (`runsIn: "job-container"`): no stack pin, since its work dir
 * dies with the container, and no local path in a message, since nobody
 * can open it.
 *
 * @param opts.manifest - the verified manifest of the rolled release, when
 *   the caller holds it: its signed platform digests save the index lookup
 * @returns each record's result; `rolledRecordsOk` false fails the upgrade.
 */
export async function recordRolledRelease(
  installId: string,
  provider: "gcp" | "gcp-firebase",
  digests: ImageDigests,
  releaseVersion: string | null,
  opts: {
    readonly runsIn: "operator-machine" | "job-container";
    readonly manifest?: ReleaseManifest | null;
  },
): Promise<RecordRolledOutcome> {
  // The local copy always names where the state lives (install-state.ts
  // stateStoreFor), and reading it cannot fail on bucket access.
  const local = readLocalMetadata(installId);
  const bucket = local?.stateBackend?.kind === "gcs" ? local.stateBackend.bucket : null;
  // #1025 — record the linux/amd64 forms Cloud Run reports next to the
  // indexes. Not knowing them is no failed upgrade: the upgrader job then
  // reads the index from the release registry itself.
  const platform = await platformDigestsOf(digests, createReleaseImageForms(), opts.manifest);
  if (!platform.ok) {
    log.warn(
      yellow(
        `install.json records the release by its image indexes only; their linux/amd64 forms could not be read (${platform.message}).`,
      ),
    );
  }
  return recordRolledDigests(digests, releaseVersion, {
    recordInstall: (d, v) =>
      recordImageDigests(installId, d, v, platform.ok ? platform.platformDigests : null),
    stack:
      opts.runsIn === "job-container"
        ? null
        : {
            pin: async (d) => {
              const meta = readMetadata(installId);
              if (!meta) throw new Error(`no install.json for '${installId}'`);
              const backend: ResolvedBackend = resolveBackend(meta, {
                installRoot: installRoot(installId),
                readPassphrase: () => readSecret(installId, "pulumi-passphrase"),
              });
              const { writeImageDigestsToStack } = await import("./wizards/gcp-pulumi.js");
              return writeImageDigestsToStack({
                installRoot: installRoot(installId),
                backend,
                provider,
                digests: d,
              });
            },
            recovery: (d) => stackConfigRecovery(installId, local ?? {}, provider, d),
          },
    installJsonLocation: bucket
      ? `gs://${bucket}/${OPS_INSTALL_PREFIX}/install.json${opts.runsIn === "job-container" ? "" : ` (and ${join(installRoot(installId), "install.json")})`}`
      : join(installRoot(installId), "install.json"),
    log: {
      info: (m) => log.info(dim(m)),
      warn: (m) => log.warn(yellow(m)),
      error: (m) => log.error(red(m)),
    },
  });
}

/**
 * Shell commands that pin `digests` in the install's own Pulumi stack, with
 * the same workspace, backend, stack and passphrase the CLI uses — run from
 * any directory, they cannot hit an unrelated stack.
 */
function stackConfigRecovery(
  installId: string,
  meta: Pick<InstallMetadata, "stateBackend">,
  provider: "gcp" | "gcp-firebase",
  digests: ImageDigests,
): string {
  const env = backendShellEnv(meta, installRoot(installId));
  const cwd = `--cwd ${stackWorkDir(installRoot(installId), provider)} --stack ${GCP_STACK_ENV}`;
  const lines = Object.entries(digests).map(
    ([svc, d]) => `  ${env} pulumi config set ${cwd} caelo-${provider}:image-digest-${svc} ${d}`,
  );
  if (provider === "gcp") {
    lines.push(
      `  ${env} pulumi config rm ${cwd} caelo-gcp:image-admin  # only if set`,
      `  ${env} pulumi config rm ${cwd} caelo-gcp:image-gateway  # only if set`,
    );
  }
  return lines.join("\n");
}

// =========================================================================
// backup — Cloud SQL on-demand backup
// =========================================================================

export async function backupCommand(): Promise<void> {
  await forEachInstall("backup", (_installId, meta) => backupOf(meta));
}

/** Both GCP providers keep their data in the install's Cloud SQL instance. */
async function backupOf(meta: InstallMetadata): Promise<boolean> {
  if (meta.provider !== "gcp" && meta.provider !== "gcp-firebase") {
    log.warn(`backup for provider ${meta.provider} not yet implemented.`);
    return false;
  }
  if (!meta.projectId) return false;
  if (!(await gcpPreflight({ cosign: false }))) return false;

  const s = spinner();
  s.start("Resolving Cloud SQL instance + triggering on-demand backup...");
  const r = await takeSqlBackup(
    gcloud,
    { projectId: meta.projectId, env: GCP_STACK_ENV, credentials: "operator" },
    "backup",
  );
  if (!r.ok) {
    s.stop(red(`Failed: ${r.error}`));
    return false;
  }
  s.stop(green(`Backup ${r.backup.backupId} of ${r.backup.instance} created.`));
  log.info(`Restore it (overwrites all data written since): ${bold(restoreCommand(r.backup))}`);
  return true;
}

// =========================================================================
// rotate-secret <name>
// =========================================================================

export async function rotateSecretCommand(
  name: string | undefined,
  opts: { readonly finish?: boolean; readonly now?: boolean } = {},
): Promise<void> {
  if (!name) {
    log.error(red("Usage: caelo-cms rotate-secret <name> [--finish]"));
    log.warn(`Names: ${[...ROTATABLE_SECRETS, SEAL_KEY_SECRET].join(", ")}`);
    process.exit(2);
  }
  const refusal = rotationRefusal(name);
  if (refusal) {
    log.error(red(refusal));
    process.exit(2);
  }
  if (opts.finish && name !== SEAL_KEY_SECRET) {
    log.error(red(`--finish applies to ${SEAL_KEY_SECRET} only; ${name} rotates in one step.`));
    process.exit(2);
  }
  const { meta } = await requireInstall("rotate-secret");
  if (meta.provider !== "gcp" && meta.provider !== "gcp-firebase") {
    log.warn(`rotate-secret for provider ${meta.provider} not yet implemented.`);
    return;
  }
  if (!meta.projectId) return;
  const region = installRegion(meta);
  if (!(await gcpPreflight({ cosign: false }))) {
    process.exitCode = 1;
    return;
  }

  if (name === SEAL_KEY_SECRET) {
    // #1328 — the broker, and with it the seal key, lives in the MCP-Auth-Proxy.
    const proxyPrefix = cloudRunServicePrefix(meta.provider, GCP_STACK_ENV, "mcp-auth-proxy");
    const proxy = await resolveGcpResourceName(
      gcloud,
      "run-service",
      proxyPrefix,
      meta.projectId,
      region,
    );
    if (proxy.status !== "found") {
      log.error(
        red(
          `${lookupFailure(proxy, `${proxyPrefix}* Cloud Run service`, "operator")} — nothing rotated`,
        ),
      );
      return;
    }
    const target = {
      projectId: meta.projectId,
      region,
      env: GCP_STACK_ENV,
      proxyService: proxy.name,
    };
    const report = opts.finish
      ? await finishSealKeyRotation(target, {}, { now: opts.now === true })
      : await startSealKeyRotation(target);
    for (const step of report.steps) log.info(`  ${step}`);
    if (report.ok)
      log.success(green(opts.finish ? "seal-key rotation finished" : "seal-key rotation started"));
    else log.error(red(report.error ?? "seal-key rotation failed"));
    return;
  }
  const secret = name as RotatableSecret;

  const s = spinner();
  s.start(`Rotating ${secret}...`);
  const services: Partial<Record<CloudRunSlug, string>> = {};
  for (const slug of CLOUD_RUN_SLUGS) {
    const prefix = cloudRunServicePrefix(meta.provider, GCP_STACK_ENV, slug);
    const service = await resolveGcpResourceName(
      gcloud,
      "run-service",
      prefix,
      meta.projectId,
      region,
    );
    if (service.status !== "found") {
      s.stop(
        red(
          `${lookupFailure(service, `${prefix}* Cloud Run service`, "operator")} — nothing rotated`,
        ),
      );
      return;
    }
    services[slug] = service.name;
  }
  let sqlInstance: string | null = null;
  if (rolesOfSecret(secret).length > 0) {
    const sql = await resolveGcpResourceName(
      gcloud,
      "sql-instance",
      "caelo-production-pg",
      meta.projectId,
    );
    if (sql.status !== "found") {
      s.stop(
        red(
          `${lookupFailure(sql, "caelo-production-pg* Cloud SQL instance", "operator")} — nothing rotated`,
        ),
      );
      return;
    }
    sqlInstance = sql.name;
  }
  const report = await rotateRuntimeSecret(
    {
      projectId: meta.projectId,
      region,
      env: GCP_STACK_ENV,
      services: services as Record<CloudRunSlug, string>,
      ...(sqlInstance ? { sqlInstance } : {}),
    },
    secret,
  );
  if (report.ok) {
    s.stop(green(`${secret} rotated`));
  } else {
    s.stop(red(`Rotating ${secret} failed`));
  }
  for (const step of report.steps) log.info(`  ${step}`);
  if (report.error) log.error(red(report.error));
}

// =========================================================================
// destroy — pulumi destroy + gcloud projects delete
// =========================================================================

/**
 * v0.4.0 — Truncate all content + history tables on the install's Cloud
 * SQL, preserving identity (users / roles / providers / domains /
 * site_defaults / provisioning_outputs / site_ai_memory). The operator
 * can re-author from scratch against the current schema without
 * destroying infra.
 *
 * Useful after a schema-changing release (e.g. v0.4.0's module/content
 * split) when AI-authored content built against the old shape no
 * longer renders cleanly.
 */
export async function truncateCommand(): Promise<void> {
  const { meta } = await requireInstall("truncate");

  log.warn(
    yellow(
      `${bold("Truncate")} wipes ALL pages, modules, templates, layouts, redirects, nav menus, theme tokens, media assets, chat history, audit log, snapshots, and site memory on ${bold(meta.domain)}.\n` +
        `Preserved: users / roles / AI providers / domains / site_defaults / provisioning_outputs.`,
    ),
  );
  const confirm1 = await confirm({
    message: `Truncate content on ${bold(meta.domain)} (${bold(meta.projectId ?? "self-hosted")})?`,
    initialValue: false,
  });
  if (isCancel(confirm1) || !confirm1) {
    cancel("Cancelled.");
    process.exit(0);
  }
  const typed = await import("@clack/prompts").then((m) =>
    m.text({
      message: `Type the domain to confirm: ${bold(meta.domain)}`,
      validate: (v) => (v === meta.domain ? undefined : "Domain doesn't match — aborting"),
    }),
  );
  if (isCancel(typed)) {
    cancel("Cancelled.");
    process.exit(0);
  }

  if (meta.provider === "self-hosted") {
    log.warn(
      "Self-hosted truncate not yet wired. Run the SQL directly via " +
        `${cyan("docker compose -f .caelo/docker-compose.yml exec postgres psql -U admin_role cms_admin")} ` +
        "and TRUNCATE the content tables manually.",
    );
    return;
  }

  if ((meta.provider === "gcp" || meta.provider === "gcp-firebase") && meta.projectId) {
    const { truncateViaCloudRunJob } = await import("./migration-runner.js");
    const region = installRegion(meta);
    const r = await truncateViaCloudRunJob({ projectId: meta.projectId, region });
    if (!r.ok) {
      cancel(`Truncate failed: ${r.error}.`);
      process.exit(1);
    }
    note(
      [
        green(`✓ Content truncated on ${meta.domain}.`),
        "",
        "Next: visit the admin and start a fresh chat. The AI will author against",
        "the current schema (v0.4.0 → module = code + fields; content per page).",
      ].join("\n"),
      "Done",
    );
    return;
  }

  log.warn(`Truncate not implemented for provider=${meta.provider}.`);
}

export async function destroyCommand(): Promise<void> {
  const { installId, meta } = await requireInstall("destroy");

  log.warn(
    red(
      `${bold("Destroy will PERMANENTLY delete")} the GCP project + every Caelo resource. This is irreversible after the 30-day undelete window.`,
    ),
  );
  const confirm1 = await confirm({
    message: `Destroy the install for ${bold(meta.domain)} (${bold(meta.projectId ?? "self-hosted")})?`,
    initialValue: false,
  });
  if (isCancel(confirm1) || !confirm1) {
    cancel("Cancelled.");
    process.exit(0);
  }
  const typed = await import("@clack/prompts").then((m) =>
    m.text({
      message: `Type the domain to confirm: ${bold(meta.domain)}`,
      validate: (v) => (v === meta.domain ? undefined : "Domain doesn't match — aborting"),
    }),
  );
  if (isCancel(typed)) {
    cancel("Cancelled.");
    process.exit(0);
  }

  if (meta.provider === "gcp" && meta.projectId) {
    const s = spinner();
    s.start(`Deleting GCP project ${meta.projectId}...`);
    const r = await gcloud(["projects", "delete", meta.projectId, "--quiet"]);
    if (!r.ok) {
      s.stop(red(`Failed: ${r.stderr.trim()}`));
      log.warn(
        `You can delete the project manually via the Cloud Console: https://console.cloud.google.com/iam-admin/settings?project=${meta.projectId}`,
      );
    } else {
      s.stop(green(`Project ${meta.projectId} marked for deletion (30-day undelete window).`));
    }
  }

  log.info(
    `Local state at ${dim(installRoot(installId))} preserved. Remove manually if you want a clean slate: ${bold(`rm -rf ${installRoot(installId)}`)}.`,
  );
  void readSecret; // unused-import guard
}
