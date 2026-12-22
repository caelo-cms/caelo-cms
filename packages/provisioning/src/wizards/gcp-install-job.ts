// SPDX-License-Identifier: MPL-2.0

/**
 * The operator's side of a job-mode GCP install (epic #696, Phase 3;
 * install-job.ts has the design): start the install job after the
 * identity-bound bootstrap, attach to one that runs, or show one that
 * finished — and tail it until it is done.
 *
 * Runs in the operator's terminal with the operator's gcloud login; never
 * in the job itself.
 */

import { CAELO_VERSION } from "@caelo-cms/shared";
import { cancel, confirm, isCancel, log, note } from "@clack/prompts";
import { bold, cyan, dim, green, red, yellow } from "kleur/colors";
import { formatDnsRecordGroups, groupDnsRecords } from "../dns/groups.js";
import { activeAccount, gcloud } from "../gcloud.js";
import type { GcloudRunner, Sleep } from "../gcloud-retry.js";
import { realSleep } from "../gcloud-retry.js";
import { GCP_STACK_ENV } from "../gcp-names.js";
import { googleSignInTarget, ownerSignInStep } from "../google-sign-in.js";
import { onTerminal, terminalSignInPrompts } from "../google-sign-in-prompts.js";
import { adminHostLines, catchAllLines, stagingHostLines } from "../install-hosts.js";
import {
  acquireLaunchLock,
  claimInstallJobStatus,
  decideInstallJob,
  describeExecution,
  INSTALL_CLOUDFLARE_TOKEN_SECRET,
  INSTALL_JOB_NAME,
  INSTALL_SETUP_LINK_SECRET,
  type InstallJobDecision,
  type InstallJobStatus,
  opsImageRef,
  readExecutionLogs,
  readInstallJobStatus,
  readRecordedStackOutputs,
  readSetupLink,
  recordedDnsRecords,
  startInstallJob,
  storeInstallSecretValue,
} from "../install-job.js";
import {
  currentMetadata,
  forgetCachedState,
  type InstallMetadata,
  installRoot,
  installStagingHost,
  readLocalMetadata,
  readMetadata,
} from "../install-state.js";
import {
  attachedInstallVersionProblem,
  installRecordFromManifest,
  recordLaunchRelease,
} from "../install-version.js";
import { readDeployedOwnerMismatch } from "../operator-access.js";
import { recordOwnerEmail, resolveResumedOwnerEmail, sameOwnerEmail } from "../owner-email.js";
import { issueOwnerSetup } from "../owner-setup-token.js";
import { fetchVerifiedReleaseManifest } from "../release-manifest.js";
import { selfCommand } from "../self-command.js";
import { attachInstall } from "../state-attach.js";
import { hasLocalPulumiState, opsBucketName } from "../state-backend.js";
import { GcsStateStore, realSyncGcloud, type SyncGcloud } from "../state-store.js";
import { requestedBillingProblem } from "./gcp-billing.js";
import { promptProjectId } from "./gcp-prompts.js";

/** Side effects of the tail loop, injectable for tests. */
export interface TailDeps {
  readonly run: GcloudRunner;
  readonly syncRun: SyncGcloud;
  readonly sleep: Sleep;
  readonly print: (line: string) => void;
  /** Poll interval in ms. */
  readonly intervalMs: number;
}

const realTailDeps: TailDeps = {
  run: gcloud,
  syncRun: realSyncGcloud,
  sleep: realSleep,
  print: (line) => process.stdout.write(`${line}\n`),
  intervalMs: 5_000,
};

/**
 * Read the bucket's status and the execution's live state, then decide
 * whether the install job runs (again), is followed, or is done.
 *
 * A finished install is done only while it still is what install.json
 * records: its setup link in Secret Manager, and the Owner email install.json
 * names admitted by the deployed operator-access job. A corrected Owner email
 * (owner-email.ts) is applied by the job, so it runs again until the address
 * is deployed — also after a run that recorded the change and stopped before
 * starting the job.
 *
 * @param target.ownerEmail - install.json's Owner email
 */
