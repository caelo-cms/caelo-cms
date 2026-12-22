// SPDX-License-Identifier: MPL-2.0

/**
 * The install job (epic #696, Phase 3): the long half of a GCP install runs
 * as a Cloud Run job in the install's own project instead of in the
 * operator's terminal, so closing the Cloud Shell tab (or its 40-minute idle
 * timeout) never breaks an install.
 *
 * Split of work:
 *   - The operator's terminal (Cloud Shell, or a laptop with
 *     `--install-job`) does everything that needs the operator's own Google
 *     identity: project, billing, APIs, the keyless provisioner SA, the ops
 *     bucket + KMS key, the cost table and its y/N. Then it starts the job
 *     and tails it.
 *   - The job — `caelo-ops install-job --project <id>` from the signed ops
 *     image, pinned by the digest the signed release manifest names, running
 *     AS `caelo-provisioner` (its runtime service account: no key, no
 *     impersonation) — runs `pulumi up`, the DNS + certificate waits,
 *     migrations, the operator-access job and the Owner setup link.
 *
 * Progress lives in the install's ops bucket next to install.json:
 * `install/install-job.json` ({@link InstallJobStatus}) says which execution
 * runs the install and how far it got; progress.json keeps the per-step
 * checkpoints, so a restarted execution resumes where the last one stopped.
 * Re-running the launcher reads the status and attaches to a running
 * execution, shows a finished one, or starts a new one ({@link decideInstallJob}).
 *
 * The Owner setup link is a secret (#656): it never reaches the bucket or
 * the job's logs. The job stores it in Secret Manager
 * ({@link INSTALL_SETUP_LINK_SECRET}); the operator's terminal reads it there.
 *
 * All of this is readable from the project alone, so `status --project`
 * (project-status.ts, #822) shows the install on any machine signed in to
 * gcloud, after the terminal that started it is gone.
 */

import { z } from "zod";
import { assertNoSecrets } from "./checkpoint-secrets.js";
import type { InstallDnsRecord } from "./dns/groups.js";
import type { GcloudRunner } from "./gcloud-retry.js";
import { GCP_STACK_ENV } from "./gcp-names.js";
import { createInstallSecret } from "./runtime-secrets.js";
import { OPS_INSTALL_PREFIX, opsBucketName } from "./state-backend.js";
import { GcsStateStore, type SyncGcloud } from "./state-store.js";
import { IMAGE_DIGEST } from "./upgrade/release-images.js";

/** Name of the Cloud Run job that runs the install. */
export const INSTALL_JOB_NAME = "caelo-install";

/** Secret Manager secret the job stores the Owner setup link in. */
export const INSTALL_SETUP_LINK_SECRET = "caelo-install-setup-link";

/**
 * Secret Manager secret holding the operator's `CLOUDFLARE_API_TOKEN` for
 * the job's automatic DNS (dns/cloudflare.ts). Written by the launcher only
 * when the operator's shell has the token; the job reads it as an env var
 * mounted from the secret, so it never appears in the job definition.
 */
export const INSTALL_CLOUDFLARE_TOKEN_SECRET = "caelo-install-cloudflare-token";

/**
 * Repository of the `caelo-ops` image on the public Artifact Registry
 * mirror. Cloud Run pulls from Artifact Registry, not from GHCR; the mirror
 * carries the same digests and signatures (release-images.yml, `oras copy -r`).
 */
export const OPS_IMAGE_REPOSITORY =
  "europe-west1-docker.pkg.dev/caelo-website/caelo-cms-images/ops";

/**
 * Roles the provisioner needs on top of {@link PROVISIONER_ROLE_LIST} when it
 * runs the install job instead of the operator: the operator-access sync job
 * creates a project custom role and a Cloud Scheduler job (operator-access.ts),
 * the scheduler tick deploys a Cloud Workflows workflow (scheduler-setup.ts,
 * #1140; the converge job gets the same roles, converge-job-setup.ts), and
 * the job's own output has to reach Cloud Logging so the terminal can
 * tail it. Granted only to installs that use the job. Not an escalation: the
 * provisioner already holds `resourcemanager.projectIamAdmin`.
 *
 * This list is also the converge job's self-grant allowlist
 * (converge-job-preflight.ts `CONVERGE_SELF_GRANTABLE_ROLES`): a role added
 * here is granted by the converge job of the release that adds it to an
 * install that lacks it, with no terminal run. Never add an ownership or
 * IAM-policy role (the tests refuse `SELF_GRANT_FORBIDDEN_ROLES`).
 */
