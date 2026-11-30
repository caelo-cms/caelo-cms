// SPDX-License-Identifier: MPL-2.0

/**
 * GCP provider wizard — end-to-end automation per §11.C:
 *   1. Detects active gcloud account; prompts `gcloud auth login` if none
 *   2. Lists billing accounts; user picks
 *   3. Captures GCP project id (default suggested from domain)
 *   4. Creates the project (skips if exists)
 *   5. Links billing
 *   6. Enables 13 APIs in one call
 *   7. Creates the provisioner SA + grants 15 IAM roles
 *   8. Lets the operator's gcloud account impersonate that SA (#696): no
 *      key is ever minted; an older install's `sa-key.json` is deleted,
 *      locally and in IAM (provisioner-identity.ts)
 *   9. Pre-flight cost-estimate table; single y/N confirm
 *  10. Ensures the install's ops bucket + KMS key in its own project and
 *      keeps Pulumi's state + install.json there (#696, ops-backend.ts).
 *      An older install whose state is on this machine keeps it there
 *      and its passphrase in secrets/pulumi-passphrase
 *  11. Pulumi up via the Automation SDK; streams progress, then deletes
 *      the firewall rules GCP pre-populates on the default network
 *  12. Prints DNS records + bootstrap URL + a note pointing the
 *      operator at /settings/ai for AI provider key configuration
 *      (the runtime path; pre-v0.3.2 there was a wizard prompt for
 *      the Anthropic key but it landed in Secret Manager + never
 *      reached the running admin — dead code, dropped).
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CAELO_VERSION,
  CLOUD_SQL_CA_BUNDLE,
  provisioningCommand,
  verifyFullQuery,
} from "@caelo-cms/shared";
import { cancel, confirm, isCancel, log, note, select, spinner } from "@clack/prompts";
import { bold, cyan, dim, green, red, yellow } from "kleur/colors";
import { checkAdcImpersonation } from "../adc-impersonation.js";
import { type AdoptionCandidate, AdoptionError, formatAdopted } from "../adopt-existing.js";
import { ensureAuditJob, resolveAdminImage } from "../audit-job-setup.js";
import { ensureCaptureJob } from "../capture-job-setup.js";
import { CERT_WAIT_TIMEOUT_MS, lbCertProbe, waitForCert } from "../cert-wait.js";
import { redactCredentials } from "../checkpoint-secrets.js";
import { ensureCollectionStores } from "../collections-setup.js";
import { ensureConvergeJob } from "../converge-job-setup.js";
import { removeDefaultFirewallRules } from "../default-firewall.js";
import {
  checkDeployedRuntimeEnv,
  chooseImageDigests,
  readDeployedImageDigests,
  readDeployedRegion,
} from "../deployed-release.js";
import { formatDnsRecordGroups, groupDnsRecords, type InstallDnsRecord } from "../dns/groups.js";
import { pickDnsAdapter } from "../dns/index.js";
import type { DnsRecord } from "../dns/types.js";
import {
  deleteNeverStartedGateways,
  deployOntoMigratedDatabase,
  type GatewayStart,
  readGatewayStart,
} from "../gateway-bootstrap.js";
import {
  activeAccount,
  type BillingAccount,
  checkGcloudAuth,
  createProject,
  createServiceAccount,
  enableApis,
  gcloud,
  gcloudEnv,
  grantProvisionerRoles,
  linkBilling,
  listBillingAccounts,
  PROVISIONER_ROLE_LIST,
  projectDisplayName,
  projectExists,
  REQUIRED_API_LIST,
  serviceAccountExists,
} from "../gcloud.js";
import {
  GCP_STACK_ENV,
  schedulerServiceAccountEmail,
  upgraderServiceAccountEmail,
} from "../gcp-names.js";
import { ownerSignInStep } from "../google-sign-in.js";
import { onTerminal, terminalSignInPrompts } from "../google-sign-in-prompts.js";
import { INFRA_CONTRACT_VERSION } from "../infra-contract.js";
import { INSTALL_JOB_NAME, INSTALL_JOB_ROLES } from "../install-job.js";
import {
  adoptStateBackend,
  ensureInstallDir,
  type ImageDigests,
  type InstallMetadata,
  installRoot,
  installStagingHost,
  isStepDone,
  markStepDone,
  readLocalMetadata,
  readMetadata,
  readSecret,
  recordedImageDigests,
  recordImageDigests,
  recordInfraContractVersion,
  writeMetadata,
  writeSecret,
} from "../install-state.js";
import { decideInstallVersion, releaseToConfirm } from "../install-version.js";
import {
  ensureOperatorAccessSync,
  installIapAllowlist,
  resolveOperatorAccessTarget,
} from "../operator-access.js";
import { ensureOpsBackend } from "../ops-backend.js";
import { issueOwnerSetup } from "../owner-setup-token.js";
import { formatPlan, type PlannedStep, planGate, writePlanFile } from "../preview-plan.js";
import {
  convergeKeylessProvisioner,
  PROVISIONER_ACCOUNT_ID,
  provisionerServiceAccountEmail,
} from "../provisioner-identity.js";
import { revokePublicRoleMemberships } from "../public-role-isolation.js";
import { decideRegion, detectCliRegion, installableRegions, suggestRegion } from "../regions.js";
import {
  confirmReleaseCandidate,
  isPrereleaseVersion,
  RELEASE_CANDIDATE_RETENTION_DAYS,
} from "../release-candidate.js";
import {
  checkRemoteMcpIdentityEnv,
  ensureRemoteMcpEdge,
  findRemoteMcpTarget,
  type RemoteMcpTarget,
  resolveStackRemoteMcpIdentity,
} from "../remote-mcp.js";
import {
  REPORTING_JOB_CATALOG,
  type ReportingJobKindEntry,
  reportingJobServiceAccounts,
} from "../reporting-job-catalog.js";
import { ensureReportingJobKind } from "../reporting-job-setup.js";
import type { RunMode } from "../run-mode.js";
import { ensureSchedulerTick } from "../scheduler-setup.js";
import { selfCommand } from "../self-command.js";
import {
  ABSENT_DEFAULT_FIREWALL_RULES,
  cloudSqlPrivateDnsName,
  parseSchedulerIntervalMinutes,
  type RemoteMcpIdentity,
  sameRemoteMcpIdentity,
} from "../stack-contract.js";
import {
  ensureStagingGatewayEdge,
  ensureStagingGatewayFromLiveGateway,
} from "../staging-gateway-setup.js";
import {
  chooseInstallBackend,
  describeBackend,
  gcsBackendRecord,
  hasLocalPulumiState,
  installBackend,
  parseStateBackend,
  type ResolvedBackend,
  resolveBackend,
} from "../state-backend.js";
import { acquireStateLock, GcsStateStore } from "../state-store.js";
import { createReleaseImageForms, platformDigestsOf } from "../upgrade/image-forms.js";
import {
  releaseImageRef,
  releaseVersionForDigest,
  resolveOpsImageRef,
  resolveReleaseImages,
  verifyCosignAll,
} from "../upgrade/release-images.js";
import { ensureUpgraderJob, resolveUpgraderTarget } from "../upgrader-setup.js";
import { ensureUrlMapRedirectsAccess } from "../url-map-redirects-access.js";
import { chooseBillingAccount, requestedBillingProblem } from "./gcp-billing.js";
import { estimateGcpCost } from "./gcp-cost.js";
import { promptProjectId } from "./gcp-prompts.js";
import { GCP_STACK_KNOB_DEFAULTS, PulumiUpDeclinedError, pulumiUpGcp } from "./gcp-pulumi.js";

export interface GcpWizardOpts {
  installId: string;
  domain: string;
  ownerEmail: string;
  projectId: string | null;
  nonInteractive: boolean;
  /** #607 — `--region`; required for a new install when non-interactive. */
  region?: string;
  /**
   * v0.3.1 — provider variant. 'gcp' is the LB-based topology;
   * 'gcp-firebase' adds Firebase Hosting + Cloud Run direct. The
   * variant gates per-provider gcloud steps (e.g. Firebase APIs
   * enablement, Search Console verification prompts).
   */
  provider?: "gcp" | "gcp-firebase";
  /**
   * #696 — where `pulumi up` and the rest run (run-mode.ts): here, or in the
   * install job in the project. Default `local`.
   */
  runMode?: RunMode;
  /**
   * #1558 — `--version`: the release a new install runs (a release candidate
   * included) instead of the newest stable one. See install-version.ts.
   */
  version?: string;
  /** #1558 — `--accept-release-candidate`: confirms a release candidate without a prompt. */
  acceptReleaseCandidate?: boolean;
  /**
   * #1580 — `--billing-account` (parsed, gcloud's spelling): the billing
   * account the new project is linked to. Needed with `nonInteractive` when
   * the signed-in account has several open ones; must be one of them.
   */
  billingAccountId?: string;
}

export async function runGcpWizard(opts: GcpWizardOpts): Promise<void> {
  const { installId } = opts;
  const provider = opts.provider ?? "gcp";
  const runMode = opts.runMode ?? "local";
  const { secretsDir } = ensureInstallDir(installId);

  // === 1. gcloud auth ===
  await stepActiveGcloud();

  // === 2. Project id ===
  const projectId = await stepProjectId(opts);

  // Persist the project id once we have it.
  const meta = readMetadata(installId);
  if (meta) {
    const updated: InstallMetadata = { ...meta, projectId };
    writeMetadata(installId, updated);
  }

  // === 2.5. Region (#607) — chosen before anything billable exists, then
  // fixed: every later step and every lifecycle command reads it from
  // install.json.
  const region = await stepRegion(opts, projectId, meta);
  if (meta) writeMetadata(installId, { ...meta, projectId, region });

  // === 2.7. The release to install: `--version` (#1558) ===
  // Settled before anything is created: a release candidate is confirmed
  // here, and in local mode the release's images are resolved and
  // cosign-verified now, so a mistyped or deleted release stops the run with
  // nothing changed. In job mode the launcher verifies the release's signed
  // manifest instead.
  const version = await stepRequestedRelease(installId, projectId, provider, runMode, opts);

  // === 2.8. Billing account (#1580) ===
  // Chosen before the project exists, so a wrong --billing-account stops the
  // run with nothing created.
  const billing = await stepBillingChoice(installId, projectId, opts);

  // === 3. Project create ===
  await stepProjectCreate(installId, projectId, opts.domain);

  // === 4. Billing link ===
  await stepBillingLink(installId, projectId, billing);

  // === 5. Enable APIs ===
  await stepEnableApis(installId, projectId, provider);

  // === 6. Service account + roles + impersonation (no key, #696) ===
  // v0.3.12 — dropped the firebase-hosting-identity step. The
  // Service Usage GenerateServiceIdentity API doesn't support
  // `firebasehosting.googleapis.com` (returns
  // IAM_SERVICE_NOT_CONFIGURED_FOR_IDENTITIES). The Firebase
  // Hosting SA `service-<projectnum>@gcp-sa-firebasehosting.iam.gserviceaccount.com`
  // is created lazily by Firebase on first deploy with a Cloud
  // Run rewrite. We instead grant `roles/run.invoker` at the
  // PROJECT level (vs the Cloud Run service level) — project IAM
  // accepts deferred google-managed principals; v1 Cloud Run IAM
  // didn't.
  const saEmail = provisionerServiceAccountEmail(projectId);
  await stepServiceAccount(installId, projectId, saEmail);
  await stepGrantRoles(installId, projectId, saEmail, runMode);
  // Pulumi runs here only in local mode; the install job runs AS the
  // provisioner, so this terminal needs no Application Default Credentials.
  await stepKeylessProvisioner(projectId, secretsDir, {
    nonInteractive: opts.nonInteractive,
    checkAdc: runMode === "local",
  });

  // === 8. Cost-estimate pre-flight ===
  // v0.3.3 — provider variant threads through so gcp-firebase
  // drops the LB / Cloud CDN / Cloud Armor lines (saves ~$19/mo
  // vs gcp). Default 'gcp' for backwards compatibility with
  // installs that don't set the field.
  const estimate = estimateGcpCost({
    ...GCP_STACK_KNOB_DEFAULTS,
    provider,
    region,
    // #1140 — the tick's line follows the knob the wizard recorded.
    ...(meta?.schedulerIntervalMinutes !== undefined
      ? { schedulerIntervalMinutes: meta.schedulerIntervalMinutes }
      : {}),
  });
  note(
    [
      bold(
        "Estimated monthly cost (resource floor — actual usage adds AI calls + egress + storage growth)",
      ),
      `  ${estimate.regionNote}`,
      "",
      ...estimate.lines.map(
        (l) =>
          `  ${dim(l.name.padEnd(40))} ${green(`$${l.monthlyUsd}`.padStart(5))}/mo  ${dim(l.notes ?? "")}`,
      ),
      "",
      `  ${bold("TOTAL".padEnd(40))} ${bold(`$${estimate.totalUsd}`.padStart(5))}/mo`,
      "",
      `  ${dim(`Also deletes the default network's pre-populated firewall rules ${ABSENT_DEFAULT_FIREWALL_RULES.map((r) => r.name).join(" + ")} (Caelo runs no VMs and does not use that network).`)}`,
      ...(runMode === "job"
        ? [
            `  ${dim(`The install itself runs as a one-off Cloud Run job (${INSTALL_JOB_NAME}) in the project: about ${INSTALL_JOB_COST_NOTE} for one install run, nothing while idle.`)}`,
          ]
        : []),
    ].join("\n"),
    "Pre-flight",
  );
  if (!opts.nonInteractive) {
    const proceed = await confirm({
      message: `Provision ~${estimate.totalUsd} USD/mo on GCP project ${bold(projectId)} in ${bold(region)}?`,
      initialValue: true,
    });
    if (isCancel(proceed) || !proceed) {
      cancel("Cancelled at cost confirmation.");
      process.exit(0);
    }
  }

  // === 8.5. Where Pulumi's state lives (#696) ===
  // A new install: the ops bucket + KMS key in its own project — after the
  // cost confirmation, which lists them (CLAUDE.md §11.C: nothing billable
  // before the y/N). An older install keeps its local state + passphrase.
  const backend = await stepStateBackend(installId, projectId, region, saEmail, runMode);

  // === 9. The rest runs where the run mode says (run-mode.ts) ===
  if (runMode === "job") {
    const { launchInstallJob } = await import("./gcp-install-job.js");
    await launchInstallJob({
      installId,
      projectId,
      region,
      provisionerEmail: saEmail,
      nonInteractive: opts.nonInteractive,
      ...(version ? { version } : {}),
    });
    return;
  }
  await runGcpConverge({
    installId,
    projectId,
    region,
    provider,
    impersonateServiceAccount: saEmail,
    backend,
    nonInteractive: opts.nonInteractive,
    setupLink: "print",
  });
}

