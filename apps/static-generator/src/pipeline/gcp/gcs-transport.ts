// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the `gs` transport of a render task on
 * Google Cloud (`docs/dev/stage-pipeline.md`, section 3): a shard reads and
 * writes the objects its manifest names as `gs://<bucket>/<object>` with
 * the render job's own identity. No URL is signed (docs/dev/render-job.md
 * says why).
 *
 *   read   the object's bytes; `null` when it is not there yet (404). A
 *          refusal (401, 403) throws at once: the shard fails the chunk
 *          instead of waiting for an input it may never read.
 *   write  create-only. An object that exists is left as it is and the
 *          write counts as done: a write tried again after its answer was
 *          lost finds its own object, and the first bytes stay. So nothing
 *          a shard wrote changes after the admin read it. The job's account
 *          could not replace an object anyway (it may create, not delete).
 *
 * The transport takes URLs of its own bucket only (`CAELO_PIPELINE_BUCKET`
 * on the job), so a manifest cannot point a task's token at another bucket.
 */

import type { ObjectTransport } from "../transports.js";
import { defaultGcsDeps, type GcsDeps, GcsError, gcsObjects, parseGsUrl } from "./gcs-objects.js";

/** The env var naming the pipeline bucket, on the render job and on the admin. */
export const PIPELINE_BUCKET_ENV_VAR = "CAELO_PIPELINE_BUCKET";

/**
 * The `gs` transport for the objects of `bucket`.
 *
 * @example
 *   registerTransport("gs", gcsTransport({ bucket: "acme-caelo-production-pipeline" }));
 */
export function gcsTransport(opts: {
  readonly bucket: string;
  readonly deps?: GcsDeps;
}): ObjectTransport {
  const objects = gcsObjects(opts.deps ?? defaultGcsDeps());
  const objectOf = (url: string): string => {
    const { bucket, object } = parseGsUrl(url);
    if (bucket !== opts.bucket) {
      throw new GcsError(
        `this task works in gs://${opts.bucket} only, and its run names an object in gs://${bucket}`,
      );
    }
    return object;
  };
  return {
    async read(url) {
      return objects.read(opts.bucket, objectOf(url));
    },
    async write(url, bytes) {
      await objects.write(opts.bucket, objectOf(url), bytes, { createOnly: true });
    },
  };
}
