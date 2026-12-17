// SPDX-License-Identifier: MPL-2.0

/**
 * #1884, #2034 — naming every file of a new Firebase Hosting version that
 * copies files Hosting already stores: Publish live, a rollback, a
 * plugin-data release and the redirect sync. A version is a complete file
 * set, so every path is named, in `populateFiles` requests of at most
 * {@link POPULATE_BATCH} entries (Hosting refuses a larger one),
 * {@link PARALLEL_POPULATES} at once, each retried like any provider write
 * (Hosting answers 429 under load). A Stage, which learns its files while
 * the generator writes them, batches the same way in its build upload
 * (static-publisher-firebase.ts).
 *
 * Still one entry per file: a one-page change at 50,000 pages is 50 calls,
 * about 15–20 s at 10 in flight (measured in #2034). `versions.clone` could
 * make a copy one call, but never with an `exclude` filter: those drop
 * files silently above about 10,000 files (#2013).
 */

import { retryingWrite } from "./provider-writes.js";
import { UploadLanes } from "./upload-lanes.js";

/** A Firebase Hosting REST call, authorised by the caller. */
export type FirebaseCall = <T>(
  path: string,
  init?: { method?: string; body?: string },
) => Promise<T>;

/**
 * Most entries one `populateFiles` request may carry: "a maximum of 1000
 * file hashes in each API request" (Hosting REST deploy guide). #1877 —
 * the batch size firebase-tools uses; 250 before.
 */
export const POPULATE_BATCH = 1000;

/** `populateFiles` calls in flight at once (firebase-tools: 10). */
export const PARALLEL_POPULATES = 10;

/** Hosting's answer to one `populateFiles` request. */
export interface PopulateFilesResponse {
  uploadRequiredHashes?: string[];
  uploadUrl: string; // e.g. "https://upload-firebasehosting.googleapis.com/upload/sites/<site>/versions/<versionId>/files"
}

/**
 * Name every file of `files` (path with a leading `/` → sha256 of the
 * gzipped body) on version `versionId` of `site`. Returns every hash
 * Hosting still needs, over all requests, and the upload URL it answered
 * with (null only when `files` is empty). The first request that fails
 * after its retries fails the whole call.
 */
export async function populateVersionFiles(args: {
  readonly call: FirebaseCall;
  readonly site: string;
  readonly versionId: string;
  readonly files: Iterable<readonly [string, string]>;
}): Promise<{ readonly uploadUrl: string | null; readonly required: ReadonlySet<string> }> {
  const entries = [...args.files];
  const lanes = new UploadLanes(PARALLEL_POPULATES);
  const required = new Set<string>();
  let uploadUrl: string | null = null;
  const batches: Record<string, string>[] = [];
  for (let at = 0; at < entries.length; at += POPULATE_BATCH) {
    batches.push(Object.fromEntries(entries.slice(at, at + POPULATE_BATCH)));
  }
  await Promise.all(
    batches.map((files) =>
      lanes.run(async () => {
        const populate = await retryingWrite(() =>
          args.call<PopulateFilesResponse>(
            `sites/${args.site}/versions/${args.versionId}:populateFiles`,
            { method: "POST", body: JSON.stringify({ files }) },
          ),
        );
        uploadUrl = populate.uploadUrl;
        for (const h of populate.uploadRequiredHashes ?? []) required.add(h);
      }),
    ),
  );
  return { uploadUrl, required };
}
