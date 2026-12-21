// SPDX-License-Identifier: MPL-2.0

/**
 * perf/stage-cloud-bounds — measurement only: a self-hosted admin made to
 * pay, per object and per file, what the admin of a Google Cloud install
 * pays during a Stage, so the stage-time harness measures the chunk loop
 * as it runs on gcp-firebase (`stage-time.yml`, input `cloud_emulation`;
 * docs/dev/stage-pipeline.md, section 14).
 *
 * On gcp-firebase every object of a run is a Cloud Storage call (a stat,
 * a range read, a write, a delete: tens of milliseconds each, the pack's
 * megabytes at the bucket's rate), the render tasks report nothing, so the
 * coordinator polls for results, and every served file is gzipped,
 * hashed twice and sent twice (the staging slot and Hosting). A
 * self-hosted admin does none of that: its store is a directory, its
 * shards report each chunk, its output is a disk.
 *
 * With `CAELO_BENCH_CLOUD` set to the origin of the harness's far end
 * (`scripts/scale-gate/fake-cloud.ts`, which waits as long as each call
 * takes from Cloud Run and answers with as many bytes as a read asks
 * for), the local backend and the disk output make those calls too: the
 * same waits, the same HTTP client work on the admin's CPU, the same
 * gzip and hashes. The objects themselves stay on the admin's disk.
 *
 * Never set on an install: it is honoured only on the local backend of a
 * self-hosted admin, only for a loopback origin, and only with
 * `CAELO_SCALE_GATE_THROWAWAY_DB=1` (the measurement's own database).
 */

import { createHash } from "node:crypto";
import { type BuildOutput, gzipHostingBytes } from "@caelo-cms/static-generator";
import { crc32cBase64 } from "../../deploy/crc32c.js";
import type { ShardLauncher } from "./launcher.js";
import type { PipelineStore } from "./store.js";

/** The variable that switches the emulation on: the far end's origin. */
export const BENCH_CLOUD_ENV = "CAELO_BENCH_CLOUD";

/** Where the emulated calls go. */
export interface CloudEmulation {
  readonly origin: string;
}

/**
 * The emulation this environment asks for, or null.
 *
 * @throws when it is asked for outside a measurement, or for an origin
 *   that is not on this machine: a misconfiguration, never ignored.
 */
export function cloudEmulationOf(
  env: Readonly<Record<string, string | undefined>>,
): CloudEmulation | null {
  const origin = env[BENCH_CLOUD_ENV]?.trim();
  if (!origin) return null;
  if (env.CAELO_SCALE_GATE_THROWAWAY_DB !== "1") {
    throw new Error(
      `${BENCH_CLOUD_ENV} is a measurement setting (stage-time.yml) and needs CAELO_SCALE_GATE_THROWAWAY_DB=1; unset it on an install`,
    );
  }
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(origin)) {
    throw new Error(
      `${BENCH_CLOUD_ENV} must be the loopback origin of scripts/scale-gate/fake-cloud.ts (http://127.0.0.1:<port>), got "${origin}"`,
    );
  }
  return { origin };
}

/** Objects deleted at once, as the bucket store deletes them (gcs-pipeline-store.ts). */
const DELETES_AT_ONCE = 32;
/** Staging-slot writes and Hosting uploads in flight, as the Firebase upload runs them. */
const UPLOADS_IN_FLIGHT = 200;
/** Gzipped bytes the Firebase upload holds before `put` waits (static-publisher-firebase.ts). */
const HELD_BYTES = 32 * 1024 * 1024;
/** Files a Hosting `populateFiles` call names: one round trip per batch. */
const POPULATE_BATCH = 1000;

async function call(
  e: CloudEmulation,
  kind: "put" | "get" | "stat" | "delete" | "upload",
  opts: { readonly body?: Uint8Array; readonly bytes?: number } = {},
): Promise<void> {
  const query = opts.bytes ? `?bytes=${opts.bytes}` : "";
  const res = await fetch(`${e.origin}/op/${kind}${query}`, {
    method: opts.body ? "POST" : "GET",
    ...(opts.body ? { body: new Blob([opts.body as Uint8Array<ArrayBuffer>]) } : {}),
  });
  await res.arrayBuffer();
  if (!res.ok) throw new Error(`cloud emulation: ${kind} answered ${res.status}`);
}

/** At most `width` of `items` at once. */
async function eachLimited<T>(
  items: readonly T[],
  width: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      for (;;) {
        const item = items[next];
        next += 1;
        if (item === undefined) return;
        await fn(item);
      }
    }),
  );
}

