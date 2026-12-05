#!/usr/bin/env bun
// SPDX-License-Identifier: MPL-2.0

/**
 * P6.2 #5 — runnable Bun CLI entry point. The deploy ops in
 * @caelo-cms/admin-core spawn this binary as a subprocess instead of
 * importing `generateSite` in-process. Two reasons:
 *
 *  - **Process isolation.** A generator OOM / panic doesn't take down
 *    the admin server. Exit code drives the deploy_runs row state.
 *  - **§3.1 alignment.** AI cannot reach the generator binary —
 *    moving the entry point out of the in-process import graph makes
 *    that constraint structural, not just a registry omission.
 *
 * Protocol (JSON lines, Maps encoded by `encodeBuildPayload`):
 *
 *   stdin, first line — the config:
 *     { adminDatabaseUrl, publicDatabaseUrl, target, runId, repoRoot, publishAt,
 *       syncCurrent?, retainBuilds?, mediaDelivery? }
 *   stdout — progress and the outcome:
 *     {kind:"progress", pagesDone, pagesTotal}
 *     {kind:"serving"}  the build is being mirrored into current/: a
 *                       SIGTERM from now on is ignored (serving-guard.ts)
 *     {kind:"done", pageCount, fileCount, durationMs, buildDir, peakRssMb, …}
 *     {kind:"error", message}
 *   stdout → stdin — #605 plugin calls answered by the admin:
 *     {kind:"plugin-call", id, method, args}
 *     ← {kind:"plugin-result", id, ok:true, value} | {…, ok:false, message}
 *   stdout → stdin — #1271 with `outputMode: "stream"`, every served file
 *   goes to the admin's publisher instead of the build directory, and so
 *   does the build's description (`_caelo-asset-references.json`, #1877):
 *     {kind:"file", id, relPath, body (base64), contentType?}
 *     {kind:"keep", id, relPath}  #1881: a file of the build staging serves,
 *                                 taken over unread by the upload
 *     ← {kind:"file-ack", id, ok:true} | {…, ok:false, message}
 *   At most StreamOutput.WINDOW files are unacknowledged at once; the admin
 *   acknowledges a file once its upload holds it, so the build goes on
 *   while the uploads run (#1877).
 *
 * The plugin host runs in the admin, not here: every plugin answer the
 * build needs (data lists, head contributions, public URLs, content
 * variants, withheld modules, staticRender, client assets) is a call back
 * to the admin's plugin host, so the published site gets exactly what
 * the editor preview shows (see plugin-host/build-services.ts).
 *
 * Exit: 0 on done, 1 on error.
 */

import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  type BuildPluginMethod,
  decodeBuildPayload,
  encodeBuildPayload,
  remoteBuildPluginServices,
} from "@caelo-cms/plugin-host";
import { DatabaseAdapter } from "@caelo-cms/query-api";
import { fileEventLine, StreamOutput } from "./build-output.js";
import { assertRunHoldsLease } from "./build-record/record-io.js";
import { RecordUnreadableError, SampleMismatchError } from "./build-record/sample.js";
import { BuildRefusal } from "./build-refusal.js";
import { storeVerdictsAfterBuild } from "./check-verdicts.js";
import { withChunkTransactions } from "./chunk-transactions.js";
import { BuildStopped, type DeployTarget, generateSite } from "./generate.js";
import type { MediaDelivery } from "./media-pass.js";
import { MissingMetaDescriptionRefusal } from "./missing-meta-descriptions.js";
import { RenderFailureError } from "./nested-modules-pass.js";
import { installServingGuard } from "./serving-guard.js";

interface CliInput {
  adminDatabaseUrl: string;
  publicDatabaseUrl: string;
  target: DeployTarget;
  runId: string;
  repoRoot: string;
  /** Epic #1107 — first-publication time of never-live pages (see generateSite). */
  publishAt: string;
  /** #650 — see generateSite's `syncCurrent`. */
  syncCurrent?: boolean;
  /** #1211 — see generateSite's `retainBuilds`. */
  retainBuilds?: number;
  /** #1271 — see generateSite's `mediaDelivery`. */
  mediaDelivery?: MediaDelivery;
  /** #1271 — "stream": hand every served file to the admin (see generateSite's `output`). */
  outputMode?: "stream";
  /**
   * #1878 — a Stage of a target with a build record (see generateSite's
   * `record`); #1881, #1883 — `keepsFrom`: the runs whose files a streamed
   * build's upload can keep (the served build's, a stopped Stage's).
   */
  record?: {
    targetId: string;
    force: string | null;
    keepsFrom?: readonly string[];
    keysThrough?: string | null;
  };
}

