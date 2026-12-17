// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — the full Hosting version a Publish live releases on
 * gcp-firebase, made from the version the live channel serves.
 *
 * A Stage's own Hosting version names only the files that Stage changed: it
 * parks their bytes in Hosting and is never released (staging is served from
 * the staging slot). So Publish live builds the full version, and it does so
 * from the live one instead of naming every file again:
 *
 *   1. list the live version's files (pages of {@link LIST_PAGE_SIZE});
 *   2. clone the live version, unfinalized and WITHOUT a filter
 *      (`versions:clone`, a long-running operation);
 *   3. one `populateFiles` per {@link POPULATE_BATCH} of the delta: every
 *      path whose hash the build changed or added, and `""` for every path
 *      the build no longer has (Hosting takes the path out of the version);
 *   4. upload whatever hash Hosting asks for, from the caller's bytes (the
 *      staging slot);
 *   5. list the clone and compare it, path by path, with the build. A clone
 *      that differs is deleted and the version is made the old way instead:
 *      a new version that names every file ({@link buildFullVersion}'s
 *      `full` route);
 *   6. finalize with the live config (`updateMask=status,config`). The
 *      caller releases it.
 *
 * Measured on a real site of 50,000 files on 2026-12-16
 * (docs/dev/firebase-hosting-versions.md): a Publish live this way took
 * 15.7 s, naming every file 24 to 26 s. A clone without a filter was
 * complete in 5 of 5 checks. A clone WITH `exclude` is never made: it drops
 * files silently above about 10,000 of them (one excluded path left 30,001
 * of 50,000). Step 5 is there because the clone is the one step whose
 * completeness Caelo cannot see otherwise.
 */

import type { FirebaseVersionConfig } from "./firebase-version-headers.js";
import { retryingWrite } from "./provider-writes.js";
import { UploadLanes } from "./upload-lanes.js";

/** A Firebase Hosting REST call, authorised by the caller. */
export type FirebaseCall = <T>(
  path: string,
  init?: { method?: string; body?: string },
) => Promise<T>;

/**
 * Files per page of a version's file listing: Hosting's largest. Listing
 * 50,000 files took 18 to 23 s at the default page size (1,000) and 3 to
 * 5.5 s at this one.
 */
export const LIST_PAGE_SIZE = 10_000;

/**
 * Most entries one `populateFiles` request may carry: "a maximum of 1000
 * file hashes in each API request" (Hosting REST deploy guide). #1877 —
 * the batch size firebase-tools uses; 250 before.
 */
export const POPULATE_BATCH = 1000;

/** `populateFiles` calls in flight at once (firebase-tools: 10). */
export const PARALLEL_POPULATES = 10;

/** Uploads in flight while a Publish live fills what Hosting lost (rare: the Stages parked it). */
const PARALLEL_LIVE_UPLOADS = 50;

/** How long a clone may take: 10 to 16 s were measured at 50,000 files. */
const CLONE_WAIT_MS = 10 * 60 * 1000;

/** The wait between two polls of the clone's operation. */
const CLONE_POLL_MS = 500;

/** What a full version is built with. */
export interface FullVersionDeps {
  /** A Hosting REST call, authorised by the caller. */
  readonly call: FirebaseCall;
  /** Upload gzipped bytes under their hash to a version's upload URL. */
  readonly upload: (uploadUrl: string, sha256: string, gzipped: Buffer) => Promise<void>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** Called when a step ends, with its name: the Publish live's phases. */
  readonly lap?: (phase: string) => void;
}

/** What the full version holds. */
export interface FullVersionArgs {
  readonly site: string;
  /** The version the live channel serves (`sites/<s>/versions/<v>`); null when nothing is live yet. */
  readonly liveVersion: string | null;
  /** Every file of the version, `/path` → Hosting hash (the SHA-256 of its gzip). */
  readonly files: ReadonlyMap<string, string>;
  /** The config the version goes live with. */
  readonly config: FirebaseVersionConfig;
  /** The gzipped bytes of `path`, for a hash Hosting asks for; they must hash to the file's hash. */
  readonly gzippedBytes: (path: string) => Promise<Buffer>;
}

/** The finalized version, and how it was made. */
export interface FullVersion {
  readonly versionName: string;
  /** `clone`: a copy of the live version with the delta; `full`: every file named. */
  readonly route: "clone" | "full";
  /** Paths named in `populateFiles`, removals included. */
  readonly populated: number;
  /** Paths the delta took out of the clone. */
  readonly removed: number;
  /** Files uploaded because Hosting lacked their bytes. */
  readonly uploaded: number;
  /** Why the clone was given up for the full route; null when it was not. */
  readonly fallback: string | null;
}

