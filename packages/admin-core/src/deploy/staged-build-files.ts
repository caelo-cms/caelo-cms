// SPDX-License-Identifier: MPL-2.0

/**
 * #842 — a staged run that cannot be read as the build it claims to be.
 *
 * #1877 — a staged GCS run is its staging slot (staging-slots.ts), which
 * holds the whole build with its manifest; the run's own prefix with the
 * files that differed from live, and the file list next to it, are gone.
 */

/**
 * A staged run cannot be read as the build it claims to be: its slot has no
 * manifest, or holds another run (quality/staged-origin.ts). The fix is
 * always the same (Run Stage again), so callers map it to a conflict, not a
 * server fault. Bucket I/O failures stay plain errors.
 */
export class StagedRunError extends Error {
  override readonly name = "StagedRunError";
}
