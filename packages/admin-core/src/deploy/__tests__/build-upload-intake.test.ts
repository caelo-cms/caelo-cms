// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a build run in this process reaches its upload through
 * `uploadOutput`: "start from the served build" and "this path is gone"
 * pass through to the upload, and an upload that knows neither says so
 * (no base; a removal refused) instead of dropping the call.
 */

import { describe, expect, it } from "bun:test";
import type { AssetReferences } from "@caelo-cms/static-generator";
import { uploadOutput } from "../build-upload-intake.js";
import type { BuildUpload } from "../static-publisher.js";

const RUN = "0b7c0d6e-1111-4111-8111-111111111111";

/** An upload that records what it was asked; `base`: the run it can start from. */
function recordingUpload(base: string | null) {
  const calls: string[] = [];
  const upload: BuildUpload = {
    put: async (file) => void calls.push(`put ${file.relPath}`),
    describe: (_references: AssetReferences) => void calls.push("describe"),
    abort: async () => undefined,
    startFrom: async (runId) => {
      calls.push(`startFrom ${runId}`);
      return runId === base;
    },
    remove: async (relPath) => void calls.push(`remove ${relPath}`),
  };
  return { upload, calls };
}

describe("uploadOutput — a build that starts from the served one (epic #1872)", () => {
  it("hands the base's run and each removal to the upload, in the caller's order", async () => {
    const { upload, calls } = recordingUpload(RUN);
    const output = uploadOutput(upload);
    expect(await output.startFrom?.(RUN)).toBe(true);
    await output.write({ relPath: "a/index.html", content: "<p>a</p>" });
    await output.remove?.("b/index.html");
    expect(calls).toEqual([`startFrom ${RUN}`, "put a/index.html", "remove b/index.html"]);
  });

  it("answers false when the upload has no such base", async () => {
    const { upload } = recordingUpload(null);
    expect(await uploadOutput(upload).startFrom?.(RUN)).toBe(false);
  });

  it("an upload that takes no base has none, and refuses a removal", async () => {
    const { upload } = recordingUpload(RUN);
    const { startFrom: _startFrom, remove: _remove, ...plain } = upload;
    const output = uploadOutput(plain);
    expect(await output.startFrom?.(RUN)).toBe(false);
    await expect(output.remove?.("b/index.html")).rejects.toThrow(
      /cannot remove b\/index\.html: it takes no base build/,
    );
  });

  it("runs both inside the caller's wrapper, as every other hand-over", async () => {
    const { upload } = recordingUpload(RUN);
    let wrapped = 0;
    const output = uploadOutput(upload, async (fn) => {
      wrapped += 1;
      return fn();
    });
    await output.startFrom?.(RUN);
    await output.remove?.("b/index.html");
    expect(wrapped).toBe(2);
  });
});
