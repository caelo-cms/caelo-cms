// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — set up (and converge) the render job on a Google Cloud
 * install (`gcp`, `gcp-firebase`): the Cloud Run job whose tasks are the
 * Stage pipeline's shards (`docs/dev/stage-pipeline.md`). A Stage that
 * renders enough pages starts ONE execution with 3 to 5 tasks; each task
 * renders its share of the run's chunks and writes them back. Run by the
 * wizard after `pulumi up` and by `cms-provision upgrade`'s converge, both
 * as the operator's own gcloud identity. App-roll moves the job's image
 * with the admin's (upgrade/admin-image-jobs.ts), because the job runs the
 * admin image.
 *
 * Why a separate job (CLAUDE.md §11.B Tier 5): rendering is CPU work, and
 * the admin has one vCPU. The design's estimate for a first Stage of 50,000
 * pages is about 12 minutes in one process and about 2 minutes of rendering
 * on five tasks.
 *
 * Why the CLI owns it and not the stacks: the same as audit-job-setup.ts —
 * `upgrade` never runs Pulumi.
 *
 * Trust boundary. The admin stays the only process with a database: it
 * plans, writes a run's inputs to the pipeline bucket, starts the tasks,
 * reads their outputs and commits. A task never calls the admin. The job's
 * identity, `caelo-<env>-render`, holds:
 *
 *   - `roles/storage.objectViewer` on the pipeline bucket: it reads its
 *     run's inputs and the pages' kept content. The grant covers the whole
 *     bucket and includes listing on purpose. A shard waits for an input the admin has not written yet,
 *     and it tells "not there yet" from "not allowed" by the status: 404
 *     waits, 403 fails at once. Google documents 404 for a missing object
 *     and says 403 applies "even if the resource being acted on doesn't
 *     exist"; it does not say which of the two a caller gets that may read
 *     objects but not list them. A caller that may do both is answered 404.
 *     The bucket holds nothing but run ids and chunk numbers as names, and
 *     only this site's content as it is staged;
 *   - `roles/storage.objectCreator` on the pipeline bucket, conditioned to
 *     a run's `out/` prefix ({@link renderOutputsCondition}): it creates
 *     its outputs and can replace or delete nothing, not even its own
 *     objects. So nothing a task wrote changes after the admin read it, and
 *     a task cannot create an input or one of the admin's kept objects;
 *   - `roles/logging.logWriter`.
 *
 * Nothing else: no Secret Manager, no Cloud SQL, no IAP access to the
 * admin, no other bucket. It holds less than the audit job, which reads the
 * whole staged build.
 *
 * Its network: ALL its traffic goes into the install's VPC, through the
 * admin's subnet, where it reaches Google's APIs and nothing else (Private
 * Google Access, no Cloud NAT, a firewall rule that denies it every private
 * address). A task that something took over cannot send its token to the
 * internet (render-job-egress.ts, which says what stays open).
 *
 * Every run sets the job's and the bucket's whole shape again, so a
 * converge repairs one someone changed: the command (the task script is
 * part of it, and an execution can override arguments but never the
 * command), env exactly the two variables the task reads, no secret, the
 * network; on the bucket uniform access, public access prevention, no soft
 * delete, no versioning and the lifecycle.
 *
 * Why the job's identity and not signed URLs (the capture job's way): a
 * keyless account signs through one IAM `signBlob` call per URL, and a run
 * of 50,000 pages names about 1,000 objects. That is about 1 to 7 seconds
 * of calls before the job can start on every full run, 1 to 3.5 minutes if
 * they are made one after another, and none of it shows where URLs are file
 * paths (CI, self-hosted). Signed write URLs also let a holder replace an
 * output until they expire. The comparison is in docs/dev/render-job.md.
 *
 * The admin's run SA may run the job WITH overrides (it passes the run's
 * manifest and the number of tasks), cancel and read its executions
 * (`roles/run.jobsExecutorWithOverrides`, `roles/run.viewer`) and use the
 * pipeline bucket (`roles/storage.objectUser`: write inputs, read outputs,
 * delete a run). It may also list an execution's tasks, to say which shard
 * failed, where and why ({@link RENDER_TASKS_LIST_ROLE}, on the project:
 * Cloud Run does not take the job's own policy for that).
 * {@link RENDER_FORBIDDEN_ROLES} names the job's line; the tests assert no
 * grant crosses it.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gcloud as defaultGcloud, type GcloudResult } from "./gcloud.js";
