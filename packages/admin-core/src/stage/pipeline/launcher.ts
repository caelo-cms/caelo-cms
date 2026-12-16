// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what starts the shards of one run
 * (`docs/dev/stage-pipeline.md`, section 10).
 *
 * The coordinator plans how many shards a run gets and hands the launcher
 * the manifest's URL; the launcher starts them and says when each has
 * ended. Here: one shard in the coordinator's own process
 * ({@link inProcessLauncher}, the first milestone and the tests) and shards
 * as child processes of the admin ({@link childProcessLauncher}, a
 * self-hosted install). A cloud install starts one execution of its render
 * job instead.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { runShard } from "@caelo-cms/static-generator";

/** How one shard ended. */
export interface ShardEnd {
  readonly shard: number;
  readonly ok: boolean;
  readonly message?: string;
}

/** The shards of one run, started. */
export interface ShardRun {
  /**
   * When the launcher started the shards (taken before it asked for them).
   * Nothing the run's shards wrote is older: the coordinator refuses an
   * output object created before it, which someone else put there.
   */
  readonly startedAt: Date;
  /** Resolves when every shard has ended, with each one's outcome. Never rejects. */
  readonly ended: Promise<readonly ShardEnd[]>;
  /** Called for each chunk whose result a shard reports written; without it the coordinator polls the store. */
  onChunk?(listener: (index: number) => void): void;
}

/** Starts the shards of one run. */
export interface ShardLauncher {
  /**
   * Its shards run in the admin's own trust domain (a child process or the
   * admin's own process on the same machine), so the check verdicts they
   * report clean are stored for later builds. Absent: they are not. A
   * shard elsewhere (a cloud render task) is untrusted, and a clean
   * verdict cannot be checked by the coordinator: it is a hash of the
   * input (`docs/dev/stage-pipeline.md`, section 8).
   */
  readonly addsVerdicts?: true;
  /** How many shards this install runs for a Stage that renders `pages` pages. */
  shardsFor(pages: number): Promise<number>;
  start(args: {
    readonly runId: string;
    readonly manifestUrl: string;
    readonly shards: number;
    /** Aborted when the run fails or is stopped: every shard ends. */
    readonly signal: AbortSignal;
  }): Promise<ShardRun>;
}

