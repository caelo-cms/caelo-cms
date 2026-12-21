// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the error a run fails with. Its own
 * module so the parts that read a shard's output (`shard-output.ts`) and the
 * coordinator throw the same class without importing each other.
 */

/** A shard failed a chunk, ended without one, or the run was stopped. */
export class PipelineRunError extends Error {
  override readonly name = "PipelineRunError";
  constructor(
    message: string,
    /** The site's content was refused: `message` names what to change. */
    readonly refusal: boolean = false,
  ) {
    super(message);
  }
}
