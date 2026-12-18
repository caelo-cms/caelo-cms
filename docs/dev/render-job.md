# The render job: a Stage's pages render outside the admin

Epic #1872. On a Google Cloud install, a Stage that renders 1,500 pages or more runs them in the tasks of one execution of a Cloud Run job, `caelo-<env>-render`. A task is one shard of the Stage pipeline ([stage-pipeline.md](./stage-pipeline.md)). The admin stays the only process with a database: it plans the Stage, writes each chunk's content to a bucket, starts the tasks, reads what they rendered and commits.

Status: built on `program/stage-pipeline`, **not yet run on a real Google Cloud project**. What that leaves open is listed under [Not verified on a real cloud](#not-verified-on-a-real-cloud).

## Where a Stage renders

| Install | Shards | Run objects | Code |
|---|---|---|---|
| `gcp`, `gcp-firebase` | 3 to 5 tasks of the render job; none below 1,500 pages, the admin's own child renders those | the pipeline bucket `<project>-caelo-<env>-pipeline` | `admin-core/src/stage/pipeline/cloud-run-shard-launcher.ts`, `gcs-pipeline-store.ts` |
| self-hosted, dev | child processes of the admin, as many as the machine has cores, at most 5 | a directory beside the builds | `stage/pipeline/launcher.ts`, `store.ts` |
| `aws`, `azure` | the admin's own child: no render task exists yet (#749, #750). Correct, and slow on a large site | the admin's directory | `stage/pipeline/install-backend.ts` says so in its `note` |

`installPipelineBackendFromEnv` picks the row, and `stage-build.ts` builds each Stage on it. A Google Cloud install whose job or bucket is not configured is refused with the step to take (`cms-provision upgrade`), never rendered locally instead: the admin's disk goes with its instance, and so would what a Stage keeps for the next one (the pages' content and entries, the faces).

## One run

1. **Size.** `shardsFor(pages)` answers 0 below 1,500 pages. Otherwise it reads the project's Cloud Run CPU quota and answers up to 5 shards, as many as the job budget holds beside the build's carrier (`renderShardsFor`). A new project's 20 vCPU leave the jobs 14, so it gets 5. A budget that holds fewer than 3 gets 0.
2. **Book.** The launcher books the tasks in the capacity ledger ([job-capacity.md](./job-capacity.md)): kind `stage_render`, role `render`, class `immediate`, one vCPU per task. Immediate jobs always start; a search index's helpers stop after their piece when the budget is over.
3. **Start.** ONE execution with `taskCount` = the shards and two overrides, `CAELO_SHARD_MANIFEST` = the manifest's `gs://` URL and `CAELO_SHARD_FAILURE_NOTES` = where a failed task leaves its message (`runs/<run>/out/failed/`). Cloud Run gives each task `CLOUD_RUN_TASK_INDEX`, its shard number.
4. **Wait.** The launcher asks Cloud Run for the execution's state once a second, inside the request that carries the build, and renews the booking's lease every minute. Nothing calls the admin. The coordinator reads results from the bucket by itself.
5. **End.** When every task succeeded, every shard is ok. Otherwise the launcher lists the tasks and says for each failed shard where it ran (task, execution, job, log link) and what to do. It gives the vCPU back. A task that dies is not started again (`--max-retries=0`): the coordinator deletes a chunk's input once it took the chunk in, and a shard begins at its first chunk, so a second start would wait ten minutes for an input that is gone and fail then. The Stage fails at once instead, and the operator Stages again.
6. **Stop.** When the run is aborted, the launcher cancels the execution at once and waits up to 30 seconds for it to end.

A task's entry point is `packages/admin-core/src/stage/pipeline/gcp/render-task.ts`. It is the install's shard (`stage/pipeline/shard-cli.ts`) with one thing before it: it registers the `gs` transport for the install's bucket. Then it installs the install's consumers and runs the shard's command line, nothing else. The transport and its Cloud Storage client live in the static generator (`@caelo-cms/static-generator/gcs`) and import nothing of the admin.

## How the tasks reach their objects

The tasks read and write the bucket **as the job's own service account**. The manifest names every object as `gs://<bucket>/<key>`, and no URL is signed.