export async function decideInstallRun(
  run: GcloudRunner,
  syncRun: SyncGcloud,
  target: { projectId: string; region: string; ownerEmail: string },
): Promise<InstallJobDecision> {
  const { projectId, region } = target;
  const status = readInstallJobStatus(opsBucketName(projectId), syncRun);
  const live =
    status && status.state === "running"
      ? await describeExecution(run, { projectId, region, execution: status.execution })
      : null;
  const decision = decideInstallJob(status, live);
  if (decision.kind !== "done") return decision;
  // A finished install whose setup link is gone from Secret Manager (deleted
  // or disabled since) runs again: the job's last step stores it anew.
  if ((await readSetupLink(run, projectId)) === null) {
    return {
      kind: "start",
      previous: decision.status,
      why: `the install finished, but its Owner setup link is no longer in Secret Manager (${INSTALL_SETUP_LINK_SECRET}); a new run stores it again`,
    };
  }
  const owner = await readDeployedOwnerMismatch(run, { ...target, env: GCP_STACK_ENV });
  if (owner !== null) {
    return {
      kind: "start",
      previous: decision.status,
      why: `the Owner email ${target.ownerEmail} is not applied yet (${owner}); a new run applies it`,
    };
  }
  return decision;
}

/** At most this many polls after the job finished, to catch late log lines. */
const DRAIN_POLLS = 12;
/** ...stopping early after this many polls in a row brought nothing new. */
const DRAIN_QUIET_POLLS = 3;

/** How a tail ended. */
export type TailOutcome =
  | { readonly kind: "succeeded" }
  | { readonly kind: "failed"; readonly status: InstallJobStatus | null; readonly why: string };

/**
 * Follow one execution: print its log lines as Cloud Logging receives
 * them and each phase change from the status document, until the job
 * records `succeeded` / `failed` or the execution ends without doing so.
 */
export async function tailInstallJob(
  target: { projectId: string; region: string; execution: string },
  deps: TailDeps = realTailDeps,
): Promise<TailOutcome> {
  const bucket = opsBucketName(target.projectId);
  const seen = new Set<string>();
  let cursor: string | null = null;
  let lastPhase = "";
  const flush = async (): Promise<number> => {
    const logs = await readExecutionLogs(deps.run, target, cursor, seen);
    cursor = logs.cursor;
    for (const line of logs.lines) deps.print(line);
    return logs.lines.length;
  };
  // Cloud Logging ingests asynchronously: the bucket can say "done" before
  // the job's last lines (its summary, the go-live DNS records) are
  // queryable. Keep reading until a few polls in a row bring nothing new,
  // for at most DRAIN_POLLS polls.
  const drain = async (): Promise<void> => {
    let quiet = 0;
    for (let i = 0; i < DRAIN_POLLS && quiet < DRAIN_QUIET_POLLS; i++) {
      await deps.sleep(deps.intervalMs);
      quiet = (await flush()) === 0 ? quiet + 1 : 0;
    }
  };
  for (let tick = 0; ; tick++) {
    await flush();
    const status = readInstallJobStatus(bucket, deps.syncRun);
    const ours = status?.execution === target.execution ? status : null;
    if (ours && ours.phase !== lastPhase) {
      lastPhase = ours.phase;
      deps.print(bold(cyan(`==> ${ours.phase}`)) + (ours.detail ? `\n    ${ours.detail}` : ""));
    }
    if (ours?.state === "succeeded") {
      await drain();
      return { kind: "succeeded" };
    }
    if (ours?.state === "failed") {
      await drain();
      return { kind: "failed", status: ours, why: ours.detail ?? `stopped at "${ours.phase}"` };
    }
    // The job writes its status as it goes; an execution that died (out of
    // memory, task timeout, cancelled) can't. Check it every few polls.
    if (tick % 6 === 5) {
      const live = await describeExecution(deps.run, target);
      if (live !== "running") {
        await drain();
        const final = readInstallJobStatus(bucket, deps.syncRun);
        if (final?.execution === target.execution && final.state === "succeeded") {
          return { kind: "succeeded" };
        }
        return {
          kind: "failed",
          status: final,
          why:
            final?.execution === target.execution && final.state === "failed"
              ? (final.detail ?? `stopped at "${final.phase}"`)
              : `execution ${target.execution} ended (${live}) without recording a result`,
        };
      }
    }
    await deps.sleep(deps.intervalMs);
  }
}