/** One-off cost of an install-job run (2 vCPU + 4 GiB for up to ~2 h). */
const INSTALL_JOB_COST_NOTE = "$0.20-0.40";

/** Inputs of {@link runGcpConverge}. */
export interface GcpConvergeOpts {
  readonly installId: string;
  readonly projectId: string;
  readonly region: string;
  readonly provider: "gcp" | "gcp-firebase";
  /**
   * The service account Pulumi's GCP provider impersonates (the operator's
   * terminal), or null when this process already runs AS the provisioner
   * (the install job, whose runtime service account it is).
   */
  readonly impersonateServiceAccount: string | null;
  readonly backend: ResolvedBackend;
  /** No prompts: the DNS step polls without asking (the install job). */
  readonly nonInteractive: boolean;
  /**
   * `print`: show the Owner setup link (the operator's terminal).
   * `secret`: store it in Secret Manager for the operator's terminal to
   * read — the install job, whose output lands in Cloud Logging (#656).
   */
  readonly setupLink: "print" | "secret";
  /** Called as each step starts — the install job records it in the bucket. */
  readonly onPhase?: (phase: string, detail?: string) => void;
  /** Called with DNS records the stack's outputs don't carry (the staging host's, #822). */
  readonly onDnsRecords?: (records: InstallDnsRecord[]) => void;
}

/**
 * The half of an install that needs no operator identity: image digests,
 * `pulumi up`, DNS + certificate waits, migrations, database logins, the
 * operator-access job, the placeholder page and the summary. Runs in the
 * operator's terminal (local mode) or in the install job (install-job.ts).
 * Every step is idempotent or checkpointed in progress.json, so a re-run —
 * or a new job execution — resumes where the last one stopped.
 */
export async function runGcpConverge(opts: GcpConvergeOpts): Promise<void> {
  const { installId, projectId, region, provider, backend } = opts;
  const phase = opts.onPhase ?? (() => {});
  const meta = readMetadata(installId);
  if (!meta) throw new Error(`No install.json for install '${installId}'.`);
  const { domain, ownerEmail } = meta;
  const costInputs = { ...GCP_STACK_KNOB_DEFAULTS, provider, region };

  // === 9. Image digests to deploy ===
  // An install that already runs a recorded release (from an earlier
  // wizard run or from `upgrade`) keeps it: re-running the wizard converges
  // infrastructure, it never changes versions — that is `upgrade`'s job,
  // which also migrates the database before shifting traffic. Without this
  // a re-run silently rolled a pinned/rc install back to `:latest`.
  //
  // An install provisioned before the record existed keeps what its
  // services run. A new install resolves the floating `:latest` tag to a
  // fixed sha256 digest: Cloud Run keys revisions by image reference, so a
  // tag would never trigger a new revision. (The install job's launcher
  // records the digests of its signed release first, so a job install never
  // reaches `:latest`.)
  phase("Choosing the release images");
  const deployed = isStepDone(installId, `pulumi-up-${projectId}`);
  if (deployed) {
    // The kept release must be able to use the env the stack deploys.
    const runtimeEnv = await checkDeployedRuntimeEnv({ provider, projectId, region });
    if (!runtimeEnv.ok) {
      cancel(runtimeEnv.error);
      process.exit(1);
    }
  }
  const choice = await chooseImageDigests({
    recorded: recordedImageDigests(meta),
    deployed,
    readLive: () => readDeployedImageDigests({ provider, projectId, region }),
    resolveLatest: resolveImageDigests,
  });
  if (!choice.ok) {
    cancel(choice.error);
    process.exit(1);
  }
  const imageDigests = choice.digests;
  if (choice.source !== "latest") {
    const admin = dim(`${imageDigests.admin.slice(0, 19)}...`);
    // A record on an install that has not been provisioned yet comes from
    // `--version` or an earlier run that stopped (#1558).
    log.info(
      deployed
        ? `Keeping the release this install runs (admin ${admin}). Change versions with ${bold("upgrade")}.`
        : `Installing the release recorded for this install${meta.releaseVersion ? ` (v${meta.releaseVersion})` : ""} (admin ${admin}).`,
    );
  }

  // === 9.5. Drain the legacy `caelo_admin` SQL user before pulumi-up ===
  // The 3a81c37 rename (caelo_admin → admin_role) leaves the old role
  // in pg_roles owning N objects (sequences/grants survive ALTER TABLE
  // OWNER). Pulumi's User-resource delete fails with "role cannot be
  // dropped because some objects depend on it" (Postgres 400). REASSIGN
  // OWNED + DROP OWNED clears the dependencies first; the DO block
  // is a no-op when caelo_admin already doesn't exist (fresh installs +
  // post-cleanup re-runs both pass through cleanly).
  await stepDrainLegacyCaeloAdminUser(projectId, region);

  // === 9.8. The remote-MCP identity the stack declares (#1082) ===
  // The stack owns the identity env vars (stack-contract.ts
  // RemoteMcpIdentity) and declares them from config the CLI resolves from
  // the live services, so this `up` keeps what they carry. A fresh install
  // has no services yet: the identity is resolved after the first `up` and
  // applied by a second one below.
  let identityBefore = deployed
    ? await stepResolveRemoteMcpIdentity(projectId, region, provider, domain, "before")
    : null;

  // === 10. Pulumi up via Automation SDK ===
  // Pre-built signed images live at the Caelo-team public AR repo
  // (caelo-website/caelo-cms-images by default). Cloud Run reads them
  // directly with no operator-side IAM binding — anonymous public pull.
  phase("Provisioning the infrastructure (pulumi up, 8-15 min)");
  const upOpts: Omit<PulumiUpOpts, "deployGateways"> = {
    projectId,
    domain,
    // #650 — the wizard recorded it (or the install predates the setting).
    stagingDomain: installStagingHost({ domain, stagingDomain: meta.stagingDomain }),
    ownerEmail,
    region,
    impersonateServiceAccount: opts.impersonateServiceAccount,
    backend,
    cloudSqlTier: costInputs.cloudSqlTier,
    cloudSqlHa: costInputs.cloudSqlHa,
    adminMinInstances: costInputs.adminMinInstances,
    adminMemory: costInputs.adminMemory,
    gatewayMinInstances: costInputs.gatewayMinInstances,
    wafAdaptiveProtection: costInputs.wafAdaptiveProtection,
    // Same list the operator-access sync job keeps (installIapAllowlist).
    iapAllowlist: installIapAllowlist(ownerEmail),
    imageDigests,
    // v0.3.1 — route pulumi up at the right stack folder + use the
    // matching config namespace.
    provider,
    nonInteractive: opts.nonInteractive,
  };
  // An install whose gateway has never started (a fresh one, or one whose
  // first run failed right here) is migrated between an `up` without the
  // gateway and one with it: the gateway refuses to boot until the
  // migrations isolated its database login (gateway-bootstrap.ts).
  const gatewayStart = await stepReadGatewayStart(projectId, region, provider);
  const { databasePrepared } = await deployOntoMigratedDatabase(gatewayStart, {
    up: async (deployGateways) => {
      if (!deployGateways) {
        log.info(
          "First pass without the public gateway: it can only start once the database migrations have run.",
        );
      }
      await stepPulumiUp(installId, {
        ...upOpts,
        deployGateways,
        remoteMcpIdentity: identityBefore?.identity ?? null,
      });
      // Recorded after every pass: a run stopped between them keeps this
      // release on the next run, which then finds no gateway to read it from.
      recordImageDigests(installId, imageDigests);
    },
    prepareDatabase: async () => {
      await stepPublicRoleIsolation(projectId);
      phase("Applying database migrations");
      await stepMigrations(projectId, region);
      // gcp-firebase: the admin and the MCP-Auth-Proxy exist now, so the
      // gateway's `up` declares their identity instead of a third `up`. On
      // gcp the identity lookup needs the gateway service itself; the read
      // after that `up` (10.05) covers it.
      if (provider === "gcp-firebase") {
        identityBefore =
          (await stepResolveRemoteMcpIdentity(projectId, region, provider, domain, "before")) ??
          identityBefore;
      }
      phase("Provisioning the public gateway (pulumi up)");
    },
  });

  // === 10.05. The identity once the services exist (#1082) ===
  // Read again after every `up`: on a fresh install (or one whose identity
  // could not be read before) this is the first time it can be, and an `up`
  // that replaced a service changed it. A second `up` then applies it
  // through the stack — never through gcloud, which the next `up` would
  // undo.
  const identity = await stepResolveRemoteMcpIdentity(projectId, region, provider, domain, "after");
  if (identity && !sameRemoteMcpIdentity(identity.identity, identityBefore?.identity ?? null)) {
    log.info(
      "Applying the remote-MCP URLs and IAP audience through the stack (second pulumi up)...",
    );
    await stepPulumiUp(installId, {
      ...upOpts,
      deployGateways: true,
      remoteMcpIdentity: identity.identity,
    });
  }

  // === 10.1. Remove the default network's pre-populated firewall rules ===
  // GCP creates them when Compute Engine is enabled (step 5). Run after
  // Pulumi rather than right after enabling the API: the default network
  // can appear asynchronously, and by now it has. Idempotent, every pass.
  await stepRemoveDefaultFirewallRules(projectId);

  // === 10. Wait for managed cert to flip from PROVISIONING → ACTIVE ===
  // Pulumi reports the cert "created" the moment GCP queues it; the
  // actual issuance + DNS validation takes 5-30 min depending on
  // load + DNS propagation. The bootstrap URL is meaningless until
  // ACTIVE — without this step the wizard would tell the operator
  // "you're done" while HTTPS still ERR_CONNECTION_CLOSEDs.
  //
  // v0.3.14 — gcp-firebase has no LB and no managed cert; Firebase
  // Hosting's HostingCustomDomain resource handles TLS issuance
  // internally (status surfaces via dnsRecordsRequired output).
  // Skip the cert wait on that provider.
  //
  // The DNS records come first: the certificate only validates once the
  // admin host resolves to the load balancer. Only the "set now" records
  // are applied here — the main domain moves at go-live (dns/groups.ts).
  if (provider === "gcp") {
    await stepGcpDnsRecords(installId, { nonInteractive: opts.nonInteractive, onPhase: phase });
    phase(`Waiting for the TLS certificate of admin.${domain} (15-60 min)`);
    await stepWaitForCertActive(projectId, `admin.${domain}`);
  }

  // === 11. Apply DB migrations against Cloud SQL via a one-shot Job ===
  // Cloud SQL lives on a private VPC IP that's only reachable from
  // inside the VPC. Spawn a Cloud Run Job using the same admin image
  // (which carries packages/migrations) to apply admin + public schema.
  // Idempotent — drizzle's __drizzle_migrations table tracks applied
  // versions, so re-runs only apply NEW migrations on subsequent ups.
  // P21 ship 3 — shared with `cms-provision upgrade`. Aborts the
  // wizard with a clear error if migrations fail (vs. silently
  // continuing with a half-migrated DB).
  // === 10.9. public_role out of cloudsqlsuperuser (#633) ===
  // The stack creates public_role through the Cloud SQL Admin API, which
  // makes it a member of cloudsqlsuperuser. Revoked before migrations: the
  // migration job's role audit verifies it and fails the install otherwise.
  // Already done before the gateway's `up` when it had never started.
  if (!databasePrepared) await stepPublicRoleIsolation(projectId);

  // === 10.95. The admin may write redirects into the URL map (#587) ===
  // Confirm-publish writes the redirects table into the load balancer's URL
  // map; the custom role is the CLI's, not the stack's (url-map-redirects-access.ts).
  if (provider === "gcp") await stepUrlMapRedirectsAccess(projectId);

  // A gateway that had never started got the migrations before its `up`,
  // with the admin image this run deploys; the `up` since rolled nothing.
  if (!databasePrepared) {
    phase("Applying database migrations");
    await stepMigrations(projectId, region);
  }

  phase("Finishing: operator access, welcome page");

  // === 11.2. The staging gateway and its edge (#1330) ===
  // Before the audit job, which reads the staging bucket this step creates
  // on gcp-firebase.
  const stagingReady = await stepStagingGateway(
    projectId,
    region,
    provider,
    domain,
    installStagingHost(meta),
    imageDigests,
    opts.onDnsRecords ?? (() => {}),
  );

  // === 11.3. The quality-audit job: parallel Lighthouse runs (#875) ===
  // Before the upgrader, which gets actAs on the job's service account.
  await stepAuditJob(projectId, region, provider);

  // === 11.32. The collection stores + the search-query log exclusion (epic #1644) ===
  // After the staging gateway (its account reads the staging store), before
  // the collection index job (it writes there).
  await stepCollectionStores(projectId, region, provider);

  // === 11.33. Every reporting job of the catalog (#1359, #1360, #1574, epic #1644) ===
  // In catalog order, each after what it needs: the quality-audit runner
  // after the audit job (it starts its Lighthouse tasks), the collection
  // index job after the stores. All before the upgrader (actAs on their
  // accounts) and operator access (keeps them on IAP).
  for (const entry of REPORTING_JOB_CATALOG) {
    await stepReportingJob(projectId, region, provider, ownerEmail, entry);
  }

  // === 11.35. The capture job: server-side screenshots outside the admin (#1217) ===
  // Before the upgrader as well, which gets actAs on its service account.
  await stepCaptureJob(projectId, region, provider);

  // === 11.4. The upgrader job: Settings → Updates → Install update (#696) ===
  // Before operator access, which keeps the upgrader's caelo-mcp grant.
  const releaseVersion = await releaseVersionForDigest(gcloud, "admin", imageDigests.admin);
  const upgraderReady = await stepUpgraderJob(projectId, region, releaseVersion);
  const keepSigner = upgraderReady || (await upgraderExists(projectId));
  // === 11.45. The converge job: releases that change the cloud setup (#819) ===
  const convergeReady = await stepConvergeJob(projectId, region, releaseVersion);

  // === 11.47. The scheduler tick: periodic work + plugin workers (#1140) ===
  // Before operator access, which keeps the scheduler's account on IAP.
  const schedulerReady = await stepSchedulerTick(
    projectId,
    region,
    provider,
    ownerEmail,
    identity?.identity.adminUrl ?? null,
    meta.schedulerIntervalMinutes,
  );
  const keepScheduler = schedulerReady || (await schedulerExists(projectId));

  // === 11.5. Operator access: IAP follows the Caelo user list ===
  await stepOperatorAccessSync(
    projectId,
    region,
    provider,
    ownerEmail,
    keepSigner ? [`serviceAccount:${upgraderServiceAccountEmail(projectId, GCP_STACK_ENV)}`] : [],
    [
      ...(keepScheduler ? [schedulerServiceAccountEmail(projectId, GCP_STACK_ENV)] : []),
      // Every reporting job: set up above (a failure stops the wizard there).
      ...reportingJobServiceAccounts(projectId, GCP_STACK_ENV),
    ],
  );

  // === 11.6. Remote MCP (#806): LB rules (gcp) + a check of the identity env ===
  // The env itself came with `pulumi up` (step 10.05, #1082).
  const remoteMcpReady = await stepRemoteMcp(
    projectId,
    region,
    provider,
    domain,
    identity,
    imageDigests,
  );

  // A fresh install ran every converge step above, so it is at this CLI's
  // infrastructure contract — recorded only when the upgrader and the
  // converge job are in place (the steps contract bumps 2 and 9 added) and
  // remote MCP's steps (#806, bump 10), the scheduler tick (#1140, bump 18)
  // and the staging gateway (#1330, bump 20) succeeded. With the release version, the admin can install the next
  // update itself.
  if (upgraderReady && convergeReady && remoteMcpReady && schedulerReady && stagingReady) {
    const version = releaseVersion;
    // #1025 — the linux/amd64 forms Cloud Run reports, next to the indexes,
    // so the upgrader recognises what serves without a registry lookup.
    const platform = await platformDigestsOf(imageDigests, createReleaseImageForms());
    if (!platform.ok) {
      log.warn(
        yellow(
          `install.json records the release by its image indexes only; their linux/amd64 forms could not be read (${platform.message}). The first in-product update reads them from the release registry.`,
        ),
      );
    }
    recordImageDigests(
      installId,
      imageDigests,
      version,
      platform.ok ? platform.platformDigests : null,
    );
    recordInfraContractVersion(installId, INFRA_CONTRACT_VERSION);
    if (!version) {
      log.warn(
        yellow(
          "Could not tell which Caelo release the admin runs, so in-product updates stay off until the first `upgrade`.",
        ),
      );
    }
  }

  // === 12. Upload the fresh-install placeholder to the static bucket ===
  // Without this, https://<domain>/ returns the raw GCS NoSuchKey XML
  // until the operator publishes their first deploy. Idempotent: skips
  // if any object already exists at the bucket root (i.e. the static
  // generator has already published).
  //
  // v0.3.14 — gcp-firebase serves the static site from Firebase
  // Hosting, not a GCS bucket; the static-publisher's first deploy
  // creates the initial Firebase Hosting version. Skip the GCS
  // placeholder upload on that provider.
  if (provider === "gcp") {
    await stepUploadStaticPlaceholder(installId, projectId, domain);
  }

  // === 12. DNS records + bootstrap URL ===
  // IAP is enabled directly on the LB BackendService (Pulumi-managed);
  // no post-up gcloud step needed.
  await stepFinalize(installId, opts.setupLink, !opts.nonInteractive && onTerminal());
}

