// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the coordinator: one Stage's build, in
 * the admin, as the only process that talks to the database
 * (`docs/dev/stage-pipeline.md`).
 *
 * It reads the site once into the run's bundle, plans which pages the
 * changes since the last Stage reach, cuts those into chunks, starts the
 * shards with the run's manifest, streams the content a chunk at a time,
 * takes each chunk's pack in as its result appears (the files to the
 * build's output, one statement group to the record, the page entries to
 * the site assembly), takes the entries of the pages it keeps from their
 * kept pack indexes, and writes the site files once every page is in.
 * Every database step is one short transaction; none is open while a shard
 * renders.
 *
 * The stream and the intake overlap: the coordinator writes chunk inputs a
 * few ahead of the results it has taken in ({@link readAheadOf}), so the
 * shards never wait for content and the admin never holds more than that
 * window of chunks.
 *
 * The record's new generation is written chunk by chunk and stays unseen
 * until the caller commits it with the Stage (`commitPipelineRecord`,
 * record-commit.ts): a build that fails changes nothing a reader sees.
 */

import { createHash } from "node:crypto";
import type { BuildPluginServices } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { PhaseTimer, type PhaseTiming, type StoredSetFace } from "@caelo-cms/shared";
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
  consumerVersions,
  type DeployTarget,
  encodeBundle,
  type FaceDigests,
  facesOf,
  fileHash,
  loadChanges,
  type MediaDelivery,
  MissingMetaDescriptionRefusal,
  type PackIndex,
  type PackPage,
  type PageEntries,
  type PageRow,
  PIPELINE_FORMAT,
  packFileBytes,
  packIndexSchema,
  pagesMissingMetaDescription,
  pipelineSiteKey,
  planNowOf,
  planStage,
  type RunManifest,
  readChunkInput,
  readSiteInputs,
  type ShardSummary,
  SiteAssembly,
  type SiteContext,
  type SiteInputs,
  type StagePlan,
  samplePagesOf,
  setFaceOf,
  sha256Hex,
  shardSummarySchema,
  siteContextOf,
  stableJson,
  stageConsumers,
  storeVerdictsAfterBuild,
  stratifiedSample,
} from "@caelo-cms/static-generator";
import { newestStagedBuild } from "../../deploy/release-runs.js";
import type { RecordedReferenceCheck } from "../../ops/content/link-integrity.js";
import { type ConsumerChunk, consumerHosts } from "./consumer-hosts.js";
import { installConsumerHosts } from "./consumer-hosts-install.js";
import type { ShardEnd, ShardLauncher } from "./launcher.js";
import {
  closeGonePages,
  collectSuperseded,
  discardRun,
  type IngestPage,
  ingestChunk,
  loadKeyGroups,
  loadRecordedPages,
  openGeneration,
  pagesWithFindings,
  type RecordedRow,
  type RecordFacts,
  type RecordSession,
  recordReader,
  storedKeys,
  structuralInstancesOf,
} from "./record.js";
import {
  linkWarningsOf,
  recordedCheckOf,
  recordReferenceCheck,
  standingReferences,
} from "./references.js";
import { installStageConsumers } from "./stage-consumers.js";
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
  /** The install's store and launcher. The store also keeps what outlives a run. */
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
  /**
   * A Stage with a record: plan from the record and the changes since,
   * build only what they reach, keep every other page's files, and write
   * the record's next generation. Absent: build every page, no record.
   */
  readonly record?: {
    readonly targetId: string;
    /** "Build everything again", with the reason a person or the AI gave. */
    readonly force: string | null;
    /** Plan from changed keys up to this number, the Stage's own drain. */
    readonly keysThrough: string | null;
  };
}

