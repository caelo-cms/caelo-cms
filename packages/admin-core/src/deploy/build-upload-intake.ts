// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 — how a streamed build's files reach its upload: every served file
 * through `put`, the build's description (`BUILD_INTERNAL_FILES`, never
 * served) through `describe`. One rule for the generator subprocess's
 * stream (generator-subprocess.ts) and for a build run in this process
 * (tests, benchmarks: {@link uploadOutput}), so both put a build into the
 * provider the same way and neither writes it to disk.
 */

import {
  ASSET_REFERENCES_FILE,
  BUILD_INTERNAL_FILES,
  type BuildOutput,
  parseAssetReferences,
} from "@caelo-cms/static-generator";
import { bytesOfUpload } from "./build-files.js";
import type { BuildUpload, BuildUploadFile } from "./static-publisher.js";

/** Hand one file of a streamed build to `upload`. */
export async function takeBuildFile(upload: BuildUpload, file: BuildUploadFile): Promise<void> {
  if (file.relPath === ASSET_REFERENCES_FILE) {
    upload.describe(parseAssetReferences(bytesOfUpload(file.body).toString("utf8")));
    return;
  }
  if (BUILD_INTERNAL_FILES.has(file.relPath)) {
    throw new Error(
      `the build streamed ${file.relPath}, a file that describes the build, but no upload knows it. Re-run the build with the matching Caelo release.`,
    );
  }
  await upload.put(file);
}

/**
 * The generator's output for a build run in this process: every file goes
 * straight to `upload` ({@link takeBuildFile}). `around` wraps each hand-over
 * (a test's environment for the publisher's fakes).
 */
/** #1883 — the runs an upload keeps files from: the served build's, and a stopped Stage's. */
export function keepsFromRunsOf(upload: BuildUpload): readonly string[] {
  return upload.keepsFromRuns ?? (upload.keepsFrom ? [upload.keepsFrom] : []);
}

export function uploadOutput(
  upload: BuildUpload,
  around: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
): BuildOutput {
  return {
    local: false,
    write: (f) =>
      around(() =>
        takeBuildFile(upload, {
          relPath: f.relPath,
          body: typeof f.content === "string" ? Buffer.from(f.content) : f.content,
          ...(f.gzip ? { gzip: f.gzip } : {}),
          ...(f.contentType ? { contentType: f.contentType } : {}),
          ...(f.alwaysUpload ? { alwaysUpload: true } : {}),
        }),
      ),
    // `put` returns once the upload holds a file; the publish waits for the
    // uploads themselves (publishStaging).
    flush: async () => undefined,
    // #1881 — a file of the build staging serves, taken over unread.
    // Epic #1872 — an upload still being opened (deferred-upload.ts) knows
    // the served build only once it is open.
    canKeepFrom: async (runId) => {
      await upload.ready?.();
      return upload.keep !== undefined && keepsFromRunsOf(upload).includes(runId);
    },
    keep: (relPath, runId) =>
      around(async () => {
        await upload.ready?.();
        if (!upload.keep || !keepsFromRunsOf(upload).includes(runId)) {
          throw new Error(`the upload cannot keep ${relPath} from build ${runId}`);
        }
        await upload.keep(relPath, runId);
      }),
    // #1883 — the files of the chunks before, recorded in the slot after each chunk.
    checkpoint: async (final) => {
      await upload.checkpoint?.({ final });
    },
    // Epic #1872 — the build as the served one except what it writes and removes.
    startFrom: (runId) => around(async () => (await upload.startFrom?.(runId)) ?? false),
    readBase: (relPath) =>
      around(async () => {
        if (!upload.readBase) {
          throw new Error(`the upload cannot read ${relPath} of its base: it takes no base build`);
        }
        return upload.readBase(relPath);
      }),
    remove: (relPath) =>
      around(async () => {
        if (!upload.remove) {
          throw new Error(`the upload cannot remove ${relPath}: it takes no base build`);
        }
        await upload.remove(relPath);
      }),
  };
}
