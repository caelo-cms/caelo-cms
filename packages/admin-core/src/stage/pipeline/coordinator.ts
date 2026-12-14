// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the coordinator: one Stage's build, in
 * the admin, as the only process that talks to the database
 * (`docs/dev/stage-pipeline.md`).
 *
 * It reads the site once into the run's bundle, plans the pages into
 * chunks, starts the shards with the run's manifest, streams the content a
 * chunk at a time, takes each chunk's pack in as its result appears (the
 * files to the build's output, the page entries to the site assembly), and
 * writes the site files once every chunk is in. Every database step is one
 * short transaction; none is open while a shard renders.
 *
 * The stream and the intake overlap: the coordinator writes chunk inputs a
 * few ahead of the results it has taken in ({@link readAheadOf}), so the
 * shards never wait for content and the admin never holds more than that
 * window of chunks.
 */

import type { BuildPluginServices } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { PhaseTimer, type PhaseTiming } from "@caelo-cms/shared";
import {
  type AssembledSite,
  assertServableSite,
  type BuildOutput,
  BuildVerdicts,
  type ChunkRef,
  type ChunkResult,
  chunkPagesOf,
  chunkResultSchema,
  chunksOf,
  type DeployTarget,
  encodeBundle,
  type MediaDelivery,
  type PackIndex,
  type PageRow,
  PIPELINE_FORMAT,
  packFileBytes,
  packIndexSchema,
  type RunManifest,
  readChunkInput,
  readSiteInputs,
  type ShardSummary,
  SiteAssembly,
  type SiteInputs,
  sha256Hex,
  shardSummarySchema,
  siteContextOf,
  storeVerdictsAfterBuild,
} from "@caelo-cms/static-generator";
import type { ShardEnd, ShardLauncher } from "./launcher.js";
import { type PipelineStore, pipelineKeys } from "./store.js";

/** A store with the launcher whose shards reach it. */
export interface PipelineBackend {
  readonly store: PipelineStore;
  readonly launcher: ShardLauncher;
}

/** What the coordinator runs on. */
export interface PipelineDeps {
  /** One short admin transaction under `holder` (the step's name). */
  readonly inTx: <T>(holder: string, fn: (tx: TransactionRunner) => Promise<T>) => Promise<T>;
  /** The install's store and launcher. The store also keeps the pack indexes. */
  readonly backend: PipelineBackend;
  /**
   * A local directory and child launcher, for a run the install's launcher
   * plans no shard for (`shardsFor` answers 0): its objects stay on the
   * admin's disk. Absent: the install's backend renders every run.
   */
  readonly local?: PipelineBackend;
  /** The admin's plugin host (a pipeline run has no active plugin). */
  readonly plugins: BuildPluginServices;
}

/** One build of the pipeline. */
export interface PipelineArgs {
  readonly runId: string;
  readonly target: DeployTarget;
  /** Where `out_dir`, `data/fonts` and the media store resolve from. */
  readonly root: string;
  /** The run's start (`deploy_runs.started_at`). */
  readonly publishAt: string;
  readonly output: BuildOutput;
  readonly mediaDelivery: MediaDelivery;
  readonly syncCurrent: boolean;
  readonly retainBuilds?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { pagesDone: number; pagesTotal: number }) => void;
  readonly onServing?: () => void;
}

/** What a finished pipeline build reports. */
export interface PipelineDone extends AssembledSite {
  readonly pageCount: number;
  readonly chunks: number;
  readonly shards: number;
  /** Every file of the build: the pages', the scripts' and the site files. */
  readonly totalFiles: number;
  readonly durationMs: number;
  readonly phases: readonly PhaseTiming[];
  readonly verdicts: { readonly stored: true } | { readonly stored: false; readonly error: string };
  /** The shards' peak resident memory, in MiB (the largest of them). */
  readonly shardPeakRssMb: number;
  /** CPU the shards used, in milliseconds. */
  readonly shardCpuMs: number;
}