/** `store` with each call's round trip to a bucket in front of it. */
export function emulatedCloudStore(store: PipelineStore, e: CloudEmulation): PipelineStore {
  const bytesOf = (body: Uint8Array | string): Uint8Array =>
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  return {
    async put(key, body) {
      await call(e, "put", { body: bytesOf(body) });
      await store.put(key, body);
    },
    async get(key) {
      const bytes = await store.get(key);
      await call(e, bytes === null ? "stat" : "get", { bytes: bytes?.byteLength ?? 0 });
      return bytes;
    },
    async stat(key) {
      await call(e, "stat");
      return store.stat(key);
    },
    async getRange(key, start, length) {
      await call(e, "get", { bytes: length });
      return store.getRange(key, start, length);
    },
    async delete(keys) {
      await eachLimited(keys, DELETES_AT_ONCE, () => call(e, "delete"));
      await store.delete(keys);
    },
    async deletePrefix(prefix) {
      // The listing; what it lists is deleted as `delete` deletes.
      await call(e, "get");
      await store.deletePrefix(prefix);
    },
    readUrl: (key) => store.readUrl(key),
    writeUrl: (key) => store.writeUrl(key),
  };
}

/** `launcher` without its chunk events: a render job's tasks report nothing, so the coordinator polls. */
export function pollingLauncher(launcher: ShardLauncher): ShardLauncher {
  return {
    ...(launcher.addsVerdicts ? { addsVerdicts: true as const } : {}),
    shardsFor: (pages) => launcher.shardsFor(pages),
    async start(args) {
      const run = await launcher.start(args);
      return { startedAt: run.startedAt, ended: run.ended };
    },
  };
}

/**
 * `output` with each file put as the Firebase upload puts it
 * (static-publisher-firebase.ts `FirebaseBuildUpload.put`): gzipped at
 * Hosting's level, the gzip hashed, the plain bytes' CRC32C taken, the
 * plain bytes written to the staging slot and the gzip uploaded to
 * Hosting, each {@link UPLOADS_IN_FLIGHT} at a time, the gzip held to
 * {@link HELD_BYTES}. The file is also written to `output`, which keeps
 * the build.
 */
export function emulatedCloudOutput(output: BuildOutput, e: CloudEmulation): BuildOutput {
  const inFlight = new Set<Promise<void>>();
  let slots = 0;
  let held = 0;
  let named = 0;
  let failure: unknown = null;
  const waiting: (() => void)[] = [];
  const wake = (): void => {
    for (const w of waiting.splice(0)) w();
  };
  const track = (p: Promise<void>, done: () => void): void => {
    const job = p
      .catch((err: unknown) => {
        failure ??= err;
      })
      .finally(() => {
        done();
        inFlight.delete(job);
        wake();
      });
    inFlight.add(job);
  };
  const until = async (room: () => boolean): Promise<void> => {
    while (!room() && failure === null) await new Promise<void>((r) => waiting.push(r));
    if (failure !== null) throw failure;
  };
  return {
    local: output.local,
    async write(file) {
      if (failure !== null) throw failure;
      const raw = typeof file.content === "string" ? Buffer.from(file.content) : file.content;
      const gz = file.gzip ?? gzipHostingBytes(raw);
      createHash("sha256").update(gz).digest("hex");
      crc32cBase64(raw);
      await until(() => slots < UPLOADS_IN_FLIGHT);
      slots += 1;
      track(call(e, "upload", { body: raw }), () => {
        slots -= 1;
      });
      // Hosting is told about the files a thousand at a time.
      named += 1;
      if (named % POPULATE_BATCH === 0) track(call(e, "put"), () => undefined);
      await until(() => held === 0 || held + gz.byteLength <= HELD_BYTES);
      held += gz.byteLength;
      track(call(e, "upload", { body: gz }), () => {
        held -= gz.byteLength;
      });
      await output.write(file);
    },
    async flush() {
      await Promise.all([...inFlight]);
      if (failure !== null) throw failure;
      await output.flush();
    },
    ...(output.canKeepFrom
      ? { canKeepFrom: (runId) => output.canKeepFrom?.(runId) ?? Promise.resolve(false) }
      : {}),
    ...(output.keep
      ? { keep: (relPath, runId) => output.keep?.(relPath, runId) ?? Promise.resolve() }
      : {}),
    ...(output.startFrom
      ? { startFrom: (runId) => output.startFrom?.(runId) ?? Promise.resolve(false) }
      : {}),
    get startedBy() {
      return output.startedBy;
    },
    ...(output.readBase
      ? { readBase: (relPath) => output.readBase?.(relPath) ?? Promise.resolve(null) }
      : {}),
    ...(output.remove
      ? { remove: (relPath) => output.remove?.(relPath) ?? Promise.resolve() }
      : {}),
    ...(output.noteChanged ? { noteChanged: (paths) => output.noteChanged?.(paths) } : {}),
    ...(output.complete ? { complete: () => output.complete?.() ?? Promise.resolve() } : {}),
    ...(output.checkpoint
      ? { checkpoint: (final) => output.checkpoint?.(final) ?? Promise.resolve() }
      : {}),
  };
}