/**
 * Resolve the floating `:latest` tag on each service's public AR image
 * to its current sha256 digest, so the Pulumi stack can pin Cloud Run
 * to the exact image rather than the mutable tag. Without this, a
 * fresh release doesn't trigger a new Cloud Run revision because the
 * image reference in the stack (":latest") is unchanged.
 *
 * `latest` = newest stable release — the same channel `cms-provision
 * upgrade` defaults to. The mirror holds releases and release candidates
 * only (#1558; docs/maintainer-public-registry-setup.md, "Retention"), and
 * `latest` never names a release candidate. `--version` installs a named
 * release instead (install-version.ts).
 */
async function resolveImageDigests(): Promise<ImageDigests> {
  // The Caelo public image registry — not the install region.
  const project = "caelo-website";
  const registryRegion = "europe-west1";
  const repo = "caelo-cms-images";
  const out: Record<"admin" | "gateway" | "mcp-auth-proxy", string> = {
    admin: "",
    gateway: "",
    "mcp-auth-proxy": "",
  };
  for (const service of ["admin", "gateway", "mcp-auth-proxy"] as const) {
    const s = spinner();
    s.start(`Resolving ${service}:latest → digest...`);
    // gcloud's --filter='tag=latest' is in a transitional state (warns +
    // matches nothing) and 'tag:latest' substring-matching is unreliable.
    // List all tags and grep for the exact-match row in JS.
    const r = await gcloud([
      "artifacts",
      "docker",
      "tags",
      "list",
      `${registryRegion}-docker.pkg.dev/${project}/${repo}/${service}`,
      "--format=value(tag,version)",
    ]);
    if (!r.ok) {
      s.stop(red(`Could not list ${service} tags: ${r.stderr.trim() || "(no output)"}`));
      cancel("Aborted.");
      process.exit(1);
    }
    const exact = r.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .find(([tag]) => tag === "latest");
    const digest = exact?.[1] ?? "";
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
      s.stop(red(`No usable 'latest' release image for ${service} (got: ${digest || "no tag"})`));
      cancel(
        "Aborted — the public mirror has no released image. Releases live at https://github.com/caelo-cms/caelo-cms/releases.",
      );
      process.exit(1);
    }
    s.stop(green(`${service}: ${dim(`${digest.slice(0, 19)}...`)}`));
    out[service] = digest;
  }
  return out;
}

// =========================================================================
// Per-step helpers
// =========================================================================

/**
 * An active gcloud account that can mint a token now. `activeAccount` alone
 * passes with an expired login (`auth list` reads local config), and the
 * first real gcloud call of the run then failed with a reauth error deep in
 * a later step (#630, #1078).
 */
async function stepActiveGcloud(): Promise<void> {
  const auth = await checkGcloudAuth();
  if (!auth.ok) {
    log.error(red(auth.error));
    cancel("Aborted — nothing was changed.");
    process.exit(2);
  }
  log.success(`gcloud auth: ${bold(auth.account)}`);
}

async function stepProjectId(opts: GcpWizardOpts): Promise<string> {
  if (opts.projectId) {
    log.info(`Project id: ${bold(opts.projectId)} ${dim("(supplied via --project-id)")}`);
    return opts.projectId;
  }
  const guess = opts.domain.split(".")[0]?.replace(/[^a-z0-9-]/g, "-") ?? "caelo";
  return promptProjectId(guess);
}

/**
 * Settle the install region (#607). A recorded region — or, for an install
 * deployed before install.json recorded one, the region its services run
 * in — is kept and a different `--region` is refused. A new install takes
 * a validated `--region`, or asks: the picker lists only regions with every
 * service the stack needs and preselects the gcloud default region (else
 * the EU default). Non-interactive without `--region` aborts with the list.
 */
async function stepRegion(
  opts: GcpWizardOpts,
  projectId: string,
  meta: InstallMetadata | null,
): Promise<string> {
  const provider = opts.provider ?? "gcp";
  const abort = (error: string): never => {
    log.error(red(error));
    cancel("Aborted.");
    process.exit(1);
  };
  // A region becomes fixed with the first `pulumi up`. One recorded by an
  // earlier run that stopped before it (cancelled at the cost table, a
  // failed setup step) is only preselected and may still change.
  const installed = isStepDone(opts.installId, `pulumi-up-${projectId}`);
  let deployed: string | null = null;
  if (!meta?.region && installed) {
    const live = await readDeployedRegion({ projectId });
    if (!live.ok) abort(live.error);
    else deployed = live.region;
  }
  const available = await installableRegions(provider);
  if (!available.ok) return abort(available.error);
  const regions = available.regions;
  const decision = decideRegion({
    provider,
    installId: opts.installId,
    recorded: installed ? (meta?.region ?? null) : null,
    deployed,
    preselected: installed ? null : (meta?.region ?? null),
    requested: opts.region,
    nonInteractive: opts.nonInteractive,
    regions,
  });
  switch (decision.kind) {
    case "refuse":
      return abort(decision.error);
    case "keep":
      log.info(
        `Region: ${bold(decision.region)} ${dim(`(${decision.from === "install.json" ? "recorded at install" : "where the install runs"} — fixed)`)}`,
      );
      return decision.region;
    case "use":
      log.info(`Region: ${bold(decision.region)} ${dim("(fixed once installed)")}`);
      return decision.region;
    case "prompt":
      break;
  }
  const suggestion: {
    region: string;
    source: "earlier-run" | "cli" | "eu-default";
    note?: string;
  } = decision.preselected
    ? { region: decision.preselected, source: "earlier-run" }
    : suggestRegion(provider, await detectCliRegion(provider), regions);
  if (suggestion.note) log.warn(suggestion.note);
  const sourceHint = {
    "earlier-run": "picked in your earlier run",
    cli: "your gcloud default",
    "eu-default": "EU default",
  }[suggestion.source];
  const choice = await select<string>({
    message: `Region for Cloud SQL, storage and the services ${dim("(fixed after install)")}`,
    initialValue: suggestion.region,
    maxItems: 12,
    options: regions.map((r) => ({
      value: r.id,
      label: r.id,
      hint: r.id === suggestion.region ? `${r.name} — ${sourceHint}` : r.name,
    })),
  });
  if (isCancel(choice)) {
    cancel("Cancelled.");
    process.exit(0);
  }
  return choice as string;
}

/**
 * `--version` (#1558): settle the release a new install runs, before
 * anything is created. Returns the version for the job-mode launcher, or
 * null without `--version`. A release candidate needs the operator's
 * confirmation (release-candidate.ts), named or not: in job mode the
 * launcher installs the CLI's own release, a candidate's installer that
 * candidate. In local mode the named release's images are resolved and
 * cosign-verified here and recorded in install.json, where the release
 * choice of runGcpConverge picks them up.
 */
