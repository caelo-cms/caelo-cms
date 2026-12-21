// SPDX-License-Identifier: MPL-2.0

import { describe, expect, it } from "bun:test";
import { ShardSetupError } from "./shard.js";
import { DATABASE_ENV, main, runShardCommand, shardInvocation } from "./shard-cli.js";
import { ObjectAccessRefusedError, registerTransport } from "./transports.js";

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

  it("ends with exit 2, and says why, when its account may not read the run's objects", async () => {
    // A task whose read grant is gone (the 0.12.38-rc.1 cloud test ended
    // with exit 1, which the admin reads as "a chunk failed").
    registerTransport("denied", {
      read: async (url) => {
        throw new ObjectAccessRefusedError(
          `reading ${url} was refused (403): this process's service account lacks the grant on the bucket. \`cms-provision upgrade\` sets the grants`,
        );
      },
      write: async () => undefined,
    });
    const quiet = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const end = await runShardCommand(
        ["--manifest", "denied://bucket/m.json", "--shard", "0"],
        {},
      );
      expect(end.code).toBe(2);
      expect(end.message).toContain("was refused (403)");
      expect(end.message).toContain("`cms-provision upgrade` sets the grants");
    } finally {
      process.stderr.write = quiet;
    }
  });

  it("--await-run: runs the run handed on stdin; ends with 0 on none and 2 on one that is not one", async () => {
    const lines = (...parts: string[]) =>
      (async function* () {
        for (const p of parts) yield p;
      })();
    const quiet = process.stderr.write.bind(process.stderr);
    const said: string[] = [];
    process.stderr.write = ((chunk: string) => {
      said.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      // The run went elsewhere: stdin ends without a line.
      expect(await main(["--await-run"], {}, { stdin: lines() })).toBe(0);
      // Not JSON, an unknown field, a shard that is no number: refused, nothing run.
      expect(await main(["--await-run"], {}, { stdin: lines("nonsense\n") })).toBe(2);
      expect(
        await main(
          ["--await-run"],
          {},
          {
            stdin: lines('{"manifest":"file:///m.json","shard":0,"env":{}}\n'),
          },
        ),
      ).toBe(2);
      expect(
        await main(
          ["--await-run"],
          {},
          { stdin: lines('{"manifest":"file:///m.json",', '"shard":"0"}\n') },
        ),
      ).toBe(2);
      expect(said.join("")).toContain("the run handed to the waiting shard is not one");
      // A run: the shard starts with it, as if from its flags (this one names no manifest file).
      said.length = 0;
      expect(
        await main(
          ["--await-run"],
          {},
          {
            stdin: lines('{"manifest":"file:///nonexistent/m.json"', ',"shard":0}\nignored'),
          },
        ),
      ).toBe(2);
      expect(said.join("")).toContain("/nonexistent/m.json");
      // The database refusal holds for a waiting shard too.
      expect(
        await main(
          ["--await-run"],
          { ADMIN_DATABASE_URL: "postgres://x" },
          {
            stdin: lines('{"manifest":"file:///m.json","shard":0}\n'),
          },
        ),
      ).toBe(2);
    } finally {
      process.stderr.write = quiet;
    }
  });
});