/** A shard failed a chunk, ended without one, or the run was stopped. */
export class PipelineRunError extends Error {
  override readonly name = "PipelineRunError";
  constructor(
    message: string,
    /** The site's content was refused: `message` names what to change. */
    readonly refusal: boolean = false,
  ) {
    super(message);
  }
}

/** How long a shard waits for a chunk input before it fails the chunk. */
const INPUT_WAIT_MS = 10 * 60_000;

/** How often the coordinator asks a store without chunk events for results. */
const RESULT_POLL_MS = 400;

/** Chunk inputs written ahead of the results taken in: two per shard, and two. */
export function readAheadOf(shards: number): number {
  return 2 * shards + 2;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Lets one task wait until another has moved on. */
class Turn {
  #waiting: (() => void)[] = [];
  /** Resolves at the next {@link pass}. */
  next(): Promise<void> {
    return new Promise((resolve) => this.#waiting.push(resolve));
  }
  /** Wake everything that waits. */
  pass(): void {
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const wake of waiting) wake();
  }
}

function parseJson(bytes: Uint8Array, what: string): unknown {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new PipelineRunError(`${what} is not JSON`);
  }
}

/**
 * The results a run's shards have written, as they appear: by the
 * launcher's chunk events where it has them, else by asking the store for
 * each shard's next result (a shard renders its chunks in ascending order).
 */
class ResultWatch {
  readonly #store: PipelineStore;
  readonly #runId: string;
  readonly #shards: number;
  readonly #chunks: number;
  readonly #ready: number[] = [];
  readonly #taken = new Set<number>();
  #events = false;

  constructor(store: PipelineStore, runId: string, shards: number, chunks: number) {
    this.#store = store;
    this.#runId = runId;
    this.#shards = shards;
    this.#chunks = chunks;
  }