/** Where the job's full logs are, for every message that sends the operator there. */
function logsHint(projectId: string, region: string): string {
  return `gcloud run jobs executions list --job=${INSTALL_JOB_NAME} --region=${region} --project=${projectId}`;
}

/**
 * What the terminal says before it hands the install to the job (#822): the
 * tab may close, and the one command that shows where the install stands
 * from any terminal.
 */
export function handoffLines(projectId: string): string[] {
  return [
    bold(yellow("You may close this tab now.")),
    "The install keeps running in your Google Cloud project. To see where it stands",
    "(phase, DNS records, admin URL, Owner setup link), run this in any terminal",
    "signed in to gcloud:",
    "",
    `  ${bold(cyan(selfCommand("status", "--project", projectId)))}`,
  ];
}

/** Print {@link handoffLines}, highlighted. */
function announceHandoff(projectId: string): void {
  note(handoffLines(projectId).join("\n"), "The install runs on its own from here");
}

/** Name the job being followed; exit 130 on Ctrl-C with the way back. */
function announceFollowing(projectId: string, execution: string): void {
  log.info(
    `The install runs in your project as Cloud Run job ${bold(INSTALL_JOB_NAME)} (execution ${dim(execution)}).`,
  );
  process.once("SIGINT", () => {
    process.stdout.write(
      `\nStopped following. The install keeps running in ${projectId}; to see where it stands: ${selfCommand("status", "--project", projectId)}\n`,
    );
    process.exit(130);
  });
}

/**
 * Tail `execution` and finish the terminal side: the result, or a failure that says what next.
 *
 * @param interactive - whether the result may ask the operator ({@link showResult})
 */
async function followToTheEnd(
  meta: InstallMetadata,
  execution: string,
  interactive: boolean,
): Promise<void> {
  const projectId = meta.projectId ?? "";
  const region = meta.region ?? "";
  announceFollowing(projectId, execution);
  const outcome = await tailInstallJob({ projectId, region, execution });
  if (outcome.kind === "succeeded") {
    await showResult(meta, interactive);
    return;
  }
  log.error(red(`The install job failed: ${outcome.why}`));
  log.warn(
    [
      `Fix the cause, then run the installer again — it starts a new run that resumes where this one stopped.`,
      `Full logs: ${logsHint(projectId, region)}`,
    ].join("\n"),
  );
  cancel("Install not finished.");
  process.exit(1);
}

/**
 * The finished install: the Owner setup link (from Secret Manager) and next steps.
 *
 * @param interactive - whether this run may ask the operator: an Owner who
 *   could not sign in is offered the Google sign-in setup (#1827)
 */