import { type GcloudRunner, realSleep, runWithRetry, type Sleep } from "./gcloud-retry.js";
import {
  gcpBucketName,
  renderJobName,
  renderNetworkTag,
  renderServiceAccountEmail,
  renderServiceAccountId,
  runServiceAccountEmail,
} from "./gcp-names.js";
import { readAdminConfig } from "./migration-runner.js";
import { type CustomRoleSpec, customRoleName, ensureCustomRole } from "./operator-access.js";
import { ensureRenderEgress } from "./render-job-egress.js";
import type { GcpProvider } from "./stack-contract.js";

/** Where the admin image ships the task's entry point. */
export const RENDER_TASK_SCRIPT = "/app/packages/admin-core/src/stage/pipeline/gcp/render-task.ts";

/** One task: a shard holds the bundle and one chunk, whatever the site's size. */
export const RENDER_TASK_CPU = 1;
export const RENDER_TASK_MEMORY = "2Gi";

/**
 * The job's task timeout: the admin's request limit. A run lives inside
 * the request that carries its build, so no task has a reason to outlive it.
 */
const TASK_TIMEOUT = "3600s";

/**
 * A task that dies is not started again: the Stage fails at once, with
 * where the task ran. A second start could not finish. The coordinator
 * deletes a chunk's input once it took the chunk's output in, and a shard
 * begins at its first chunk, so a restarted task would wait out the input
 * wait (ten minutes) for an input that is gone and fail then, with the build's
 * request and its CPU booking held meanwhile. Raise this only when a shard
 * can skip the chunks the coordinator already has.
 */
const MAX_RETRIES = 0;

/**
 * Where a run's objects live in the pipeline bucket: everything of one run
 * is under `runs/<run>/`, what its tasks write under `runs/<run>/out/`
 * (admin-core stage/pipeline/store.ts `pipelineKeys`). What the admin keeps
 * beyond a run has another prefix.
 */
export const PIPELINE_RUNS_PREFIX = "runs/";

/**
 * The admin's right to list a render execution's tasks (`run.tasks.list`,
 * nothing else), bound on the PROJECT.
 *
 * Why the project: on the 0.12.38-rc.1 install the admin held
 * `roles/run.viewer` on the render job, which includes `run.tasks.list`, and
 * read the job's executions with it, yet `GET v2/<execution>/tasks` was
 * refused: "Permission 'run.tasks.list' denied on resource
 * '…/jobs/caelo-production-render/executions/…/tasks'". So Cloud Run does
 * not check that permission against the job's own policy (its v2 list also
 * takes `-` for the job and the execution: a list across the location), and
 * Cloud Run has no IAM level between a job and the project. So every failed shard was told as
 * "the tasks could not be read" instead of its task, log and exit code.
 *
 * Why a custom role: every predefined role with `run.tasks.list`
 * (`run.viewer`, `run.developer`, `run.admin`) brings reads of every Cloud
 * Run service and job of the project, their configuration included. This
 * one lists tasks and nothing else. A task's listing shows its container as
 * it ran, environment included, for every job of the project; no job here
 * carries a secret in its environment (secrets are mounted from Secret
 * Manager, CLAUDE.md §11.B), and the per-attempt tokens of the reporting
 * jobs are the admin's own. Cloud Run takes no IAM condition on a resource
 * name (it is not among the services IAM Conditions' resource attributes
 * list), so the binding cannot be narrowed to the render job.
 */