/** A listener list a run's `onChunk` feeds. */
class ChunkEvents {
  readonly #listeners: ((index: number) => void)[] = [];
  readonly #seen: number[] = [];
  emit(index: number): void {
    this.#seen.push(index);
    for (const l of this.#listeners) l(index);
  }
  listen(listener: (index: number) => void): void {
    this.#listeners.push(listener);
    for (const index of this.#seen) listener(index);
  }
}

/**
 * One shard, in this process. No process boundary and no second heap: for
 * tests and for measuring what the pipeline costs without one. The shard
 * still reads and writes every object through its URLs.
 */
export const inProcessLauncher: ShardLauncher = {
  addsVerdicts: true,
  shardsFor: async () => 1,
  async start({ manifestUrl, shards, signal }) {
    const startedAt = new Date();
    const events = new ChunkEvents();
    const one = (shard: number): Promise<ShardEnd> =>
      runShard({ manifestUrl, shard, signal, onChunk: (e) => events.emit(e.index) }).then(
        ({ ok }) => ({ shard, ok, ...(ok ? {} : { message: "a chunk failed" }) }),
        (e: unknown) => ({
          shard,
          ok: false,
          message: e instanceof Error ? e.message : String(e),
        }),
      );
    // In one process the shards take turns: the verdict store is the process's.
    const ended = (async () => {
      const out: ShardEnd[] = [];
      for (let shard = 0; shard < shards; shard += 1) out.push(await one(shard));
      return out;
    })();
    return { startedAt, ended, onChunk: (listener) => events.listen(listener) };
  },
};

/** The most shards a self-hosted install runs. */
export const MAX_LOCAL_SHARDS = 5;

/** Pages below which one shard renders: a second one would start for nothing. */
export const SINGLE_SHARD_PAGES = 1500;

/**
 * The shard's command line: this package's `shard-cli.ts`, the generator's
 * shard with the install's consumers. An explicit `CAELO_SHARD_CLI` wins;
 * else it is found by walking up from the working directory (the admin
 * runs from `apps/admin/`, an image from `/app`), as the generator's
 * command line is (`resolveGeneratorCli`); else beside this file (tests).
 */
export function resolveShardCli(): string {
  const override = process.env.CAELO_SHARD_CLI;
  if (override) return override;
  const entry = "packages/admin-core/src/stage/pipeline/shard-cli.ts";
  let dir = process.cwd();
  for (let i = 0; i < 8; i += 1) {
    const candidate = resolve(dir, entry);
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(import.meta.dirname, "shard-cli.ts");
}

/** A child's environment: the parent's without anything that names a database. */
export function shardEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(parent)) {
    if (/DATABASE|PGPASS|PGHOST|PGUSER|PGPORT|_ROLE_PASSWORD|SECRET|KEK|TOKEN/i.test(name))
      continue;
    env[name] = value;
  }
  return env;
}

/**
 * Shards as child processes of the admin, each without database access:
 * as many as the machine has cores, at most {@link MAX_LOCAL_SHARDS}
 * (`CAELO_PIPELINE_SHARDS` fixes the number).
 */
export function childProcessLauncher(cliPath: string = resolveShardCli()): ShardLauncher {
  return {
    // `CAELO_PIPELINE_SHARD_VERDICTS=0` has these shards counted as
    // untrusted ones (a cloud render task): the measurement of what not
    // storing their verdicts costs, and its tests.
    ...(process.env.CAELO_PIPELINE_SHARD_VERDICTS === "0" ? {} : { addsVerdicts: true as const }),
    async shardsFor(pages) {
      const asked = Number(process.env.CAELO_PIPELINE_SHARDS);
      if (Number.isInteger(asked) && asked >= 1) return Math.min(asked, 64);
      if (pages < SINGLE_SHARD_PAGES) return 1;
      return Math.max(1, Math.min(MAX_LOCAL_SHARDS, availableParallelism()));
    },
    async start({ manifestUrl, shards, signal }) {
      const startedAt = new Date();
      const events = new ChunkEvents();
      const one = (shard: number): Promise<ShardEnd> =>
        new Promise((done) => {
          const child = spawn(
            "bun",
            ["run", cliPath, "--manifest", manifestUrl, "--shard", String(shard)],
            { stdio: ["ignore", "pipe", "pipe"], env: shardEnv(process.env) },
          );
          let stderr = "";
          let buffered = "";
          child.stdout.setEncoding("utf8");
          child.stdout.on("data", (text: string) => {
            buffered += text;
            for (;;) {
              const end = buffered.indexOf("\n");
              if (end === -1) break;
              const line = buffered.slice(0, end);
              buffered = buffered.slice(end + 1);
              try {
                const event = JSON.parse(line) as { kind?: unknown; index?: unknown };
                if (event.kind === "chunk" && typeof event.index === "number")
                  events.emit(event.index);
              } catch {
                // Not a line of the shard's protocol: nothing depends on it.
              }
            }
          });
          child.stderr.setEncoding("utf8");
          child.stderr.on("data", (text: string) => {
            stderr = (stderr + text).slice(-8000);
          });
          const stop = (): void => {
            child.kill("SIGTERM");
          };
          signal.addEventListener("abort", stop, { once: true });
          child.on("error", (e) => {
            signal.removeEventListener("abort", stop);
            done({ shard, ok: false, message: `the shard could not start: ${e.message}` });
          });
          child.on("close", (code, killedBy) => {
            signal.removeEventListener("abort", stop);
            if (code === 0) done({ shard, ok: true });
            else
              done({
                shard,
                ok: false,
                message: `shard ${shard} ended with ${killedBy ?? `exit ${code}`}${stderr ? `: ${stderr.trim()}` : ""}`,
              });
          });
        });
      const ended = Promise.all(Array.from({ length: shards }, (_, shard) => one(shard)));
      return { startedAt, ended, onChunk: (listener) => events.listen(listener) };
    },
  };
}