async function showResult(meta: InstallMetadata, interactive: boolean): Promise<void> {
  const projectId = meta.projectId ?? "";
  const link = await readSetupLink(gcloud, projectId);
  if (!link) {
    // decide() starts a new run when the link is missing; getting here means
    // it vanished in between.
    cancel(
      `The Owner setup link disappeared from Secret Manager (${INSTALL_SETUP_LINK_SECRET} in ${projectId}) just now. Run the installer again; it runs the job once more to store it.`,
    );
    process.exit(1);
  }
  const adminBase = new URL(link).origin;
  // #1476 — this run may come days after the install: a link past its 24 hours
  // is replaced here instead of being shown again.
  if (!meta.region) throw new Error(`install.json of ${meta.installId} records no region.`);
  const issued = await issueOwnerSetup(gcloud, { projectId, region: meta.region }, adminBase);
  if (!issued.ok) {
    cancel(`Could not store the Owner setup link: ${issued.error}`);
    process.exit(1);
  }
  // #1827 — an Owner outside the project's Google organisation cannot pass
  // IAP's built-in sign-in, so the link below would lead to "You don't have
  // access". This is the operator's terminal (the job's output is a log), so
  // the sign-in client is set up here, also on a later run of the installer.
  const signInTarget = googleSignInTarget(meta);
  const signInLines = signInTarget.ok
    ? await ownerSignInStep({
        target: signInTarget.value,
        ownerEmail: meta.ownerEmail,
        prompts: interactive && onTerminal() ? terminalSignInPrompts() : null,
      })
    : [];
  // The records from the stack's outputs, as the pulumi-up step recorded
  // them — not from the log, which a re-run after the install no longer shows.
  // Uncached: this process may hold progress.json from before the job ran.
  const records = recordedDnsRecords(readRecordedStackOutputs(projectId, realSyncGcloud));
  const dnsLines =
    records.length > 0
      ? [
          "",
          bold(`DNS records for ${meta.domain}:`),
          ...formatDnsRecordGroups(groupDnsRecords(records, meta.domain), meta.domain).map(
            (l) => `  ${l}`,
          ),
        ]
      : [];
  // The staging host is not in the stack's outputs: the job recorded its
  // records, or why it could not set it up, in its status document.
  const status = readInstallJobStatus(opsBucketName(projectId), realSyncGcloud);
  const hostLines = [
    "",
    ...stagingHostLines(
      {
        host: installStagingHost(meta),
        records: status?.dnsRecords ?? [],
        problem: status?.stagingProblem ?? null,
      },
      projectId,
    ),
    "",
    ...adminHostLines({ provider: meta.provider, domain: meta.domain, adminUrl: adminBase }),
    "",
    ...catchAllLines(meta.domain),
  ];
  note(
    [
      green(`✓ ${meta.domain} is installed.`),
      ...dnsLines,
      ...hostLines,
      "",
      bold("Next steps:"),
      `  1. Owner setup — open in your browser (sign in with ${meta.ownerEmail}):`,
      `     ${cyan(issued.link)}  ${dim(`(valid until ${issued.expiresAt})`)}`,
      ...signInLines.map((l) => `     ${yellow(l)}`),
      `  2. AI provider — visit ${cyan(`${adminBase}/settings/ai`)} and paste your Anthropic API key.`,
      `  3. Set the go-live DNS records above once your new site is published`,
      `     (the admin lists them too, at ${cyan(`${adminBase}/settings/domains`)}).`,
      "",
      bold("Later:"),
      `  New releases: ${cyan(`${adminBase}/settings/updates`)} shows how to install them.`,
      `  Manage the install from any machine: ${dim(selfCommand("attach", "--project", projectId))}`,
    ].join("\n"),
    "Done",
  );
}

/**
 * After the bootstrap (gcp.ts, job mode): pin the release, start the job —
 * or attach to / show the one already there — and follow it.
 *
 * @param opts.version - `--version` (#1558), already settled by the wizard:
 *   the release the job runs and, on a new install, deploys. Default: the
 *   release this CLI belongs to.
 */
