// SPDX-License-Identifier: MPL-2.0

/**
 * After an upgrade rolled: record the digests that now serve, so nothing
 * re-deploys an older release — install.json (what a wizard re-run deploys
 * and what the in-cloud upgrader judges the next update by) and, where the
 * stack work dir outlives the run, the Pulumi stack config (what a plain
 * `pulumi up` in that dir deploys).
 *
 * The roll already succeeded, so a failed write never undoes it, and one
 * failing never skips the other. But it is a failed upgrade, not a warning
 * (#860, CLAUDE.md §2 no fallbacks): a run that exits 0 while install.json
 * still names the previous release leaves every later update judging
 * against a stale record. So each failure prints the exact manual fix, and
 * the outcome names which record failed and why, so the caller's last
 * message names that record instead of guessing.
 */

import { pulumiErrorReason } from "../adopt-existing.js";
import type { ImageDigests } from "../install-state.js";

/** Pinning the digests in the Pulumi stack config of the run's own work dir. */
export interface StackPin {
  /** Pin the digests. Throws when it cannot. */
  readonly pin: (
    digests: ImageDigests,
  ) => Promise<{ readonly removedOverrides: readonly string[] }>;
  /** The commands that pin `digests` by hand, runnable where this run runs. */
  readonly recovery: (digests: ImageDigests) => string;
}

/** Where the records go; the real ones are wired in lifecycle.ts. */
export interface RecordRolledDeps {
  /** Write install.json (recordImageDigests). Throws when it cannot. */
  readonly recordInstall: (digests: ImageDigests, releaseVersion: string | null) => void;
  /**
   * The stack config to pin, or null when the run keeps none: the converge
   * job's work dir lives in its container and dies with it, so a pin there
   * would record nothing anyone reads (converge-job-gcp.ts).
   */
  readonly stack: StackPin | null;
  /** Where install.json lives, for the manual fix (`gs://…/install.json` or a path). */
  readonly installJsonLocation: string;
  readonly log: {
    readonly info: (message: string) => void;
    readonly warn: (message: string) => void;
    readonly error: (message: string) => void;
  };
}

/** One record's result: written, or why not (one line). */
export type RecordResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** What {@link recordRolledDigests} wrote, record by record. */
export interface RecordRolledOutcome {
  readonly installJson: RecordResult;
  /** Null when the run keeps no stack config ({@link RecordRolledDeps.stack}). */
  readonly stackConfig: RecordResult | null;
}

/** Whether every record the run keeps was written; false fails the upgrade. */
export function rolledRecordsOk(outcome: RecordRolledOutcome): boolean {
  return outcome.installJson.ok && outcome.stackConfig?.ok !== false;
}

/**
 * The records that could not be written, each named with its reason, for
 * the upgrade's last message: "install.json (…)", "the Pulumi stack config
 * on this machine (…)".
 */
export function unrecordedRecords(outcome: RecordRolledOutcome): string[] {
  const failed: string[] = [];
  if (!outcome.installJson.ok) failed.push(`install.json (${outcome.installJson.reason})`);
  if (outcome.stackConfig && !outcome.stackConfig.ok) {
    failed.push(`the Pulumi stack config on this machine (${outcome.stackConfig.reason})`);
  }
  return failed;
}

/** The first line of an error. */
function firstLine(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).split("\n")[0] ?? "";
}

/**
 * Record the rolled `digests` (and `releaseVersion`, when known).
 *
 * @returns each record's result; when {@link rolledRecordsOk} is false the
 *   upgrade must end failed — the fix for each failure has been printed.
 */
export async function recordRolledDigests(
  digests: ImageDigests,
  releaseVersion: string | null,
  deps: RecordRolledDeps,
): Promise<RecordRolledOutcome> {
  const { log } = deps;
  if (!releaseVersion) {
    log.warn(
      "Could not tell which Caelo release these images are (no version tag points at them), so install.json records none; in-product updates stay unavailable until an upgrade to a released version.",
    );
  }
  let installJson: RecordResult = { ok: true };
  try {
    deps.recordInstall(digests, releaseVersion);
  } catch (e) {
    installJson = { ok: false, reason: firstLine(e) };
    const fields = {
      imageDigests: digests,
      ...(releaseVersion ? { releaseVersion } : {}),
    };
    // With no known version the fix must REMOVE the recorded one: left in
    // place, the previous release's version would sit next to the new
    // digests, and the upgrader (which matches records by digest only)
    // would judge the next update's downgrade / minFromVersion against it.
    const versionFix = releaseVersion
      ? ""
      : '\nAlso delete the "releaseVersion" field from that file: it names the previous release, not the one that serves now.';
    log.error(
      `The new release serves, but its digests could not be recorded in ${deps.installJsonLocation} (${installJson.reason}). Set these fields there before anything else, or a re-run of the installer deploys another release and in-product updates refuse to run:\n${JSON.stringify(fields, null, 2)}${versionFix}`,
    );
  }
  if (deps.stack === null) return { installJson, stackConfig: null };
  let stackConfig: RecordResult = { ok: true };
  try {
    const { removedOverrides } = await deps.stack.pin(digests);
    log.info("Pinned the rolled image digests in the Pulumi stack config.");
    if (removedOverrides.length > 0) {
      log.warn(
        `Removed ${removedOverrides.join(", ")} from the stack config: those image overrides win over the digest pins, so a later \`pulumi up\` would have rolled back to them.`,
      );
    }
  } catch (e) {
    // The Automation API reports every failed call as `code: -2` (its exec
    // wraps a non-zero exit too); Pulumi's own `error:` line further down is
    // the reason. The v0.12.29 converge showed an unparsable Pulumi.yaml as
    // "code: -2", which read like a missing binary.
    stackConfig = { ok: false, reason: pulumiErrorReason(e) };
    log.error(
      `Could not pin the rolled digests in the Pulumi stack config on this machine (${stackConfig.reason}). The installer sets the digests itself before each \`pulumi up\` it runs, so only a manual \`pulumi up\` deploys what this file says. Before any manual \`pulumi up\`, run:\n${deps.stack.recovery(digests)}`,
    );
  }
  return { installJson, stackConfig };
}
