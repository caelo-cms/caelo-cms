// SPDX-License-Identifier: MPL-2.0

/**
 * The render job's entry point (render-task.ts): the `gs` transport for the
 * job's bucket, the install's consumers, then the shard's command line with
 * its own refusals.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PIPELINE_BUCKET_ENV_VAR } from "@caelo-cms/static-generator/gcs";
import { renderTaskMain } from "./render-task.js";

const BUCKET = "acme-caelo-production-pipeline";
const MANIFEST = `gs://${BUCKET}/runs/0b8f6c1e-6c55-4c6e-9d0a-0d6a3a0f7a11/in/manifest.json`;

describe("renderTaskMain", () => {
  it("refuses any argument before it reads anything: an execution's overrides cannot pass one", async () => {
    // The job's command is `bun --bun render-task.ts`; an override's args
    // land after it. Each would otherwise reach the shard's command line,
    // where --manifest / --shard win over the environment.
    const env = {
      [PIPELINE_BUCKET_ENV_VAR]: BUCKET,
      CAELO_SHARD_MANIFEST: MANIFEST,
      CLOUD_RUN_TASK_INDEX: "0",
    };
    for (const argv of [
      ["--manifest", `gs://${BUCKET}/runs/other/in/manifest.json`],
      ["--shard", "3"],
      ["-e", "console.log(1)"],
      [""],
    ]) {
      expect([argv, await renderTaskMain(argv, env)]).toEqual([argv, 2]);
    }
  });

  it("ends with 2 when the job does not name its bucket", async () => {
    expect(await renderTaskMain([], {})).toBe(2);
    expect(await renderTaskMain([], { [PIPELINE_BUCKET_ENV_VAR]: "  " })).toBe(2);
  });

  it("runs the shard's command line, which refuses a database URL in its environment", async () => {
    // The shard refuses before it reads anything, so no call leaves the process.
    const code = await renderTaskMain([], {
      [PIPELINE_BUCKET_ENV_VAR]: BUCKET,
      CAELO_SHARD_MANIFEST: MANIFEST,
      CLOUD_RUN_TASK_INDEX: "0",
      ADMIN_DATABASE_URL: "postgresql://admin_role@db/cms_admin",
    });
    expect(code).toBe(2);
  });

  it("refuses a manifest in another bucket: the task's token goes to its own bucket only", async () => {
    // The gs transport is registered for the job's bucket; the manifest read
    // throws before any call, and the shard ends without rendering.
    const code = await renderTaskMain([], {
      [PIPELINE_BUCKET_ENV_VAR]: BUCKET,
      CAELO_SHARD_MANIFEST: "gs://another-bucket/runs/x/in/manifest.json",
      CLOUD_RUN_TASK_INDEX: "0",
    });
    expect(code).not.toBe(0);
  });

  it("does what the install's shard does, with the transport before it", () => {
    // The same two calls as ../shard-cli.ts, in its order, after the transport.
    const source = readFileSync(join(import.meta.dir, "render-task.ts"), "utf8");
    const at = (needle: string) => source.indexOf(needle);
    expect(at('registerTransport("gs"')).toBeGreaterThan(-1);
    expect(at("installStageConsumers();")).toBeGreaterThan(at('registerTransport("gs"'));
    // ... and with no argument of its own: the shard reads the environment.
    expect(at("return shardMain([], env);")).toBeGreaterThan(at("installStageConsumers();"));
    const shard = readFileSync(join(import.meta.dir, "..", "shard-cli.ts"), "utf8");
    expect(shard).toContain("installStageConsumers();");
    expect(shard).toContain("shardMain()");
  });
});