export const INSTALL_JOB_ROLES = [
  "roles/iam.roleAdmin",
  "roles/cloudscheduler.admin",
  "roles/workflows.editor",
  "roles/logging.logWriter",
] as const;

/** One of {@link INSTALL_JOB_ROLES}. */
export type InstallJobRole = (typeof INSTALL_JOB_ROLES)[number];

/** Resources the job runs with: Pulumi + the Node language host want memory. */
const JOB_CPU = "2";
const JOB_MEMORY = "4Gi";
/** DNS (operator at the registrar) + certificate waits can each take an hour. */
const JOB_TASK_TIMEOUT = "6h";

/** The ops image pinned by digest. */
export function opsImageRef(digest: string): string {
  if (!IMAGE_DIGEST.test(digest)) throw new Error(`not an image digest: ${digest}`);
  return `${OPS_IMAGE_REPOSITORY}@${digest}`;
}

const GCP_PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/** Whether `value` has the shape of a Google Cloud project id. */
export function isGcpProjectId(value: string): boolean {
  return GCP_PROJECT_ID.test(value);
}

const DnsRecordSchema = z.object({
  hostname: z.string().min(1),
  type: z.string().min(1),
  value: z.string().min(1),
  purpose: z.string().optional(),
});

/** What `install/install-job.json` records. */
export const InstallJobStatusSchema = z.object({
  statusVersion: z.literal(1),
  installId: z.string().min(1),
  /** The Cloud Run execution running (or last running) the install. */
  execution: z.string().min(1),
  state: z.enum(["running", "succeeded", "failed"]),
  /** Human-readable step the job is on, e.g. "Waiting for DNS". */
  phase: z.string(),
  /** Extra context for the phase (the DNS records to set, a failure reason). */
  detail: z.string().optional(),
  /**
   * DNS records the job found out about that are not in the stack's outputs
   * (the staging host's, #822), so `status --project` lists them on any
   * machine. Not secret: anyone can read them from public DNS once set.
   */
  dnsRecords: z.array(DnsRecordSchema).optional(),
  /** Why the staging gateway was not set up; absent when it was (or on an older job). */
  stagingProblem: z.string().optional(),
  /** Caelo release the job's image belongs to. */
  caeloVersion: z.string(),
  startedAt: z.string(),
  updatedAt: z.string(),
});
export type InstallJobStatus = z.infer<typeof InstallJobStatusSchema>;

/** `gs://<bucket>/install/install-job.json`. */
export function installJobStatusUrl(bucket: string): string {
  return `gs://${bucket}/${OPS_INSTALL_PREFIX}/install-job.json`;
}

const NOT_FOUND = /matched no objects|No URLs matched|NotFound|NOT_FOUND|404|does not exist/i;

/**
 * A job status document (`install-job.json`, and the converge job's
 * `converge-job.json`, #819) as the ops bucket holds it now — never cached:
 * another process (the job) writes it — or null before the first start.
 * Throws when the bucket can't be read or the document is malformed.
 */