| Key | Written by | Read by | Lives |
|---|---|---|---|
| `runs/<run>/in/…` (manifest, bundle, chunk inputs) | the admin | the tasks | until the run ends |
| `runs/<run>/out/…` (packs, pack indexes, results, summaries) | the tasks | the admin | until the run ends |
| `content/<run>/<chunk>.json` (the pages' content, read again by later runs) | the admin | the tasks, of that run and of later ones | while a page row names it |
| `packs/<run>/…` (what a consumer keeps of a chunk), `entries/<run>/<segment>.jsonl` and `entries/<run>/summary.json` (the built pages' entries for the site files, per segment of page ids, and every segment's summary; `entries/<run>.jsonl` of an earlier version), `faces/<run>.json` and `faces/<run>/<segment>.json` (what page sets read, per segment of page ids) | the admin | the admin | while the record names it |

The admin deletes `runs/<run>/` when the run ends, and a kept object when nothing names it any more. The bucket deletes whatever is left under `runs/` after a day (a run whose admin died); it never deletes by age outside `runs/`.

### What the `gs` transport reports

| Call | Answer | Meaning for the shard |
|---|---|---|
| read, 200 | the bytes | |
| read, 404 | `null` | not there yet: wait |
| read or write, 401 or 403 | throws at once, with the grant to fix | not allowed: the chunk fails now, it is not waited out |
| write, 200 | written | |
| write of an object that exists (412, or 403 with the object there) | done | a write tried again after its answer was lost: the first bytes stay |
| 408, 429, 5xx, a network error | tried again after 0.2 s, 0.8 s and 2 s, then thrown | |

Writes are create-only (`ifGenerationMatch=0`), so a shard can never replace an object, not even its own.

### Why not signed URLs

The capture job gets its input through a signed URL. For the render job we measured what that would cost and decided against it.

A keyless account (Cloud Run holds no key) signs through one IAM Credentials `signBlob` call per URL. With `@google-cloud/storage` that is three HTTP calls per URL: `signBlob` and two metadata-server lookups of the account's email. A first Stage of 50,000 pages has 250 chunks, so 1,011 URLs: four per chunk, five bundle segments, the manifest and five summaries.

Measured for 1,010 URLs with the library against local stand-ins for the metadata server and `signBlob`, with an injected latency per signature. The real latency of `signBlob` is not measured.

| `signBlob` latency | one at a time | 32 at once | 64 at once | 128 at once |
|---|---|---|---|---|
| 50 ms | 59 s | 1.9 s | 1.0 s | 0.7 s |
| 100 ms | about 110 s | 3.5 s | 1.8 s | 0.9 s |
| 200 ms | about 210 s | 6.7 s | 3.5 s | 1.8 s |

- It costs no money, and Google's quota is 60,000 signatures per project per minute.
- The time is serial: every URL must be in the manifest before the job starts. It applies to every Stage that renders in the job.
- None of it shows in CI or on a self-hosted install, where URLs are file paths. A coordinator that asks for the URLs one after another would add one to three and a half minutes on Google Cloud only.

| | Signed URLs | The job's own identity (chosen) |
|---|---|---|
| Calls before the job starts, 50,000 pages | about 3,000 | none |
| Standing right of the job's account | none | read on the pipeline bucket, create under `runs/<run>/out/` |
| What a compromised task can read | every input of its run | every object in the bucket: its run, and each page's content as it was last staged, which the bucket keeps for later Stages |
| What it can replace | every output of its run until the URLs expire, also after the admin read them | nothing: create-only, enforced by IAM |
| Bearer secrets | about 1,000 URLs in the manifest; the manifest's own URL sits in the execution's override, so in the execution record and the audit log; valid for the longest run | the task's access token, valid up to an hour; from outside the project it reads every object in the bucket and creates outputs for any run, a later one included |
| Where a compromised task can send what it holds | wherever the job's network reaches | Google's APIs only: all its traffic goes into the install's VPC, which has no Cloud NAT, and a firewall rule denies it every private address (see [Network](#network-googles-apis-only)) |
| What stays open | the same as on the right | a Google API that writes somewhere the attacker reads: a bucket in the attacker's own project that admits the job's account, say. VPC Service Controls around the project would close it; that needs an organization and an access policy, and a Caelo install has neither, so it is not part of this |
| Database, secrets, IAP, calls to the admin | none | none |

The cost is the read right, and the token that carries it. The read covers only content as it is staged for publication, which a full run hands the tasks anyway, and it is narrower than the audit job's read on the whole staged build. The token can leave the task only through a Google API the attacker set up for it beforehand.

## Trust boundary

| Principal | Grants (`render-job-setup.ts`) |
|---|---|
| Job SA `caelo-<env>-render` | `roles/storage.objectViewer` on the pipeline bucket; `roles/storage.objectCreator` on the pipeline bucket, IAM-conditioned to `runs/<run>/out/`; `roles/logging.logWriter`. Nothing else: no other bucket, no secrets, no Cloud SQL, no IAP. `RENDER_FORBIDDEN_ROLES` and the setup test hold that line. Its traffic goes into the VPC and reaches Google's APIs only ([Network](#network-googles-apis-only)). |
| Admin run SA | `roles/run.jobsExecutorWithOverrides` + `roles/run.viewer` on the job; `roles/storage.objectUser` on the pipeline bucket; the custom role `caeloRenderTasksList` (`run.tasks.list` only) on the project, see below. |
| Upgrader SA | `actAs` on the job SA, so the app-roll can move the job's image (`upgrade/admin-image-jobs.ts`). |

- **Why listing the tasks needs a grant on the project.** When a shard fails, the launcher lists the execution's tasks (`GET v2/<execution>/tasks`) to name the task, its log and its exit code. On the 0.12.38-rc.1 install the admin held `roles/run.viewer` on the job, which includes `run.tasks.list`, and read the execution with it, yet the list was refused: "Permission 'run.tasks.list' denied on resource '…/executions/…/tasks'". Cloud Run does not check that permission against the job's policy, and has no IAM level between a job and the project. So the admin gets `run.tasks.list` and nothing else, in the custom role `caeloRenderTasksList` on the project (`RENDER_TASKS_LIST_ROLE`): every predefined role that has it also reads every service's and job's configuration. A task's listing shows its container as it ran, environment included, for every job of the project. No job carries a secret in its environment (they are mounted from Secret Manager), and the reporting jobs' per-attempt tokens are minted by the admin itself. IAM Conditions do not cover Cloud Run resource names, so the binding cannot be narrowed to the render job.
- **What a failed task says.** The admin cannot read a task's log, and Cloud Run reports only its exit code. So a task that fails leaves its message as `runs/<run>/out/failed/<task index>.txt` (the prefix is the execution's second override, `CAELO_SHARD_FAILURE_NOTES`; the job's create grant covers it), and the coordinator quotes it in the Stage's error as the task's words: read as untrusted like every other shard output (its size and age checked), one line, quotes and control characters removed, at most 1,000 characters. A task without its read grant ends with exit 2, "could not start", and its note says "reading gs://… was refused (403): … `cms-provision upgrade` sets the grants". A task whose create grant is gone too leaves no note; the error then says what exit 2 means and links the task's log.
- **Why the read grant is unconditional and includes listing.** A shard waits for an input the admin has not written yet, so it must tell "not there yet" from "not allowed". Google documents 404 for a missing object and says 403 applies "even if the resource being acted on doesn't exist"; it does not say which of the two a caller gets that may read objects but not list them. A caller that may do both is answered 404. Object names in this bucket are run ids and chunk numbers.
- **What a compromised task can do.** It can read the bucket, and it can create objects under some run's `out/`. It cannot create an input, cannot touch what the admin keeps beyond a run (content, entries, faces) and cannot replace anything. Because it can list, it could create an output for another run that is rendering at that moment. An install has one staging target and a Stage holds its publication lease from plan to end, so two runs do not overlap. The coordinator validates every result and index and checks the digests of what it publishes.
- **The condition on the create grant** is `resource.name.startsWith("projects/_/buckets/<bucket>/objects/runs/") && resource.name.extract("/objects/runs/{run}/out/") != ""`. `scripts/render-job-parity.test.ts` evaluates it against every key `pipelineKeys` makes: every shard-written key passes, no other does. The condition does not hold the run to one path segment, so a task could also create a name like `runs/<run>/in/x/out/y`. Nothing reads such a name, and it is deleted with its run.
- **The admin may run the job with overrides** (it passes the manifest, and where a failed task leaves its message). A compromised admin can point the tasks at another manifest, but the job's account reaches only this bucket, which the admin's own account reaches anyway. An override cannot swap the script: the script is part of the job's command (`bun --bun …/render-task.ts`), which an execution cannot override, and the task refuses any argument, so an override's arguments end it with exit 2 before it reads anything. An override's environment can still change how the process starts; it gains nothing for the same reason, the job's account reaches nothing the admin's does not.

  | Override | A task may | A task may not |
  |---|---|---|
  | `CAELO_SHARD_MANIFEST` | read the manifest it names, and through it the run's inputs, in the job's bucket | read another bucket (the `gs` transport takes the job's bucket only), take an argument (exit 2) |
  | `CAELO_SHARD_FAILURE_NOTES` | create one object, `<prefix><task index>.txt`, when it fails, with at most 2,000 characters of its message | write anywhere but `runs/<run>/out/failed/` of the run its manifest names (the task checks the prefix against the manifest's bucket and run and writes nothing otherwise; the write is create-only and IAM allows creating under a run's `out/` only), read anything through it, replace an object |

  The admin reads a note as untrusted shard output: its size first (8 KiB at most) and its age, then one line of plain text with control, bidi and zero-width characters, quotes and angle brackets removed, at most 1,000 characters, quoted inside `<site-data>` in the Stage's error, so the AI that reads it (stage_changes, get_stage_status) takes it as data.
- **Logs.** `roles/logging.logWriter` is granted on the project, like the capture job's. So a compromised task can write entries under any log name and resource into the install's one log sink, and forge lines that look like the admin's or another job's. Nothing in Caelo acts on a log line; a reader who has to trust one checks the entry's resource against the job. No change for now.

### Network: Google's APIs only

A task holds an access token of the job's account. With open internet egress, a task something in a page's content took over could send that token anywhere, and from outside it reads every run's objects in the bucket (unpublished drafts included) and creates a later run's outputs before its tasks do. So the job sends all its traffic into the install's VPC (Cloud Run direct VPC egress, `--vpc-egress=all-traffic`), where it reaches Google's APIs and nothing else (`render-job-egress.ts`):

| What | Why the task reaches only Google's APIs | Checked |
|---|---|---|
| The subnet is the admin's (`caelo-<env>-subnet-*`, both Google Cloud stacks, the one Cloud SQL's private address is reached through) | Private Google Access is on, so a task without an external address reaches Cloud Storage; the metadata server and the VPC's DNS answer on 169.254.169.254 | on every setup: the setup refuses a subnet with Private Google Access off, or in another network than the admin's |
| No Cloud NAT | without one, no address on the internet outside Google answers the subnet. Neither stack nor the CLI creates one | on every setup: the setup refuses when a NAT in the region covers the subnet (all subnets, or this one by name), with the step |
| Firewall rule `caelo-<env>-render-deny-private` | the VPC also holds Cloud SQL's private address (the private services peering) and the services' own. The rule denies the job's network tag (`caelo-<env>-render`) every private range (10/8, 172.16/12, 192.168/16, 100.64/10) at priority 0, the highest: a deny wins over an allow of the same priority, so no rule anyone adds opens a range | on every setup: a missing rule is created, a rule of any other shape (ranges, priority, target, disabled, network) is deleted and created anew |

What stays open, honestly:

- **Google's APIs.** A task still reaches every Google API with its token. Data can leave through one that writes where the attacker reads, a bucket in the attacker's own project that admits the job's account, say. Containing that needs VPC Service Controls around the project (a perimeter with an ingress and egress policy); that needs an organization and an access policy, which a Caelo install does not have, so it is out of scope here.
- **Between converges.** The checks run on install and on every converge. A Cloud NAT an operator adds afterwards gives the job the internet until the next converge, which then refuses and says so. A route an operator adds that sends traffic through an appliance with internet access is not checked; Caelo creates none.
- **Pulumi and the rule.** The rule is CLI-owned, like the jobs, and references the stack's network. Destroying an install deletes the project, so it never blocks; a stack change that replaced the network would have to delete the rule first.

## Provisioning

`ensureRenderJob` (provisioning `render-job-setup.ts`) is CLI-owned like the audit and capture jobs, because `upgrade` never runs Pulumi. The install wizard runs it after `pulumi up`, and every converge runs it again.

- **Bucket:** private (uniform bucket-level access, public access prevention), in the install's region, no soft delete, lifecycle: delete under `runs/` after 1 day. Every run sets all of these again on the bucket, an existing one included (no versioning either), so a converge repairs a bucket someone changed.
- **Network:** the subnet's Private Google Access, no Cloud NAT on it, and the deny rule, as above, before the job is deployed. The network and subnet are the admin's, read from the admin service.
- **Job:** the admin image by digest, 1 vCPU / 2 GiB per task, no fixed width (`--parallelism=0`; Cloud Run refuses a job whose width exceeds the quota, #1764), no retry of a task, task timeout one hour (the admin's request limit). Every deploy sets the whole shape again, so a converge repairs a job someone changed: the command `bun --bun …/render-task.ts` with no arguments, env exactly `CAELO_PROVIDER` and `CAELO_PIPELINE_BUCKET` (`--set-env-vars` drops every other variable), no secret (`--clear-secrets`), and all traffic through the admin's subnet with the job's network tag (`--network`, `--subnet`, `--network-tags`, `--vpc-egress=all-traffic`).
- **Admin env:** `CAELO_RENDER_JOB`, `CAELO_PIPELINE_BUCKET`.
- **Infrastructure contract 34, roll configuration 5.** A release with this needs a converge; the converge job installs it from Settings → Updates. **Contract 35** adds the admin's `caeloRenderTasksList` on the project (above); an admin without it still stages, and names a failed shard less precisely.

## Cost

Cloud Run bills a task at 1 vCPU / 2 GiB about $0.0013 per minute.

| Stage | Tasks | Estimate |
|---|---|---|
| fewer than 1,500 pages to render | none | $0 |
| first Stage of 50,000 pages | 5 | about 15 task-minutes, $0.02, plus about $0.01 of storage operations |
| every page again after an update, 50,000 pages | 5 | about 8 task-minutes, $0.01 |

The task-minutes are the design's estimates (13 ms of CPU per page on a first Stage), not measurements. The bucket keeps each page's content between Stages, about 30 KB a page on the measurement's fixture: about 1.5 GB and $0.03 a month for 50,000 pages.

The network costs nothing: direct VPC egress has no connector, there is no Cloud NAT, a VPC firewall rule without logging is free, and traffic to Cloud Storage in the install's region is free.

## Not verified on a real cloud

Everything here is tested against fakes of Cloud Run, Cloud Storage and gcloud. Before a release ships it, a scratch install has to show:

1. that gcloud accepts the create grant's condition from a file, and IAM evaluates `extract()` as documented;
2. that a read of an input not yet written answers 404 to the job's account;
3. what a create-only write of an object that exists answers to an account that may not delete (412 or 403; the transport takes both);
4. how long the job takes from start to its first task running, which decides the 1,500-page threshold;
5. how long Cloud Run takes to report an execution as ended after its last task exited, which the launcher's wait adds to every such Stage;
6. that Cloud Run's task list carries what `shardEnds` reads (`index`, `lastAttemptResult`, `conditions`, `logUri`), and that the project-level `caeloRenderTasksList` lets the admin list it (0.12.38-rc.1 showed that `roles/run.viewer` on the job does not);
7. that a task on the admin's subnet with `--vpc-egress=all-traffic` and the network tag gets its token from the metadata server and reaches Cloud Storage, while a request to an address outside Google times out and a connection to the database's private address times out too: a VPC firewall deny drops the packets and answers nothing, so a probe sees a timeout, never "connection refused" (measured on the 0.12.38-rc.1 install: TCP to the database's private address on 5432 timed out after 10 s);
8. that gcloud takes `--command=bun,--bun,<script>` with an empty `--args=`, and that an execution's argument override lands after the script, where the task refuses it.