export const RENDER_TASKS_LIST_ROLE: CustomRoleSpec = {
  roleId: "caeloRenderTasksList",
  title: "Caelo admin: list render tasks",
  description:
    "Lets the Caelo admin list the tasks of a Stage's render execution, to say which shard failed, where and why. Listing only; on the project because Cloud Run checks it there, not on the job.",
  permissions: ["run.tasks.list"],
};

/**
 * Roles the render job's identity must never hold anywhere. Prefix matches
 * (`roles/secretmanager.` = every Secret Manager role).
 */
export const RENDER_FORBIDDEN_ROLES = [
  "roles/owner",
  "roles/editor",
  "roles/viewer",
  "roles/run.",
  "roles/iam.",
  "roles/iap.",
  "roles/secretmanager.",
  "roles/cloudsql.",
  "roles/compute.",
  "roles/resourcemanager.",
  "roles/storage.admin",
  "roles/storage.objectAdmin",
  "roles/storage.objectUser",
  "roles/storage.legacy",
] as const;

/**
 * The backstop for runs the admin did not collect: the admin deletes
 * `runs/<run>/` when the run ends, and whatever a run that died left there
 * goes after a day. Only under `runs/`: what the admin keeps beyond a run
 * (each page's content, which later runs read again, each built page's
 * entries for the site files, what a consumer keeps of a chunk, the faces)
 * lives outside it and is never deleted by age.
 */
export const PIPELINE_BUCKET_LIFECYCLE = {
  rule: [
    {
      action: { type: "Delete" },
      condition: { age: 1, matchesPrefix: [PIPELINE_RUNS_PREFIX] },
    },
  ],
};

/**
 * The `gcloud storage buckets update` argv that gives the pipeline bucket
 * its whole shape, on a new bucket and an existing one alike: private
 * (uniform bucket-level access, public access prevention), keeping nothing
 * the admin deletes (no soft delete, no versioning: a deleted run's drafts
 * are gone), and the lifecycle in `lifecycleFile`. Exported for the tests.
 */
export function pipelineBucketUpdateArgs(
  bucketUrl: string,
  projectId: string,
  lifecycleFile: string,
): string[] {
  return [
    "storage",
    "buckets",
    "update",
    bucketUrl,
    `--project=${projectId}`,
    "--uniform-bucket-level-access",
    "--public-access-prevention",
    "--clear-soft-delete",
    "--no-versioning",
    `--lifecycle-file=${lifecycleFile}`,
  ];
}

/**
 * The IAM condition (CEL) that confines the job's create right to
 * `runs/<run>/out/`: the object is under `runs/`, and its name has an
 * `/out/` segment after the run. A run's inputs (`runs/<run>/in/…`) and the
 * admin's kept objects have none, so a task can create neither.
 *
 * `extract("/objects/runs/{run}/out/")` is the text between the first
 * `/objects/runs/` and the next `/out/`, and empty when either is missing
 * (Google's IAM Conditions attribute reference). It does not hold the run
 * to one path segment, so a name like `runs/<run>/in/x/out/y` passes too.
 * Nothing reads such a name: no input's key holds `/out/`
 * (scripts/render-job-parity.test.ts checks every key builder), and the
 * object goes with its run.
 */
export function renderOutputsExpression(bucket: string): string {
  const objects = `projects/_/buckets/${bucket}/objects/${PIPELINE_RUNS_PREFIX}`;
  return `resource.name.startsWith("${objects}") && resource.name.extract("/objects/${PIPELINE_RUNS_PREFIX}{run}/out/") != ""`;
}

/** {@link renderOutputsExpression} as the condition file gcloud reads. */
export function renderOutputsCondition(bucket: string): {
  readonly expression: string;
  readonly title: string;
  readonly description: string;
} {
  return {
    expression: renderOutputsExpression(bucket),
    title: "render-outputs-only",
    description: "The render job creates a run's outputs under runs/<run>/out/ and nothing else",
  };
}

export interface RenderJobTarget {
  readonly provider: GcpProvider;
  readonly projectId: string;
  readonly region: string;
  /** Pulumi stack name (`production`). */
  readonly env: string;
  /** The admin image the job runs, digest-pinned (`…/admin@sha256:…`). */
  readonly adminImageRef: string;
  /** The install's VPC, the admin's, by short name: all the job's traffic goes into it. */
  readonly network: string;
  /** The admin's subnet in it: Private Google Access, no Cloud NAT. */
  readonly subnet: string;
}

