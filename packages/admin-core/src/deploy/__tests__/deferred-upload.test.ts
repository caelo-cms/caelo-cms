// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a Stage's upload opens beside its read and plan
 * (deferred-upload.ts): every call waits for the open and goes to the
 * opened upload, the served build it keeps from is known once it is open,
 * a `describe` before that is handed on, and a failed open fails the calls
 * with its error and leaves nothing to give up.
 */

import { describe, expect, it } from "bun:test";
import type { AssetReferences } from "@caelo-cms/static-generator";
import { uploadOutput } from "../build-upload-intake.js";
import { DeferredBuildUpload } from "../deferred-upload.js";
import type { BuildUpload, BuildUploadFile } from "../static-publisher.js";

const SERVED = "0b7c0d6e-1111-4111-8111-111111111111";

function recordingUpload() {
  const calls: string[] = [];
  const upload: BuildUpload = {
    keepsFrom: SERVED,
    keepsFromRuns: [SERVED],
    put: async (f: BuildUploadFile) => {
      calls.push(`put ${f.relPath}`);
    },
    describe: () => {
      calls.push("describe");
    },
    abort: async () => {
      calls.push("abort");
    },
    keep: async (relPath: string) => {
      calls.push(`keep ${relPath}`);
    },
    startFrom: async () => true,
  };
  return { upload, calls };
}

function opening<T>(): { promise: Promise<T>; open: (v: T) => void; fail: (e: Error) => void } {
  let open!: (v: T) => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    open = res;
    fail = rej;
  });
  return { promise, open, fail };
}

describe("DeferredBuildUpload", () => {
  it("waits for the open, then hands every call to the opened upload in order", async () => {
    const { upload, calls } = recordingUpload();
    const o = opening<BuildUpload>();
    const deferred = new DeferredBuildUpload(o.promise);
    // Before the open: the served build is not known yet, a describe waits.
    expect(() => deferred.keepsFromRuns).toThrow("still being opened");
    deferred.describe({} as AssetReferences);
    const put = deferred.put({ relPath: "index.html", body: new Uint8Array() });
    expect(calls).toEqual([]);
    o.open(upload);
    await put;
    await deferred.keep("about/index.html", SERVED);
    expect(calls).toEqual(["describe", "put index.html", "keep about/index.html"]);
    expect(deferred.keepsFromRuns).toEqual([SERVED]);
    expect(await deferred.startFrom(SERVED)).toBe(true);
    expect(await deferred.opened()).toBe(upload);
  });

  it("lets the pipeline's output ask whether it can keep the served build once the upload is open", async () => {
    const { upload } = recordingUpload();
    const o = opening<BuildUpload>();
    const output = uploadOutput(new DeferredBuildUpload(o.promise));
    const asked = output.canKeepFrom?.(SERVED);
    setTimeout(() => o.open(upload), 5);
    expect(await asked).toBe(true);
    expect(await output.canKeepFrom?.("0b7c0d6e-2222-4222-8222-222222222222")).toBe(false);
  });

  it("fails every call with the open's error, and has nothing to give up", async () => {
    const o = opening<BuildUpload>();
    const deferred = new DeferredBuildUpload(o.promise);
    o.fail(new Error("publish failed: Hosting answered 503"));
    await expect(deferred.put({ relPath: "x.html", body: new Uint8Array() })).rejects.toThrow(
      "Hosting answered 503",
    );
    await expect(deferred.ready()).rejects.toThrow("Hosting answered 503");
    await deferred.abort();
  });

  it("gives the opened upload up when the build fails", async () => {
    const { upload, calls } = recordingUpload();
    const deferred = new DeferredBuildUpload(Promise.resolve(upload));
    await deferred.abort();
    expect(calls).toEqual(["abort"]);
  });
});
