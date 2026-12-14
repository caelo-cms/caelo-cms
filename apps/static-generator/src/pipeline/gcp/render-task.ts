#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the entry point of the render job on
 * Google Cloud (`caelo-<env>-render`, provisioning render-job-setup.ts):
 * one task is one shard. It registers the `gs` transport for the install's
 * pipeline bucket and runs the shard's command line, nothing else.
 *
 * The admin starts one execution per Stage with `CAELO_SHARD_MANIFEST` as
 * its only override; Cloud Run gives each task `CLOUD_RUN_TASK_INDEX` (its
 * shard number) and `CLOUD_RUN_TASK_COUNT`. The job's account reads the
 * pipeline bucket and creates a run's outputs in it; it holds no database
 * URL, no secret and no way to call the admin, and the shard refuses to run
 * with a database URL in its environment (`shard-cli.ts`).
 *
 * Exit codes are the shard's (0 rendered, 1 a chunk failed, 2 it could not
 * start); a task without its bucket is 2.
 */

import { main } from "../shard-cli.js";
import { registerTransport } from "../transports.js";
import { gcsTransport, PIPELINE_BUCKET_ENV_VAR } from "./gcs-transport.js";

/**
 * Run one render task.
 *
 * @returns the process's exit code.
 */
export async function renderTaskMain(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const bucket = env[PIPELINE_BUCKET_ENV_VAR]?.trim();
  if (!bucket) {
    process.stderr.write(
      `${PIPELINE_BUCKET_ENV_VAR} is not set on the render job, so a task does not know its bucket; \`cms-provision upgrade\` sets the job up\n`,
    );
    return 2;
  }
  registerTransport("gs", gcsTransport({ bucket }));
  return main(argv, env);
}

if (import.meta.main) {
  process.exit(await renderTaskMain());
}