export async function launchInstallJob(opts: {
  installId: string;
  projectId: string;
  region: string;
  provisionerEmail: string;
  nonInteractive: boolean;
  version?: string;
}): Promise<void> {
  const { installId, projectId, region } = opts;
  const meta = readMetadata(installId);
  if (!meta) throw new Error(`No install.json for install '${installId}'.`);
  const target = { projectId, region, ownerEmail: meta.ownerEmail };
  const decision = await decideInstallRun(gcloud, realSyncGcloud, target);
  if (decision.kind === "attach") {
    announceHandoff(projectId);
    await followToTheEnd(meta, decision.status.execution, !opts.nonInteractive);
    return;
  }
  if (decision.kind === "done") {
    await showResult(meta, !opts.nonInteractive);
    return;
  }
  if (decision.previous) {
    log.warn(yellow(`The install needs another run: ${decision.why}.`));
    if (!opts.nonInteractive) {
      const again = await confirm({
        message: "Start the install job again? It resumes where the last run stopped.",
        initialValue: true,
      });
      if (isCancel(again) || !again) {
        cancel("Not started.");
        process.exit(0);
      }
    }
  }

  // The release to install (`--version`, else the one this CLI belongs to),
  // verified against Caelo's release workflow identity: its manifest pins
  // the ops image the job runs and, for a new install, the admin, gateway
  // and MCP-Auth-Proxy images it deploys.
  const version = opts.version ?? CAELO_VERSION;
  const verified = await fetchVerifiedReleaseManifest(version);
  if (!verified.ok) {
    cancel(`Could not verify release v${version}: ${verified.error.message}`);
    process.exit(1);
  }
  const { digests } = verified.manifest;
  const record = installRecordFromManifest(verified.manifest);
  if (!record.ok) {
    cancel(record.error);
    process.exit(1);
  }

  // One launcher at a time decides and starts: two terminals resuming the
  // same install would otherwise both start an execution before either
  // recorded it. Under the lock the decision is taken again, and only the
  // launcher that starts the job records its release.
  const bucket = opsBucketName(projectId);
  let release: () => void;
  try {
    release = acquireLaunchLock(bucket, realSyncGcloud);
  } catch (e) {
    cancel(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  let execution: string;
  try {
    const now = await decideInstallRun(gcloud, realSyncGcloud, target);
    if (now.kind !== "start") {
      release();
      if (now.kind === "attach") {
        announceHandoff(projectId);
        await followToTheEnd(meta, now.status.execution, !opts.nonInteractive);
      } else await showResult(meta, !opts.nonInteractive);
      return;
    }
    // #1558 — the release the job deploys, recorded from the bucket as it is
    // now: another launcher may have recorded one, or an earlier job taken
    // the install past its first `pulumi up`, since this process read it.
    const recorded = recordLaunchRelease(installId, projectId, opts.version, record);
    if (!recorded.ok) {
      release();
      cancel(recorded.error);
      process.exit(1);
    }
    // Automatic DNS in the job (dns/cloudflare.ts) when this shell has a
    // Cloudflare token: it goes to Secret Manager and is mounted into the
    // job as CLOUDFLARE_API_TOKEN — never into the job definition or args.
    const cloudflareToken = process.env.CLOUDFLARE_API_TOKEN ?? "";
    if (cloudflareToken !== "") {
      const stored = await storeInstallSecretValue(
        gcloud,
        { projectId, region },
        INSTALL_CLOUDFLARE_TOKEN_SECRET,
        cloudflareToken,
      );
      if (!stored.ok) {
        release();
        cancel(`Could not hand CLOUDFLARE_API_TOKEN to the install job: ${stored.error}`);
        process.exit(1);
      }
      log.info(
        `DNS: the job sets the records through Cloudflare (token stored in Secret Manager as ${INSTALL_CLOUDFLARE_TOKEN_SECRET}).`,
      );
    }
    announceHandoff(projectId);
    const started = await startInstallJob(gcloud, {
      projectId,
      region,
      serviceAccount: opts.provisionerEmail,
      image: opsImageRef(digests.ops),
      cloudflareToken: cloudflareToken !== "",
    });
    if (!started.ok) {
      release();
      cancel(`Could not start the install job: ${started.error}`);
      process.exit(1);
    }
    execution = started.execution;
    const at = new Date().toISOString();
    // The execution is already running and writes its own status; this
    // record only lands if it hasn't yet (claimInstallJobStatus).
    claimInstallJobStatus(
      bucket,
      {
        statusVersion: 1,
        installId,
        execution,
        state: "running",
        phase: "Starting the install job",
        // The release the job runs (its own record says the same).
        caeloVersion: version,
        startedAt: at,
        updatedAt: at,
      },
      realSyncGcloud,
    );
  } catch (e) {
    release();
    throw e;
  }
  release();
  await followToTheEnd(meta, execution, !opts.nonInteractive);
}

/** What {@link prepareJobModeInstall} found for the project. */
export type JobModePreparation =
  | { readonly kind: "new"; readonly projectId: string }
  | { readonly kind: "existing"; readonly meta: InstallMetadata }
  | { readonly kind: "handled" };

/**
 * Before any other prompt in job mode: the project comes first, because a
 * Cloud Shell session opened by the button starts with an empty home
 * directory — everything known about an install is in its project. An
 * install whose state is there is attached; one whose job is running is
 * followed and one whose job finished is shown, without re-running the
 * bootstrap. Otherwise the wizard continues (new install, or a re-run of an
 * unfinished bootstrap).
 *
 * @param opts.version - `--version` (#1558): refused before following or
 *   showing a job that installs another release, since neither path reaches
 *   the wizard's own check.
 * @param opts.billingAccountId - `--billing-account` (#1580): refused the
 *   same way when the project is linked to another billing account.
 * @param opts.ownerEmail - `--owner-email`: corrects an existing install's
 *   Owner email (owner-email.ts); without it the operator is asked, with the
 *   recorded address prefilled. A change runs the job again, which applies
 *   it; while a run is in progress it is refused.
 */
export async function prepareJobModeInstall(opts: {
  projectId?: string;
  version?: string;
  billingAccountId?: string;
  ownerEmail?: string;
  nonInteractive?: boolean;
}): Promise<JobModePreparation> {
  const account = await activeAccount();
  if (!account) {
    cancel(
      "No active gcloud account. Run `gcloud auth login` (in Cloud Shell: the first step of the tutorial), then re-run.",
    );
    process.exit(2);
  }
  log.info(`gcloud auth: ${bold(account)}`);
  const projectId = opts.projectId ?? (await promptProjectId("my-caelo-site"));
  const bucket = opsBucketName(projectId);
  let existing: string | null;
  try {
    existing = new GcsStateStore(bucket, "/nonexistent", realSyncGcloud).peek("install.json");
  } catch (e) {
    cancel(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  if (existing === null) return { kind: "new", projectId };

  const attached = attachInstall(projectId, {
    run: realSyncGcloud,
    rootFor: installRoot,
    hasLocalState: hasLocalPulumiState,
  });
  if (!attached.ok) {
    cancel(attached.error);
    process.exit(1);
  }
  const local = readLocalMetadata(attached.installId);
  if (!local) throw new Error(`attach wrote no install.json for ${attached.installId}`);
  let meta = currentMetadata(local);
  log.success(`Found install ${bold(meta.installId)} (${meta.domain}) in ${projectId}.`);
  const owner = { requested: opts.ownerEmail, nonInteractive: opts.nonInteractive ?? false };
  // No region recorded: the bootstrap stopped before it, so no job ever ran.
  if (!meta.region) {
    const changed = await resolveResumedOwnerEmail(meta, owner);
    return { kind: "existing", meta: changed ? recordOwnerEmail(meta.installId, changed) : meta };
  }
  const region = meta.region;
  let decision = await decideInstallRun(gcloud, realSyncGcloud, {
    projectId,
    region,
    ownerEmail: meta.ownerEmail,
  });
  if (decision.kind === "attach" || decision.kind === "done") {
    const problem =
      attachedInstallVersionProblem(opts.version, meta.releaseVersion) ??
      (await requestedBillingProblem(projectId, opts.billingAccountId));
    if (problem) {
      cancel(problem);
      process.exit(1);
    }
  }
  if (decision.kind === "attach") {
    // Followed without asking: a running job applies the address it read.
    if (opts.ownerEmail !== undefined && !sameOwnerEmail(opts.ownerEmail, meta.ownerEmail)) {
      refuseOwnerChangeDuringRun(meta, opts.ownerEmail, decision.status.execution);
    }
    announceHandoff(projectId);
    await followToTheEnd(meta, decision.status.execution, !owner.nonInteractive);
    return { kind: "handled" };
  }
  // A finished install too: a wrong address only shows once the install is
  // done and nobody gets through its sign-in.
  const changed = await resolveResumedOwnerEmail(meta, owner);
  if (changed) ({ meta, decision } = await recordOwnerEmailForJob(meta, changed, region));
  if (decision.kind === "done") {
    await showResult(meta, !owner.nonInteractive);
    return { kind: "handled" };
  }
  return { kind: "existing", meta };
}

/**
 * Stop a change of Owner email while an install run is in progress: the job
 * read install.json when it started, applies the address it read and writes
 * install.json back when it records its release, which would undo the
 * change.
 */
function refuseOwnerChangeDuringRun(
  meta: InstallMetadata,
  requested: string,
  execution: string,
): never {
  cancel(
    `An install run is in progress (execution ${execution}); it applies the Owner email it started with, ${meta.ownerEmail}. Nothing was changed. Wait until it has finished (${selfCommand("status", "--project", meta.projectId ?? "<gcp-project-id>")} shows where it stands), then run the installer again with --owner-email ${requested}.`,
  );
  process.exit(1);
}

/**
 * Record a corrected Owner email of an install the job may be running for,
 * under the job's launch lock so that no run starts in between (see
 * {@link refuseOwnerChangeDuringRun}), and decide again: the finished
 * install now needs a run that applies the address.
 *
 * @returns the metadata as now recorded and the decision after the change
 */
async function recordOwnerEmailForJob(
  meta: InstallMetadata,
  ownerEmail: string,
  region: string,
): Promise<{ meta: InstallMetadata; decision: InstallJobDecision }> {
  const projectId = meta.projectId ?? "";
  let release: () => void;
  try {
    release = acquireLaunchLock(opsBucketName(projectId), realSyncGcloud);
  } catch (e) {
    cancel(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
  let outcome:
    | { kind: "running"; execution: string }
    | { kind: "recorded"; meta: InstallMetadata; decision: InstallJobDecision };
  try {
    const now = await decideInstallRun(gcloud, realSyncGcloud, {
      projectId,
      region,
      ownerEmail: meta.ownerEmail,
    });
    if (now.kind === "attach") {
      outcome = { kind: "running", execution: now.status.execution };
    } else {
      // Over install.json as the bucket holds it now: a run may have
      // finished and recorded its release since this process read it.
      forgetCachedState(meta.installId);
      const recorded = recordOwnerEmail(meta.installId, ownerEmail);
      outcome = {
        kind: "recorded",
        meta: recorded,
        decision: await decideInstallRun(gcloud, realSyncGcloud, { projectId, region, ownerEmail }),
      };
    }
  } finally {
    release();
  }
  if (outcome.kind === "running") refuseOwnerChangeDuringRun(meta, ownerEmail, outcome.execution);
  return outcome;
}

/** The command that follows or resumes the install in `meta`'s project, on any machine. */
export function installerCommand(meta: Pick<InstallMetadata, "provider" | "projectId">): string {
  return selfCommand(
    "--provider",
    meta.provider,
    "--install-job",
    "--project-id",
    meta.projectId ?? "<gcp-project-id>",
  );
}

/** How the install job stands: what the bucket records and what that means. */
export interface InstallJobView {
  readonly status: InstallJobStatus;
  readonly decision: InstallJobDecision;
}

/**
 * What the bucket records about the install job and, for a run that claims
 * to be running, whether its execution still is. Null when the install
 * never used the job.
 */
export async function readInstallJobView(
  meta: Pick<InstallMetadata, "projectId" | "region">,
  deps: { run: GcloudRunner; syncRun: SyncGcloud },
): Promise<InstallJobView | null> {
  if (!meta.projectId || !meta.region) return null;
  const status = readInstallJobStatus(opsBucketName(meta.projectId), deps.syncRun);
  if (!status) return null;
  const live =
    status.state === "running"
      ? await describeExecution(deps.run, {
          projectId: meta.projectId,
          region: meta.region,
          execution: status.execution,
        })
      : null;
  return { status, decision: decideInstallJob(status, live) };
}

/** {@link InstallJobView} as `status` prints it, with the command that goes on from there. */
export function installJobViewLines(
  view: InstallJobView,
  meta: Pick<InstallMetadata, "provider" | "projectId">,
): string[] {
  const { status, decision } = view;
  const lines = [
    `Install job: ${status.state} — ${status.phase} ${dim(`(v${status.caeloVersion}, execution ${status.execution}, updated ${status.updatedAt})`)}`,
  ];
  if (status.detail) lines.push(`  ${status.detail}`);
  if (decision.kind === "attach") {
    lines.push(`  Follow it live: ${installerCommand(meta)}`);
  } else if (decision.kind === "start") {
    lines.push(
      `  Not finished (${decision.why}). Resume it where this run stopped: ${installerCommand(meta)}`,
    );
  }
  return lines;
}

/**
 * `status`'s view of the install job as text. Empty when the install never
 * used the job.
 */
export async function installJobStatusLines(
  meta: InstallMetadata,
  deps: { run: GcloudRunner; syncRun: SyncGcloud } = { run: gcloud, syncRun: realSyncGcloud },
): Promise<string[]> {
  const view = await readInstallJobView(meta, deps);
  return view ? installJobViewLines(view, meta) : [];
}
