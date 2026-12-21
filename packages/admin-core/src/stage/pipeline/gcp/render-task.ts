#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the entry point of the render job on
 * Google Cloud (`caelo-<env>-render`, provisioning render-job-setup.ts):
 * one task is one shard. It is the install's shard (`../shard-cli.ts`)
 * with one thing before it: the `gs` transport for the install's pipeline
 * bucket. So it registers the transport, installs the install's consumers
 * (a shard must hold the same list as the coordinator, or it refuses the
 * run) and runs the shard's command line, nothing else.
 *
 * The admin starts one execution per Stage with `CAELO_SHARD_MANIFEST` as
 * its only override; Cloud Run gives each task `CLOUD_RUN_TASK_INDEX` (its
 * shard number) and `CLOUD_RUN_TASK_COUNT`. The job's account reads the
 * pipeline bucket and creates a run's outputs in it; it holds no database
 * URL, no secret and no way to call the admin, and the shard refuses to run
 * with a database URL in its environment.
 *
 * It takes no argument, and refuses any. The job runs it as its command
 * (`bun --bun <this file>`, provisioning render-job-setup.ts), and an
 * execution's overrides can replace a container's arguments but never its
 * command. So an override's arguments land here, after this file, and the
 * task ends with 2 before it reads anything: an override cannot swap the
 * script, and cannot point the shard at another manifest or shard number.
 *
 * Like `../stage-consumers.ts`, this module and what it imports open no
 * database. Exit codes are the shard's (0 rendered, 1 a chunk failed, 2 it
 * could not start); a task without its bucket, or with an argument, is 2,
 * and so is one whose account may not read or write the run's objects
 * (`cms-provision upgrade` sets the grants).
 *
 * A task that fails leaves its message where the admin reads it: the
 * object `<CAELO_SHARD_FAILURE_NOTES><task index>.txt`, a second override
 * the admin passes (the run's `out/failed/` prefix, which the job's create
 * grant covers). The admin cannot read a task's log, and Cloud Run reports
 * only its exit code, so without the note the Stage's error could say only
 * "exit 2". A task whose create grant is gone too leaves none; the admin
 * then says what exit 2 means and where the log is.
 */

import { gcsTransport, PIPELINE_BUCKET_ENV_VAR } from "@caelo-cms/static-generator/gcs";
import { registerTransport, runShardCommand, writeObject } from "@caelo-cms/static-generator/shard";
import { installStageConsumers } from "../stage-consumers.js";

/** The override naming the prefix a failed task leaves its message under (cloud-run-shard-launcher.ts). */
export const SHARD_FAILURE_NOTES_ENV_VAR = "CAELO_SHARD_FAILURE_NOTES";

/** The most of a failure's message a note holds (the admin reads at most this). */
export const FAILURE_NOTE_MAX_CHARS = 2000;

/**
 * Whether `prefix` is the failure notes prefix of the run whose manifest
 * the task was given: `gs://<bucket>/runs/<run>/out/failed/`, the same
 * bucket and run as `gs://<bucket>/runs/<run>/in/manifest.json`. So the
 * second override cannot make a task write anywhere else: not another
 * run's objects, not an input, not a kept object. (The gs transport also
 * takes the job's bucket only, the write is create-only, and IAM lets the
 * job create under a run's `out/` only.)
 */
function failureNotesOfOwnRun(prefix: string, manifestUrl: string | undefined): boolean {
  const notes = /^gs:\/\/([^/]+)\/runs\/([0-9a-f-]{36})\/out\/failed\/$/.exec(prefix);
  const manifest = /^gs:\/\/([^/]+)\/runs\/([0-9a-f-]{36})\/in\/manifest\.json$/.exec(
    manifestUrl?.trim() ?? "",
  );
  return (
    notes !== null && manifest !== null && notes[1] === manifest[1] && notes[2] === manifest[2]
  );
}

/**
 * Leave `message` for the admin under the notes prefix the execution names,
 * as this task's note. Never throws: a note that cannot be written is told
 * on stderr, and the exit code stands.
 */
export async function leaveFailureNote(
  env: Readonly<Record<string, string | undefined>>,
  message: string,
): Promise<void> {
  const prefix = env[SHARD_FAILURE_NOTES_ENV_VAR]?.trim() ?? "";
  const index = env.CLOUD_RUN_TASK_INDEX ?? "";
  if (!/^\d{1,4}$/.test(index) || !failureNotesOfOwnRun(prefix, env.CAELO_SHARD_MANIFEST)) return;
  try {
    // The gs transport takes this job's bucket only; the write is create-only.
    await writeObject(`${prefix}${index}.txt`, message.slice(0, FAILURE_NOTE_MAX_CHARS));
  } catch (e) {
    process.stderr.write(
      `the task's failure could not be left for the admin: ${e instanceof Error ? e.message : String(e)}\n`,
    );
  }
}

/**
 * Run one render task.
 *
 * @returns the process's exit code.
 */
export async function renderTaskMain(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  if (argv.length > 0) {
    process.stderr.write(
      `the render task takes no arguments and got ${argv.length} (${JSON.stringify(argv).slice(0, 200)}); its manifest comes from CAELO_SHARD_MANIFEST and its shard from CLOUD_RUN_TASK_INDEX. An execution that passes arguments is not one the admin starts\n`,
    );
    return 2;
  }
  const bucket = env[PIPELINE_BUCKET_ENV_VAR]?.trim();
  if (!bucket) {
    process.stderr.write(
      `${PIPELINE_BUCKET_ENV_VAR} is not set on the render job, so a task does not know its bucket; \`cms-provision upgrade\` sets the job up\n`,
    );
    return 2;
  }
  registerTransport("gs", gcsTransport({ bucket }));
  installStageConsumers();
  const end = await runShardCommand([], env);
  if (end.code !== 0 && end.message !== null) await leaveFailureNote(env, end.message);
  return end.code;
}

if (import.meta.main) {
  process.exit(await renderTaskMain());
}
