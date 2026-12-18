#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — measurement tooling: one Stage pipeline shard in a container
 * of its own, capped like a render-job task (1 vCPU, 2 GiB, no network).
 *
 * The stage-time measurement runs the admin in a container capped at one
 * vCPU. The product's self-hosted launcher starts shards as the admin's
 * child processes, which would share that one vCPU, so N shards would
 * measure nothing. With `CAELO_SHARD_CLI` pointing here, the launcher
 * starts this script per shard instead, and the script runs the real shard
 * CLI in a sibling container through the Docker socket, passes its chunk
 * lines on, and ends with its exit code. Not product code: a cloud install
 * starts tasks of its render job, a self-hosted one child processes.
 *
 *   bun scripts/scale-gate/docker-shard.ts --manifest <file url> --shard <i>
 *   bun scripts/scale-gate/docker-shard.ts --await-run
 *
 * `--await-run` is how the admin's launcher starts shard 0 ahead of its run
 * (launcher.ts `warm`): the run comes as one line on stdin,
 * `{"manifest":"<url>","shard":<i>}`, and a stdin that ends without one ends
 * the script with 0 (the run went elsewhere). The container starts only
 * then: its boot is not taken ahead here.
 *
 * Environment:
 *   CAELO_BENCH_HOST_WORKSPACE  the checkout's path on the Docker host; it is
 *                               mounted at CAELO_BENCH_WORKSPACE (default
 *                               /workspace) in the shard's container, where
 *                               the manifest's file URLs point.
 *   CAELO_BENCH_HOST_SHARD_CODE the checkout whose shard code runs, on the
 *                               Docker host (default: the workspace). A
 *                               baseline's pass (stage-time.yml `baseline`)
 *                               runs the baseline's shards: its pipeline
 *                               format may not be this commit's. Mounted
 *                               read-only at /shard-code.
 *   CAELO_BENCH_SHARD_IMAGE     default mirror.gcr.io/oven/bun:1.4.5 (Docker Hub through its mirror)
 *   CAELO_BENCH_SHARD_CPUS      default 1
 *   CAELO_BENCH_SHARD_MEMORY_MB default 2048
 */

const SOCKET = "/var/run/docker.sock";

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

/**
 * A call to the Docker API. `timeout: false` takes away Bun's idle timeout
 * (5 minutes without a byte, `BUN_CONFIG_HTTP_IDLE_TIMEOUT`): the logs
 * follow and the wait stay silent while a shard waits for its input, and a
 * Stage as slow as the cloud's keeps a shard that long. With the timeout
 * this script ended with "TimeoutError" while its shard still rendered
 * (stage-time run 50273056587), a failure no render task has.
 */
async function docker(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`http://docker${path}`, { ...init, unix: SOCKET, timeout: false } as RequestInit);
}

/** Pass the container's output on: stdout lines to stdout, stderr to stderr. */
async function relayLogs(id: string): Promise<void> {
  const res = await docker(`/containers/${id}/logs?follow=1&stdout=1&stderr=1`);
  if (!res.ok || res.body === null) return;
  // Without a TTY the stream is framed: a byte of stream type, three of
  // padding, four of length, then that many bytes.
  let buffered = Buffer.alloc(0);
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffered = Buffer.concat([buffered, Buffer.from(part)]);
    while (buffered.length >= 8) {
      const size = buffered.readUInt32BE(4);
      if (buffered.length < 8 + size) break;
      const payload = buffered.subarray(8, 8 + size);
      (buffered[0] === 2 ? process.stderr : process.stdout).write(payload);
      buffered = buffered.subarray(8 + size);
    }
  }
}