export function readJobStatusDoc<T>(url: string, schema: z.ZodType<T>, run: SyncGcloud): T | null {
  const r = run(["storage", "cat", url]);
  if (!r.ok) {
    if (NOT_FOUND.test(r.stderr)) return null;
    throw new Error(
      `Could not read ${url}: ${r.stderr.trim() || `gcloud exited ${r.exitCode}`}. Check that you are signed in (gcloud auth login) as an account with access to the install's ops bucket.`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    throw new Error(`${url} is not valid JSON; remove it and re-run to start again.`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `${url} is not a job status this CLI understands (${parsed.error.message}); remove it and re-run.`,
    );
  }
  return parsed.data;
}

/** Replace a job status document. Refuses secret material (#656). */
export function writeJobStatusDoc<T>(
  url: string,
  schema: z.ZodType<T>,
  status: T,
  run: SyncGcloud,
): void {
  const parsed = schema.parse(status);
  assertNoSecrets(parsed, url.split("/").pop() ?? url);
  const r = run(
    ["storage", "cp", "-", url, "--content-type=application/json"],
    `${JSON.stringify(parsed, null, 2)}\n`,
  );
  if (!r.ok) {
    throw new Error(`Could not write ${url}: ${r.stderr.trim() || `gcloud exited ${r.exitCode}`}`);
  }
}

/**
 * The install job's status as the ops bucket holds it now, or null before
 * the first start ({@link readJobStatusDoc}).
 */
export function readInstallJobStatus(bucket: string, run: SyncGcloud): InstallJobStatus | null {
  return readJobStatusDoc(installJobStatusUrl(bucket), InstallJobStatusSchema, run);
}

/** Replace the status document. Refuses secret material (#656). */
export function writeInstallJobStatus(
  bucket: string,
  status: InstallJobStatus,
  run: SyncGcloud,
): void {
  writeJobStatusDoc(installJobStatusUrl(bucket), InstallJobStatusSchema, status, run);
}

/**
 * Write `status` only if the document doesn't name its execution yet and
 * nobody wrote it since this call read it (`--if-generation-match`). The
 * launcher records a just-started execution this way: the execution itself
 * may already have written a newer phase — or its failure — which must win.
 *
 * @returns whether this call's write landed
 */
export function claimInstallJobStatus(
  bucket: string,
  status: InstallJobStatus,
  run: SyncGcloud,
): boolean {
  const url = installJobStatusUrl(bucket);
  const described = run(["storage", "objects", "describe", url, "--format=value(generation)"]);
  let generation: string;
  if (described.ok) generation = described.stdout.trim();
  else if (NOT_FOUND.test(described.stderr)) generation = "0";
  else throw new Error(`Could not read ${url}: ${described.stderr.trim()}`);
  if (!/^\d+$/.test(generation)) throw new Error(`${url}: unexpected generation "${generation}"`);
  if (readInstallJobStatus(bucket, run)?.execution === status.execution) return false;
  const parsed = InstallJobStatusSchema.parse(status);
  assertNoSecrets(parsed, "install-job.json");
  const r = run(
    [
      "storage",
      "cp",
      "-",
      url,
      "--content-type=application/json",
      `--if-generation-match=${generation}`,
    ],
    `${JSON.stringify(parsed, null, 2)}\n`,
  );
  if (r.ok) return true;
  if (/PreconditionFailed|412|pre-conditions/i.test(r.stderr)) return false;
  throw new Error(`Could not write ${url}: ${r.stderr.trim() || `gcloud exited ${r.exitCode}`}`);
}

/** `gs://<bucket>/install/install-job.lock` — held while a launcher decides and starts. */
export function installJobLockUrl(bucket: string): string {
  return `gs://${bucket}/${OPS_INSTALL_PREFIX}/install-job.lock`;
}

/**
 * Take the launch lock (created only if absent). A lock left by a crashed
 * launcher is reported with the command to remove it, never broken
 * automatically — like the install's state lock (state-store.ts).
 *
 * @returns the release function
 */
export function acquireLaunchLock(bucket: string, run: SyncGcloud): () => void {
  const url = installJobLockUrl(bucket);
  const body = JSON.stringify({ purpose: "start the install job", at: new Date().toISOString() });
  const r = run(["storage", "cp", "-", url, "--if-generation-match=0"], body);
  if (!r.ok) {
    if (/PreconditionFailed|412|pre-conditions/i.test(r.stderr)) {
      throw new Error(
        `Another terminal is starting this install's job right now. Re-run in a minute to follow it; if no other run is starting it, remove the stale lock: gcloud storage rm ${url}`,
      );
    }
    throw new Error(`Could not take the launch lock ${url}: ${r.stderr.trim()}`);
  }
  return () => {
    const rm = run(["storage", "rm", url]);
    if (!rm.ok) throw new Error(`Could not release ${url}; remove it: gcloud storage rm ${url}`);
  };
}

/** Where a Cloud Run execution stands. */
export type ExecutionState = "running" | "succeeded" | "failed" | "missing";

interface ExecutionDescription {
  status?: {
    completionTime?: string;
    succeededCount?: number;
    failedCount?: number;
    cancelledCount?: number;
  };
}

/** Read one execution of the install job. */
export async function describeExecution(
  run: GcloudRunner,
  target: { projectId: string; region: string; execution: string },
): Promise<ExecutionState> {
  const r = await run([
    "run",
    "jobs",
    "executions",
    "describe",
    target.execution,
    `--region=${target.region}`,
    `--project=${target.projectId}`,
    "--format=json",
  ]);
  if (!r.ok) {
    if (NOT_FOUND.test(r.stderr)) return "missing";
    throw new Error(
      `Could not read execution ${target.execution}: ${r.stderr.trim() || `gcloud exited ${r.exitCode}`}. Your gcloud account needs run.executions.get on ${target.projectId} (e.g. roles/run.viewer or project Owner).`,
    );
  }
  const d = JSON.parse(r.stdout || "{}") as ExecutionDescription;
  const s = d.status ?? {};
  if (!s.completionTime) return "running";
  return (s.succeededCount ?? 0) >= 1 && !s.failedCount && !s.cancelledCount
    ? "succeeded"
    : "failed";
}

const RecordedProgressSchema = z.object({ steps: z.record(z.string(), z.unknown()) });
const RecordedStepSchema = z.object({ outputs: z.record(z.string(), z.unknown()).optional() });

/**
 * The stack's outputs as the `pulumi-up` step recorded them in the ops
 * bucket's progress.json — current, never cached (the job writes it), and
 * without touching this machine's install directory. Empty before that step
 * finished.
 *
 * @throws when the bucket can't be read or progress.json is malformed
 */
export function readRecordedStackOutputs(
  projectId: string,
  run: SyncGcloud,
): Record<string, unknown> {
  const bucket = opsBucketName(projectId);
  const text = new GcsStateStore(bucket, "/nonexistent", run).peek("progress.json");
  if (text === null) return {};
  const url = `gs://${bucket}/${OPS_INSTALL_PREFIX}/progress.json`;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${url} is not valid JSON. Re-run the installer to write it again.`);
  }
  const progress = RecordedProgressSchema.safeParse(json);
  if (!progress.success) {
    throw new Error(
      `${url} is not a checkpoint this CLI understands (${progress.error.message}). Re-run the installer to write it again.`,
    );
  }
  const raw = progress.data.steps[`pulumi-up-${projectId}`];
  if (raw === undefined) return {};
  const step = RecordedStepSchema.safeParse(raw);
  if (!step.success) {
    throw new Error(
      `${url} records the pulumi-up step in a shape this CLI does not understand (${step.error.message}). Re-run the installer to write it again.`,
    );
  }
  return step.data.outputs ?? {};
}

/** The stack's `dnsRecordsRequiredOut` from {@link readRecordedStackOutputs}. */
export function recordedDnsRecords(outputs: Record<string, unknown>): InstallDnsRecord[] {
  const raw = outputs.dnsRecordsRequiredOut;
  if (raw === undefined) return [];
  const records = z.array(DnsRecordSchema).safeParse(raw);
  if (!records.success) {
    throw new Error(
      `The recorded stack output dnsRecordsRequiredOut is malformed (${records.error.message}). Re-run the installer to refresh it.`,
    );
  }
  return records.data;
}

/** What the launcher does with an install that may already have a job. */
export type InstallJobDecision =
  | { readonly kind: "start"; readonly previous: InstallJobStatus | null; readonly why: string }
  | { readonly kind: "attach"; readonly status: InstallJobStatus }
  | { readonly kind: "done"; readonly status: InstallJobStatus };

/**
 * Decide from the bucket's status and the execution's live state. Only a
 * status the job itself finished as `succeeded` counts as done; a running
 * status whose execution has ended (crash, out of memory, cancelled, task
 * timeout) is started again — the steps are checkpointed, so a new
 * execution resumes where the last one stopped.
 */
export function decideInstallJob(
  status: InstallJobStatus | null,
  live: ExecutionState | null,
): InstallJobDecision {
  if (!status) return { kind: "start", previous: null, why: "no install job has run yet" };
  if (status.state === "succeeded") return { kind: "done", status };
  if (status.state === "running" && live === "running") return { kind: "attach", status };
  if (status.state === "failed") {
    return {
      kind: "start",
      previous: status,
      why: `the last run stopped at "${status.phase}"${status.detail ? `: ${status.detail}` : ""}`,
    };
  }
  return {
    kind: "start",
    previous: status,
    why: `execution ${status.execution} ended (${live ?? "unknown"}) while at "${status.phase}"`,
  };
}

/** Everything the job definition depends on. */
export interface InstallJobSpec {
  readonly projectId: string;
  readonly region: string;
  /** `caelo-provisioner@<project>` — the job's runtime identity. */
  readonly serviceAccount: string;
  /** {@link opsImageRef} of the release's signed ops image. */
  readonly image: string;
  /**
   * Mount {@link INSTALL_CLOUDFLARE_TOKEN_SECRET} as `CLOUDFLARE_API_TOKEN`
   * (the launcher stored the operator's token there); without it the job's
   * DNS step prints the records and polls.
   */
  readonly cloudflareToken: boolean;
}

/**
 * The `gcloud run jobs deploy` argv: creates the job or replaces its
 * definition (image, args, identity) in place. The only argument the job
 * gets is the project; everything else it reads from the ops bucket.
 */
export function installJobDeployArgs(spec: InstallJobSpec): string[] {
  return [
    "run",
    "jobs",
    "deploy",
    INSTALL_JOB_NAME,
    `--image=${spec.image}`,
    `--region=${spec.region}`,
    `--project=${spec.projectId}`,
    `--service-account=${spec.serviceAccount}`,
    `--args=install-job,--project,${spec.projectId}`,
    "--tasks=1",
    "--max-retries=0",
    `--task-timeout=${JOB_TASK_TIMEOUT}`,
    `--cpu=${JOB_CPU}`,
    `--memory=${JOB_MEMORY}`,
    // Plain log lines: no colour codes, no spinner frames.
    "--set-env-vars=NO_COLOR=1,CI=true",
    spec.cloudflareToken
      ? `--set-secrets=CLOUDFLARE_API_TOKEN=${INSTALL_CLOUDFLARE_TOKEN_SECRET}:latest`
      : "--clear-secrets",
    "--labels=caelo-role=install",
    "--quiet",
  ];
}

/** Create or update the job, then start one execution of it. */
export async function startInstallJob(
  run: GcloudRunner,
  spec: InstallJobSpec,
): Promise<{ ok: true; execution: string } | { ok: false; error: string }> {
  const deploy = await run(installJobDeployArgs(spec));
  if (!deploy.ok) {
    return { ok: false, error: `create the install job: ${deploy.stderr.trim()}` };
  }
  const exec = await run([
    "run",
    "jobs",
    "execute",
    INSTALL_JOB_NAME,
    `--region=${spec.region}`,
    `--project=${spec.projectId}`,
    "--async",
    "--format=value(metadata.name)",
  ]);
  if (!exec.ok) return { ok: false, error: `start the install job: ${exec.stderr.trim()}` };
  // gcloud prints the resource with --format on stdout; older releases only
  // announce "Execution [name] has successfully started" on stderr.
  const execution =
    exec.stdout.trim().split(/\s+/)[0] || /Execution \[([^\]]+)\]/.exec(exec.stderr)?.[1] || "";
  if (!/^[a-z0-9-]+$/.test(execution)) {
    return {
      ok: false,
      error: `the install job started but gcloud did not name the execution (${exec.stderr.trim()})`,
    };
  }
  return { ok: true, execution };
}

/** `since` minus the lookback window, as an RFC 3339 timestamp. */
function lookback(since: string): string {
  const t = Date.parse(since);
  if (Number.isNaN(t)) throw new Error(`not a log timestamp: ${since}`);
  return new Date(t - LOG_LOOKBACK_MS).toISOString();
}

/** One log line of the job, as Cloud Logging returns it. */
interface LogEntry {
  insertId?: string;
  timestamp?: string;
  textPayload?: string;
}

/**
 * How far before the newest line seen each poll looks again. Cloud Logging
 * can make an entry queryable after a later-timestamped one; the overlap
 * (deduplicated by insert id) lets such a late entry still reach the
 * terminal.
 */
const LOG_LOOKBACK_MS = 2 * 60 * 1000;
/** Entries per `gcloud logging read` page, and pages per poll. */
const LOG_PAGE_SIZE = 1000;
const LOG_MAX_PAGES = 20;

/**
 * The execution's log lines not printed yet, oldest first, looking back
 * {@link LOG_LOOKBACK_MS} before `since` (the newest timestamp seen so far,
 * or null for all). `seen` holds the insert ids already printed — the
 * overlap and entries sharing a timestamp would otherwise repeat.
 */
export async function readExecutionLogs(
  run: GcloudRunner,
  target: { projectId: string; execution: string },
  since: string | null,
  seen: Set<string>,
): Promise<{ lines: string[]; cursor: string | null }> {
  const lines: string[] = [];
  let cursor = since;
  // A page that comes back full may hide newer entries behind it (a chatty
  // two-minute window): read on from its last timestamp, page by page.
  let from: string | null = since ? lookback(since) : null;
  for (let page = 0; page < LOG_MAX_PAGES; page++) {
    const filter = [
      'resource.type="cloud_run_job"',
      `resource.labels.job_name="${INSTALL_JOB_NAME}"`,
      `labels."run.googleapis.com/execution_name"="${target.execution}"`,
      ...(from ? [`timestamp>="${from}"`] : []),
    ].join(" AND ");
    const r = await run([
      "logging",
      "read",
      filter,
      `--project=${target.projectId}`,
      "--order=asc",
      `--limit=${LOG_PAGE_SIZE}`,
      "--freshness=1d",
      "--format=json",
    ]);
    if (!r.ok) break;
    const entries = JSON.parse(r.stdout || "[]") as LogEntry[];
    for (const e of entries) {
      const id = e.insertId ?? `${e.timestamp}:${e.textPayload}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (e.timestamp && (cursor === null || Date.parse(e.timestamp) > Date.parse(cursor))) {
        cursor = e.timestamp;
      }
      if (e.textPayload !== undefined) lines.push(e.textPayload.replace(/\n$/, ""));
    }
    const last = entries.at(-1)?.timestamp ?? null;
    // Not full: nothing newer is hidden. Full but one timestamp throughout:
    // the next page would be the same one.
    if (entries.length < LOG_PAGE_SIZE || last === null || last === from) break;
    from = last;
  }
  return { lines, cursor };
}

