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
 * could not start); a task without its bucket, or with an argument, is 2.
 */

import { gcsTransport, PIPELINE_BUCKET_ENV_VAR } from "@caelo-cms/static-generator/gcs";
import { registerTransport, shardMain } from "@caelo-cms/static-generator/shard";
import { installStageConsumers } from "../stage-consumers.js";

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
  return shardMain([], env);
}

if (import.meta.main) {
  process.exit(await renderTaskMain());
}