async function stepRequestedRelease(
  installId: string,
  projectId: string,
  provider: "gcp" | "gcp-firebase",
  runMode: RunMode,
  opts: GcpWizardOpts,
): Promise<string | null> {
  const meta = readMetadata(installId);
  const deployed = isStepDone(installId, `pulumi-up-${projectId}`);
  const decision = decideInstallVersion({
    requested: opts.version,
    deployed,
    recordedVersion: meta?.releaseVersion,
  });
  if (decision.kind === "refuse") {
    log.error(red(decision.error));
    cancel("Aborted — nothing was changed.");
    process.exit(1);
  }
  if (decision.kind === "keep") {
    log.info(`Release: ${bold(`v${decision.version}`)} ${dim("(this install runs it already)")}`);
    return decision.version;
  }
  const installs = releaseToConfirm({
    decision,
    runMode,
    cliVersion: CAELO_VERSION,
    deployed,
    recorded: meta ? recordedImageDigests(meta) : null,
  });
  if (installs !== null) {
    const confirmed = await confirmReleaseCandidate(
      {
        version: installs,
        action: "install",
        // A pipe or CI run without --non-interactive cannot answer either.
        interactive: !opts.nonInteractive && process.stdin.isTTY === true,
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
    if (!confirmed.ok) {
      cancel(confirmed.message);
      process.exit(confirmed.reason === "declined" ? 0 : 1);
    }
  }
  if (decision.kind === "none") return null;
  const { version } = decision;
  if (version !== CAELO_VERSION) {
    log.warn(
      yellow(
        `This installer is v${CAELO_VERSION}, not v${version}. To install v${version} exactly as released, run its own installer: ${provisioningCommand(version, ["--provider", provider, "--version", version])}`,
      ),
    );
  }
  if (runMode === "job") {
    log.info(
      `Release: ${bold(`v${version}`)} — the install job checks its signed release manifest before it starts.`,
    );
    return version;
  }
  await stepResolveRelease(installId, version);
  return version;
}

/**
 * Resolve `version`'s images in the public mirror (the upgrade path's
 * resolver), verify their signatures and record them with the version, so
 * the converge deploys exactly that release (#1558).
 */
async function stepResolveRelease(installId: string, version: string): Promise<void> {
  const s = spinner();
  s.start(`Resolving the v${version} release images...`);
  const resolved = await resolveReleaseImages(version);
  if (!resolved.ok) {
    s.stop(red(`Could not resolve the v${version} release images`));
    log.error(
      isPrereleaseVersion(version)
        ? `${resolved.error}\nA release candidate's images are deleted from the registry ${RELEASE_CANDIDATE_RETENTION_DAYS} days after it was published.`
        : resolved.error,
    );
    cancel("Aborted — nothing was changed.");
    process.exit(1);
  }
  const { admin, gateway } = resolved.images;
  const proxy = resolved.images["mcp-auth-proxy"];
  s.stop(green(`v${version}: admin ${dim(`${admin.digest.slice(0, 19)}...`)}`));
  const verified = await verifyCosignAll([
    { slug: "admin", digest: admin.digest },
    { slug: "gateway", digest: gateway.digest },
    { slug: "mcp-auth-proxy", digest: proxy.digest },
  ]);
  if (!verified) {
    cancel(`Aborted — the v${version} images' signatures did not verify; nothing was changed.`);
    process.exit(1);
  }
  recordImageDigests(
    installId,
    { admin: admin.digest, gateway: gateway.digest, "mcp-auth-proxy": proxy.digest },
    version,
  );
}

async function stepProjectCreate(
  installId: string,
  projectId: string,
  domain: string,
): Promise<void> {
  const stepName = `project-create-${projectId}`;
  if (isStepDone(installId, stepName)) {
    log.success(`Project ${bold(projectId)} ${dim("(already created)")}`);
    return;
  }
  if (await projectExists(projectId)) {
    log.success(`Project ${bold(projectId)} ${dim("(exists)")}`);
    markStepDone(installId, stepName, { existed: true });
    return;
  }
  const s = spinner();
  s.start(`Creating GCP project ${projectId}...`);
  const r = await createProject(projectId, projectDisplayName(domain));
  if (!r.ok) {
    s.stop(red(`Failed: ${r.stderr.trim()}`));
    log.error(
      `gcloud projects create failed. Check that the id ${bold(projectId)} is globally unique + that you have project-create rights on the org.`,
    );
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`Project ${bold(projectId)} created`));
  markStepDone(installId, stepName, { created: true });
}

/** The checkpoint of the billing link; its payload records the linked account. */
function billingStepName(projectId: string): string {
  return `billing-link-${projectId}`;
}

/**
 * Settle the billing account before the project is created (#1580), so a
 * wrong `--billing-account` stops the run with nothing changed.
 *
 * @returns the account to link, or null when the link is already done
 */
async function stepBillingChoice(
  installId: string,
  projectId: string,
  opts: { readonly billingAccountId?: string; readonly nonInteractive: boolean },
): Promise<BillingAccount | null> {
  const stepName = billingStepName(projectId);
  if (isStepDone(installId, stepName)) {
    const problem = await requestedBillingProblem(projectId, opts.billingAccountId);
    if (problem) {
      log.error(red(problem));
      cancel("Aborted.");
      process.exit(1);
    }
    return null;
  }
  const listed = await listBillingAccounts();
  if (!listed.ok) {
    log.error(red(listed.error));
    log.warn(`Check the gcloud sign-in (gcloud auth list), then re-run ${bold(selfCommand())}.`);
    cancel("Aborted.");
    process.exit(1);
  }
  const choice = chooseBillingAccount({
    accounts: listed.accounts,
    requested: opts.billingAccountId,
    nonInteractive: opts.nonInteractive,
  });
  if (choice.kind === "refuse") {
    log.error(red(choice.message));
    cancel("Aborted.");
    process.exit(1);
  }
  if (choice.kind === "use") {
    log.info(
      `Billing account: ${bold(choice.account.displayName)} ${dim(`(${choice.account.id})`)}`,
    );
    return choice.account;
  }
  const picked = await select<string>({
    message: "Pick a billing account",
    options: choice.open.map((a) => ({
      value: a.id,
      label: a.displayName,
      hint: a.id,
    })),
  });
  if (isCancel(picked)) {
    cancel("Cancelled.");
    process.exit(0);
  }
  const found = choice.open.find((a) => a.id === picked);
  if (!found) {
    cancel("Picked account not found in list — internal error.");
    process.exit(1);
  }
  return found;
}

/**
 * Link the project to the account {@link stepBillingChoice} settled; null
 * means the checkpoint records the link already.
 */
async function stepBillingLink(
  installId: string,
  projectId: string,
  chosen: BillingAccount | null,
): Promise<void> {
  const stepName = billingStepName(projectId);
  if (chosen === null) {
    log.success(`Billing already linked ${dim("(checkpoint)")}`);
    return;
  }
  const s = spinner();
  s.start(`Linking billing ${chosen.id}...`);
  const r = await linkBilling(projectId, chosen.id);
  if (!r.ok) {
    s.stop(red(`Failed: ${r.stderr.trim()}`));
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green("Billing linked"));
  markStepDone(installId, stepName, { billingAccountId: chosen.id });
}

async function stepEnableApis(
  installId: string,
  projectId: string,
  provider: "gcp" | "gcp-firebase" = "gcp",
): Promise<void> {
  // v0.3.1 — gcp-firebase needs the Firebase Management + Firebase
  // Hosting APIs on top of the gcp baseline. Re-key the step name
  // so installs that initially ran with `gcp` and then re-ran with
  // `gcp-firebase` (re-key clears the checkpoint) re-enable the
  // additional APIs. The base APIs are idempotent → re-enabling
  // is a no-op.
  const stepName = `enable-apis-${provider}-${projectId}`;
  const apiCount =
    provider === "gcp-firebase" ? REQUIRED_API_LIST.length + 2 : REQUIRED_API_LIST.length;
  if (isStepDone(installId, stepName)) {
    log.success(`APIs enabled ${dim(`(${apiCount} services, checkpointed)`)}`);
    return;
  }
  const s = spinner();
  s.start(`Enabling ${apiCount} GCP APIs (15-30s)...`);
  const r = await enableApis(projectId, provider);
  if (!r.ok) {
    s.stop(red(`Failed: ${r.stderr.trim()}`));
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`${apiCount} APIs enabled`));
  markStepDone(installId, stepName, { count: apiCount });
}

async function stepServiceAccount(
  installId: string,
  projectId: string,
  saEmail: string,
): Promise<void> {
  const stepName = `service-account-${PROVISIONER_ACCOUNT_ID}`;
  if (isStepDone(installId, stepName)) {
    log.success(`Provisioner SA ${dim("(already created)")}`);
    return;
  }
  if (await serviceAccountExists(projectId, saEmail)) {
    log.success(`Provisioner SA ${bold(saEmail)} ${dim("(exists)")}`);
    markStepDone(installId, stepName, { existed: true, saEmail });
    return;
  }
  const s = spinner();
  s.start(`Creating provisioner service account...`);
  const r = await createServiceAccount(projectId, PROVISIONER_ACCOUNT_ID, "Caelo provisioner");
  if (!r.ok) {
    s.stop(red(`Failed: ${r.stderr.trim()}`));
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`Provisioner SA ${bold(saEmail)} created`));
  markStepDone(installId, stepName, { created: true, saEmail });
}

async function stepGrantRoles(
  installId: string,
  projectId: string,
  saEmail: string,
  runMode: RunMode,
): Promise<void> {
  await stepGrantBaseRoles(installId, projectId, saEmail);
  if (runMode === "job") await stepGrantInstallJobRoles(installId, projectId, saEmail);
}

/**
 * #696 — the roles the provisioner needs when it runs the install job
 * itself (install-job.ts INSTALL_JOB_ROLES). Only for installs that use it.
 */
async function stepGrantInstallJobRoles(
  installId: string,
  projectId: string,
  saEmail: string,
): Promise<void> {
  const stepName = `grant-install-job-roles-${projectId}`;
  if (isStepDone(installId, stepName)) {
    log.success(`Install-job roles granted ${dim("(checkpointed)")}`);
    return;
  }
  const s = spinner();
  s.start(
    `Granting the provisioner ${INSTALL_JOB_ROLES.length} more roles to run the install job...`,
  );
  const { granted, failed } = await grantProvisionerRoles(projectId, saEmail, {
    roles: INSTALL_JOB_ROLES,
  });
  if (failed.length > 0) {
    s.stop(red(`Failed: ${failed.map((f) => `${f.role}: ${f.error}`).join("; ")}`));
    cancel("Aborted — re-run the installer (idempotent).");
    process.exit(1);
  }
  s.stop(green(`${granted} install-job roles granted`));
  markStepDone(installId, stepName, { granted });
}

async function stepGrantBaseRoles(
  installId: string,
  projectId: string,
  saEmail: string,
): Promise<void> {
  const stepName = `grant-roles-${projectId}`;
  if (isStepDone(installId, stepName)) {
    log.success(
      `IAM roles granted ${dim(`(${PROVISIONER_ROLE_LIST.length} roles, checkpointed)`)}`,
    );
    return;
  }
  const s = spinner();
  s.start(`Granting ${PROVISIONER_ROLE_LIST.length} IAM roles to the provisioner SA...`);
  const { granted, failed } = await grantProvisionerRoles(projectId, saEmail);
  if (failed.length > 0) {
    s.stop(
      red(`Granted ${granted}; failed ${failed.length}: ${failed.map((f) => f.role).join(", ")}`),
    );
    for (const f of failed) log.error(`${f.role}: ${f.error}`);
    log.error(
      `Some role bindings failed. You can re-run safely (idempotent), or grant the failed roles manually via gcloud.`,
    );
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`${granted} IAM roles granted`));
  markStepDone(installId, stepName, { granted });
}

/**
 * Revoke the database roles the Cloud SQL Admin API gave `public_role`
 * (cloudsqlsuperuser, #633). Idempotent, so it runs on every wizard pass;
 * the migration job's role audit verifies the result.
 */
/**
 * Both migration targets through the one-shot Cloud Run job, with the admin
 * service's image (migration-runner.ts). Idempotent; aborts the run on a
 * failure rather than continuing on a half-migrated database.
 */
async function stepMigrations(projectId: string, region: string): Promise<void> {
  const { runMigrationsViaCloudRunJob } = await import("../migration-runner.js");
  const r = await runMigrationsViaCloudRunJob({ projectId, region });
  if (!r.ok) {
    cancel(`Migrations failed: ${r.error}. Inspect the Cloud Run Job logs and re-run.`);
    process.exit(1);
  }
}

/**
 * Whether the install's data gateway has ever started (gateway-bootstrap.ts),
 * which decides whether the migrations run before its `pulumi up`. Aborts on
 * a failed read: guessing "started" would repeat the failed deploy, guessing
 * "never started" would withhold a gateway that serves visitors.
 */
async function stepReadGatewayStart(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
): Promise<GatewayStart> {
  const r = await readGatewayStart({ provider, projectId, region }, gcloud);
  if (!r.ok) {
    cancel(
      `Could not tell whether the public gateway is deployed: ${r.error}. Re-run the installer.`,
    );
    process.exit(1);
  }
  return r.start;
}

/**
 * Under the install's state lock, before an `up` that withholds the
 * gateway: read its state again — another run may have deployed it since
 * this run decided, and withholding it now would delete a serving gateway —
 * and delete the services a failed first run left, which never started
 * (deleteNeverStartedGateways: Pulumi cannot when `deletionProtection` is
 * on).
 *
 * @returns whether this `up` declares the gateway after all
 */
async function withholdGatewayUnderLock(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
): Promise<{ ok: true; deployGateways: boolean } | { ok: false; error: string }> {
  const target = { provider, projectId, region };
  const now = await readGatewayStart(target, gcloud);
  if (!now.ok) {
    return {
      ok: false,
      error: `Could not tell whether the public gateway is deployed: ${now.error}. Re-run the installer.`,
    };
  }
  if (now.start === "started") {
    log.info("Another run has deployed the public gateway meanwhile; this pass keeps it.");
    return { ok: true, deployGateways: true };
  }
  if (now.neverStarted.length === 0) return { ok: true, deployGateways: false };
  const removed = await deleteNeverStartedGateways(target, now.neverStarted, gcloud);
  if (!removed.ok) return { ok: false, error: `${removed.error}.` };
  log.info(
    `Removed the gateway service a failed run left behind, which never started: ${removed.deleted.join(", ")}.`,
  );
  return { ok: true, deployGateways: false };
}

async function stepPublicRoleIsolation(projectId: string): Promise<void> {
  const s = spinner();
  s.start("Removing the gateway logins from the Cloud SQL superuser group...");
  const r = await revokePublicRoleMemberships({
    projectId,
    env: GCP_STACK_ENV,
    credentials: "operator",
  });
  if (r.status === "failed") {
    s.stop(red(`Failed: ${r.error ?? ""}`));
    log.error("Re-run the wizard once the cause is fixed (this step is idempotent).");
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green("The gateway logins (public_role, public_staging_role) hold no database roles"));
}

/**
 * The admin's custom role for writing the redirects table into the URL map
 * (#587). Idempotent, so it runs on every wizard pass.
 */
async function stepUrlMapRedirectsAccess(projectId: string): Promise<void> {
  const s = spinner();
  s.start("Letting the admin serve redirects from the load balancer...");
  const r = await ensureUrlMapRedirectsAccess({ projectId, env: GCP_STACK_ENV });
  if (!r.ok) {
    s.stop(red(`Failed: ${r.error}`));
    log.error("Re-run the wizard once the cause is fixed (this step is idempotent).");
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`Redirects role ready (${r.role})`));
}

/**
 * Set up the upgrader job (upgrader-setup.ts, #696): what the admin's
 * "Install update" starts. After migrations, because the job's database
 * user gets the role migration 0267 creates. A failure does not stop the
 * install — the site works; updates then go through the CLI until a later
 * `upgrade` sets the job up — so it only warns. Idempotent.
 *
 * @returns whether the job is ready
 */
async function stepUpgraderJob(
  projectId: string,
  region: string,
  releaseVersion: string | null,
): Promise<boolean> {
  // The upgrader of the release the install runs (a re-run keeps an older
  // release — a newer upgrader would meet a schema it does not know yet).
  const opsImageRef = releaseVersion ? await resolveOpsImageRef(releaseVersion) : null;
  const digest = opsImageRef ? /@(sha256:[0-9a-f]{64})$/.exec(opsImageRef)?.[1] : undefined;
  // The job runs with rights over the whole app: only a verified image.
  if (digest && !(await verifyCosignAll([{ slug: "ops", digest }]))) {
    log.warn(
      `The upgrader is not set up: its image's signature did not verify. The install works; ${bold(selfCommand("upgrade"))} sets it up later.`,
    );
    return false;
  }
  const s = spinner();
  s.start("Setting up the upgrader job (install updates from the admin)...");
  const resolved = opsImageRef
    ? await resolveUpgraderTarget({ projectId, region, env: GCP_STACK_ENV, opsImageRef })
    : {
        ok: false as const,
        error: releaseVersion
          ? `release ${releaseVersion} has no caelo-ops image in the registry`
          : "the release this install runs could not be told from its images",
      };
  const r = resolved.ok
    ? await ensureUpgraderJob(resolved.target)
    : { ok: false as const, done: [], error: resolved.error };
  if (!r.ok) {
    s.stop(yellow(`Upgrader job not set up: ${r.error}`));
    log.warn(
      `The install works; Settings → Updates shows the upgrade command instead of an Install button until ${bold(selfCommand("upgrade"))} sets the job up.`,
    );
    return false;
  }
  s.stop(green(`Upgrader job ready (${r.done.length} steps)`));
  return true;
}

/**
 * Set up the converge job (converge-job-setup.ts, #819): what the admin's
 * "Install update" starts for a release that changes the cloud setup. Same
 * shape as {@link stepUpgraderJob}: after migrations (its database login
 * gets migration 0267's role), only a verified ops image, and a failure
 * only warns — such releases then install from a terminal until a later
 * `upgrade` sets the job up. Idempotent.
 *
 * @returns whether the job is ready
 */