/** The run a shard started ahead of it is handed on stdin; null: none came. */
async function awaitedRun(): Promise<{ manifest: string; shard: string } | null> {
  let text = "";
  for await (const chunk of process.stdin as AsyncIterable<Uint8Array>) {
    text += Buffer.from(chunk).toString("utf8");
    if (text.includes("\n") || text.length > 8192) break;
  }
  const line = text.split("\n")[0]?.trim() ?? "";
  if (line === "") return null;
  const run = JSON.parse(line) as { manifest?: unknown; shard?: unknown };
  if (typeof run.manifest !== "string" || !Number.isInteger(run.shard)) {
    throw new Error(`docker-shard: the run on stdin is not one: ${line.slice(0, 200)}`);
  }
  return { manifest: run.manifest, shard: String(run.shard) };
}

async function main(): Promise<number> {
  let manifest = arg("manifest");
  let shard = arg("shard");
  if (process.argv.slice(2).join(" ") === "--await-run") {
    const run = await awaitedRun();
    if (run === null) return 0;
    ({ manifest, shard } = run);
  }
  const hostWorkspace = process.env.CAELO_BENCH_HOST_WORKSPACE;
  if (!manifest || shard === undefined || !hostWorkspace) {
    process.stderr.write(
      "docker-shard: needs --manifest, --shard and CAELO_BENCH_HOST_WORKSPACE (the checkout's path on the Docker host)\n",
    );
    return 2;
  }
  const workspace = process.env.CAELO_BENCH_WORKSPACE ?? "/workspace";
  const hostCode = process.env.CAELO_BENCH_HOST_SHARD_CODE || hostWorkspace;
  const code = hostCode === hostWorkspace ? workspace : "/shard-code";
  const cpus = Number(process.env.CAELO_BENCH_SHARD_CPUS ?? "1");
  const memoryMb = Number(process.env.CAELO_BENCH_SHARD_MEMORY_MB ?? "2048");
  const name = `stage-time-shard-${crypto.randomUUID().slice(0, 8)}-${shard}`;
  const created = await docker(`/containers/create?name=${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Image: process.env.CAELO_BENCH_SHARD_IMAGE ?? "mirror.gcr.io/oven/bun:1.4.5",
      Cmd: [
        "bun",
        "run",
        `${code}/packages/admin-core/src/stage/pipeline/shard-cli.ts`,
        "--manifest",
        manifest,
        "--shard",
        shard,
      ],
      WorkingDir: workspace,
      // A shard needs no network and gets no variable of the admin's.
      NetworkDisabled: true,
      Env: [],
      HostConfig: {
        Binds: [
          `${hostWorkspace}:${workspace}`,
          ...(code === workspace ? [] : [`${hostCode}:${code}:ro`]),
        ],
        NanoCpus: Math.round(cpus * 1e9),
        Memory: memoryMb * 1024 * 1024,
        MemorySwap: memoryMb * 1024 * 1024,
        NetworkMode: "none",
      },
    }),
  });
  if (!created.ok) {
    process.stderr.write(`docker-shard: could not create the container: ${await created.text()}\n`);
    return 2;
  }
  const { Id: id } = (await created.json()) as { Id: string };
  const stop = async (): Promise<void> => {
    await docker(`/containers/${id}/kill`, { method: "POST" }).catch(() => undefined);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  try {
    const started = await docker(`/containers/${id}/start`, { method: "POST" });
    if (!started.ok) {
      process.stderr.write(
        `docker-shard: could not start the container: ${await started.text()}\n`,
      );
      return 2;
    }
    const logs = relayLogs(id);
    const waited = await docker(`/containers/${id}/wait`, { method: "POST" });
    const { StatusCode: code } = (await waited.json()) as { StatusCode: number };
    await logs.catch(() => undefined);
    // What the shard's container used, for the measurement's record.
    const stats = await docker(`/containers/${id}/json`);
    if (stats.ok) {
      const info = (await stats.json()) as { State?: { OOMKilled?: boolean } };
      if (info.State?.OOMKilled)
        process.stderr.write(`docker-shard: shard ${shard} was killed for memory\n`);
    }
    return code;
  } finally {
    await docker(`/containers/${id}?force=1`, { method: "DELETE" }).catch(() => undefined);
  }
}

process.exit(await main());
