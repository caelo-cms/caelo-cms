#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the shard's command line
 * (`docs/dev/stage-pipeline.md`, section 9):
 *
 *   bun run shard-cli.ts --manifest <url> --shard <i>
 *
 * `--manifest` or `CAELO_SHARD_MANIFEST`; `--shard` or
 * `CLOUD_RUN_TASK_INDEX`. A shard is started without database URLs in its
 * environment and refuses to run with one: it must not be able to reach a
 * database, whatever a bug in it would try. It prints one JSON line per
 * chunk on stdout. Exit 0: every chunk rendered; 1: a chunk failed; 2: it
 * could not start.
 */

import { runShard, ShardSetupError } from "./shard.js";
import { UnknownTransportError } from "./transports.js";

/** Environment variables that name a database: none may reach a shard. */
export const DATABASE_ENV = [
  "ADMIN_DATABASE_URL",
  "PUBLIC_ADMIN_DATABASE_URL",
  "PUBLIC_DATABASE_URL",
  "PUBLIC_STAGING_ADMIN_DATABASE_URL",
  "PUBLIC_STAGING_DATABASE_URL",
  "ADMIN_DATABASE_PASSWORD",
] as const;

/** What the command line and the environment ask for. */
export function shardInvocation(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): { manifestUrl: string; shard: number; taskCount: number | null } {
  const flag = (name: string): string | undefined => {
    const at = argv.indexOf(`--${name}`);
    return at === -1 ? undefined : argv[at + 1];
  };
  const held = DATABASE_ENV.filter((name) => (env[name] ?? "") !== "");
  if (held.length > 0) {
    throw new ShardSetupError(
      `a shard runs without database access, and its environment holds ${held.join(", ")}; start it without them`,
    );
  }
  const manifestUrl = flag("manifest") ?? env.CAELO_SHARD_MANIFEST;
  if (!manifestUrl) {
    throw new ShardSetupError("no manifest: pass --manifest <url> or set CAELO_SHARD_MANIFEST");
  }
  const shardText = flag("shard") ?? env.CLOUD_RUN_TASK_INDEX;
  const shard = Number(shardText);
  if (shardText === undefined || shardText === "" || !Number.isInteger(shard) || shard < 0) {
    throw new ShardSetupError("no shard number: pass --shard <i> or set CLOUD_RUN_TASK_INDEX");
  }
  const count = env.CLOUD_RUN_TASK_COUNT;
  return {
    manifestUrl,
    shard,
    taskCount: count === undefined || count === "" ? null : Number(count),
  };
}

/**
 * Run one shard as the command line asks and answer its exit code. An
 * entry point that registers a transport of its own calls this after it
 * (`registerTransport`, transports.ts).
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  try {
    const { manifestUrl, shard, taskCount } = shardInvocation(argv, env);
    const { ok } = await runShard({
      manifestUrl,
      shard,
      // From the process's start to here: the runtime and the modules it loaded.
      bootMs: Math.round(performance.now()),
      onChunk: (event) => {
        process.stdout.write(`${JSON.stringify(event)}\n`);
      },
      ...(taskCount === null ? {} : { expectedShards: taskCount }),
    });
    return ok ? 0 : 1;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    return e instanceof ShardSetupError || e instanceof UnknownTransportError ? 2 : 1;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