async function stepConvergeJob(
  projectId: string,
  region: string,
  releaseVersion: string | null,
): Promise<boolean> {
  const opsImageRef = releaseVersion ? await resolveOpsImageRef(releaseVersion) : null;
  const digest = opsImageRef ? /@(sha256:[0-9a-f]{64})$/.exec(opsImageRef)?.[1] : undefined;
  // The job runs as the provisioner: only a verified image, ever.
  if (digest && !(await verifyCosignAll([{ slug: "ops", digest }]))) {
    log.warn(
      `The converge job is not set up: its image's signature did not verify. The install works; ${bold(selfCommand("upgrade"))} sets it up later.`,
    );
    return false;
  }
  const s = spinner();
  s.start("Setting up the converge job (cloud-setup updates from the admin)...");
  const resolved = opsImageRef
    ? await resolveUpgraderTarget({ projectId, region, env: GCP_STACK_ENV, opsImageRef })
    : {
        ok: false as const,
        error: releaseVersion
          ? `release ${releaseVersion} has no caelo-ops image in the registry`
          : "the release this install runs could not be told from its images",
      };
  const r = resolved.ok
    ? await ensureConvergeJob(resolved.target)
    : { ok: false as const, done: [], error: resolved.error };
  if (!r.ok && r.reason === "no-provisioner") {
    // #883 review — not needed for the contract: such an install installs
    // cloud-setup releases from a terminal, and its admin says so.
    s.stop(yellow("No converge job: this install has no caelo-provisioner to run it as"));
    log.info(
      "Releases that change the cloud setup install from a terminal; Settings → Updates says so when one comes.",
    );
    return true;
  }
  if (!r.ok) {
    s.stop(yellow(`Converge job not set up: ${r.error}`));
    log.warn(
      `The install works; releases that change the cloud setup install from a terminal until ${bold(selfCommand("upgrade"))} sets the job up.`,
    );
    return false;
  }
  s.stop(green(`Converge job ready (${r.done.length} steps)`));
  return true;
}

/**
 * Set up the quality-audit job (audit-job-setup.ts) on the deployed admin's
 * image. A failure stops the wizard: without the job every Stage audit
 * fails. Idempotent, so it runs on every wizard pass.
 */
async function stepAuditJob(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
): Promise<void> {
  const s = spinner();
  s.start("Setting up the quality-audit job (parallel Lighthouse runs)...");
  const image = await resolveAdminImage({ projectId, region, env: GCP_STACK_ENV });
  const r = image.ok
    ? await ensureAuditJob({
        provider,
        projectId,
        region,
        env: GCP_STACK_ENV,
        adminImageRef: image.imageRef,
      })
    : { ok: false as const, done: [], error: image.error };
  if (!r.ok) {
    s.stop(red(`Failed: ${r.error}`));
    log.error("Re-run the wizard once the cause is fixed (this step is idempotent).");
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`Quality-audit job ready (${r.done.length} steps)`));
}

/**
 * #1359 — set up one reporting job of the catalog (reporting-job-catalog.ts,
 * reporting-job-setup.ts) on the deployed admin's image, reporting back
 * through IAP. A failure stops the wizard: without it that work fails.
 * Idempotent, so it runs on every wizard pass.
 */
async function stepReportingJob(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
  ownerEmail: string,
  entry: ReportingJobKindEntry,
): Promise<void> {
  const s = spinner();
  s.start(entry.wizard.starting);
  const image = await resolveAdminImage({ projectId, region, env: GCP_STACK_ENV });
  const resolved = image.ok
    ? await resolveOperatorAccessTarget({
        provider,
        projectId,
        region,
        env: GCP_STACK_ENV,
        ownerEmail,
      })
    : null;
  const r = !image.ok
    ? { ok: false as const, done: [], error: image.error }
    : !resolved?.ok
      ? { ok: false as const, done: [], error: resolved?.error ?? "no IAP resource" }
      : await ensureReportingJobKind(entry, {
          provider,
          projectId,
          region,
          env: GCP_STACK_ENV,
          adminImageRef: image.imageRef,
          resource: resolved.target.resource,
        });
  if (!r.ok) {
    s.stop(red(`Failed: ${r.error}`));
    log.error("Re-run the wizard once the cause is fixed (this step is idempotent).");
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`${entry.wizard.ready} (${r.done.length} steps)`));
}

/**
 * Epic #1644 — the collection stores and who may read them, plus the log
 * exclusion for visitors' search queries (collections-setup.ts). A failure
 * stops the wizard: without the stores every Stage's plugin collections
 * fail. Idempotent, so it runs on every wizard pass. A staging gateway
 * whose setup failed above gets its read access from the next `upgrade`.
 */
async function stepCollectionStores(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
): Promise<void> {
  const s = spinner();
  s.start("Setting up the collection stores (plugin indexes such as site search)...");
  const r = await ensureCollectionStores({ provider, projectId, region, env: GCP_STACK_ENV });
  if (!r.ok) {
    s.stop(red(`Failed: ${r.error}`));
    log.error("Re-run the wizard once the cause is fixed (this step is idempotent).");
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`Collection stores ready (${r.done.length} steps)`));
  for (const p of r.pending) log.warn(`  ${p}`);
}

/**
 * Set up the capture job (capture-job-setup.ts) on the deployed admin's
 * image. A failure stops the wizard: without the job every server-side
 * screenshot fails. Idempotent, so it runs on every wizard pass.
 */
async function stepCaptureJob(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
): Promise<void> {
  const s = spinner();
  s.start("Setting up the capture job (server-side screenshots outside the admin)...");
  const image = await resolveAdminImage({ projectId, region, env: GCP_STACK_ENV });
  const r = image.ok
    ? await ensureCaptureJob({
        provider,
        projectId,
        region,
        env: GCP_STACK_ENV,
        adminImageRef: image.imageRef,
      })
    : { ok: false as const, done: [], error: image.error };
  if (!r.ok) {
    s.stop(red(`Failed: ${r.error}`));
    log.error("Re-run the wizard once the cause is fixed (this step is idempotent).");
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`Capture job ready (${r.done.length} steps)`));
}

/**
 * Whether an upgrader set up by an earlier run exists, so a failed setup
 * this time still keeps its caelo-mcp signing grant (the operator-access
 * job would otherwise remove it, breaking its health check).
 */
async function upgraderExists(projectId: string): Promise<boolean> {
  const r = await gcloud([
    "iam",
    "service-accounts",
    "describe",
    upgraderServiceAccountEmail(projectId, GCP_STACK_ENV),
    `--project=${projectId}`,
    "--format=value(email)",
  ]);
  return r.ok;
}

/** Whether the scheduler tick's account exists from an earlier run (it keeps its IAP access). */
async function schedulerExists(projectId: string): Promise<boolean> {
  const r = await gcloud([
    "iam",
    "service-accounts",
    "describe",
    schedulerServiceAccountEmail(projectId, GCP_STACK_ENV),
    `--project=${projectId}`,
    "--format=value(email)",
  ]);
  return r.ok;
}

/**
 * #1140 — set up the scheduler tick (scheduler-setup.ts): the one Cloud
 * Scheduler job that calls the admin's tick every `schedulerIntervalMinutes`
 * through IAP. After migrations (the admin answers the tick once its tables
 * exist) and before operator access. Not fatal: the site works without it,
 * but plugin workers, update checks and clean-up do not run, so a failure
 * warns loudly and the install is not recorded at this contract — the next
 * wizard pass or `upgrade` retries. Idempotent.
 *
 * @returns whether the tick is in place
 */
async function stepSchedulerTick(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
  ownerEmail: string,
  adminUrl: string | null,
  recordedInterval: number | undefined,
): Promise<boolean> {
  const s = spinner();
  s.start("Setting up the scheduler tick (periodic work and plugin workers)...");
  const failed = (error: string) => {
    s.stop(yellow(`Scheduler tick not set up: ${error}`));
    log.warn(
      `The install works, but plugin workers (newsletter sends, rating aggregates), update checks and clean-up do not run until this succeeds. Re-run the installer or ${bold(selfCommand("upgrade"))} once the cause is fixed.`,
    );
    return false;
  };
  let intervalMinutes: number;
  try {
    intervalMinutes = parseSchedulerIntervalMinutes(
      recordedInterval,
      "install.json schedulerIntervalMinutes",
    );
  } catch (e) {
    return failed((e as Error).message);
  }
  if (!adminUrl) return failed("the admin's URL could not be read (see the remote-MCP step above)");
  const resolved = await resolveOperatorAccessTarget({
    provider,
    projectId,
    region,
    env: GCP_STACK_ENV,
    ownerEmail,
  });
  if (!resolved.ok) return failed(resolved.error);
  const r = await ensureSchedulerTick({
    projectId,
    region,
    env: GCP_STACK_ENV,
    adminUrl,
    resource: resolved.target.resource,
    intervalMinutes,
  });
  if (!r.ok) return failed(r.error);
  s.stop(green(`Scheduler tick ready (every ${intervalMinutes} min, ${r.done.length} steps)`));
  return true;
}

/**
 * Set up the operator-access sync job (operator-access.ts): the only
 * principal that may change who passes IAP, run as the operator's gcloud
 * identity. After migrations, because the job's database user gets the role
 * migration 0239 creates. Idempotent, so it runs on every wizard pass.
 */