/**
 * Store `value` as the newest version of the install secret `secretId`
 * (created with the install's secret replication if missing) and disable
 * the versions before it, so exactly one value is readable. The value goes
 * to gcloud on stdin, never on a command line.
 */
export async function storeInstallSecretValue(
  run: GcloudRunner,
  target: { projectId: string; region: string },
  secretId: string,
  value: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const project = `--project=${target.projectId}`;
  const exists = await run(["secrets", "describe", secretId, project, "--format=value(name)"]);
  if (!exists.ok) {
    const created = await createInstallSecret({ ...target, env: GCP_STACK_ENV, secretId }, { run });
    if (!created.ok) return created;
  }
  const add = await run(
    ["secrets", "versions", "add", secretId, project, "--data-file=-", "--format=value(name)"],
    { stdin: value },
  );
  if (!add.ok) return { ok: false, error: `store ${secretId}: ${add.stderr.trim()}` };
  const newest = add.stdout.trim().split("/").pop() ?? "";
  const enabled = await run([
    "secrets",
    "versions",
    "list",
    secretId,
    project,
    "--filter=state:enabled",
    "--format=value(name)",
  ]);
  for (const name of enabled.ok ? enabled.stdout.split("\n") : []) {
    const version = name.trim().split("/").pop() ?? "";
    if (version === "" || version === newest) continue;
    await run([
      "secrets",
      "versions",
      "disable",
      version,
      `--secret=${secretId}`,
      project,
      "--quiet",
    ]);
  }
  return { ok: true };
}