  /** A launcher that reports chunks feeds them here. */
  listen(onChunk: ((listener: (index: number) => void) => void) | undefined): void {
    if (onChunk === undefined) return;
    this.#events = true;
    onChunk((index) => this.#ready.push(index));
  }

  /** The next chunk whose result is written and not taken yet, or null when none is. */
  async next(): Promise<number | null> {
    const fromEvents = this.#ready.shift();
    if (fromEvents !== undefined) {
      this.#taken.add(fromEvents);
      return fromEvents;
    }
    if (this.#events) return null;
    for (let shard = 0; shard < this.#shards; shard += 1) {
      let index = shard;
      while (index < this.#chunks && this.#taken.has(index)) index += this.#shards;
      if (index >= this.#chunks) continue;
      if ((await this.#store.get(pipelineKeys.result(this.#runId, index))) !== null) {
        this.#taken.add(index);
        return index;
      }
    }
    return null;
  }
}

/**
 * Build one Stage on the pipeline.
 *
 * @throws PipelineRunError when a shard fails or the run is stopped;
 *   a `BuildRefusal` (static-generator) when the site's content is refused.
 */
export async function runPipelineBuild(
  deps: PipelineDeps,
  args: PipelineArgs,
): Promise<PipelineDone> {
  const started = Date.now();
  const timer = PhaseTimer.withMemory();
  const { runId, target } = args;
  const abort = new AbortController();
  const onStop = (): void => abort.abort();
  args.signal?.addEventListener("abort", onStop, { once: true });
  let runStore: PipelineStore | null = null;
  try {
    // 1. The site, once: the bundle and what the coordinator keeps beside it.
    const inputs: SiteInputs = await deps.inTx("stage_pipeline.read_site", (tx) =>
      readSiteInputs(tx, {
        runId,
        target,
        publishAt: args.publishAt,
        plugins: deps.plugins,
        root: args.root,
      }),
    );
    assertServableSite(inputs);
    timer.lap("read-site");

    // 2. The plan: every page, in chunks by page id.
    const planned: readonly PageRow[] = inputs.host.pageRows;
    const chunks = chunksOf(planned, chunkPagesOf(process.env));
    const asked = await deps.backend.launcher.shardsFor(planned.length);
    const backend = asked === 0 && deps.local ? deps.local : deps.backend;
    const shards = Math.max(
      1,
      Math.min(
        asked === 0 ? await backend.launcher.shardsFor(planned.length) : asked,
        chunks.length,
      ),
    );
    const store = backend.store;
    runStore = store;
    timer.lap("plan");

    // 3. The bundle and the manifest.
    const bundle = [];
    for (const segment of encodeBundle(inputs)) {
      const key = pipelineKeys.segment(runId, segment.name, segment.sha256);
      await store.put(key, segment.bytes);
      bundle.push({
        name: segment.name,
        url: await store.readUrl(key),
        sha256: segment.sha256,
        bytes: segment.bytes.length,
      });
    }
    const chunkRefs: ChunkRef[] = [];
    for (const [index, pages] of chunks.entries()) {
      chunkRefs.push({
        index,
        pages: pages.length,
        input: await store.readUrl(pipelineKeys.input(runId, index)),
        pack: await store.writeUrl(pipelineKeys.pack(runId, index)),
        packIndex: await store.writeUrl(pipelineKeys.packIndex(runId, index)),
        result: await store.writeUrl(pipelineKeys.result(runId, index)),
      });
    }
    const summaries: string[] = [];
    for (let shard = 0; shard < shards; shard += 1) {
      summaries.push(await store.writeUrl(pipelineKeys.summary(runId, shard)));
    }
    const manifest: RunManifest = {
      v: PIPELINE_FORMAT,
      runId,
      shards,
      bundle,
      chunks: chunkRefs,
      summaries,
      inputWaitMs: INPUT_WAIT_MS,
    };
    await store.put(pipelineKeys.manifest(runId), JSON.stringify(manifest));
    timer.lap("bundle");

    // 4.–6. Shards render while the content streams and the results come in.
    const ctx = siteContextOf(inputs);
    const assembly = new SiteAssembly({
      runId,
      root: args.root,
      outDir: target.outDir,
      inputs,
      ctx,
      output: args.output,
      delivery: args.mediaDelivery,
      base: null,
      syncCurrent: args.syncCurrent,
      ...(args.retainBuilds !== undefined ? { retainBuilds: args.retainBuilds } : {}),
      ...(args.onServing ? { onServing: args.onServing } : {}),
    });
    const bundleVersions = new Map(inputs.site.modules.map((m) => [m.id, m.version]));
    const run = await backend.launcher.start({
      runId,
      manifestUrl: await store.readUrl(pipelineKeys.manifest(runId)),
      shards,
      signal: abort.signal,
    });
    let ended: readonly ShardEnd[] | null = null;
    void run.ended.then((e) => {
      ended = e;
    });
    const watch = new ResultWatch(store, runId, shards, chunks.length);
    watch.listen(run.onChunk?.bind(run));

    const shardPhases = new Map<string, { ms: number; cpuMs: number }>();
    let streamMs = 0;
    let intakeMs = 0;
    let pageFiles = 0;
    let pagesDone = 0;
    let written = 0;
    let takenIn = 0;
    const window = readAheadOf(shards);
    args.onProgress?.({ pagesDone: 0, pagesTotal: planned.length });

    const writeInput = async (index: number): Promise<void> => {
      const at = Date.now();
      const input = await deps.inTx("stage_pipeline.read_chunk", (tx) =>
        readChunkInput(tx, {
          runId,
          chunk: index,
          pages: chunks[index] as PageRow[],
          modules: inputs.host.moduleDefinitions,
          bundleVersions,
        }),
      );
      await store.put(pipelineKeys.input(runId, index), JSON.stringify(input));
      streamMs += Date.now() - at;
    };

    const takeIn = async (index: number): Promise<void> => {
      const at = Date.now();
      const resultBytes = await store.get(pipelineKeys.result(runId, index));
      if (resultBytes === null) throw new PipelineRunError(`chunk ${index} has no result`);
      const parsed = chunkResultSchema.safeParse(
        parseJson(resultBytes, `the result of chunk ${index}`),
      );
      if (!parsed.success) {
        throw new PipelineRunError(
          `the result of chunk ${index} is not valid: ${parsed.error.message}`,
        );
      }
      const result: ChunkResult = parsed.data;
      if (result.runId !== runId || result.chunk !== index) {
        throw new PipelineRunError(`the result at chunk ${index} is of another run or chunk`);
      }
      if (!result.ok) {
        throw new PipelineRunError(result.error.message, result.error.kind === "refusal");
      }
      const indexBytes = await store.get(pipelineKeys.packIndex(runId, index));
      const pack = await store.get(pipelineKeys.pack(runId, index));
      if (indexBytes === null || pack === null) {
        throw new PipelineRunError(`chunk ${index} has a result and no pack`);
      }
      if (
        indexBytes.length !== result.packIndex.bytes ||
        sha256Hex(indexBytes) !== result.packIndex.sha256 ||
        pack.length !== result.pack.bytes ||
        sha256Hex(pack) !== result.pack.sha256
      ) {
        throw new PipelineRunError(`the pack of chunk ${index} is not the one its result names`);
      }
      const checked = packIndexSchema.safeParse(
        parseJson(indexBytes, `the pack index of chunk ${index}`),
      );
      if (!checked.success) {
        throw new PipelineRunError(
          `the pack index of chunk ${index} is not valid: ${checked.error.message}`,
        );
      }
      const packIndex: PackIndex = checked.data;
      const expected = new Set((chunks[index] as PageRow[]).map((p) => p.page_id));
      if (
        packIndex.runId !== runId ||
        packIndex.chunk !== index ||
        packIndex.pages.length !== expected.size ||
        packIndex.pages.some((p) => !expected.has(p.pageId))
      ) {
        throw new PipelineRunError(
          `the pack of chunk ${index} does not hold the pages planned for it`,
        );
      }
      for (const file of [...packIndex.pages.flatMap((p) => p.files), ...packIndex.shared]) {
        await args.output.write({
          relPath: file.path,
          content: packFileBytes(pack, file),
          ...(file.contentType ? { contentType: file.contentType } : {}),
        });
        assembly.wrote(file.path);
        pageFiles += 1;
      }
      for (const page of packIndex.pages) {
        assembly.add({
          pageId: page.pageId,
          entries: page.entries as never,
          keptFrom: null,
        });
      }
      for (const p of result.phases) {
        const sum = shardPhases.get(p.phase) ?? { ms: 0, cpuMs: 0 };
        sum.ms += p.ms;
        sum.cpuMs += p.cpuMs ?? 0;
        shardPhases.set(p.phase, sum);
      }
      // The run's own copy of the validated index outlives it; what the
      // shard wrote for this chunk is done with.
      await deps.backend.store.put(pipelineKeys.keptIndex(runId, index), indexBytes);
      await store.delete([
        pipelineKeys.input(runId, index),
        pipelineKeys.pack(runId, index),
        pipelineKeys.packIndex(runId, index),
        pipelineKeys.result(runId, index),
      ]);
      pagesDone += packIndex.pages.length;
      args.onProgress?.({ pagesDone, pagesTotal: planned.length });
      intakeMs += Date.now() - at;
    };

    // The stream and the intake overlap: one waits on the database, the
    // other on the shards and the output, and neither holds the other up
    // beyond the read-ahead window.
    const moved = new Turn();
    const stream = async (): Promise<void> => {
      for (; written < chunks.length; written += 1) {
        while (written - takenIn >= window) {
          if (abort.signal.aborted) return;
          await moved.next();
        }
        if (abort.signal.aborted) return;
        await writeInput(written);
      }
    };
    const intake = async (): Promise<void> => {
      while (takenIn < chunks.length) {
        if (abort.signal.aborted) throw new PipelineRunError("the build was stopped");
        const index = await watch.next();
        if (index !== null) {
          await takeIn(index);
          takenIn += 1;
          moved.pass();
          continue;
        }
        // No result yet. A shard that ended without its chunks has failed them.
        const done = ended as readonly ShardEnd[] | null;
        if (done !== null) {
          const late = await watch.next();
          if (late !== null) {
            await takeIn(late);
            takenIn += 1;
            moved.pass();
            continue;
          }
          const failed = done.find((s) => !s.ok);
          throw new PipelineRunError(
            failed?.message ??
              `the shards ended with ${chunks.length - takenIn} of ${chunks.length} chunks not rendered`,
          );
        }
        await sleep(run.onChunk ? 20 : RESULT_POLL_MS);
      }
    };
    // The first failure of either ends both.
    const both = await Promise.allSettled([
      stream().catch((e: unknown) => {
        abort.abort();
        moved.pass();
        throw e;
      }),
      intake().catch((e: unknown) => {
        abort.abort();
        moved.pass();
        throw e;
      }),
    ]);
    const failedPart = both.find((r) => r.status === "rejected");
    if (failedPart?.status === "rejected") throw failedPart.reason;
    const ends = await run.ended;
    const failed = ends.find((s) => !s.ok);
    if (failed) throw new PipelineRunError(failed.message ?? `shard ${failed.shard} failed`);
    // What ran inside the chunk loop, and what the shards did meanwhile.
    timer.lap("chunks");
    timer.record([
      { phase: "chunks.content-stream", ms: streamMs },
      { phase: "chunks.intake", ms: intakeMs },
      ...[...shardPhases].map(([phase, sum]) => ({
        phase: `shard.${phase}`,
        ms: sum.ms,
        cpuMs: sum.cpuMs,
      })),
    ]);

    // The shards' summaries: what their checks did with the verdict store.
    const verdicts = BuildVerdicts.over(inputs.verdicts, { install: false });
    let shardPeakRssMb = 0;
    let shardCpuMs = 0;
    for (let shard = 0; shard < shards; shard += 1) {
      const bytes = await store.get(pipelineKeys.summary(runId, shard));
      if (bytes === null) throw new PipelineRunError(`shard ${shard} ended without its summary`);
      const parsed = shardSummarySchema.safeParse(
        parseJson(bytes, `the summary of shard ${shard}`),
      );
      if (!parsed.success) {
        throw new PipelineRunError(
          `the summary of shard ${shard} is not valid: ${parsed.error.message}`,
        );
      }
      const summary: ShardSummary = parsed.data;
      verdicts.absorb({
        added: Buffer.from(summary.verdicts.added, "base64"),
        used: Buffer.from(summary.verdicts.used, "base64"),
      });
      shardPeakRssMb = Math.max(shardPeakRssMb, summary.peakRssMb);
      shardCpuMs += summary.cpuMs;
    }

    // 7. The site files, from every built page's entries.
    const assembled = await deps.inTx("stage_pipeline.site_files", (tx) => assembly.finish(tx));
    timer.lap("site-files");

    // The check verdicts, after the build, in a transaction of their own.
    const stored = await storeVerdictsAfterBuild(
      (fn) => deps.inTx("stage_pipeline.store_verdicts", fn),
      verdicts.finish(true),
    );
    timer.lap("verdicts");
    await store.deletePrefix(pipelineKeys.runPrefix(runId));

    return {
      ...assembled,
      pageCount: planned.length,
      chunks: chunks.length,
      shards,
      totalFiles: pageFiles + assembled.fileCount,
      durationMs: Date.now() - started,
      phases: timer.phases(),
      verdicts: stored,
      shardPeakRssMb,
      shardCpuMs,
    };
  } catch (e) {
    abort.abort();
    // What the run wrote ends with it.
    await runStore?.deletePrefix(pipelineKeys.runPrefix(runId)).catch(() => undefined);
    await deps.backend.store.deletePrefix(pipelineKeys.keptPrefix(runId)).catch(() => undefined);
    throw e;
  } finally {
    args.signal?.removeEventListener("abort", onStop);
    timer.close();
  }
}
