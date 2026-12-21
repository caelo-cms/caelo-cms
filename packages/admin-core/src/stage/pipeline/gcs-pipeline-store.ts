// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the run store of a Google Cloud install
 * (`gcp`, `gcp-firebase`): the pipeline bucket
 * (`<project>-caelo-<env>-pipeline`, provisioning render-job-setup.ts).
 *
 * An object's name is its key (`store.ts` `pipelineKeys`), and a shard
 * reaches it as `gs://<bucket>/<key>` with the render job's own identity:
 *
 *   runs/<run>/in/…    the admin writes, the tasks read
 *   runs/<run>/out/…   the tasks create (never replace), the admin reads
 *   content/<run>/…    the admin writes and keeps, the tasks read (a page's
 *                      content, read again by later runs)
 *   packs/<run>/…      what the admin keeps beyond a run, for itself: what
 *   entries/<run>…     a consumer keeps of a chunk, the built pages'
 *   faces/<run>…       entries for the site files and the faces (one
 *                      object, or one per segment of page ids)
 *
 * No URL is signed. A keyless account signs through one IAM call per URL,
 * about 1,000 of them before the job of a 50,000-page Stage could start
 * (docs/dev/render-job.md has the numbers), so the URLs here cost nothing
 * and are built in any order.
 *
 * The bucket deletes by age only under `runs/`; the admin deletes a run
 * when it ends ({@link PipelineStore.deletePrefix}) and what it keeps
 * when the record no longer names it. So every key this store takes must be one
 * `keyClass` knows: an object under a name nobody classified could be a
 * kept one under `runs/`, which the bucket would delete after a day.
 */

import { defaultGcsDeps, type GcsDeps, gcsObjects, gsUrl } from "@caelo-cms/static-generator/gcs";
import { keyClass, type PipelineStore } from "./store.js";

/** Objects deleted at once: enough to clear a run in about a second. */
const DELETES_AT_ONCE = 32;

/** A run's prefix or one of its kept prefixes: what {@link PipelineStore.deletePrefix} takes. */
const RUN_PREFIX = /^(runs|packs|content|entries)\/[0-9a-f-]{36}\/?$/;

/** Run `fn` over `items`, at most `width` at once; the first failure is thrown after all ended. */
async function eachLimited<T>(
  items: readonly T[],
  width: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const worker = async (): Promise<void> => {
    for (;;) {
      const item = items[next];
      next += 1;
      if (item === undefined) return;
      try {
        await fn(item);
      } catch (e) {
        failures.push(e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  if (failures.length > 0) throw failures[0];
}

/**
 * The run store in `bucket`.
 *
 * @param deps - test seam; a process on Google Cloud uses its own account.
 *
 * @example
 *   const store = gcsPipelineStore("acme-caelo-production-pipeline");
 *   await store.put(pipelineKeys.manifest(runId), JSON.stringify(manifest));
 *   await store.readUrl(pipelineKeys.manifest(runId));
 *   // → "gs://acme-caelo-production-pipeline/runs/<run>/in/manifest.json"
 */
export function gcsPipelineStore(bucket: string, deps: GcsDeps = defaultGcsDeps()): PipelineStore {
  if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket)) {
    throw new Error(`pipeline store: "${bucket}" is not a bucket name`);
  }
  const objects = gcsObjects(deps);
  /** The object of `key`; throws for a key that is none of the pipeline's. */
  const objectOf = (key: string): string => {
    keyClass(key);
    return key;
  };
  return {
    async put(key, body) {
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      await objects.write(bucket, objectOf(key), bytes);
    },
    async get(key) {
      return objects.read(bucket, objectOf(key));
    },
    async stat(key) {
      // The bucket's own size and `timeCreated`: a shard's output is
      // untrusted, and the coordinator holds both to its rules before it
      // reads a byte (shard-output.ts).
      const meta = await objects.stat(bucket, objectOf(key));
      return meta === null ? null : { bytes: meta.bytes, createdAt: meta.createdAt };
    },
    async getRange(key, start, length) {
      const bytes = await objects.read(bucket, objectOf(key), { start, length });
      if (bytes === null) {
        throw new Error(`pipeline store: "${key}" is not there (${gsUrl(bucket, key)})`);
      }
      return bytes;
    },
    async delete(keys) {
      await eachLimited(keys.map(objectOf), DELETES_AT_ONCE, (object) =>
        objects.remove(bucket, object),
      );
    },
    async deletePrefix(prefix) {
      if (!RUN_PREFIX.test(prefix)) {
        throw new Error(
          `pipeline store: "${prefix}" is no run's prefix; only runs/<run>, packs/<run>, content/<run> and entries/<run> are deleted whole`,
        );
      }
      // The prefix names a directory: `runs/<run>` must not reach a longer
      // name that starts the same.
      const directory = prefix.endsWith("/") ? prefix : `${prefix}/`;
      const names = await objects.list(bucket, directory);
      await eachLimited(names, DELETES_AT_ONCE, (object) => objects.remove(bucket, object));
    },
    async readUrl(key) {
      const cls = keyClass(key);
      if (cls !== "run-in" && cls !== "kept-in") {
        throw new Error(
          `pipeline store: a shard reads only a run's inputs and kept content, and "${key}" is neither (runs/<run>/in/…, content/<run>/…)`,
        );
      }
      return gsUrl(bucket, key);
    },
    async writeUrl(key) {
      if (keyClass(key) !== "run-out") {
        throw new Error(
          `pipeline store: a shard writes only a run's outputs, and "${key}" is none (runs/<run>/out/…); the render job's account may create nothing else`,
        );
      }
      return gsUrl(bucket, key);
    },
  };
}
