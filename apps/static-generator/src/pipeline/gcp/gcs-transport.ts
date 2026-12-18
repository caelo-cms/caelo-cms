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
 *   write  create-only. An object that exists is left as it is. The write
 *          counts as done only when that object holds exactly these bytes
 *          (its `md5Hash` is theirs): a write tried again after its answer
 *          was lost finds its own object. Any other object there was put
 *          by someone else, ahead of the shard, to be taken for its output;
 *          the write fails, and with it the chunk. Nothing a shard wrote
 *          changes after the admin read it: the job's account may create,
 *          not replace or delete.
 *
 * The transport takes URLs of its own bucket only (`CAELO_PIPELINE_BUCKET`
 * on the job), so a manifest cannot point a task's token at another bucket.
 *
 * A refusal (401, 403, an object of another bucket) is thrown as an
 * {@link ObjectAccessRefusedError}: the shard ends with exit 2, "could not
 * start", and the message names the object and the grant.
 */

import { ObjectAccessRefusedError, type ObjectTransport } from "../transports.js";
import {
  defaultGcsDeps,
  type GcsDeps,
  GcsError,
  gcsMd5,
  gcsObjects,
  gsUrl,
  parseGsUrl,
} from "./gcs-objects.js";

/**
 * A refusal as the shard reads it ({@link ObjectAccessRefusedError}: exit 2),
 * with Cloud Storage's own words; any other failure as it was.
 */
async function refusalsAsSetupErrors<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof GcsError && (e.status === 401 || e.status === 403)) {
      throw new ObjectAccessRefusedError(e.message);
    }
    throw e;
  }
}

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
      throw new ObjectAccessRefusedError(
        `this task works in gs://${opts.bucket} only, and its run names an object in gs://${bucket}`,
      );
    }
    return object;
  };
  return {
    async read(url) {
      const object = objectOf(url);
      return refusalsAsSetupErrors(() => objects.read(opts.bucket, object));
    },
    async write(url, bytes) {
      const object = objectOf(url);
      const answer = await refusalsAsSetupErrors(() =>
        objects.write(opts.bucket, object, bytes, { createOnly: true }),
      );
      if (answer === "written") return;
      const there = await refusalsAsSetupErrors(() => objects.stat(opts.bucket, object));
      if (there?.md5Hash !== gcsMd5(bytes) || there.bytes !== bytes.byteLength) {
        throw new GcsError(
          `${gsUrl(opts.bucket, object)} is there already${there ? ` with other bytes (${there.bytes} bytes, created ${there.createdAt.toISOString()})` : ""}: this shard did not write it, and does not take it for its own`,
        );
      }
    },
  };
}