/** Store the Owner setup link in {@link INSTALL_SETUP_LINK_SECRET}. */
export function storeSetupLink(
  run: GcloudRunner,
  target: { projectId: string; region: string },
  link: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  return storeInstallSecretValue(run, target, INSTALL_SETUP_LINK_SECRET, link);
}

/**
 * The Owner setup link the job stored, or null when there is none (the
 * secret or an enabled version is missing).
 *
 * @throws when it can't be read for any other reason (no permission), with
 *   what the operator's account needs
 */
export async function readSetupLink(run: GcloudRunner, projectId: string): Promise<string | null> {
  const r = await run([
    "secrets",
    "versions",
    "access",
    "latest",
    `--secret=${INSTALL_SETUP_LINK_SECRET}`,
    `--project=${projectId}`,
  ]);
  if (r.ok) return r.stdout.trim() === "" ? null : r.stdout.trim();
  if (/NOT_FOUND|not found|DISABLED|DESTROYED|FAILED_PRECONDITION/i.test(r.stderr)) return null;
  throw new Error(
    `Could not read the Owner setup link (secret ${INSTALL_SETUP_LINK_SECRET} in ${projectId}): ${r.stderr.trim()}. Your gcloud account needs secretmanager.versions.access on the project (e.g. roles/secretmanager.secretAccessor or project Owner).`,
  );
}