/** How a pipeline Stage was planned, and the record generation it wrote (not yet committed). */
export interface PipelineRecordSummary {
  readonly targetId: string;
  /** The generation the run wrote; `commitPipelineRecord` makes it the record. */
  readonly gen: number;
  readonly plan:
    | { readonly kind: "full"; readonly cause: string }
    | {
        readonly kind: "incremental";
        readonly rendered: number;
        readonly sampled: number;
        readonly kept: number;
        readonly removed: number;
        readonly reasons: Readonly<Record<string, number>>;
      };
  /** The run whose files the kept pages come from; null: none kept. */
  readonly baseRunId: string | null;
  readonly siteKey: { readonly key: string; readonly parts: Readonly<Record<string, string>> };
  readonly facts: RecordFacts;
  /** The highest changed-key mark the plan read: the commit clears the keys up to it. */
  readonly throughSeq: string | null;
  /** Rendered pages whose files are the ones the record held (not stored as page changes). */
  readonly same: number;
  /** Kept objects of earlier runs nothing names once this generation is committed. */
  readonly retire: readonly string[];
  /** Runs none of whose chunks a row names any more: everything they kept goes. */
  readonly retireRuns: readonly string[];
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
  /** The record's next generation, to commit with the Stage; null without a record. */
  readonly record: PipelineRecordSummary | null;
  /**
   * The Stage's link check over every built page (recorded on the run as
   * `deploy_runs.reference_check`) and its warnings; null without a record.
   */
  readonly referenceCheck: RecordedReferenceCheck | null;
  readonly linkWarnings: readonly string[];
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

/** One sampled page that did not build as its record says (`build-record/sample.ts`). */
export interface PipelineSampleMismatch {
  readonly pageId: string;
  /** Its public path. */
  readonly path: string;
  readonly differs: readonly ("files" | "entries")[];
  /** What the page read when it was built again: whether a later change explains it. */
  readonly reads: { readonly deps: readonly string[]; readonly pageSets: boolean };
}

/**
 * The sample check failed: kept pages built again came out differently from
 * the record. The run stops before it keeps a file, and the admin builds
 * every page in the same Stage (`deploy.trigger`).
 */
export class PipelineSampleError extends PipelineRunError {
  constructor(readonly mismatches: readonly PipelineSampleMismatch[]) {
    super(
      `the sample check built ${mismatches.length} kept page(s) differently from the build record (${mismatches
        .slice(0, 5)
        .map((m) => `${m.path}: ${m.differs.join(" and ")}`)
        .join("; ")}): the planner missed what reaches them`,
    );
  }
}

/** How long a shard waits for a chunk input before it fails the chunk. */
const INPUT_WAIT_MS = 10 * 60_000;

/** How often the coordinator asks a store without chunk events for results. */
const RESULT_POLL_MS = 400;

/** Pages whose rows one statement group writes outside a rendered chunk. */
const UNBUILT_ROWS = 2000;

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

const digestOf = (value: string): string =>
  createHash("sha256").update(value).digest("base64url").slice(0, 32);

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

/** The record could not be planned from; the Stage builds every page instead. */
class RecordUnreadable extends Error {
  override readonly name = "RecordUnreadable";
}

/** What a planned run holds of the record. */
interface PlannedRecord {
  readonly session: RecordSession;
  readonly plan: StagePlan;
  readonly faces: ReadonlyMap<string, FaceDigests>;
  readonly siteKey: { readonly key: string; readonly parts: Readonly<Record<string, string>> };
  readonly throughSeq: string | null;
  /** The run the kept pages' files come from; null: none kept. */
  readonly baseRunId: string | null;
  readonly baseSiteFiles: Readonly<Record<string, string>>;
  /**
   * #1881 — the kept pages this Stage builds again to check them against
   * the record: a few at random and one of every template and page type.
   */
  readonly sample: ReadonlySet<string>;
}

/**
 * Plan a Stage against the pipeline's record: open the next generation,
 * remove what an unfinished run left, and ask the planner which pages the
 * changes reach.
 */
async function planRun(
  deps: PipelineDeps,
  args: PipelineArgs & { readonly record: NonNullable<PipelineArgs["record"]> },
  inputs: SiteInputs,
  ctx: SiteContext,
): Promise<PlannedRecord> {
  const { runId } = args;
  const { targetId } = args.record;
  const opened = await deps.inTx("stage_pipeline.open", (tx) =>
    openGeneration(tx, targetId, runId),
  );
  const { state } = opened;
  if (opened.leftover !== null) {
    const leftover = opened.leftover;
    while (
      await deps.inTx("stage_pipeline.discard", (tx) =>
        discardRun(tx, targetId, leftover, state.gen),
      )
    ) {
      // The log is discarded a few chunks per transaction.
    }
    await deps.backend.store.deletePrefix(pipelineKeys.keptPrefix(leftover));
    await deps.backend.store.delete([pipelineKeys.faces(leftover)]);
    await deps.inTx("stage_pipeline.discard", async (tx) => {
      for (const host of consumerHosts()) await host.discarded?.(tx, { targetId, runId: leftover });
    });
  }
  if (opened.uncollected !== null) {
    const uncollected = opened.uncollected;
    while (
      await deps.inTx("stage_pipeline.collect", (tx) =>
        collectSuperseded(tx, targetId, uncollected, state.gen),
      )
    ) {
      // As above.
    }
  }

  const faces = facesOf(inputs);
  const siteKey = pipelineSiteKey(inputs, ctx);
  const now = planNowOf(inputs, faces, siteKey);
  const base =
    state.gen === 0 || state.runId === null || state.siteKey === null
      ? null
      : {
          runId: state.runId,
          siteKey: state.siteKey,
          siteKeyParts: state.siteKeyParts,
          pluginReads: {},
          keyFacts: state.facts.keyFacts,
          siteFiles: state.facts.siteFiles,
        };
  // The set faces the committed Stage kept: read once, when a face changed.
  let keptFaces: Map<string, StoredSetFace> | null = null;
  const setFaces = async (pageIds: readonly string[]): Promise<Map<string, StoredSetFace>> => {
    if (keptFaces === null) {
      const bytes =
        base === null ? null : await deps.backend.store.get(pipelineKeys.faces(base.runId));
      if (bytes === null) throw new RecordUnreadable("the faces its last Stage saw are gone");
      keptFaces = new Map(
        Object.entries(parseJson(bytes, "the record's faces") as Record<string, StoredSetFace>),
      );
    }
    const out = new Map<string, StoredSetFace>();
    for (const id of pageIds) {
      const face = keptFaces.get(id);
      if (face !== undefined) out.set(id, face);
    }
    return out;
  };

  return deps.inTx("stage_pipeline.plan", async (tx) => {
    const recorded = await loadRecordedPages(tx, targetId);
    const groups = await loadKeyGroups(tx, targetId);
    const withFindings = await pagesWithFindings(tx, targetId);
    const changes = await loadChanges(tx, targetId, args.record.keysThrough);
    const built = new Set([...recorded].filter(([, r]) => r.built).map(([id]) => id));
    let force = args.record.force;
    if (force === null && base !== null) {
      const served = await newestStagedBuild(tx, targetId);
      if (served?.id !== base.runId) {
        force = `the pipeline's record describes build ${base.runId}, and staging serves ${served?.id ?? "none"}`;
      } else if (!(await (args.output.canKeepFrom?.(base.runId) ?? Promise.resolve(false)))) {
        force = `the files of the last Stage (build ${base.runId}) are no longer where this build could keep them from`;
      }
    }
    const planWith = (forced: string | null): Promise<StagePlan> =>
      planStage({
        force: forced,
        base,
        recorded,
        now,
        changes,
        reader: recordReader(tx, targetId, built, setFaces),
      });
    let plan: StagePlan;
    try {
      plan = await planWith(force);
    } catch (e) {
      if (!(e instanceof RecordUnreadable)) throw e;
      plan = await planWith(`the pipeline's record cannot be planned from: ${e.message}`);
    }
    // #1881 — the sample check: a few pages the plan keeps are built again
    // and must come out as the record says.
    const reached = plan.kind === "incremental" ? plan.render : null;
    const sample = new Set(
      reached === null
        ? []
        : stratifiedSample(
            inputs.host.pageRows
              .filter((p) => !reached.has(p.page_id))
              .map((p) => ({
                id: p.page_id,
                template: p.template_id,
                pageType: ctx.listData.pages.get(p.page_id)?.pageTypeSlug ?? "",
              })),
            [],
            samplePagesOf(process.env),
          ),
    );
    // SEO fill-once (CLAUDE.md §2), by reach (#1882): a Stage refuses a page
    // it builds without a meta description.
    const missing = await pagesMissingMetaDescription(
      tx,
      reached === null ? null : [...reached, ...sample],
    );
    if (missing.count > 0) throw new MissingMetaDescriptionRefusal(missing);
    const renders = reached === null ? inputs.host.pageRows.length : reached.size + sample.size;
    return {
      session: {
        targetId,
        runId,
        gen: state.gen + 1,
        recorded,
        groups,
        withFindings,
        writePages: renders,
      },
      plan,
      faces,
      siteKey,
      throughSeq: changes.throughSeq,
      baseRunId: plan.kind === "incremental" && base !== null ? base.runId : null,
      baseSiteFiles: plan.kind === "incremental" && base !== null ? base.siteFiles : {},
      sample,
    };
  });
}

/** One rendered page as the record's statement group takes it. */
function ingestPageOf(
  page: PackPage,
  face: FaceDigests,
  hashes: ReadonlyMap<string, string>,
  structural: ReadonlySet<string> | undefined,
): IngestPage {
  const files = page.files.map((f) => ({ path: f.path, hash: hashes.get(f.path) ?? "" }));
  const keys = storedKeys(page.pageId, page.reads.keys, structural);
  return {
    pageId: page.pageId,
    faceDigest: face.digest,
    linkDigest: face.linkDigest,
    built: true,
    clock: page.reads.clock,
    pageSets: page.reads.pageSets as IngestPage["pageSets"],
    // The page's own file (its entries' `outputPath`): what the quality
    // audit keeps a page's facts by.
    outputHash:
      hashes.get((page.entries as { outputPath?: string }).outputPath ?? "") ??
      files[0]?.hash ??
      null,
    filesDigest: digestOf(JSON.stringify(files)),
    pathsDigest: digestOf(JSON.stringify(files.map((f) => f.path).sort())),
    keys,
    keysDigest: digestOf(JSON.stringify(keys)),
    findings: page.findings,
  };
}

/**
 * Build one Stage on the pipeline.
 *
 * @throws PipelineRunError when a shard fails or the run is stopped; a
 *   `BuildRefusal` (static-generator) when the site's content is refused.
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
  // The install's consumers and their host parts: the plan, the manifest
  // and the record are written with them.
  installStageConsumers();
  installConsumerHosts();
  const attaching = stageConsumers().filter((c) => c.attaches === true);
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

    // 2. The plan: the pages the changes reach, in chunks by page id.
    const ctx = siteContextOf(inputs);
    const planned =
      args.record === undefined
        ? null
        : await planRun(deps, { ...args, record: args.record }, inputs, ctx);
    const session = planned?.session ?? null;
    const plan = planned?.plan ?? null;
    const built: readonly PageRow[] = inputs.host.pageRows;
    const sample: ReadonlySet<string> = planned?.sample ?? new Set();
    const sampled = built.filter((p) => sample.has(p.page_id));
    const reached =
      plan?.kind === "incremental" ? built.filter((p) => plan.render.has(p.page_id)) : built;
    const renders = [...sampled, ...reached];
    const kept =
      plan?.kind === "incremental"
        ? built.filter((p) => !plan.render.has(p.page_id) && !sample.has(p.page_id))
        : [];
    // The sampled pages' chunks come first: a record that does not hold
    // stops the run before the pages the changes reach are rendered.
    const sampleChunks = chunksOf(sampled, chunkPagesOf(process.env));
    const chunks = [...sampleChunks, ...chunksOf(reached, chunkPagesOf(process.env))];
    const asked = await deps.backend.launcher.shardsFor(renders.length);
    const backend = asked === 0 && deps.local ? deps.local : deps.backend;
    const shards =
      chunks.length === 0
        ? 0
        : Math.max(
            1,
            Math.min(
              asked === 0 ? await backend.launcher.shardsFor(renders.length) : asked,
              chunks.length,
            ),
          );
    const store = backend.store;
    runStore = store;
    timer.lap("plan");

    const assembly = new SiteAssembly({
      runId,
      root: args.root,
      outDir: target.outDir,
      inputs,
      ctx,
      output: args.output,
      delivery: args.mediaDelivery,
      base:
        planned?.baseRunId == null
          ? null
          : { runId: planned.baseRunId, siteFiles: planned.baseSiteFiles },
      syncCurrent: args.syncCurrent,
      ...(args.retainBuilds !== undefined ? { retainBuilds: args.retainBuilds } : {}),
      ...(args.onServing ? { onServing: args.onServing } : {}),
    });
    let pagesDone = 0;
    const pagesTotal = built.length;
    args.onProgress?.({ pagesDone: 0, pagesTotal });

    // The pages this Stage keeps: their entries from the kept pack indexes.
    // A sampled page's are what building it again must come out as.
    const sampleRecorded = new Map<string, { row: RecordedRow; entries: unknown }>();
    const sampleMismatches: PipelineSampleMismatch[] = [];
    if (kept.length + sampled.length > 0 && session !== null && planned?.baseRunId != null) {
      const byPack = new Map<string, { run: string; chunk: number; ids: string[] }>();
      for (const p of [...kept, ...sampled]) {
        const row = session.recorded.get(p.page_id);
        if (row === undefined || !row.built || row.chunk === null) {
          throw new PipelineRunError(
            `the plan keeps page ${p.page_id}, which the record does not hold as built (a Caelo bug)`,
          );
        }
        const key = `${row.runId}/${row.chunk}`;
        const pack = byPack.get(key) ?? { run: row.runId, chunk: row.chunk, ids: [] };
        pack.ids.push(p.page_id);
        byPack.set(key, pack);
      }
      for (const pack of byPack.values()) {
        const bytes = await deps.backend.store.get(pipelineKeys.keptIndex(pack.run, pack.chunk));
        if (bytes === null) {
          throw new PipelineRunError(
            `the kept index of build ${pack.run}, chunk ${pack.chunk}, is gone, and ${pack.ids.length} page(s) this Stage keeps are in it. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
          );
        }
        const index = parseJson(bytes, "a kept pack index") as PackIndex;
        const pages = new Map(index.pages.map((page) => [page.pageId, page]));
        for (const id of pack.ids) {
          const page = pages.get(id);
          if (page === undefined) {
            throw new PipelineRunError(
              `the kept index of build ${pack.run}, chunk ${pack.chunk}, does not hold page ${id}, which the record says it does (a Caelo bug)`,
            );
          }
          if (sample.has(id)) {
            sampleRecorded.set(id, {
              row: session.recorded.get(id) as RecordedRow,
              entries: page.entries,
            });
            continue;
          }
          assembly.add({
            pageId: id,
            entries: page.entries as unknown as PageEntries,
            keptFrom: planned.baseRunId,
          });
          pagesDone += 1;
        }
        args.onProgress?.({ pagesDone, pagesTotal });
      }
    }
    timer.lap("kept-pages");

    const shardPhases = new Map<string, { ms: number; cpuMs: number }>();
    let streamMs = 0;
    let intakeMs = 0;
    let recordMs = 0;
    let pageFiles = 0;
    let same = 0;
    let shardPeakRssMb = 0;
    let shardCpuMs = 0;
    const verdicts = BuildVerdicts.over(inputs.verdicts, { install: false });

    if (chunks.length > 0) {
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
          ...(attaching.length > 0
            ? {
                attachments: Object.fromEntries(
                  await Promise.all(
                    attaching.map(
                      async (c) =>
                        [
                          c.name,
                          await store.writeUrl(pipelineKeys.attachment(runId, index, c.name)),
                        ] as const,
                    ),
                  ),
                ),
              }
            : {}),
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
        consumers: consumerVersions(),
      };
      await store.put(pipelineKeys.manifest(runId), JSON.stringify(manifest));
      timer.lap("bundle");

      // 4.–6. Shards render while the content streams and the results come in.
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
      let written = 0;
      let takenIn = 0;
      let sampleTaken = 0;
      /** Per chunk in flight: the instances each of its pages holds by structure. */
      const structural = new Map<number, Map<string, Set<string>>>();
      const window = readAheadOf(shards);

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
        // The instances each page holds by structure: the record stores no
        // key for them (record.ts `structuralInstancesOf`).
        if (session !== null) structural.set(index, structuralInstancesOf(input));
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
        // What the chunk's consumers attached: each as its result names it.
        const attachments = new Map<string, Uint8Array>();
        for (const att of result.attachments ?? []) {
          if (!attaching.some((c) => c.name === att.consumer)) {
            throw new PipelineRunError(
              `chunk ${index} carries an attachment of ${att.consumer}, which attaches nothing here`,
            );
          }
          const bytes = await store.get(pipelineKeys.attachment(runId, index, att.consumer));
          if (bytes === null || bytes.length !== att.bytes || sha256Hex(bytes) !== att.sha256) {
            throw new PipelineRunError(
              `the attachment of ${att.consumer} for chunk ${index} is not the one its result names`,
            );
          }
          attachments.set(att.consumer, bytes);
        }
        // Each file's hash is taken from the bytes that are published.
        const hashes = new Map<string, string>();
        for (const file of [...packIndex.pages.flatMap((p) => p.files), ...packIndex.shared]) {
          const bytes = packFileBytes(pack, file);
          if (session !== null) hashes.set(file.path, fileHash(bytes));
          await args.output.write({
            relPath: file.path,
            content: bytes,
            ...(file.contentType ? { contentType: file.contentType } : {}),
          });
          assembly.wrote(file.path);
          pageFiles += 1;
        }
        for (const page of packIndex.pages) {
          assembly.add({
            pageId: page.pageId,
            entries: page.entries as unknown as PageEntries,
            keptFrom: null,
          });
        }
        for (const p of result.phases) {
          const sum = shardPhases.get(p.phase) ?? { ms: 0, cpuMs: 0 };
          sum.ms += p.ms;
          sum.cpuMs += p.cpuMs ?? 0;
          shardPhases.set(p.phase, sum);
        }
        if (session !== null && planned !== null) {
          const recordAt = Date.now();
          const held = structural.get(index);
          const rows = packIndex.pages.map((page) => {
            const face = planned.faces.get(page.pageId);
            if (!face) throw new PipelineRunError(`page ${page.pageId} has no face (a Caelo bug)`);
            return ingestPageOf(page, face, hashes, held?.get(page.pageId));
          });
          structural.delete(index);
          // #1881 — a sampled page must come out as its record says: the
          // same files, byte for byte, and the same entries for the site files.
          for (const [at, page] of packIndex.pages.entries()) {
            const recorded = sampleRecorded.get(page.pageId);
            if (recorded === undefined) continue;
            const row = rows[at] as IngestPage;
            const differs: ("files" | "entries")[] = [];
            if (row.filesDigest !== recorded.row.filesDigest) differs.push("files");
            if (stableJson(recorded.entries) !== stableJson(page.entries)) differs.push("entries");
            if (differs.length > 0) {
              sampleMismatches.push({
                pageId: page.pageId,
                path: ctx.targets.page(page.pageId)?.path ?? "",
                differs,
                reads: { deps: page.reads.keys, pageSets: page.reads.pageSets !== null },
              });
            }
          }
          // The Stage stops once every sampled page is compared, before a
          // single file is kept.
          if (index < sampleChunks.length) sampleTaken += 1;
          if (sampleTaken === sampleChunks.length && sampleMismatches.length > 0) {
            throw new PipelineSampleError(sampleMismatches);
          }
          // The chunk's statement group. The generation stays unseen until
          // the Stage commits, so its files need not be at their
          // destination yet.
          const chunkFor = (name: string): ConsumerChunk => ({
            targetId: session.targetId,
            runId,
            gen: session.gen,
            chunk: index,
            pages: packIndex.pages.map((page, at) => ({
              pageId: page.pageId,
              path: ctx.targets.page(page.pageId)?.path ?? "",
              outputHash: (rows[at] as IngestPage).outputHash,
              value: page.consumers?.[name],
            })),
            attachment: attachments.get(name) ?? null,
          });
          // What a consumer keeps of the chunk is in the store before a
          // row names the chunk.
          for (const host of consumerHosts()) {
            if (!host.keep) continue;
            const kept = await host.keep(chunkFor(host.name));
            if (kept !== null) {
              await deps.backend.store.put(
                pipelineKeys.consumerKept(runId, index, host.name),
                kept,
              );
            }
          }
          const wrote = await deps.inTx("stage_pipeline.ingest_chunk", async (tx) => {
            const written = await ingestChunk(tx, session, index, rows);
            // The consumers' host parts, in the chunk's statement group.
            for (const host of consumerHosts()) {
              await host.ingest?.(tx, chunkFor(host.name));
            }
            return written;
          });
          same += wrote.same;
          // The run's own copy of the validated index outlives it.
          await deps.backend.store.put(pipelineKeys.keptIndex(runId, index), indexBytes);
          recordMs += Date.now() - recordAt;
        }
        await store.delete([
          pipelineKeys.input(runId, index),
          pipelineKeys.pack(runId, index),
          pipelineKeys.packIndex(runId, index),
          pipelineKeys.result(runId, index),
          ...[...attachments.keys()].map((name) => pipelineKeys.attachment(runId, index, name)),
        ]);
        pagesDone += packIndex.pages.length;
        args.onProgress?.({ pagesDone, pagesTotal });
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
        { phase: "chunks.record", ms: recordMs },
        ...[...shardPhases].map(([phase, sum]) => ({
          phase: `shard.${phase}`,
          ms: sum.ms,
          cpuMs: sum.cpuMs,
        })),
      ]);

      // The shards' summaries: what their checks did with the verdict store.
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
    }

    // The rest of the record: pages that are not built (their faces: drafts
    // are linked to) and pages that left the site.
    const retire: string[] = [];
    const retireRuns = new Set<string>();
    if (session !== null && planned !== null) {
      const builtIds = new Set(built.map((p) => p.page_id));
      const unbuilt: IngestPage[] = [];
      for (const [pageId, face] of planned.faces) {
        if (builtIds.has(pageId)) continue;
        const row = session.recorded.get(pageId);
        if (
          row !== undefined &&
          !row.built &&
          row.faceDigest === face.digest &&
          row.linkDigest === face.linkDigest
        )
          continue;
        unbuilt.push({
          pageId,
          faceDigest: face.digest,
          linkDigest: face.linkDigest,
          built: false,
          clock: false,
          pageSets: null,
          outputHash: null,
          filesDigest: null,
          pathsDigest: null,
          keys: null,
          keysDigest: null,
          findings: [],
        });
      }
      const gone = [...session.recorded.keys()].filter((id) => !planned.faces.has(id));
      let slot = -1;
      for (let at = 0; at < unbuilt.length; at += UNBUILT_ROWS, slot -= 1) {
        const rows = unbuilt.slice(at, at + UNBUILT_ROWS);
        const chunk = slot;
        await deps.inTx("stage_pipeline.ingest_chunk", (tx) =>
          ingestChunk(tx, session, chunk, rows),
        );
      }
      for (let at = 0; at < gone.length; at += UNBUILT_ROWS, slot -= 1) {
        const ids = gone.slice(at, at + UNBUILT_ROWS);
        const chunk = slot;
        await deps.inTx("stage_pipeline.ingest_chunk", async (tx) => {
          await closeGonePages(tx, session, chunk, ids);
          for (const host of consumerHosts()) {
            await host.removed?.(tx, {
              targetId: session.targetId,
              runId,
              gen: session.gen,
              pageIds: ids,
            });
          }
        });
      }
      // What page sets read of every page now: the next plan's "before".
      await deps.backend.store.put(
        pipelineKeys.faces(runId),
        JSON.stringify(
          Object.fromEntries([...planned.faces].map(([id, f]) => [id, setFaceOf(f.face)])),
        ),
      );
      // What a chunk kept (its pack index, its consumers' objects) goes
      // once no row names the chunk: a whole run's by its prefix when no
      // kept page is of that run, else chunk by chunk.
      const keptPacks = new Set<string>();
      const keptRuns = new Set<string>([runId]);
      for (const p of kept) {
        const row = session.recorded.get(p.page_id);
        if (!row) continue;
        keptPacks.add(`${row.runId}/${row.chunk}`);
        keptRuns.add(row.runId);
      }
      const earlier = new Map<string, RecordedRow>();
      for (const row of session.recorded.values()) {
        if (row.built && row.chunk !== null) earlier.set(`${row.runId}/${row.chunk}`, row);
      }
      const keeping = consumerHosts().filter((h) => h.keep !== undefined);
      for (const [key, row] of earlier) {
        if (keptPacks.has(key)) continue;
        if (!keptRuns.has(row.runId)) {
          retireRuns.add(row.runId);
          continue;
        }
        retire.push(pipelineKeys.keptIndex(row.runId, row.chunk as number));
        for (const host of keeping) {
          retire.push(pipelineKeys.consumerKept(row.runId, row.chunk as number, host.name));
        }
      }
      for (const run of new Set([...session.recorded.values()].map((r) => r.runId))) {
        if (run !== runId) retire.push(pipelineKeys.faces(run));
      }
      timer.lap("record");
    }
    // The Stage's link check: the reference findings that stand for the
    // pages it rendered and the pages it kept, recorded on the run.
    const referenceCheck =
      session === null
        ? null
        : await deps.inTx("stage_pipeline.reference_check", async (tx) => {
            const check = recordedCheckOf(
              await standingReferences(tx, session.targetId),
              (pageId) => ctx.targets.page(pageId)?.path ?? null,
            );
            await recordReferenceCheck(tx, runId, check);
            return check;
          });

    // 7. The site files, from every built page's entries.
    const assembled = await deps.inTx("stage_pipeline.site_files", (tx) => assembly.finish(tx));
    timer.lap("site-files");

    // The check verdicts, after the build, in a transaction of their own.
    const stored = await storeVerdictsAfterBuild(
      (fn) => deps.inTx("stage_pipeline.store_verdicts", fn),
      verdicts.finish(plan?.kind !== "incremental"),
    );
    timer.lap("verdicts");
    await store.deletePrefix(pipelineKeys.runPrefix(runId));

    return {
      ...assembled,
      pageCount: built.length,
      chunks: chunks.length,
      shards,
      totalFiles: pageFiles + assembled.fileCount,
      durationMs: Date.now() - started,
      phases: timer.phases(),
      verdicts: stored,
      shardPeakRssMb,
      shardCpuMs,
      referenceCheck,
      linkWarnings: referenceCheck === null ? [] : linkWarningsOf(referenceCheck),
      record:
        session === null || planned === null || plan === null
          ? null
          : {
              targetId: session.targetId,
              gen: session.gen,
              plan:
                plan.kind === "full"
                  ? { kind: "full", cause: plan.cause }
                  : {
                      kind: "incremental",
                      rendered: reached.length,
                      sampled: sampled.length,
                      kept: kept.length,
                      removed: plan.remove.size,
                      reasons: plan.reasons,
                    },
              baseRunId: planned.baseRunId,
              siteKey: planned.siteKey,
              facts: { keyFacts: {}, siteFiles: assembled.siteFiles },
              throughSeq: planned.throughSeq,
              same,
              retire,
              retireRuns: [...retireRuns],
            },
    };
  } catch (e) {
    abort.abort();
    // What the run wrote ends with it; its record rows are unseen and go
    // when the next Stage opens its generation.
    await runStore?.deletePrefix(pipelineKeys.runPrefix(runId)).catch(() => undefined);
    throw e;
  } finally {
    args.signal?.removeEventListener("abort", onStop);
    timer.close();
  }
}
