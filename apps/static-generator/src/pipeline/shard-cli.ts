#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the shard's command line
 * (`docs/dev/stage-pipeline.md`, section 9):
 *
 *   bun run shard-cli.ts --manifest <url> --shard <i>
 *   bun run shard-cli.ts --await-run   (the run on stdin, see `main`)
 *
 * `--manifest` or `CAELO_SHARD_MANIFEST`; `--shard` or
 * `CLOUD_RUN_TASK_INDEX`. A shard is started without database URLs in its
 * environment and refuses to run with one: it must not be able to reach a
 * database, whatever a bug in it would try. It prints one JSON line per
 * chunk on stdout. Exit 0: every chunk rendered; 1: a chunk failed; 2: it
 * could not start, which includes a read or write of the run's objects
 * that its process may not make (a missing grant: no retry repairs it).
 */

import { z } from "zod";
import { runShard, ShardSetupError } from "./shard.js";
import { ObjectAccessRefusedError, UnknownTransportError } from "./transports.js";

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

/** How a shard's command ended: its exit code, and what it said when it did not render. */
export interface ShardCommandEnd {
  readonly code: 0 | 1 | 2;
  /** The failure's message (null on success, or when only a chunk's result names it). */
  readonly message: string | null;
}

/** Whether `e` means the shard could not start (exit 2). */
function couldNotStart(e: unknown): boolean {
  return (
    e instanceof ShardSetupError ||
    e instanceof UnknownTransportError ||
    e instanceof ObjectAccessRefusedError
  );
}

/**
 * Run one shard as the command line asks: its exit code and its message.
 * An entry point that registers a transport of its own calls this (or
 * {@link main}) after it (`registerTransport`, transports.ts).
 */
export async function runShardCommand(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts: {
    /**
     * How long the process took to load (a shard started ahead of its run
     * measures it before it waits for the run). Default: from the process's
     * start to here.
     */
    readonly bootMs?: number;
  } = {},
): Promise<ShardCommandEnd> {
  try {
    const { manifestUrl, shard, taskCount } = shardInvocation(argv, env);
    const { ok } = await runShard({
      manifestUrl,
      shard,
      // From the process's start to here: the runtime and the modules it loaded.
      bootMs: opts.bootMs ?? Math.round(performance.now()),
      onChunk: (event) => {
        process.stdout.write(`${JSON.stringify(event)}\n`);
      },
      ...(taskCount === null ? {} : { expectedShards: taskCount }),
    });
    return ok ? { code: 0, message: null } : { code: 1, message: null };
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    return {
      code: couldNotStart(e) ? 2 : 1,
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

/** The one argument of a shard started ahead of its run. */
export const AWAIT_RUN_FLAG = "--await-run";

/** The line a shard started ahead of its run waits for on stdin. */
const awaitedRunSchema = z
  .object({ manifest: z.string().min(1).max(4096), shard: z.number().int().min(0).max(9999) })
  .strict();

/** The first line of `input` (empty when it ends first; cut at 8 KiB). */
async function firstLine(input: AsyncIterable<string | Uint8Array>): Promise<string> {
  let text = "";
  for await (const chunk of input) {
    text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    const end = text.indexOf("\n");
    if (end !== -1) return text.slice(0, end);
    if (text.length > 8192) break;
  }
  return text;
}

/** The shard command a waiting shard was handed on stdin; null: none (or not one). */
async function awaitedRun(
  input: AsyncIterable<string | Uint8Array>,
): Promise<{ readonly argv: readonly string[] } | { readonly refused: string } | null> {
  const line = await firstLine(input);
  if (line.trim() === "") return null;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(line);
  } catch {
    // Not JSON: refused below.
  }
  const run = awaitedRunSchema.safeParse(parsed);
  if (!run.success) return { refused: run.error.message };
  return { argv: ["--manifest", run.data.manifest, "--shard", String(run.data.shard)] };
}

/**
 * Run one shard as the command line asks and answer its exit code. An
 * entry point that registers a transport of its own calls this after it
 * (`registerTransport`, transports.ts).
 *
 * Epic #1872 — `--await-run` (the admin's child started ahead of its run,
 * admin-core launcher.ts `warm`): the code is loaded already; the shard
 * reads one line on stdin, `{"manifest":"<url>","shard":<i>}`, and runs as
 * if started with them, its boot measured before it waited. A stdin that
 * ends without a run ends it with 0 (the run went elsewhere).
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts: {
    readonly bootMs?: number;
    /** Where `--await-run` reads its run (default: the process's stdin). */
    readonly stdin?: AsyncIterable<string | Uint8Array>;
  } = {},
): Promise<number> {
  if (argv.length !== 1 || argv[0] !== AWAIT_RUN_FLAG) {
    return (await runShardCommand(argv, env, opts)).code;
  }
  const bootMs = opts.bootMs ?? Math.round(performance.now());
  const run = await awaitedRun(opts.stdin ?? process.stdin);
  if (run === null) return 0;
  if ("refused" in run) {
    process.stderr.write(`the run handed to the waiting shard is not one: ${run.refused}\n`);
    return 2;
  }
  return (await runShardCommand(run.argv, env, { bootMs })).code;
}

if (import.meta.main) {
  process.exit(await main());
}