/**
 * Every file of a version, `/path` → hash, in pages of {@link LIST_PAGE_SIZE}.
 */
export async function listVersionFileMap(
  call: FirebaseCall,
  site: string,
  versionName: string,
): Promise<Map<string, string>> {
  const versionId = versionName.split("/").pop() ?? "";
  const files = new Map<string, string>();
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({ pageSize: String(LIST_PAGE_SIZE) });
    if (pageToken) query.set("pageToken", pageToken);
    const page = await call<{ files?: { path: string; hash: string }[]; nextPageToken?: string }>(
      `sites/${site}/versions/${versionId}/files?${query.toString()}`,
    );
    for (const f of page.files ?? []) files.set(f.path, f.hash);
    pageToken = page.nextPageToken || undefined;
  } while (pageToken);
  return files;
}

/** A Hosting long-running operation (`versions:clone`). */
interface Operation {
  readonly name?: string;
  readonly done?: boolean;
  readonly error?: { readonly code?: number; readonly message?: string };
  readonly response?: { readonly name?: string };
}

/** Clone `sourceVersion` unfinalized, with no filter, and wait for the copy. */
async function cloneUnfinalized(
  deps: FullVersionDeps,
  site: string,
  sourceVersion: string,
): Promise<string> {
  // Never an include or exclude filter: see the file comment.
  let op = await deps.call<Operation>(`sites/${site}/versions:clone`, {
    method: "POST",
    body: JSON.stringify({ sourceVersion, finalize: false }),
  });
  const deadline = deps.now() + CLONE_WAIT_MS;
  while (!op.done) {
    if (!op.name) {
      throw new Error(
        `firebase publisher: Hosting answered the copy of ${sourceVersion} with an operation without a name, so its end cannot be awaited. Publish live again.`,
      );
    }
    if (deps.now() >= deadline) {
      throw new Error(
        `firebase publisher: the copy of the live version ${sourceVersion} was not done after ${CLONE_WAIT_MS / 60_000} minutes (${op.name}). Nothing was released; Publish live again.`,
      );
    }
    await deps.sleep(CLONE_POLL_MS);
    op = await deps.call<Operation>(op.name);
  }
  if (op.error) {
    throw new Error(
      `firebase publisher: copying the live version ${sourceVersion} failed (${op.error.code ?? "?"}): ${op.error.message ?? "no detail"}. Nothing was released; Publish live again.`,
    );
  }
  const name = op.response?.name;
  if (!name || !/^sites\/[^/]+\/versions\/[^/]+$/.test(name)) {
    throw new Error(
      `firebase publisher: the copy of ${sourceVersion} ended without naming its version (${JSON.stringify(op.response ?? null)}). Nothing was released; Publish live again.`,
    );
  }
  return name;
}

/**
 * `populateFiles` for `entries` in batches of {@link POPULATE_BATCH},
 * {@link PARALLEL_POPULATES} at once. Returns the upload URL (null when
 * nothing was populated) and every hash Hosting asked for.
 */
async function populateInBatches(
  deps: FullVersionDeps,
  site: string,
  versionName: string,
  entries: readonly (readonly [string, string])[],
): Promise<{ uploadUrl: string | null; required: Set<string> }> {
  const versionId = versionName.split("/").pop() ?? "";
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
        // #1877 — retried like an upload: Hosting answers 429 under load.
        const answer = await retryingWrite(() =>
          deps.call<{ uploadUrl?: string; uploadRequiredHashes?: string[] }>(
            `sites/${site}/versions/${versionId}:populateFiles`,
            { method: "POST", body: JSON.stringify({ files }) },
          ),
        );
        if (!answer.uploadUrl) {
          throw new Error("firebase publisher: populateFiles returned no upload URL");
        }
        uploadUrl = answer.uploadUrl;
        for (const h of answer.uploadRequiredHashes ?? []) required.add(h);
      }),
    ),
  );
  return { uploadUrl, required };
}

/** Upload every hash Hosting asked for, each once, from the bytes of a path that has it. */
async function uploadRequired(
  deps: FullVersionDeps,
  args: FullVersionArgs,
  uploadUrl: string | null,
  required: ReadonlySet<string>,
): Promise<number> {
  if (required.size === 0) return 0;
  if (uploadUrl === null) {
    throw new Error("firebase publisher: Hosting asked for files without an upload URL");
  }
  const pathOf = new Map<string, string>();
  for (const [path, hash] of args.files) if (!pathOf.has(hash)) pathOf.set(hash, path);
  const lanes = new UploadLanes(PARALLEL_LIVE_UPLOADS);
  await Promise.all(
    [...required].map((hash) =>
      lanes.run(async () => {
        const path = pathOf.get(hash);
        if (path === undefined) {
          throw new Error(
            `firebase publisher: Hosting asked for ${hash}, which no file of the build has. Nothing was released; Publish live again.`,
          );
        }
        await deps.upload(uploadUrl, hash, await args.gzippedBytes(path));
      }),
    ),
  );
  return required.size;
}