interface FileAck {
  kind: "file-ack";
  id: number;
  ok: boolean;
  message?: string;
}

interface PluginResult {
  kind: "plugin-result";
  id: number;
  ok: boolean;
  value?: unknown;
  message?: string;
}

const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-00000000ffff";

/** #1211 — the admin's Stop ends this process only until the build is being served. */
const servingGuard = installServingGuard(process);

function emit(line: Record<string, unknown>): void {
  process.stdout.write(`${encodeBuildPayload(line)}\n`);
}

/**
 * The last line of a run, written before the process exits. A write to a
 * pipe is asynchronous: `process.exit` right after it cuts a line of a few
 * megabytes short (a large site's page changes ride the done event), and the
 * admin then sees no done event at all. Resolves once stdout took the line.
 */
function emitFinal(line: Record<string, unknown>): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write(`${encodeBuildPayload(line)}\n`, () => resolve());
  });
}

/** #1883 — set when the admin asks the build to stop (it ends after the current chunk). */
let stopRequested = false;

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let config: CliInput | null = null;
  const stream = new StreamOutput((event) =>
    process.stdout.write(
      event.kind === "file" ? fileEventLine(event) : `${JSON.stringify(event)}\n`,
    ),
  );
  let resolveConfig: (c: CliInput) => void = () => undefined;
  const configReady = new Promise<CliInput>((r) => {
    resolveConfig = r;
  });
  lines.on("line", (line) => {
    if (line.trim().length === 0) return;
    if (config === null) {
      config = JSON.parse(line) as CliInput;
      resolveConfig(config);
      return;
    }
    const msg = decodeBuildPayload(line) as PluginResult | FileAck | { kind: "stop" };
    // #1883 — the admin asks the build to stop between two chunks.
    if (msg.kind === "stop") {
      stopRequested = true;
      emit({ kind: "stopping" });
      return;
    }
    if (msg.kind === "file-ack") {
      stream.acknowledge(msg.id, msg.ok ? null : (msg.message ?? "the admin refused the file"));
      return;
    }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.ok) waiter.resolve(msg.value);
    else waiter.reject(new Error(msg.message ?? "plugin call failed"));
  });
  // Once the admin's side closes, no answer can come: fail the calls in
  // flight AND every later one instead of waiting forever.
  let channelClosed = false;
  lines.on("close", () => {
    channelClosed = true;
    for (const w of pending.values()) {
      w.reject(new Error("the admin closed the plugin channel before answering"));
    }
    pending.clear();
    stream.close("the admin closed the channel before the build's files were taken");
  });

  const input = await configReady;
  // #1881 — the build the admin's upload can keep files from.
  stream.keepsFrom(input.record?.keepsFrom ?? []);
  let nextId = 0;
  const plugins = remoteBuildPluginServices(
    (method: BuildPluginMethod, args: unknown[]) =>
      new Promise((resolve, reject) => {
        if (channelClosed) {
          reject(new Error(`plugin call ${method}: the admin closed the plugin channel`));
          return;
        }
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        emit({ kind: "plugin-call", id, method, args });
      }),
  );

  const adapter = new DatabaseAdapter({
    adminDatabaseUrl: input.adminDatabaseUrl,
    publicDatabaseUrl: input.publicDatabaseUrl,
  });
  try {
    const ctx = {
      actorId: SYSTEM_ACTOR_ID,
      actorKind: "system" as const,
      requestId: `gen-${input.runId}`,
    };
    // #1883 — one transaction per chunk of the build (chunk-transactions.ts).
    // Each is named for the long-transaction allowlist (query-api
    // pool-guard.ts): a chunk renders between its statements, so the 0392
    // idle timeouts are lifted, and it allows no nested checkout.
    let transactions = 0;
    const result = await withChunkTransactions(
      (fn) => adapter.withAdminTransaction(ctx, fn, { holder: "static-generator.build" }),
      async (chunks) => {
        const built = await generateSite({
          tx: chunks.tx,
          chunkBoundary: async () => {
            // Tests pause before a transaction commits (CAELO_TEST_BUILD_PAUSE).
            await pauseForTest(chunks.count);
            await assertRunHoldsLease(chunks.tx, input.runId);
            await chunks.next();
          },
          // Tests stop after a given transaction (CAELO_TEST_BUILD_STOP_AFTER).
          shouldStop: () =>
            stopRequested ||
            (Number(process.env.CAELO_TEST_BUILD_STOP_AFTER) > 0 &&
              chunks.count >= Number(process.env.CAELO_TEST_BUILD_STOP_AFTER)),
          plugins,
          target: input.target,
          runId: input.runId,
          repoRoot: input.repoRoot,
          publishAt: input.publishAt,
          syncCurrent: input.syncCurrent,
          retainBuilds: input.retainBuilds,
          mediaDelivery: input.mediaDelivery,
          ...(input.outputMode === "stream" ? { output: stream } : {}),
          ...(input.record
            ? {
                record: {
                  targetId: input.record.targetId,
                  force: input.record.force,
                  keysThrough: input.record.keysThrough ?? null,
                },
              }
            : {}),
          onProgress: (p) => emit({ kind: "progress", ...p }),
          onServing: () => {
            servingGuard.markServing();
            emit({ kind: "serving" });
          },
        });
        // The last transaction commits after the build returns: fenced too.
        await assertRunHoldsLease(chunks.tx, input.runId);
        transactions = chunks.count;
        return built;
      },
    );
    // #1875 D2 — the checks' verdicts, in a short transaction of their own
    // after the build's (check-verdicts.ts): never a lock a concurrent
    // build could wait on.
    // A failure there never fails the build, which has committed: it is
    // reported with the run (`verdicts`) and logged, and the next build
    // checks what this one could not store.
    const { verdicts, ...done } = result;
    const stored = await storeVerdictsAfterBuild(
      (fn) =>
        adapter.withAdminTransaction(
          {
            actorId: SYSTEM_ACTOR_ID,
            actorKind: "system",
            requestId: `gen-${input.runId}-verdicts`,
          },
          fn,
        ),
      verdicts,
    );
    if (!stored.stored) {
      console.error(
        `[static-generator] the build's check verdicts were not stored: ${stored.error}`,
      );
    }
    await emitFinal({ kind: "done", ...done, verdicts: stored, transactions });
  } finally {
    lines.close();
    await adapter.close();
  }
}