/**
 * The deployed admin's image, network and subnet, read once from the admin
 * service: the job runs the admin's code and sends its traffic through the
 * admin's subnet.
 */
export async function resolveRenderJobTarget(
  opts: {
    readonly provider: GcpProvider;
    readonly projectId: string;
    readonly region: string;
    readonly env: string;
  },
  deps: { run?: GcloudRunner } = {},
): Promise<{ ok: true; target: RenderJobTarget } | { ok: false; error: string }> {
  const cfg = await readAdminConfig(opts, deps.run ?? defaultGcloud);
  if (!cfg) {
    return {
      ok: false,
      error: "could not read the admin service's image and VPC (is the admin deployed?)",
    };
  }
  const short = (ref: string) => ref.split("/").pop() ?? ref;
  return {
    ok: true,
    target: {
      ...opts,
      adminImageRef: cfg.imageRef,
      network: short(cfg.networkRef),
      subnet: short(cfg.subnetRef),
    },
  };
}

/**
 * The `gcloud run jobs deploy` argv of the render job. Every flag that
 * shapes what a task can do is set in full on every deploy, so a converge
 * repairs a job someone changed: `--set-env-vars` drops every other
 * variable, `--clear-secrets` every secret, `--args=` every argument, and
 * the network flags replace the job's network. Exported for the tests that
 * pin the boundary.
 */
export function renderJobDeployArgs(target: RenderJobTarget): string[] {
  const { projectId, region, env, provider } = target;
  return [
    "run",
    "jobs",
    "deploy",
    renderJobName(env),
    `--image=${target.adminImageRef}`,
    `--region=${region}`,
    `--project=${projectId}`,
    `--service-account=${renderServiceAccountEmail(projectId, env)}`,
    // The script is part of the command: an execution's overrides can
    // replace the arguments, never the command, and the task refuses any
    // argument (admin-core stage/pipeline/gcp/render-task.ts).
    `--command=bun,--bun,${RENDER_TASK_SCRIPT}`,
    "--args=",
    `--set-env-vars=CAELO_PROVIDER=${provider},CAELO_PIPELINE_BUCKET=${gcpBucketName(projectId, env, "pipeline")}`,
    "--clear-secrets",
    // All traffic into the admin's subnet, where it reaches Google's APIs
    // only; the tag is what the deny rule targets (render-job-egress.ts).
    `--network=${target.network}`,
    `--subnet=${target.subnet}`,
    `--network-tags=${renderNetworkTag(env)}`,
    "--vpc-egress=all-traffic",
    `--max-retries=${MAX_RETRIES}`,
    `--task-timeout=${TASK_TIMEOUT}`,
    `--cpu=${RENDER_TASK_CPU}`,
    `--memory=${RENDER_TASK_MEMORY}`,
    // No fixed width: each execution names its own number of tasks, which
    // the admin sizes from the pages to render and the CPU quota.
    "--parallelism=0",
    "--quiet",
  ];
}

export type RenderJobResult =
  | { readonly ok: true; readonly done: string[] }
  | { readonly ok: false; readonly done: string[]; readonly error: string };