async function stepOperatorAccessSync(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
  ownerEmail: string,
  mcpSigners: readonly string[],
  iapServiceAccounts: readonly string[],
): Promise<void> {
  const s = spinner();
  s.start("Setting up the operator-access sync job (Google IAP follows the user list)...");
  const resolved = await resolveOperatorAccessTarget({
    provider,
    projectId,
    region,
    env: GCP_STACK_ENV,
    ownerEmail,
  });
  const r = resolved.ok
    ? await ensureOperatorAccessSync({ ...resolved.target, mcpSigners, iapServiceAccounts })
    : { ok: false as const, done: [], error: resolved.error };
  if (!r.ok) {
    s.stop(red(`Failed: ${r.error}`));
    log.error("Re-run the wizard once the cause is fixed (this step is idempotent).");
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(green(`Operator-access sync job ready (${r.done.length} steps)`));
}

/** The install's identity for the stack, with the deployed services it was read from. */
interface ResolvedRemoteMcpIdentity {
  readonly target: RemoteMcpTarget;
  readonly identity: RemoteMcpIdentity;
}

/**
 * #1082 — resolve the remote-MCP identity (remote-mcp.ts
 * resolveStackRemoteMcpIdentity) for the stack config: the deployed
 * services' names, then their URLs / the IAP backend and the organisation.
 * Read-only. Not fatal: remote MCP stays off until the Owner sets it up, so
 * a failure warns and the `up` keeps the identity the config last recorded.
 *
 * @param when `before` the `up` (the services exist), or `after` it
 * @returns the identity, or null when it could not be read
 */
async function stepResolveRemoteMcpIdentity(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
  domain: string,
  when: "before" | "after",
): Promise<ResolvedRemoteMcpIdentity | null> {
  const s = spinner();
  s.start(
    "Reading the remote-MCP URLs and IAP audience (Google sign-in, ChatGPT / claude.ai connectors)...",
  );
  const failed = (error: string) => {
    s.stop(yellow(`Remote-MCP URLs not read: ${error}`));
    log.warn(
      when === "before"
        ? "pulumi up keeps the remote-MCP env the stack recorded last; the installer reads it again after the update."
        : "The install works; Settings → Google sign-in and Settings → MCP report this install as not prepared until a re-run of the installer reads them.",
    );
    return null;
  };
  const found = await findRemoteMcpTarget({
    provider,
    projectId,
    region,
    env: GCP_STACK_ENV,
    domain,
  });
  if (!found.ok) return failed(found.error);
  const { target } = found;
  const resolved = await resolveStackRemoteMcpIdentity(target);
  if (!resolved.ok) return failed(resolved.error);
  s.stop(green(`Remote-MCP URLs read (${resolved.identity.mcpPublicUrl})`));
  if (resolved.orgDomainError && when === "after") {
    // #914 — without the organisation's domain the admin cannot tell who
    // IAP's built-in sign-in admits, so it refuses new users until the
    // Owner sets up Google sign-in. Say so now rather than at the first
    // invite.
    log.warn(
      `Could not read this project's Google organisation (${resolved.orgDomainError}). Set up Google sign-in under Settings → Google sign-in before adding users, or re-run ${bold(selfCommand("upgrade"))} as an account with the Organization Viewer role.`,
    );
  }
  return { target, identity: resolved.identity };
}

/**
 * #806 — the CLI's part of remote MCP (remote-mcp.ts): on `gcp` the load
 * balancer's discovery routes and Cloud Armor rule. The identity env vars
 * (admin URL, the broker's public URL, the IAP audience) come with `pulumi
 * up` from the stack config (#1082); this only checks that the services
 * carry them. Remote MCP stays off until the Owner sets it up under
 * Settings → MCP, so a failure does not stop the install: it warns, and the
 * next pass or `upgrade` retries. Idempotent.
 *
 * @returns whether every part is in place
 */
async function stepRemoteMcp(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
  domain: string,
  identity: ResolvedRemoteMcpIdentity | null,
  imageDigests: ImageDigests,
): Promise<boolean> {
  const s = spinner();
  s.start(
    "Preparing remote MCP (ChatGPT / claude.ai connectors; off until the Owner enables it)...",
  );
  const failed = (error: string) => {
    s.stop(yellow(`Remote MCP not prepared: ${error}`));
    log.warn(
      `The install works; Settings → Google sign-in and Settings → MCP report this install as not prepared until ${bold(selfCommand("upgrade"))} prepares it.`,
    );
    return false;
  };
  if (!identity) return failed("its URLs and IAP audience could not be read (see above)");
  const proxyDigest = imageDigests["mcp-auth-proxy"];
  if (!proxyDigest) return failed("the release records no MCP-Auth-Proxy image");
  const edge = await ensureRemoteMcpEdge({
    provider,
    projectId,
    region,
    env: GCP_STACK_ENV,
    domain,
    mcpAuthProxyImageRef: releaseImageRef("mcp-auth-proxy", proxyDigest),
  });
  if (!edge.ok) return failed(edge.error);
  const check = await checkRemoteMcpIdentityEnv(identity.target, identity.identity);
  if (!check.ok) return failed(check.error);
  const missing = Object.values(check.drift)
    .flat()
    .map((c) => c.name);
  if (missing.length > 0) {
    return failed(`pulumi up left ${[...new Set(missing)].join(", ")} out of the services' env`);
  }
  s.stop(green(`Remote MCP and Google sign-in prepared (${identity.identity.mcpPublicUrl})`));
  return true;
}

/**
 * #1330 — the staging gateway (the live gateway's image, gate on, serving the
 * staged build from the staging bucket) and the route of the staging host to
 * it (staging-gateway-setup.ts). The site works without it, so a failure
 * warns and `upgrade` retries. Prints the DNS records the staging host needs.
 *
 * @returns whether both parts are in place
 */
async function stepStagingGateway(
  projectId: string,
  region: string,
  provider: "gcp" | "gcp-firebase",
  domain: string,
  stagingHost: string,
  imageDigests: ImageDigests,
  onDnsRecords: (records: InstallDnsRecord[]) => void,
): Promise<boolean> {
  const s = spinner();
  s.start(`Setting up the staging gateway behind the staging gate (${stagingHost})...`);
  const failed = (error: string) => {
    s.stop(yellow(`Staging gateway not set up: ${error}`));
    log.warn(
      `The site works; ${stagingHost} answers nothing until ${bold(selfCommand("upgrade"))} sets it up.`,
    );
    return false;
  };
  const target = { provider, projectId, region, env: GCP_STACK_ENV, domain, stagingHost };
  const service = await ensureStagingGatewayFromLiveGateway({
    ...target,
    gatewayImageRef: releaseImageRef("gateway", imageDigests.gateway),
  });
  const broken = service.find((o) => o.status === "failed");
  if (broken) return failed(`${broken.id}: ${broken.error ?? ""}`);
  const edge = await ensureStagingGatewayEdge(target);
  if (!edge.ok) return failed(edge.error);
  s.stop(green(`Staging gateway ready: ${stagingHost} is served behind the staging gate`));
  for (const line of edge.done) log.info(`  ${line}`);
  if (edge.dnsRecords.length > 0) {
    log.info(`  DNS for ${stagingHost} (Settings → Updates shows the same):`);
    for (const d of edge.dnsRecords) log.info(`    ${d.name}  ${d.type}  ${d.value}`);
    onDnsRecords(
      edge.dnsRecords.map((d) => ({
        hostname: d.name,
        type: d.type,
        value: d.value,
        purpose: `Protected staging site (${stagingHost})`,
      })),
    );
  }
  return true;
}

/**
 * Delete the firewall rules GCP pre-populates on the `default` network
 * (SSH, RDP, ICMP, internal; default-firewall.ts). A customised rule of the
 * same name, `default-allow-internal` while VMs sit on the default network,
 * or a failed delete is reported with the next step but does not stop
 * the install: the rules open nothing Caelo runs, and `upgrade` retries.
 */
async function stepRemoveDefaultFirewallRules(projectId: string): Promise<void> {
  const s = spinner();
  s.start("Removing the default network's pre-populated firewall rules...");
  const outcomes = await removeDefaultFirewallRules(projectId);
  const failed = outcomes.filter((o) => o.status === "failed");
  const deleted = outcomes.filter((o) => o.status === "applied");
  const summary =
    deleted.length > 0
      ? `deleted ${deleted.length} default firewall rule(s)`
      : "no pre-populated default-network firewall rules present";
  if (failed.length > 0) s.stop(yellow(`Default firewall rules: ${failed.length} not removed`));
  else s.stop(green(`Default firewall rules ok (${summary})`));
  for (const o of deleted) log.info(`  deleted: ${o.id} ${dim(`(${o.why})`)}`);
  for (const o of failed)
    log.warn(yellow(`  not removed: ${o.id} — ${o.why}\n    ${o.error ?? ""}`));
}

/**
 * #696 — make the provisioner SA usable without a key: the operator's gcloud
 * account gets TokenCreator on it, an older install's `sa-key.json` is
 * deleted (locally and in IAM), and the credential chain Pulumi will use —
 * Application Default Credentials impersonating the SA — is verified before
 * anything billable runs. Idempotent; runs on every wizard pass.
 */
async function stepKeylessProvisioner(
  projectId: string,
  secretsDir: string,
  opts: { nonInteractive: boolean; checkAdc: boolean },
): Promise<void> {
  const sa = provisionerServiceAccountEmail(projectId);
  const account = await activeAccount();
  if (!account) {
    cancel("No active gcloud account. Run `gcloud auth login`, then re-run.");
    process.exit(2);
  }
  const s = spinner();
  s.start(`Letting ${account} impersonate ${sa} (no key file)...`);
  const converged = await convergeKeylessProvisioner({
    projectId,
    secretsDir,
    operatorAccount: account,
    justCreated: true,
  });
  if (!converged.ok) {
    s.stop(red("Could not set up impersonation of the provisioner"));
    log.error(converged.error);
    cancel("Aborted.");
    process.exit(1);
  }
  if (converged.grant === "no-provisioner") {
    // stepServiceAccount ensured it and the lookup waited out propagation.
    s.stop(red(`${sa} does not exist`));
    cancel("Aborted — re-run the installer.");
    process.exit(1);
  }
  s.stop(
    green(
      converged.grant === "granted"
        ? `${account} may now impersonate ${sa}`
        : `${account} may impersonate ${sa} ${dim("(already)")}`,
    ),
  );
  if (converged.legacyKey === "removed") {
    log.warn(
      yellow("Removed the provisioner's long-lived key; this install now uses impersonation."),
    );
    for (const line of converged.lines) log.info(`  ${line}`);
  }
  if (!opts.checkAdc) return;

  const check = async () =>
    checkAdcImpersonation({
      projectId,
      operatorAccount: account,
      freshGrant: converged.grant === "granted",
    });
  const sAdc = spinner();
  sAdc.start("Checking that your Application Default Credentials can impersonate it...");
  let adc = await check();
  if (
    !adc.ok &&
    (adc.reason === "no-adc" || adc.reason === "expired-adc") &&
    !opts.nonInteractive
  ) {
    sAdc.stop(
      yellow(
        adc.reason === "expired-adc"
          ? "Your Application Default Credentials have expired"
          : "No Application Default Credentials yet",
      ),
    );
    const login = await confirm({
      message: `Run ${bold("gcloud auth application-default login")} now (opens your browser; sign in as ${account})?`,
      initialValue: true,
    });
    if (isCancel(login) || !login) {
      log.error(adc.error);
      cancel("Aborted.");
      process.exit(1);
    }
    const { spawnSync } = await import("node:child_process");
    spawnSync("gcloud", ["auth", "application-default", "login"], { stdio: "inherit" });
    sAdc.start("Checking again...");
    adc = await check();
  }
  if (!adc.ok) {
    sAdc.stop(red("Infrastructure credentials not ready"));
    log.error(`${adc.error}\nPulumi was not started.`);
    cancel("Aborted.");
    process.exit(1);
  }
  sAdc.stop(green(`Pulumi will run as ${sa} via impersonation`));
}

/**
 * Decide and prepare where the install's Pulumi state lives (#696,
 * state-backend.ts chooseInstallBackend) and resolve it for Pulumi.
 *
 * For the ops bucket: ensures bucket + KMS key + IAM (idempotent, every
 * run), then records the backend in install.json and moves install.json +
 * progress.json into the bucket. A project whose bucket already holds
 * another install's install.json is refused — this machine would overwrite
 * that install's record; this install's own copy from an interrupted run is
 * taken over.
 */
async function stepStateBackend(
  installId: string,
  projectId: string,
  region: string,
  provisionerEmail: string,
  runMode: RunMode,
): Promise<ResolvedBackend> {
  const root = installRoot(installId);
  const meta = readMetadata(installId);
  if (!meta) throw new Error(`No install.json for install '${installId}'.`);
  const kind = chooseInstallBackend(
    meta,
    hasLocalPulumiState(root),
    isStepDone(installId, `pulumi-up-${projectId}`),
  );
  if (kind === "local" && runMode === "job") {
    // The job reads the state from the project; a passphrase-encrypted
    // state on this machine is out of its reach.
    cancel(
      `This install's Pulumi state is on this machine (${describeBackend(meta, root)}), so the install job can't run it. Move it into project ${projectId} first — ${selfCommand("state", "migrate", "--install", installId)} — or re-run with --local.`,
    );
    process.exit(1);
  }
  if (kind === "local") {
    stepPulumiPassphrase(installId);
    log.info(
      `Pulumi state: ${dim(describeBackend(meta, root))} (this install predates state in project ${projectId}). Move it there, so any machine you sign in on can manage the install: ${bold(selfCommand("state", "migrate", "--install", installId))}`,
    );
    return resolveBackend(meta, {
      installRoot: root,
      readPassphrase: () => readSecret(installId, "pulumi-passphrase"),
    });
  }

  const account = await activeAccount();
  if (!account) {
    cancel("No active gcloud account. Run `gcloud auth login`, then re-run.");
    process.exit(1);
  }
  const s = spinner();
  s.start(`Ensuring the install's state bucket + KMS key in ${projectId}...`);
  const r = await ensureOpsBackend({
    projectId,
    region,
    operatorAccount: account,
    provisionerEmail,
  });
  if (!r.ok) {
    s.stop(red("Could not set up where the install's state lives"));
    log.error(r.error);
    cancel("Aborted before anything else was provisioned; fix the above and re-run.");
    process.exit(1);
  }
  s.stop(
    green(
      r.actions.length > 0
        ? `State bucket + KMS key ready ${dim(`(${r.actions.length} change(s))`)}`
        : `State bucket + KMS key ok ${dim("(already in place)")}`,
    ),
  );
  for (const a of r.actions) log.info(dim(`  ${a}`));

  if (meta.stateBackend?.kind !== "gcs") {
    const record = gcsBackendRecord(projectId, region);
    const existing = new GcsStateStore(record.bucket, root).peek("install.json");
    const other = existing === null ? null : (JSON.parse(existing) as Partial<InstallMetadata>);
    // The same install (id + creation time) is this machine's own earlier
    // run, interrupted between writing the bucket and the local copy:
    // finishing the move is safe. Anything else is another install.
    if (other && !(other.installId === meta.installId && other.createdAt === meta.createdAt)) {
      cancel(
        `Project ${projectId} already has a Caelo install (${other.domain ?? "unknown domain"}) whose state lives in gs://${record.bucket}. This run would overwrite that install's record. To manage it from this machine run: ${selfCommand("attach", "--project", projectId)}`,
      );
      process.exit(1);
    }
    adoptStateBackend(installId, record);
    log.success(
      `Pulumi state + install metadata live in ${bold(describeBackend({ stateBackend: record }, root))}`,
    );
  }
  const current = readMetadata(installId);
  if (!current) throw new Error(`install.json for '${installId}' vanished from its store.`);
  return resolveBackend(current, { installRoot: root, readPassphrase: () => null });
}

function stepPulumiPassphrase(installId: string): string {
  const existing = readSecret(installId, "pulumi-passphrase");
  if (existing) {
    log.success(`Pulumi passphrase ${dim("(reused from secrets/, not regenerated)")}`);
    return existing;
  }
  const passphrase = randomBytes(32).toString("hex");
  writeSecret(installId, "pulumi-passphrase", passphrase);
  log.success(
    `Pulumi passphrase generated → ${dim(`~/.caelo-${installId}/secrets/pulumi-passphrase`)}`,
  );
  return passphrase;
}

interface PulumiUpOpts {
  projectId: string;
  domain: string;
  /** #650 — the protected staging site's host (install setting). */
  stagingDomain: string;
  ownerEmail: string;
  region: string;
  /** #696 — the provisioner SA Pulumi impersonates (no key file); null in the install job. */
  impersonateServiceAccount: string | null;
  /** #696 — the install's state backend (state-backend.ts). */
  backend: ResolvedBackend;
  cloudSqlTier: string;
  cloudSqlHa: boolean;
  adminMinInstances: number;
  adminMemory: string;
  gatewayMinInstances: number;
  wafAdaptiveProtection: boolean;
  iapAllowlist: string[];
  imageDigests: ImageDigests;
  /** v0.3.1 — provider variant; routes pulumi up at the right stack. */
  provider?: "gcp" | "gcp-firebase";
  /** No terminal to ask (the install job, `--non-interactive`): see planGate. */
  nonInteractive: boolean;
  /** #1082 — the remote-MCP identity the stack declares (gcp-pulumi.ts PulumiUpInputs). */
  remoteMcpIdentity?: RemoteMcpIdentity | null;
  /** Whether the stack declares the public gateway (gateway-bootstrap.ts). */
  deployGateways: boolean;
}

/**
 * The installer's review of a deployed stack's plan before `pulumi up`
 * (#737): the grouped list, the full diff in the install dir, and a y/N
 * for any replace or delete. A data-bearing one is asked about by name and
 * defaults to No; without a terminal it is refused (planGate). Resources
 * adopted into the stack before this preview (adopt-existing.ts, #1079) are
 * listed first; they are no longer in the plan.
 *
 * @returns whether `pulumi up` may apply the plan
 */
async function reviewPulumiPlan(
  installId: string,
  steps: readonly PlannedStep[],
  adopted: readonly AdoptionCandidate[],
  nonInteractive: boolean,
): Promise<boolean> {
  const gate = planGate(steps, { interactive: !nonInteractive && process.stdin.isTTY === true });
  const adoptedLines = formatAdopted(adopted);
  if (adoptedLines.length > 0) log.info(adoptedLines.join("\n"));
  if (steps.length === 0) {
    log.info(dim("Preview: no changes planned."));
    return true;
  }
  const file = writePlanFile(installRoot(installId), "installer", steps);
  note([...formatPlan(steps), "", `Full diff: ${file}`].join("\n"), "pulumi up will change");
  if (gate.kind === "proceed") return true;
  if (gate.kind === "refuse") {
    log.error(
      red(
        `Nothing was applied: this plan replaces or deletes resources that hold the site's data, and an unattended run cannot confirm that. Read ${file}; if the change is intended, re-run the installer in a terminal and confirm it there.`,
      ),
    );
    return false;
  }
  const answer = await confirm({
    message: gate.losesData
      ? red("This plan DESTROYS the data named above. Apply it anyway?")
      : "This plan replaces or deletes the resources listed above. Apply it?",
    initialValue: false,
  });
  if (isCancel(answer) || answer !== true) {
    log.warn(`Nothing was applied. The plan is in ${file}.`);
    return false;
  }
  return true;
}

async function stepPulumiUp(installId: string, opts: PulumiUpOpts): Promise<void> {
  const stepName = `pulumi-up-${opts.projectId}`;
  const deployed = isStepDone(installId, stepName);
  if (deployed) {
    log.success(`Pulumi up ${dim("(checkpointed — re-running for drift refresh)")}`);
  }
  const { secretsDir } = ensureInstallDir(installId);
  const root = installRoot(installId);
  // #696 — hold the install's state lock through `pulumi up` (`state
  // migrate` takes the same one), then re-check, uncached, that the state
  // still lives where this run resolved it: the bucket's install.json for a
  // bucket-backed install (another machine may have moved it back), the
  // file on disk for a local one.
  const opsBucket = gcsBackendRecord(opts.projectId, opts.region).bucket;
  let releaseLock: () => void;
  try {
    releaseLock = acquireStateLock(
      opts.backend.kind === "gcs" ? { kind: "gcs", bucket: opsBucket } : { kind: "local" },
      root,
      "installer pulumi up",
    );
  } catch (e) {
    cancel(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  let moved: boolean;
  try {
    const nowText =
      opts.backend.kind === "gcs"
        ? new GcsStateStore(opsBucket, root).peek("install.json")
        : JSON.stringify(readLocalMetadata(installId));
    const now = nowText ? (JSON.parse(nowText) as InstallMetadata | null) : null;
    moved =
      !now ||
      installBackend({ stateBackend: parseStateBackend(now.stateBackend) }).kind !==
        opts.backend.kind;
  } catch (e) {
    releaseLock();
    throw e;
  }
  if (moved) {
    releaseLock();
    cancel(
      "The install's Pulumi state has moved (state migrate) since this run started. Re-run the installer.",
    );
    process.exit(1);
  }
  // Decided before the lock: under it, look again (gateway-bootstrap.ts).
  let deployGateways = opts.deployGateways;
  if (!deployGateways) {
    const withheld = await withholdGatewayUnderLock(
      opts.projectId,
      opts.region,
      opts.provider ?? "gcp",
    );
    if (!withheld.ok) {
      releaseLock();
      cancel(withheld.error);
      process.exit(1);
    }
    deployGateways = withheld.deployGateways;
  }
  log.info(`Pulumi up — wall-clock 8–15 min (Cloud SQL is the long pole). Streaming progress...`);

  let resourceCount = 0;
  let result: Awaited<ReturnType<typeof pulumiUpGcp>> | undefined;
  let declined = "";
  try {
    result = await pulumiUpGcp(
      {
        installId,
        installRoot: root,
        secretsDir,
        ...opts,
        deployGateways,
        // A deployed install's stack must exist: a missing one means the
        // state is elsewhere, and a fresh stack would try to recreate it all.
        stackMustExist: deployed,
        provider: opts.provider ?? "gcp",
      },
      (kind, message) => {
        if (kind === "resource") {
          resourceCount++;
          if (resourceCount % 5 === 0) {
            process.stdout.write(`\r${dim(`  ${resourceCount} resources updated`)}`);
          }
        } else if (kind === "error") {
          process.stdout.write("\n");
          log.error(red(redactCredentials(message)));
        }
        // logs: silent — too noisy for a live progress UI; pulumi
        // diagnostics will print on failure via the SDK's onOutput.
      },
      (steps, adopted) => reviewPulumiPlan(installId, steps, adopted, opts.nonInteractive),
    );
  } catch (e) {
    if (e instanceof AdoptionError) declined = `pulumi up was not run: ${e.message}`;
    else if (e instanceof PulumiUpDeclinedError) declined = e.message;
    else throw e;
  } finally {
    releaseLock();
  }
  if (result === undefined) {
    cancel(declined);
    process.exit(1);
  }
  process.stdout.write("\n");
  log.success(
    green(
      `Pulumi up complete — ${result.resourceCount.created} created, ${result.resourceCount.updated} updated, ${result.resourceCount.deleted} deleted`,
    ),
  );
  markStepDone(installId, stepName, { outputs: result.outputs });
}

/**
 * Poll the load balancer's managed certificates until one serves the admin
 * host (cert-wait.ts). Pulumi reports a certificate "created" the moment GCP
 * queues it; validation takes 5-60 min after DNS resolves. Without this step
 * the wizard would print the bootstrap URL while HTTPS still fails. Only the
 * admin host is waited for: the main domain validates after go-live.
 */
async function stepWaitForCertActive(projectId: string, adminHost: string): Promise<void> {
  // clack's spinner swallows SIGINT; exit explicitly so Ctrl-C stops the wait.
  const s = spinner({
    cancelMessage: "Stopped. Re-run the installer to resume waiting for the certificate.",
    onCancel: () => process.exit(130),
  });
  s.start(
    `Waiting for the TLS certificate of ${adminHost} (usually 15-60 min once DNS resolves)...`,
  );
  log.info(
    dim(
      "Safe to stop with Ctrl-C: re-running the installer resumes here; finished steps are skipped.",
    ),
  );
  const r = await waitForCert({
    probe: () => lbCertProbe(gcloud, { projectId, hostname: adminHost }),
    timeoutMs: CERT_WAIT_TIMEOUT_MS,
    intervalMs: 30 * 1000,
    onUpdate: (detail) => s.message(`Certificate: ${detail}`),
  });
  if (r.ok) {
    s.stop(green(`TLS certificate for ${adminHost} is ACTIVE`));
    return;
  }
  if (r.reason === "error") {
    s.stop(red(r.error));
    cancel("Aborted.");
    process.exit(1);
  }
  s.stop(yellow(`The certificate for ${adminHost} is not ACTIVE after 60 min.`));
  log.warn(
    [
      "It may still finish on its own. Check its status with:",
      `  ${bold(`gcloud compute ssl-certificates list --global --project=${projectId}`)}`,
      "Common causes if it never turns ACTIVE:",
      `  - ${adminHost} does not resolve to the load balancer IP yet (check \`dig +short ${adminHost}\`)`,
      "  - the load balancer's port 80/443 is not reachable from the internet",
    ].join("\n"),
  );
}

/**
 * Run REASSIGN OWNED BY caelo_admin TO admin_role + DROP OWNED BY
 * caelo_admin in both cms_admin + cms_public, via a one-shot Cloud Run
 * Job. Idempotent: the SQL is wrapped in DO IF EXISTS so fresh installs
 * (no caelo_admin) + post-cleanup re-runs both pass through cleanly.
 *
 * Why this exists: the SQL-user rename in commit 3a81c37 left
 * `caelo_admin` in pg_roles owning N sequences/grants the prior
 * ALTER TABLE OWNER fix didn't reach. Pulumi's User-delete subsequently
 * fails with "role cannot be dropped because some objects depend on
 * it." REASSIGN/DROP OWNED clears them first.
 *
 * Skipped silently when no admin Cloud Run service exists (fresh
 * installs that haven't booted the admin yet).
 */
async function stepDrainLegacyCaeloAdminUser(projectId: string, region: string): Promise<void> {
  const s = spinner();
  s.start("Draining legacy caelo_admin postgres user (idempotent)...");

  // Resolve current admin image; skip if missing (fresh install).
  const adminDescr = await gcloud([
    "run",
    "services",
    "describe",
    "caelo-production-admin-3efcfea",
    "--region",
    region,
    "--project",
    projectId,
    "--format=json",
  ]);
  if (!adminDescr.ok) {
    s.stop(green("No admin service yet — nothing to drain (fresh install)"));
    return;
  }
  let adminImg = "";
  let networkRef = "";
  let subnetRef = "";
  try {
    const d = JSON.parse(adminDescr.stdout) as {
      spec: {
        template: {
          metadata?: { annotations?: Record<string, string> };
          spec: {
            containers: { image?: string }[];
            vpcAccess?: { networkInterfaces?: { network?: string; subnetwork?: string }[] };
          };
        };
      };
    };
    adminImg = d.spec.template.spec.containers[0]?.image ?? "";
    // Cloud Run v2 with Direct VPC stores network refs in the
    // `run.googleapis.com/network-interfaces` annotation (JSON-encoded
    // array), NOT in spec.template.spec.vpcAccess. Read both — newer
    // installs use the annotation; older ones use vpcAccess.
    const annotations = d.spec.template.metadata?.annotations ?? {};
    const niAnnotation = annotations["run.googleapis.com/network-interfaces"];
    if (niAnnotation) {
      try {
        const parsed = JSON.parse(niAnnotation) as { network?: string; subnetwork?: string }[];
        networkRef = parsed[0]?.network ?? "";
        subnetRef = parsed[0]?.subnetwork ?? "";
      } catch {
        // fall through to vpcAccess path
      }
    }
    if (!networkRef || !subnetRef) {
      const ni = d.spec.template.spec.vpcAccess?.networkInterfaces?.[0];
      networkRef ||= ni?.network ?? "";
      subnetRef ||= ni?.subnetwork ?? "";
    }
  } catch {
    s.stop(yellow("Could not parse admin service describe — skipping drain"));
    return;
  }
  if (!adminImg) {
    s.stop(green("No admin image to spawn drain job — skipping"));
    return;
  }
  if (!networkRef || !subnetRef) {
    s.stop(yellow("Could not resolve VPC network from admin service — skipping drain"));
    return;
  }

  // Read postgres superuser password from Secret Manager.
  const secretFetch = await gcloud([
    "secrets",
    "versions",
    "access",
    "latest",
    "--secret",
    "caelo-production-postgres-password",
    "--project",
    projectId,
  ]);
  if (!secretFetch.ok) {
    s.stop(yellow("Could not read postgres-password secret — skipping drain"));
    return;
  }
  const pgPass = secretFetch.stdout.trim();

  // Sync the SQL `postgres` user's password to the Secret Manager value
  // (Pulumi may have rotated the secret without applying to the user yet).
  await gcloud([
    "sql",
    "users",
    "set-password",
    "postgres",
    "--instance",
    "caelo-production-pg-1d65811",
    "--project",
    projectId,
    "--password",
    pgPass,
  ]);

  // Resolve the SQL instance's DNS name from gcloud (avoids reading
  // Pulumi outputs from inside the wizard). #1338: the job connects with
  // verify-full, and the shared-CA certificate names the DNS name, not the
  // private IP.
  const sqlDescr = await gcloud([
    "sql",
    "instances",
    "describe",
    "caelo-production-pg-1d65811",
    "--project",
    projectId,
    "--format=json(dnsNames)",
  ]);
  let pgHost: string | null = null;
  try {
    pgHost = cloudSqlPrivateDnsName(
      (
        JSON.parse(sqlDescr.stdout || "{}") as {
          dnsNames?: { name?: string; connectionType?: string }[];
        }
      ).dnsNames,
    );
  } catch {
    pgHost = null;
  }
  if (!pgHost) {
    s.stop(yellow("Could not resolve the Cloud SQL instance's DNS name — skipping drain"));
    return;
  }

  const tls = verifyFullQuery(CLOUD_SQL_CA_BUNDLE);
  const adminPg = `postgres://postgres:${pgPass}@${pgHost}:5432/cms_admin?${tls}`;
  const publicPg = `postgres://postgres:${pgPass}@${pgHost}:5432/cms_public?${tls}`;

  // The cleanup script — uses bun's globalThis.Bun.SQL (already proven
  // pattern in hooks.server.ts + the migration runner). DO block makes
  // it safe to re-run.
  //
  // Per-step rationale (validated against caelo-website production):
  //   - WITH INHERIT TRUE on both grants: PG 16 default is NOINHERIT,
  //     so plain "GRANT caelo_admin TO postgres" makes postgres a member
  //     but doesn't give it caelo_admin's privileges. REASSIGN OWNED
  //     fails with "Only roles with privileges of role caelo_admin may
  //     reassign objects owned by it." WITH INHERIT TRUE fixes it.
  //   - ALTER SCHEMA public OWNER TO admin_role: in PG 16 the default
  //     `public` schema is owned by cloudsqladmin (Cloud SQL) /
  //     pg_database_owner (vanilla). The REASSIGN's per-function ACL
  //     check ("permission denied for schema public") fails until
  //     admin_role owns it.
  //   - We count pg_proc (not pg_class): the legacy caelo_admin role
  //     left behind owned FUNCTIONS, not tables. The before count was
  //     31 on the caelo-website install; after was 0.
  const script = `const SQL = globalThis.Bun.SQL; async function fix(name, u){ const s = new SQL(u); console.log(\`[\${name}] connected\`); const before = await s.unsafe(\`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_roles r ON p.proowner=r.oid WHERE r.rolname = 'caelo_admin';\`); console.log(\`[\${name}] caelo_admin functions=\`, before); await s.unsafe(\`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='caelo_admin') THEN EXECUTE 'GRANT caelo_admin TO CURRENT_USER WITH INHERIT TRUE'; EXECUTE 'GRANT admin_role TO CURRENT_USER WITH INHERIT TRUE'; EXECUTE 'ALTER SCHEMA public OWNER TO admin_role'; EXECUTE 'REASSIGN OWNED BY caelo_admin TO admin_role'; EXECUTE 'DROP OWNED BY caelo_admin'; END IF; END $$;\`); const after = await s.unsafe(\`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_roles r ON p.proowner=r.oid WHERE r.rolname = 'caelo_admin';\`); console.log(\`[\${name}] after functions=\`, after); await s.end(); } await fix('cms_admin', process.env.ADMIN_PG); await fix('cms_public', process.env.PUBLIC_PG); console.log('drained');`;

  // Delete-then-create so we always run with the freshest config.
  await gcloud([
    "run",
    "jobs",
    "delete",
    "caelo-drain-legacy-user",
    "--region",
    region,
    "--project",
    projectId,
    "--quiet",
  ]);
  const create = await gcloud([
    "run",
    "jobs",
    "create",
    "caelo-drain-legacy-user",
    `--image=${adminImg}`,
    "--region",
    region,
    "--project",
    projectId,
    "--service-account",
    `caelo-production-run-sa@${projectId}.iam.gserviceaccount.com`,
    "--network",
    networkRef.split("/").pop() ?? networkRef,
    "--subnet",
    subnetRef.split("/").pop() ?? subnetRef,
    "--vpc-egress=private-ranges-only",
    "--command=bun",
    // ^|^ delimiter form — JS contains commas so we can't use the default.
    // Wrap in async IIFE so top-level `await` in SCRIPT works (sync eval()
    // doesn't support TLA; new Function('return (async () => { ... })()')
    // does, and avoids needing to write SCRIPT to disk).
    `--args=^|^--bun|-e|(new Function('return (async () => { ' + process.env.SCRIPT + ' })()'))()`,
    `--set-env-vars=^|^SCRIPT=${script}|ADMIN_PG=${adminPg}|PUBLIC_PG=${publicPg}`,
    "--max-retries=0",
    "--task-timeout=2m",
    "--quiet",
  ]);
  if (!create.ok) {
    s.stop(yellow(`Drain job create failed: ${create.stderr.trim()} — continuing`));
    return;
  }
  const exec = await gcloud([
    "run",
    "jobs",
    "execute",
    "caelo-drain-legacy-user",
    "--region",
    region,
    "--project",
    projectId,
    "--wait",
  ]);
  if (!exec.ok) {
    s.stop(red(`Drain job failed: ${exec.stderr.trim()}`));
    cancel(
      "Could not drain legacy caelo_admin user. Inspect the Cloud Run Job logs " +
        "(`gcloud logging read 'resource.type=cloud_run_job AND " +
        "resource.labels.job_name=caelo-drain-legacy-user' --project=" +
        projectId +
        "`) and re-run the wizard. Aborting before pulumi-up to avoid the " +
        "predictable pg user-delete failure downstream.",
    );
    process.exit(1);
  }
  s.stop(green("Legacy caelo_admin user drained"));
}

/**
 * Upload the static placeholder so https://<domain>/ shows a friendly
 * "Coming soon" landing instead of GCS's raw NoSuchKey XML. Skipped
 * if anything is already in the bucket root (the static-generator's
 * first publish replaces this transparently).
 */
async function stepUploadStaticPlaceholder(
  installId: string,
  projectId: string,
  domain: string,
): Promise<void> {
  const stepName = `static-placeholder-${projectId}`;
  if (isStepDone(installId, stepName)) {
    log.success(`Static placeholder uploaded ${dim("(checkpointed)")}`);
    return;
  }
  // Resolve bucket name from Pulumi outputs.
  const lsRoot = await gcloud([
    "storage",
    "buckets",
    "list",
    "--project",
    projectId,
    "--filter",
    "name~caelo-production-static",
    "--format=value(name)",
  ]);
  const bucketName = (lsRoot.stdout || "").trim().split(/\s+/)[0];
  if (!bucketName) {
    log.warn(yellow("Static bucket not found; skipping placeholder upload."));
    return;
  }
  // Idempotency: skip if anything is in the bucket root already.
  const existing = await gcloud([
    "storage",
    "ls",
    `gs://${bucketName}/index.html`,
    "--project",
    projectId,
  ]);
  if (existing.ok) {
    log.success(`Static bucket already populated ${dim("(skipping placeholder)")}`);
    markStepDone(installId, stepName, { skipped: "exists" });
    return;
  }

  // Resolve the placeholder asset relative to this file (works in dev
  // from src/ and in the published tarball from dist/).
  const here = new URL(import.meta.url).pathname;
  const candidates = [
    join(here, "..", "..", "..", "static", "welcome.html"),
    join(here, "..", "..", "..", "..", "static", "welcome.html"),
  ];
  let html = "";
  for (const path of candidates) {
    if (existsSync(path)) {
      html = readFileSync(path, "utf8");
      break;
    }
  }
  if (!html) {
    log.warn(yellow("welcome.html template not found; skipping placeholder upload."));
    return;
  }
  // Substitute the admin URL.
  html = html.replaceAll("{{ADMIN_URL}}", `https://admin.${domain}`);

  const s = spinner();
  s.start(`Uploading welcome page → gs://${bucketName}/index.html`);
  // Pipe via stdin so we don't write a temp file.
  const { spawn } = await import("node:child_process");
  const upload = await new Promise<{ ok: boolean; stderr: string }>((resolve) => {
    const child = spawn(
      "gcloud",
      [
        "storage",
        "cp",
        "--content-type",
        "text/html; charset=utf-8",
        "--cache-control",
        "no-cache, max-age=60",
        "-",
        `gs://${bucketName}/index.html`,
        "--project",
        projectId,
      ],
      { stdio: ["pipe", "inherit", "pipe"], env: gcloudEnv() },
    );
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("close", (code) => resolve({ ok: code === 0, stderr }));
    child.stdin.write(html);
    child.stdin.end();
  });
  if (!upload.ok) {
    s.stop(red(`Upload failed: ${upload.stderr.trim()}`));
    return;
  }
  s.stop(green(`Welcome page live at https://${domain}/`));
  markStepDone(installId, stepName, { bucket: bucketName });
}

/** The install's Pulumi outputs, as the `pulumi-up` step recorded them. */
async function recordedStackOutputs(
  installId: string,
  projectId: string,
): Promise<Record<string, unknown>> {
  const payload = (await import("../install-state.js")).getStepPayload<{
    outputs: Record<string, unknown>;
  }>(installId, `pulumi-up-${projectId}`);
  return payload?.outputs ?? {};
}

/** The stack's `dnsRecordsRequiredOut`, as records. */
function stackDnsRecords(outputs: Record<string, unknown>): InstallDnsRecord[] {
  return Array.isArray(outputs.dnsRecordsRequiredOut)
    ? (outputs.dnsRecordsRequiredOut as InstallDnsRecord[])
    : [];
}

const ADAPTER_RECORD_TYPES = new Set<string>(["A", "AAAA", "CNAME", "TXT"]);

/**
 * `gcp`: make the "set now" DNS records real through the DNS adapter
 * (Cloudflare API, or print + poll for a manual registrar) before the
 * certificate wait, which needs them. The main-domain records that switch a
 * live site are never applied here — the summary lists them for go-live.
 * Idempotent: a finished step is skipped on re-runs.
 */
async function stepGcpDnsRecords(
  installId: string,
  opts: { nonInteractive: boolean; onPhase: (phase: string, detail?: string) => void },
): Promise<void> {
  const meta = readMetadata(installId);
  if (!meta?.projectId) return;
  const stepName = `dns-${meta.projectId}`;
  if (isStepDone(installId, stepName)) return;
  opts.onPhase("Setting up DNS");
  const records = stackDnsRecords(await recordedStackOutputs(installId, meta.projectId));
  if (records.length === 0) {
    cancel(
      "The stack reported no DNS records (dnsRecordsRequiredOut). Re-run the installer to refresh its outputs.",
    );
    process.exit(1);
  }
  const { setNow, atGoLive } = groupDnsRecords(records, meta.domain);
  if (atGoLive.length > 0) {
    log.warn(
      yellow(
        `Not touching ${meta.domain} itself: its records switch a live website to Caelo and are listed at the end for go-live.`,
      ),
    );
  }
  const toApply = setNow.filter((r): r is InstallDnsRecord & { type: DnsRecord["type"] } =>
    ADAPTER_RECORD_TYPES.has(r.type),
  );
  const adapter = await pickDnsAdapter({
    domain: meta.domain,
    nonInteractive: opts.nonInteractive,
  });
  log.info(`DNS adapter: ${bold(adapter.name)}`);
  opts.onPhase(
    "Waiting for DNS",
    `Set at your registrar: ${toApply.map((r) => `${r.type} ${r.hostname} → ${r.value}`).join("; ")}`,
  );
  try {
    await adapter.applyRecords(
      toApply.map((r) => ({ hostname: r.hostname, type: r.type, value: r.value })),
    );
    markStepDone(installId, stepName, { adapter: adapter.name });
  } catch (e) {
    log.warn(
      yellow(`DNS records not confirmed yet: ${e instanceof Error ? e.message : String(e)}`),
    );
    log.warn(`Set them at your registrar, then re-run ${bold(selfCommand())} to resume.`);
    cancel("Stopped at the DNS step.");
    process.exit(1);
  }
}

/**
 * @param interactive - whether this run may ask the operator (the Owner
 *   sign-in setup, #1827); never in the install job, whose output is a log
 */
async function stepFinalize(
  installId: string,
  setupLink: "print" | "secret",
  interactive: boolean,
): Promise<void> {
  const meta = readMetadata(installId);
  if (!meta?.projectId) return;
  const outputs = await recordedStackOutputs(installId, meta.projectId);
  const provider = String(outputs.providerOut ?? "gcp");
  const adminDomainOut = String(outputs.adminDomainOut ?? `admin.${meta.domain}`);
  const adminCloudRunUrl = String(outputs.adminCloudRunUrlOut ?? "");

  // v0.3.15 — On gcp-firebase, the admin DomainMapping is opt-in
  // (`provisionAdminDomain=true` after Search Console verification);
  // without it, `admin.<domain>` doesn't resolve and the setup link must
  // point at the Cloud Run-generated *.run.app URL.
  const adminBase = provider === "gcp-firebase" ? adminCloudRunUrl : `https://${adminDomainOut}`;
  if (adminBase === "") {
    cancel("The stack reported no admin URL. Re-run the installer to refresh its outputs.");
    process.exit(1);
  }
  if (!meta.region) throw new Error(`install.json of ${installId} records no region.`);
  // #1476 — the token and its link: minted now so its 24 hours start with
  // this summary, stored for the admin and for `status --project`. #696 — the
  // install job's output lands in Cloud Logging, so the link is printed only
  // when this runs in the operator's terminal.
  const issued = await issueOwnerSetup(
    gcloud,
    { projectId: meta.projectId, region: meta.region },
    adminBase,
  );
  if (!issued.ok) {
    cancel(`Could not store the Owner setup link: ${issued.error}`);
    process.exit(1);
  }
  const setupLinkLine =
    setupLink === "print"
      ? `     ${cyan(issued.link)}  ${dim(`(valid until ${issued.expiresAt})`)}`
      : `     ${dim(`(shown in your Cloud Shell terminal; or, from any terminal: ${selfCommand("status", "--project", meta.projectId)})`)}`;

  // #1827 — an Owner outside the project's Google organisation cannot pass
  // IAP's built-in sign-in, so the link above would lead to "You don't have
  // access". In the operator's terminal the sign-in client is set up now; in
  // the install job the launcher does it (gcp-install-job.ts showResult).
  const signInLines =
    setupLink === "print"
      ? await ownerSignInStep({
          target:
            provider === "gcp-firebase"
              ? { provider: "gcp-firebase", projectId: meta.projectId, region: meta.region }
              : { provider: "gcp", projectId: meta.projectId, domain: meta.domain },
          ownerEmail: meta.ownerEmail,
          prompts: interactive ? terminalSignInPrompts() : null,
        })
      : [];

  // Both providers report their records in `dnsRecordsRequiredOut`; the
  // summary lists them in two groups so the main-domain records that take a
  // live site offline are not set during the install (dns/groups.ts). On gcp
  // the "set now" group was already applied before the certificate wait.
  const dnsRecords = stackDnsRecords(outputs);
  const groups = groupDnsRecords(dnsRecords, meta.domain);
  const dnsLines: string[] = [];
  if (dnsRecords.length > 0) {
    dnsLines.push("", bold(`DNS records for ${meta.domain}:`));
    dnsLines.push(...formatDnsRecordGroups(groups, meta.domain).map((l) => `  ${l}`));
    if (groups.atGoLive.length > 0) {
      dnsLines.push(
        provider === "gcp-firebase"
          ? `    ${dim("Firebase Hosting issues TLS for the main domain itself once its records point at it.")}`
          : `    ${dim(`The certificate for ${meta.domain} is issued after the switch (15-60 min of HTTPS errors on it).`)}`,
      );
    }
  }

  const adminNote: string[] =
    provider === "gcp-firebase"
      ? [
          "",
          bold("Admin custom domain (admin.<domain>):"),
          `  Not configured — using the Cloud Run URL above.`,
          `  To bind ${cyan(`admin.${meta.domain}`)}, run`,
          `  ${dim(selfCommand("admin-domain", "enable"))}`,
          `  (it walks you through the one-time Search Console verification, prints the DNS record and waits for the certificate).`,
        ]
      : [];
  // #1330 — staging is served by its own gateway on every GCP install; the
  // records it needs were printed by the staging gateway step above.
  adminNote.push(
    "",
    bold("Protected staging site:"),
    `  ${cyan(installStagingHost(meta))} is served by the staging gateway behind the staging gate,`,
    "  once the staging gateway step above reported ready and the DNS record it printed",
    "  (also under Settings → Updates) points at it.",
    `  To turn on password protection and print the staging login once, run`,
    `  ${dim(selfCommand("staging-domain", "enable"))}`,
    "  The host serves pages after the first Stage.",
  );

  note(
    [
      green(`✓ ${meta.domain} provisioned.`),
      ...dnsLines,
      "",
      bold("Next steps:"),
      `  1. Owner setup — open in your browser (sign in with ${meta.ownerEmail}):`,
      setupLinkLine,
      ...signInLines.map((l) => `     ${yellow(l)}`),
      `  2. AI provider — visit ${cyan(`${adminBase}/settings/ai`)} and paste your Anthropic API key`,
      `     (encrypted under the project KEK and stored in the database, no env vars).`,
      `  3. Optional: connect Claude Code or another MCP client — at ${cyan(`${adminBase}/settings/mcp`)}`,
      `     click ${bold("New token")} (scope ${bold("chat")}: Caelo's AI does the work; ${bold("admin")}: your agent drives Caelo's tools),`,
      "     copy the bearer (shown once) and run the `claude mcp add` command the page shows.",
      "     The admin is behind Google IAP, so run `gcloud auth application-default login` once on that machine.",
      `     Details: ${cyan("https://caelo-cms.com/docs/mcp/")}`,
      ...adminNote,
      "",
      bold("Lifecycle commands:"),
      `  ${dim(selfCommand("status"))}   — health check, and the exact upgrade command once a new release is out`,
      `  ${dim(selfCommand("destroy"))}  — tear everything down (irreversible)`,
      `  New releases: ${cyan(`${adminBase}/settings/updates`)} shows the exact upgrade command for this install.`,
    ].join("\n"),
    "Done",
  );
  void homedir; // unused-import guard
  void readFileSync;
}

// kleur unused-import guard for the yellow color helper kept for future warnings.
void yellow;
