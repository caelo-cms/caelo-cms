// SPDX-License-Identifier: MPL-2.0

/**
 * The converge job's checkpoint (#819): `converge/converge-job.json` in the
 * install's ops bucket. NOT under `install/` next to install.json: the
 * upgrader's service account may write `install/` (its object grant is
 * conditioned on that prefix, upgrader-setup.ts), and this file steers a
 * run as the provisioner — its backup and rollback targets would be
 * tamperable from there (#883 review). Only the provisioner and the
 * operator, who hold the whole bucket, can write `converge/`. It has the
 * install job's status shape
 * (install-job.ts {@link InstallJobStatusSchema}: which execution runs, its
 * phase, whether it finished) plus what a killed run's successor must
 * reuse instead of recomputing:
 *
 *   - `targetVersion` / `fromVersion`: the update it belongs to. A run for
 *     another target starts fresh; a run for the same target resumes;
 *   - `stepVersion` (#1993): the stepping stone it was installing on the way,
 *     if any. Once install.json names it, it is installed and a resumed
 *     run goes on from there; otherwise the run resumes that step;
 *   - `granted` (#1993): the roles the job granted its own account for this
 *     update, named when a later run says what changed;
 *   - `backup`: the pre-upgrade backup (a new one could hold the
 *     half-migrated schema);
 *   - `priorRevisions`: the revisions that served before the update (the
 *     rollback targets; the serving one may already be the new release's).
 *
 * Whether a successor starts, attaches or is done is {@link decideInstallJob}'s
 * call, as for the install job. No secret ever lands here (assertNoSecrets).
 */

import { z } from "zod";
import { InstallJobStatusSchema, readJobStatusDoc, writeJobStatusDoc } from "./install-job.js";
import type { SyncGcloud } from "./state-store.js";

const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

export const ConvergeCheckpointSchema = InstallJobStatusSchema.extend({
  /** The release this converge installs. */
  targetVersion: z.string().regex(VERSION),
  /**
   * #1993 — the stepping stone the run is installing on the way to
   * `targetVersion`; absent while it installs the target itself. Optional:
   * a checkpoint written before stepping stones names none.
   */
  stepVersion: z.string().regex(VERSION).optional(),
  /**
   * install.json's release when the current step started (the version it
   * is judged from): the installed release for the first step, the
   * stepping stone before it for a later one.
   */
  fromVersion: z.string().regex(VERSION),
  /** The update request it serves (the last one that ran it). */
  requestId: z.string().uuid(),
  /**
   * #1993 — roles stage 2 granted the job's own account for this update
   * (converge-job-self-grant.md), so a later message that says what changed
   * names them. Optional: older checkpoints and runs that granted none.
   */
  granted: z.array(z.string().min(1)).optional(),
  backup: z
    .object({
      projectId: z.string().min(1),
      instance: z.string().min(1),
      backupId: z.string().min(1),
    })
    .optional(),
  priorRevisions: z
    .object({
      admin: z.string().min(1),
      gateway: z.string().min(1),
      // #1328 — absent in a checkpoint an older release wrote.
      "staging-gateway": z.string().min(1).optional(),
      "mcp-auth-proxy": z.string().min(1).optional(),
    })
    .optional(),
});
/**
 * The ops-bucket prefix of the converge job's own files — outside the
 * upgrader's `install/` grant on purpose (see the file comment).
 */
export const CONVERGE_STATE_PREFIX = "converge";

/** What `converge/converge-job.json` records. */
export type ConvergeCheckpoint = z.infer<typeof ConvergeCheckpointSchema>;

/** `gs://<bucket>/converge/converge-job.json`. */
export function convergeCheckpointUrl(bucket: string): string {
  return `gs://${bucket}/${CONVERGE_STATE_PREFIX}/converge-job.json`;
}

/** The checkpoint as the bucket holds it now (never cached), or null. */
export function readConvergeCheckpoint(bucket: string, run: SyncGcloud): ConvergeCheckpoint | null {
  return readJobStatusDoc(convergeCheckpointUrl(bucket), ConvergeCheckpointSchema, run);
}

/** Replace the checkpoint. */
export function writeConvergeCheckpoint(
  bucket: string,
  checkpoint: ConvergeCheckpoint,
  run: SyncGcloud,
): void {
  writeJobStatusDoc(convergeCheckpointUrl(bucket), ConvergeCheckpointSchema, checkpoint, run);
}