/** Ensure the render job and everything it needs. Never throws for a gcloud failure. */
export async function ensureRenderJob(
  target: RenderJobTarget,
  deps: { run?: GcloudRunner; sleep?: Sleep } = {},
): Promise<RenderJobResult> {
  const run = deps.run ?? defaultGcloud;
  const sleep = deps.sleep ?? realSleep;
  const retry = (args: string[]) => runWithRetry(run, sleep, args);
  const { projectId, region, env } = target;
  const project = `--project=${projectId}`;
  const sa = renderServiceAccountEmail(projectId, env);
  const member = `serviceAccount:${sa}`;
  const runSaMember = `serviceAccount:${runServiceAccountEmail(projectId, env)}`;
  const job = renderJobName(env);
  const bucket = gcpBucketName(projectId, env, "pipeline");
  const bucketUrl = `gs://${bucket}`;
  const done: string[] = [];
  const fail = (step: string, r: GcloudResult): RenderJobResult => ({
    ok: false,
    done,
    error: `${step}: ${r.stderr.trim()}`,
  });

  if (!/@sha256:[0-9a-f]{64}$/.test(target.adminImageRef)) {
    return {
      ok: false,
      done,
      error: `the render job's image must be pinned by digest, got ${target.adminImageRef}`,
    };
  }

  // 1. The job's own service account.
  const describe = await run([
    "iam",
    "service-accounts",
    "describe",
    sa,
    project,
    "--format=value(email)",
  ]);
  if (!describe.ok) {
    const create = await run([
      "iam",
      "service-accounts",
      "create",
      renderServiceAccountId(env),
      "--display-name=Caelo Stage render",
      "--description=Renders a Stage's pages; reads the pipeline bucket and creates a run's outputs in it, nothing else.",
      project,
    ]);
    if (!create.ok && !/already exists/i.test(create.stderr)) return fail(`create ${sa}`, create);
  }
  done.push(`service account ${sa}`);

  // 2. The pipeline bucket: private, in the install's region, and what a
  //    run left behind deleted after a day.
  const owned = await run(["storage", "buckets", "list", project, "--format=value(name)"]);
  if (!owned.ok) return fail(`list the buckets of project ${projectId}`, owned);
  const names = owned.stdout.split("\n").map((l) =>
    l
      .trim()
      .replace(/^gs:\/\//, "")
      .replace(/\/$/, ""),
  );
  if (!names.includes(bucket)) {
    const created = await run([
      "storage",
      "buckets",
      "create",
      bucketUrl,
      project,
      `--location=${region}`,
      "--default-storage-class=STANDARD",
      "--uniform-bucket-level-access",
      "--public-access-prevention",
      "--soft-delete-duration=0",
    ]);
    if (!created.ok) {
      return {
        ok: false,
        done,
        error: /already exists|409/i.test(created.stderr)
          ? `${bucketUrl} exists but does not belong to project ${projectId}; delete or rename that bucket, this install needs the name`
          : `create ${bucketUrl}: ${created.stderr.trim()}`,
      };
    }
  }
  // A private directory (mkdtemp, mode 700): no other local user can swap
  // a file between write and read. It holds the lifecycle and the grant's
  // condition, which gcloud reads from files.
  const dir = mkdtempSync(join(tmpdir(), "caelo-render-"));
  try {
    const lifecycleFile = join(dir, "lifecycle.json");
    writeFileSync(lifecycleFile, JSON.stringify(PIPELINE_BUCKET_LIFECYCLE), { mode: 0o600 });
    // On a bucket that already existed too: a converge repairs one someone
    // opened (fine-grained ACLs, public access) or made keep what the
    // admin deletes (soft delete, versioning).
    const settings = await run(pipelineBucketUpdateArgs(bucketUrl, projectId, lifecycleFile));
    if (!settings.ok) return fail(`set the settings and lifecycle of ${bucketUrl}`, settings);
    done.push(
      `bucket ${bucketUrl} (private; objects under ${PIPELINE_RUNS_PREFIX} deleted after 1 day, the rest kept)`,
    );

    // 3. Bucket grants: the job reads the bucket and creates a run's
    //    outputs; the admin writes inputs, reads outputs and deletes runs.
    //    The condition goes through a file: its expression holds quotes,
    //    braces and `!=`, which the inline flag's `key=value,…` form does
    //    not carry safely.
    const conditionFile = join(dir, "outputs-condition.json");
    writeFileSync(conditionFile, JSON.stringify(renderOutputsCondition(bucket)), { mode: 0o600 });
    const bucketGrants: {
      member: string;
      role: string;
      conditionFile?: string;
      why: string;
      label: string;
    }[] = [
      {
        member,
        role: "roles/storage.objectViewer",
        why: "tasks read their run's inputs; a missing one answers 404, never 403",
        label: "render job",
      },
      {
        member,
        role: "roles/storage.objectCreator",
        conditionFile,
        why: "tasks create their outputs under runs/<run>/out/",
        label: "render job",
      },
      {
        member: runSaMember,
        role: "roles/storage.objectUser",
        why: "the admin writes inputs, reads outputs and deletes runs",
        label: "admin",
      },
    ];
    for (const g of bucketGrants) {
      const r = await retry([
        "storage",
        "buckets",
        "add-iam-policy-binding",
        bucketUrl,
        `--member=${g.member}`,
        `--role=${g.role}`,
        // The conditional grant leaves a conditional binding on the bucket,
        // and gcloud then refuses any unconditional grant there in
        // non-interactive mode unless it says so: `--condition=None`.
        g.conditionFile ? `--condition-from-file=${g.conditionFile}` : "--condition=None",
        project,
        "--quiet",
        "--format=none",
      ]);
      if (!r.ok) return fail(`grant ${g.role} on ${bucketUrl} (${g.why})`, r);
      done.push(
        `${g.label}: ${g.role} on ${bucketUrl}${g.conditionFile ? " (runs/<run>/out/ only)" : ""}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4. Logs.
  const logs = await retry([
    "projects",
    "add-iam-policy-binding",
    projectId,
    `--member=${member}`,
    "--role=roles/logging.logWriter",
    "--condition=None",
    "--quiet",
    "--format=none",
  ]);
  if (!logs.ok) return fail("grant the render job roles/logging.logWriter", logs);
  done.push("render job: roles/logging.logWriter on the project");

  // 5. Its network: Google's APIs only, checked and the deny rule in place
  //    BEFORE the job is deployed into it, so no task ever runs there
  //    without the rule.
  const egress = await ensureRenderEgress(
    { projectId, region, env, network: target.network, subnet: target.subnet },
    run,
  );
  done.push(...egress.done);
  if (!egress.ok) return { ok: false, done, error: egress.error };

  // 6. The job: the admin image, its own SA, its whole shape set again
  //    (renderJobDeployArgs).
  const deploy = await run(renderJobDeployArgs(target));
  if (!deploy.ok) return fail(`deploy job ${job}`, deploy);
  done.push(`job ${job} (${target.adminImageRef.split("@")[1]?.slice(0, 19)}...)`);

  // 7. The admin may run it with a run's manifest, cancel it and read its
  //    executions.
  for (const role of ["roles/run.jobsExecutorWithOverrides", "roles/run.viewer"]) {
    const r = await retry([
      "run",
      "jobs",
      "add-iam-policy-binding",
      job,
      `--region=${region}`,
      project,
      `--member=${runSaMember}`,
      `--role=${role}`,
      "--quiet",
      "--format=none",
    ]);
    if (!r.ok) return fail(`grant the admin ${role} on ${job}`, r);
    done.push(`admin: ${role} on ${job}`);
  }

  // 8. ... and list the tasks of an execution, which Cloud Run checks on the
  //    project ({@link RENDER_TASKS_LIST_ROLE}).
  const roleError = await ensureCustomRole(run, projectId, RENDER_TASKS_LIST_ROLE);
  if (roleError !== null) return { ok: false, done, error: roleError };
  done.push(`custom role ${RENDER_TASKS_LIST_ROLE.roleId}`);
  const tasksRole = customRoleName(projectId, RENDER_TASKS_LIST_ROLE.roleId);
  const tasks = await retry([
    "projects",
    "add-iam-policy-binding",
    projectId,
    `--member=${runSaMember}`,
    `--role=${tasksRole}`,
    "--condition=None",
    "--quiet",
    "--format=none",
  ]);
  if (!tasks.ok) return fail(`grant the admin ${tasksRole} on the project`, tasks);
  done.push(
    `admin: ${RENDER_TASKS_LIST_ROLE.roleId} on the project (list a render execution's tasks)`,
  );
  return { ok: true, done };
}