/** Why a listed version is not the build: null when it is exactly the build. */
function difference(
  listed: ReadonlyMap<string, string>,
  want: ReadonlyMap<string, string>,
): string | null {
  if (listed.size !== want.size) {
    return `it lists ${listed.size} files and the build has ${want.size}`;
  }
  for (const [path, hash] of want) {
    const got = listed.get(path);
    if (got !== hash) return `${path} is ${got === undefined ? "missing" : `${got}, not ${hash}`}`;
  }
  return null;
}

/** Finalize `versionName` with `config`, in one update as firebase-tools does. */
async function finalizeWith(
  deps: FullVersionDeps,
  site: string,
  versionName: string,
  config: FirebaseVersionConfig,
): Promise<void> {
  const versionId = versionName.split("/").pop() ?? "";
  await deps.call(`sites/${site}/versions/${versionId}?updateMask=status,config`, {
    method: "PATCH",
    body: JSON.stringify({ status: "FINALIZED", config }),
  });
}

/** A new version that names every file of the build: the route without a live version, or after a bad clone. */
async function namingEveryFile(
  deps: FullVersionDeps,
  args: FullVersionArgs,
): Promise<{ versionName: string; populated: number; uploaded: number }> {
  const created = await deps.call<{ name: string }>(`sites/${args.site}/versions`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  const entries = [...args.files.entries()];
  const populated = await populateInBatches(deps, args.site, created.name, entries);
  const uploaded = await uploadRequired(deps, args, populated.uploadUrl, populated.required);
  deps.lap?.("populate-all");
  const listed = await listVersionFileMap(deps.call, args.site, created.name);
  const off = difference(listed, args.files);
  deps.lap?.("check");
  if (off !== null) {
    throw new Error(
      `firebase publisher: the new live version ${created.name} does not hold the build: ${off}. Nothing was released; Publish live again.`,
    );
  }
  return { versionName: created.name, populated: entries.length, uploaded };
}

/**
 * Make the finalized version a Publish live releases: from the live one by
 * clone and delta, or, without a live version or after a clone that differs
 * from the build, by naming every file. See the file comment.
 */
export async function buildFullVersion(
  deps: FullVersionDeps,
  args: FullVersionArgs,
): Promise<FullVersion> {
  let fallback: string | null = null;
  if (args.liveVersion !== null) {
    const live = await listVersionFileMap(deps.call, args.site, args.liveVersion);
    deps.lap?.("list-live");
    const delta: [string, string][] = [];
    for (const [path, hash] of args.files) if (live.get(path) !== hash) delta.push([path, hash]);
    let removed = 0;
    for (const path of live.keys()) {
      if (!args.files.has(path)) {
        delta.push([path, ""]);
        removed += 1;
      }
    }
    const clone = await cloneUnfinalized(deps, args.site, args.liveVersion);
    deps.lap?.("clone");
    const populated = await populateInBatches(deps, args.site, clone, delta);
    const uploaded = await uploadRequired(deps, args, populated.uploadUrl, populated.required);
    deps.lap?.("populate-delta");
    const listed = await listVersionFileMap(deps.call, args.site, clone);
    fallback = difference(listed, args.files);
    deps.lap?.("check");
    if (fallback === null) {
      await finalizeWith(deps, args.site, clone, args.config);
      deps.lap?.("finalize");
      return {
        versionName: clone,
        route: "clone",
        populated: delta.length,
        removed,
        uploaded,
        fallback: null,
      };
    }
    console.error("[deploy] the copy of the live version is not the build; naming every file", {
      clone,
      liveVersion: args.liveVersion,
      difference: fallback,
    });
    // An unfinalized version is served nowhere; one left behind is only clutter.
    await deps
      .call(`sites/${args.site}/versions/${clone.split("/").pop() ?? ""}`, { method: "DELETE" })
      .catch((e: unknown) =>
        console.error("[deploy] could not delete the copy that was given up", {
          clone,
          error: e instanceof Error ? e.message : String(e),
        }),
      );
  }
  const full = await namingEveryFile(deps, args);
  await finalizeWith(deps, args.site, full.versionName, args.config);
  deps.lap?.("finalize");
  return {
    versionName: full.versionName,
    route: "full",
    populated: full.populated,
    removed: 0,
    uploaded: full.uploaded,
    fallback,
  };
}