/**
 * #1883 — tests only: with `CAELO_TEST_BUILD_PAUSE=<dir>`, the build stops
 * once, before its transaction number `CAELO_TEST_BUILD_PAUSE_AT` commits
 * (2 when unset: the end of its first page batch), writes its pid to
 * `<dir>/paused` and goes on when `<dir>/resume` exists, so a test can write
 * to the site in the middle of a build, or kill it mid-transaction (3: the
 * end of the second batch, which wrote the first batch's record rows).
 */
let pausedForTest = false;
async function pauseForTest(transaction: number): Promise<void> {
  const dir = process.env.CAELO_TEST_BUILD_PAUSE;
  if (!dir || pausedForTest) return;
  if (transaction !== Number(process.env.CAELO_TEST_BUILD_PAUSE_AT ?? "2")) return;
  pausedForTest = true;
  await Bun.write(join(dir, "paused"), String(process.pid));
  while (!(await Bun.file(join(dir, "resume")).exists())) await Bun.sleep(25);
}

main()
  // The admin keeps stdin open for plugin answers; leave explicitly.
  .then(() => process.exit(0))
  .catch(async (e: unknown) => {
    const message = e instanceof Error ? e.message : String(e);
    // #1240 — the render gate's failures cross as structure: the admin
    // builds the operator's text from them.
    await emitFinal({
      kind: "error",
      message,
      ...(e instanceof RenderFailureError ? { renderFailures: e.failures } : {}),
      ...(e instanceof BuildRefusal ? { refusal: true } : {}),
      // #1881 — the admin files it and builds every page in the same Stage.
      ...(e instanceof SampleMismatchError ? { sampleMismatch: e.mismatches } : {}),
      // Review of #1927 — a cause of its own: the admin files it and builds
      // every page in the same Stage.
      ...(e instanceof RecordUnreadableError ? { recordUnreadable: { pageId: e.pageId } } : {}),
      // #1882 — the admin words the SEO refusal.
      ...(e instanceof MissingMetaDescriptionRefusal ? { missingSeo: e.missing } : {}),
      // #1883 — stopped between two chunks: the next Stage continues.
      ...(e instanceof BuildStopped
        ? { stopped: { pagesDone: e.pagesDone, pagesTotal: e.pagesTotal } }
        : {}),
    });
    process.exit(1);
  });
