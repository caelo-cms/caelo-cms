// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { ShardSetupError } from "./shard.js";
import { DATABASE_ENV, main, shardInvocation } from "./shard-cli.js";

describe("the shard's command line", () => {
  it("takes the manifest and the shard from flags or from the job's environment", () => {
    expect(shardInvocation(["--manifest", "file:///m.json", "--shard", "2"], {})).toEqual({
      manifestUrl: "file:///m.json",
      shard: 2,
      taskCount: null,
    });
    expect(
      shardInvocation([], {
        CAELO_SHARD_MANIFEST: "gs://bucket/runs/1/in/manifest.json",
        CLOUD_RUN_TASK_INDEX: "0",
        CLOUD_RUN_TASK_COUNT: "5",
      }),
    ).toEqual({ manifestUrl: "gs://bucket/runs/1/in/manifest.json", shard: 0, taskCount: 5 });
  });

  it("refuses to start with a database URL in its environment", () => {
    for (const name of DATABASE_ENV) {
      expect(() =>
        shardInvocation(["--manifest", "file:///m.json", "--shard", "0"], {
          [name]: "postgres://admin_role:secret@db/cms_admin",
        }),
      ).toThrow(ShardSetupError);
    }
  });

  it("refuses an invocation without a manifest or a shard number", () => {
    expect(() => shardInvocation(["--shard", "0"], {})).toThrow(ShardSetupError);
    expect(() => shardInvocation(["--manifest", "file:///m.json"], {})).toThrow(ShardSetupError);
    expect(() => shardInvocation(["--manifest", "file:///m.json", "--shard", "-1"], {})).toThrow(
      ShardSetupError,
    );
  });

  it("ends with exit 2 when it cannot start", async () => {
    const quiet = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      // A database URL in the environment, a scheme without a transport, no manifest.
      expect(
        await main(["--manifest", "file:///m.json", "--shard", "0"], {
          ADMIN_DATABASE_URL: "postgres://x",
        }),
      ).toBe(2);
      expect(await main(["--manifest", "ftp://host/m.json", "--shard", "0"], {})).toBe(2);
      expect(await main(["--manifest", "file:///nonexistent/m.json", "--shard", "0"], {})).toBe(2);
    } finally {
      process.stderr.write = quiet;
    }
  });
});
