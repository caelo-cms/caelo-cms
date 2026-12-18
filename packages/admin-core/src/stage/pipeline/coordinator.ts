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
import { PhaseTimer, type PhaseTiming, runBatched, type StoredSetFace } from "@caelo-cms/shared";
import {
  type AssembledSite,
  assertServableSite,
  type BuildAssets,
  type BuildOutput,
  BuildVerdicts,
  type ChunkContent,
  type ChunkHead,
  type ChunkRef,
  type ChunkResult,
  CONTENT_READ_CODE,
  type CspPageFacts,
  chunkContentSchema,
  chunkPagesOf,
  chunkResultSchema,
  chunksOf,
  consumerVersions,
  type DeployTarget,
  encodeBundle,
  type FaceDigests,
  facesOf,
  fileHash,
  headPageOf,
  heldInstancesOf,
  type KeptSegments,
  loadChanges,
  type MediaDelivery,
  MissingMetaDescriptionRefusal,
  type PackFile,
  type PackIndex,
  type PackPage,
  type PackPathRules,
  type PageEntries,
  type PageRow,
  PIPELINE_FORMAT,
  packFileBytes,
  packIndexSchema,
  packPathIssues,
  pageCspFacts,
  pageEntriesIssues,
  pageScriptNameFits,
  pagesMissingMetaDescription,
  pickSample,
  pipelineSiteKey,
  planNowOf,
  plannedFileOf,
  planStage,
  type RunManifest,
  readChunkContent,
  readSiteInputs,
  type ShardSummary,
  SiteAssembly,
  type SiteContext,
  type SiteInputs,
  type SiteSummary,
  type StagePlan,
  samplePagesOf,
  setFaceOf,
  sha256Hex,
  shardSummarySchema,
  siteContextOf,
  siteSummarySchema,
  stableJson,
  stageConsumers,
  storeVerdictsAfterBuild,
  stratifiedSample,
} from "@caelo-cms/static-generator";
import { sql } from "drizzle-orm";
import { newestStagedBuild } from "../../deploy/release-runs.js";
import type { RecordedReferenceCheck } from "../../ops/content/link-integrity.js";
import { drainStageChanges } from "../build-record.js";
import { type ConsumerChunk, consumerHosts } from "./consumer-hosts.js";
import { installConsumerHosts } from "./consumer-hosts-install.js";
import { PipelineRunError } from "./errors.js";
import type { ShardEnd, ShardLauncher } from "./launcher.js";
import { LineSpill } from "./line-spill.js";
import { type PackMember, PackMemberError, takeMember } from "./pack-member.js";
import {
  closeGonePages,
  collectSuperseded,
  discardRun,
  type IngestPage,
  ingestChunk,
  loadKeyGroups,
  openGeneration,
  pagesWithFindings,
  pagesWithOwnChanges,
  pagesWithRows,
  purged,
  type RecordFacts,
  type RecordSession,
  recordReader,
  storedKeys,
} from "./record.js";
import {
  NextRecord,
  type RecordRow,
  RecordSegmentError,
  readRecordRows,
  bySegment as rowsBySegment,
} from "./record-segments.js";
import {
  linkWarningsOf,
  recordedCheckOf,
  recordReferenceCheck,
  standingReferences,
} from "./references.js";
import {
  readShardFailureNote,
  readShardObject,
  readSizedShardObject,
  SHARD_OBJECT_LIMITS,
  type ShardOutputSource,
  shardObjectThere,
  withShardNote,
} from "./shard-output.js";
import { installStageConsumers } from "./stage-consumers.js";
import { failureNotesUrl, type PipelineStore, pipelineKeys, SEGMENTS, segmentOf } from "./store.js";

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

/** What a Stage wrote for the next one, by kind, in KiB. */
export interface StoredKb {
  readonly entries: number;
  readonly faces: number;
  readonly record: number;
}

/** How a pipeline Stage was planned, and the record generation it wrote (not yet committed). */
export interface PipelineRecordSummary {
  readonly targetId: string;
  /** The generation the run wrote; `commitPipelineRecord` makes it the record. */
  readonly gen: number;
  readonly plan:
    | {
        readonly kind: "full";
        readonly cause: string;
        /** The pages rendered from their kept content (not read from Postgres), when there are any. */
        readonly reused?: number;
        /**
         * The size of what this Stage wrote for the next one that holds a
         * line per page of the site (the entries, the faces, the record's
         * rows), in KiB.
         */
        readonly storedKb?: StoredKb;
      }
    | {
        readonly kind: "incremental";
        readonly rendered: number;
        readonly sampled: number;
        readonly kept: number;
        readonly removed: number;
        readonly reasons: Readonly<Record<string, number>>;
        readonly reused?: number;
        readonly storedKb?: StoredKb;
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
  /**
   * The kept content was of another code of the content read: every kept
   * content object goes (the record's segments lost their pointers to
   * them already).
   */
  readonly contentReset: boolean;
  /** The key groups no row of this generation names: they go once it is committed. */
  readonly retireGroups: readonly string[];
  /**
   * The pages the Stage rendered or dropped: the only ones whose change
   * against live can be another one than the Stage before recorded
   * (`staged-changes.ts`). Null: every page is compared (it rendered every
   * page, or more than {@link TOUCHED_PAGES_MAX}).
   */
  readonly touched: readonly string[] | null;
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

export { PipelineRunError } from "./errors.js";

/** One sampled page that did not build as its record says (`build-record/sample.ts`). */
export interface PipelineSampleMismatch {
  readonly pageId: string;
  /** Its public path. */
  readonly path: string;
  /**
   * What differed: its files' bytes, what it gives the site files, or (a
   * page rendered from kept content) the content Postgres holds for it.
   */
  readonly differs: readonly ("files" | "entries" | "content")[];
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

/** Chunk inputs written ahead of the results the intake picked up: two per shard, and two. */
export function readAheadOf(shards: number): number {
  return 2 * shards + 2;
}

/**
 * Chunks whose objects the intake reads while it takes one in. On a
 * bucket a chunk's objects are about a second of round trips and its
 * 13 MB pack, which the admin's one vCPU would otherwise wait for between
 * chunks. The bytes they hold are bounded by {@link INTAKE_BYTES}.
 */
export const INTAKE_READ_AHEAD = 2;

/**
 * The bytes of shard output the intake holds at once: a chunk's pack, pack
 * index and attachments, from the moment they are asked for until the
 * chunk's statement group has ended. About three chunks of the
 * measurement's pages (13 MB packs). A 2 GiB admin on Cloud Run peaked at
 * 1.45 GB through a cold Stage before the intake read ahead (0.12.38-rc.1,
 * 50,000 pages), so the headroom is counted in bytes, not in chunks.
 */
export const INTAKE_BYTES = 48 * 1024 * 1024;

/** The intake's bytes in this process: {@link INTAKE_BYTES} unless a test sets them. */
let intakeBytes = INTAKE_BYTES;

/** Test seam — the intake's byte budget (null: {@link INTAKE_BYTES}). */
export function setIntakeBytesForTests(bytes: number | null): void {
  intakeBytes = bytes ?? INTAKE_BYTES;
}

/**
 * The bytes of content objects the stream writes while it reads the next
 * chunk's content (about 6 MB a chunk at 30 KB a page).
 */
export const STREAM_BYTES = 24 * 1024 * 1024;

/**
 * A part of the coordinator's memory, as a gate in the order of asking: a
 * task takes its bytes before it holds them and gives them back when it
 * lets them go. A task waits while the bytes held and its own would pass
 * the limit, and a later task never passes an earlier one, so the tasks
 * the intake waits for in order are served in that order. One task always
 * gets in, whatever its size: a chunk larger than the limit goes alone.
 */
export class ByteBudget {
  #held = 0;
  readonly #queue: { readonly bytes: number; readonly go: () => void }[] = [];

  constructor(readonly limit: number) {}

  /** The bytes taken and not given back. */
  get held(): number {
    return this.#held;
  }

  /** Resolves once `bytes` are taken. */
  take(bytes: number): Promise<void> {
    if (this.#queue.length === 0 && this.#fits(bytes)) {
      this.#held += bytes;
      return Promise.resolve();
    }
    return new Promise((go) => this.#queue.push({ bytes, go }));
  }

  /** Give `bytes` back, and let in the tasks that fit now. */
  give(bytes: number): void {
    this.#held -= bytes;
    for (;;) {
      const next = this.#queue[0];
      if (next === undefined || !this.#fits(next.bytes)) return;
      this.#queue.shift();
      this.#held += next.bytes;
      next.go();
    }
  }

  #fits(bytes: number): boolean {
    return this.#held === 0 || this.#held + bytes <= this.limit;
  }
}

/** A chunk's attachment as its result names it. */
type AttachmentRef = NonNullable<Extract<ChunkResult, { ok: true }>["attachments"]>[number];

/** A chunk's result and objects, read ahead of its turn in the intake. */
interface ChunkObjects {
  readonly index: number;
  readonly result: Extract<ChunkResult, { ok: true }>;
  readonly indexBytes: Uint8Array;
  readonly pack: Uint8Array;
  readonly attached: readonly (readonly [AttachmentRef, Uint8Array | null])[];
  /** The bytes it holds of the intake's {@link INTAKE_BYTES}, given back when its group ends. */
  readonly heldBytes: number;
  /** How long its reads took. */
  readonly readMs: number;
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

/**
 * The parts of one step, timed: wall and this process's CPU. Each of the
 * steps measured this way grows with the site, so a Stage of one page pays
 * every part (`<step>.<part>` in the run's phases).
 */
class Parts {
  readonly phases: PhaseTiming[] = [];
  readonly #step: string;
  #at = performance.now();
  #cpu = process.cpuUsage();
  constructor(step: string) {
    this.#step = step;
  }
  /** Close the part that ran since the previous one (or construction). */
  lap(part: string): void {
    const cpu = process.cpuUsage(this.#cpu);
    this.phases.push({
      phase: `${this.#step}.${part}`,
      ms: Math.round(performance.now() - this.#at),
      cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    });
    this.#at = performance.now();
    this.#cpu = process.cpuUsage();
  }
}

function parseJson(bytes: Uint8Array, what: string): unknown {
  return parseText(Buffer.from(bytes).toString("utf8"), what);
}

/** {@link parseJson} of text that is in memory already (a line of the entries object). */
function parseText(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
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
  /** Results found written by the last round of stats, not handed out yet. */
  readonly #found: number[] = [];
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
    const found = this.#found.shift();
    if (found !== undefined) return found;
    // Each shard's next result, asked side by side: a stat is a round trip
    // on a bucket, and five in a row were a tenth of a second per chunk.
    const next: number[] = [];
    for (let shard = 0; shard < this.#shards; shard += 1) {
      let index = shard;
      while (index < this.#chunks && this.#taken.has(index)) index += this.#shards;
      if (index < this.#chunks) next.push(index);
    }
    const there = await Promise.all(
      next.map((index) => shardObjectThere(this.#store, pipelineKeys.result(this.#runId, index))),
    );
    for (const [at, index] of next.entries()) {
      if (!there[at]) continue;
      this.#taken.add(index);
      this.#found.push(index);
    }
    return this.#found.shift() ?? null;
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
  /**
   * Every page's face digests. #2053 — not the faces: about 160 bytes a
   * page held to the end; the record's step makes the faces it writes
   * again ({@link facesOf}).
   */
  readonly faces: ReadonlyMap<string, FaceKeys>;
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
  /**
   * The built pages this Stage may render from their kept content object:
   * none of their own rows changed since it was read. Null: every page it
   * renders is read from Postgres ({@link noReuse} says why).
   */
  readonly reusable: ReadonlySet<string> | null;
  readonly noReuse: string | null;
  /** The kept content objects were written by another code of the content read: all of them go. */
  readonly contentReset: boolean;
  /**
   * Per segment, the run whose faces object the committed record names;
   * null: no record to keep faces from, every segment is written.
   */
  readonly faceSegments: Readonly<Record<string, string>> | null;
  /**
   * Per segment, the run whose entries object the committed record names,
   * and the run whose summary of every segment it names; null: the record
   * keeps neither (none yet, or of an earlier version).
   */
  readonly entrySegments: Readonly<Record<string, string>> | null;
  readonly summaryRun: string | null;
  /**
   * Per segment, the run whose object holds the record's page rows
   * (record-segments.ts), as the committed record names them; null: it
   * names none (no record yet, or one of an earlier version).
   */
  readonly recordSegments: Readonly<Record<string, string>> | null;
  /**
   * The segments it names could not be read: the Stage builds every page
   * without the rows, and what the lost rows named of earlier runs (their
   * kept packs and content objects) goes with this Stage's commit.
   */
  readonly recordUnread: boolean;
  /**
   * Pages with key or finding rows in Postgres that the page rows read do
   * not name: set when there was a record and its page rows could not be
   * read (or were of an earlier version). The ones that left the site are
   * closed as gone, so a deleted page's finding stops standing.
   */
  readonly unnamed: readonly string[];
  /** Where the plan spent its time (`plan.<part>`). */
  readonly phases: readonly PhaseTiming[];
}

/** Delete `entries` of a purge list from `store`: keys, and prefixes (written with a trailing slash). */
export async function purgeStore(store: PipelineStore, entries: readonly string[]): Promise<void> {
  const keys = entries.filter((e) => !e.endsWith("/"));
  for (let at = 0; at < keys.length; at += 200) await store.delete(keys.slice(at, at + 200));
  for (const prefix of entries.filter((e) => e.endsWith("/"))) {
    await store.deletePrefix(prefix.slice(0, -1));
  }
}

/** More rendered and dropped pages than this are not named one by one: every page's change is compared. */
export const TOUCHED_PAGES_MAX = 5000;

/** Groups of kept content smaller than this are read again and packed anew (see `planChunks`). */
const REUSE_FLOOR_PAGES = 20;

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
  const parts = new Parts("plan");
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
    await deps.backend.store.deletePrefix(pipelineKeys.contentPrefix(leftover));
    await deps.backend.store.delete([
      pipelineKeys.faces(leftover),
      pipelineKeys.entries(leftover),
      // The faces segments it wrote: no record names them.
      ...SEGMENTS.map((segment) => pipelineKeys.facesSegment(leftover, segment)),
    ]);
    // Its entries by segment and its summary, and its record segments.
    await deps.backend.store.deletePrefix(pipelineKeys.entriesPrefix(leftover));
    await deps.backend.store.deletePrefix(pipelineKeys.recordPrefix(leftover));
    await deps.inTx("stage_pipeline.discard", async (tx) => {
      for (const host of consumerHosts()) await host.discarded?.(tx, { targetId, runId: leftover });
    });
  }
  // What a committed Stage left to delete in the store, when its own
  // deletion was cut short.
  if (state.purge.length > 0) {
    await purgeStore(deps.backend.store, state.purge);
    await deps.inTx("stage_pipeline.collect", (tx) => purged(tx, targetId, state.purge));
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

  parts.lap("open");
  const faces = facesOf(inputs);
  const siteKey = pipelineSiteKey(inputs, ctx);
  const now = planNowOf(inputs, faces, siteKey);
  parts.lap("faces");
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
  // The set faces the committed Stage kept, by segment: only the segments
  // of pages whose face changed are read, each once.
  const faceSegments = state.facts.segments?.faces ?? null;
  const keptFaces = new Map<string, Map<string, StoredSetFace>>();
  const setFaces = async (pageIds: readonly string[]): Promise<Map<string, StoredSetFace>> => {
    if (base === null || faceSegments === null) {
      throw new RecordUnreadable("the faces its last Stage saw are not kept by segment");
    }
    const out = new Map<string, StoredSetFace>();
    for (const id of pageIds) {
      const segment = segmentOf(id);
      let faces = keptFaces.get(segment);
      if (faces === undefined) {
        const run = faceSegments[segment];
        if (run === undefined) {
          // No Stage kept a page of this segment.
          faces = new Map();
        } else {
          const bytes = await deps.backend.store.get(pipelineKeys.facesSegment(run, segment));
          if (bytes === null) {
            throw new RecordUnreadable(
              `the faces its last Stage saw of segment ${segment} are gone`,
            );
          }
          faces = new Map(
            Object.entries(
              parseJson(bytes, `the record's faces of segment ${segment}`) as Record<
                string,
                StoredSetFace
              >,
            ),
          );
        }
        keptFaces.set(segment, faces);
      }
      const face = faces.get(id);
      if (face !== undefined) out.set(id, face);
    }
    return out;
  };

  // Content reuse: which pages' own rows changed, by every change journaled
  // up to now. The bundle is read already, so a change that landed while
  // the Stage began is seen here, and its page is read from Postgres.
  const contentReset = state.contentCode !== null && state.contentCode !== CONTENT_READ_CODE;
  let ownChanged: Set<string> | null = null;
  if (
    process.env.CAELO_PIPELINE_REUSE !== "0" &&
    args.record.force === null &&
    base !== null &&
    state.contentCode === CONTENT_READ_CODE
  ) {
    for (let attempt = 0; attempt < 20 && ownChanged === null; attempt += 1) {
      const answer = await deps.inTx("stage_pipeline.own_changes", async (tx) => {
        const drained = await drainStageChanges(tx, targetId);
        if (drained.status !== "drained") return drained.status;
        return pagesWithOwnChanges(tx, targetId);
      });
      if (answer === "busy") break;
      if (answer !== "more") ownChanged = answer;
    }
  }
  parts.lap("own-changes");

  // Whether the build's output can keep the served build's files: asked
  // here, outside the plan's transaction, because an upload may still be
  // opening beside this plan (deploy.trigger, deferred-upload.ts), and a
  // transaction is not held open while it waits.
  const keepsBase =
    base === null ? false : await (args.output.canKeepFrom?.(base.runId) ?? Promise.resolve(false));

  // The record's page rows, from the segments the committed Stage left:
  // read here, outside the plan's transaction, a round trip each on a
  // bucket. The run holds the staging publication: no other Stage commits
  // meanwhile, and `stage_pipeline.rebuild` waits for it.
  const namedSegments = state.facts.segments?.record ?? null;
  let recorded = new Map<string, RecordRow>();
  let unreadable: string | null = null;
  if (namedSegments !== null) {
    try {
      recorded = await readRecordRows(deps.backend.store, namedSegments);
    } catch (e) {
      if (!(e instanceof RecordSegmentError)) throw e;
      unreadable = e.message;
    }
  }
  parts.lap("record-rows");

  return deps.inTx("stage_pipeline.plan", async (tx) => {
    const groups = await loadKeyGroups(tx, targetId);
    const withFindings = await pagesWithFindings(tx, targetId);
    // A record whose page rows are not what Postgres's rows were written
    // with: the pages its key and finding rows name come from Postgres
    // (Codex review of #2055: else a page deleted meanwhile keeps a
    // finding that blocks Publish live).
    const unnamed =
      state.gen > 0 && (unreadable !== null || namedSegments === null)
        ? (await pagesWithRows(tx, targetId)).filter((id) => !recorded.has(id))
        : [];
    const changes = await loadChanges(tx, targetId, args.record.keysThrough);
    const built = new Set([...recorded].filter(([, r]) => r.built).map(([id]) => id));
    parts.lap("groups-findings-changes");
    let force = args.record.force;
    const entrySegments = state.facts.segments?.entries ?? null;
    const summaryRun = state.facts.segments?.summary ?? null;
    if (force === null && base !== null) {
      const served = await newestStagedBuild(tx, targetId);
      if (unreadable !== null) {
        // The objects its rows named stay where they are: no row names them.
        force = `the pipeline's record cannot be read (${unreadable})`;
      } else if (namedSegments === null) {
        force =
          "the pipeline's record keeps no page rows by segment (a record of an earlier version)";
      } else if (entrySegments === null || summaryRun === null) {
        force =
          "the pipeline's record keeps no entries by segment (a record of an earlier version)";
      } else if (served?.id !== base.runId) {
        force = `the pipeline's record describes build ${base.runId}, and staging serves ${served?.id ?? "none"}`;
      } else if (!keepsBase) {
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
        reader: recordReader(tx, targetId, built, setFaces, recorded),
      });
    let plan: StagePlan;
    try {
      plan = await planWith(force);
    } catch (e) {
      if (!(e instanceof RecordUnreadable)) throw e;
      plan = await planWith(`the pipeline's record cannot be planned from: ${e.message}`);
    }
    parts.lap("reach");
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
    parts.lap("sample");
    const renders = reached === null ? inputs.host.pageRows.length : reached.size + sample.size;
    // Whether a page may be rendered from its kept content, and why not.
    const noReuse =
      process.env.CAELO_PIPELINE_REUSE === "0"
        ? "content reuse is switched off (CAELO_PIPELINE_REUSE=0)"
        : base === null
          ? "there is no record of an earlier Stage"
          : force !== null
            ? "every page is built again from the database"
            : changes.rebuildPending || changes.fullBuild.length > 0
              ? "what changed since the last Stage cannot be followed page by page"
              : state.contentCode !== CONTENT_READ_CODE
                ? "the kept content was read by another release's content read"
                : ownChanged === null
                  ? "the changes made since the Stage began could not be read"
                  : null;
    const changed = ownChanged ?? new Set<string>();
    const reusable =
      noReuse !== null
        ? null
        : new Set(
            inputs.host.pageRows
              .filter((p) => {
                const row = recorded.get(p.page_id);
                return (
                  row?.built &&
                  row.contentRun !== null &&
                  row.contentChunk !== null &&
                  !changed.has(p.page_id) &&
                  row.faceDigest === faces.get(p.page_id)?.digest
                );
              })
              .map((p) => p.page_id),
          );
    parts.lap("reusable");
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
      faces: new Map(
        [...faces].map(([id, f]) => [id, { digest: f.digest, linkDigest: f.linkDigest }]),
      ),
      siteKey,
      throughSeq: changes.throughSeq,
      baseRunId: plan.kind === "incremental" && base !== null ? base.runId : null,
      baseSiteFiles: plan.kind === "incremental" && base !== null ? base.siteFiles : {},
      sample,
      reusable,
      noReuse,
      contentReset,
      faceSegments: base === null ? null : faceSegments,
      entrySegments,
      summaryRun,
      recordSegments: namedSegments,
      recordUnread: unreadable !== null,
      unnamed,
      phases: parts.phases,
    };
  });
}

/** What a Stage keeps of a built page for the Stage that keeps the page. */
interface KeptEntry {
  /** Its entries for the site files (`PageEntries`). */
  readonly e: unknown;
  /** The served paths of its files. */
  readonly f: readonly string[];
}

/**
 * What a page's CSP facts (or a segment's) add to the site's CSP, one
 * string per source: an origin by kind, an object origin, an inline-script
 * hash, an origin-bound body by its digest.
 */
function cspItemsOf(facts: {
  readonly o: Readonly<Record<string, readonly string[]>>;
  readonly obj: readonly string[];
  readonly h: readonly string[];
  readonly ob: readonly string[];
}): string[] {
  return [
    ...Object.entries(facts.o).flatMap(([kind, origins]) => origins.map((o) => `o:${kind}:${o}`)),
    ...facts.obj.map((o) => `obj:${o}`),
    ...facts.h.map((h) => `h:${h}`),
    ...facts.ob.map((body) => `ob:${digestOf(body)}`),
  ];
}

/** The pages live shows that the build does not hold: their change is "removed". */
function outsideOf(inputs: SiteInputs): string[] {
  const built = new Set(inputs.host.pageRows.map((p) => p.page_id));
  return [...inputs.host.contentStates.liveRecord().live.keys()].filter((id) => !built.has(id));
}

/** Segment objects read at once. */
const SEGMENT_READS = 16;

/**
 * Per-segment objects written at once (the faces and the entries a Stage
 * keeps for the next one): 256 of each after a cold Stage, each a round
 * trip of about 50 ms on a bucket, 13 s apiece one after another.
 */
const SEGMENT_WRITES = 16;
/**
 * Issue #2053 — the groups the end step reads the spilled lines back in
 * (line-spill.ts): it holds about this share of them at once, and reads one
 * range of each chunk's object per group.
 */
const SPILL_GROUPS = 8;

/** The served paths of a page's files as its entries line has them; none for no line. */
function pathsOf(line: string | undefined): readonly string[] {
  if (line === undefined) return [];
  return (JSON.parse(line.slice(line.indexOf("\t") + 1)) as KeptEntry).f;
}

/** The lines of an entries object by page id: `<page id>\t<JSON of a KeptEntry>`. */
function entryLinesOf(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at < text.length) {
    const end = text.indexOf("\n", at);
    const line = text.slice(at, end === -1 ? text.length : end);
    at = end === -1 ? text.length : end + 1;
    const tab = line.indexOf("\t");
    if (tab > 0) out.set(line.slice(0, tab), line);
  }
  return out;
}

/** One chunk of a run as the coordinator plans it. */
interface PlannedChunk {
  readonly pages: readonly PageRow[];
  /** The kept content object its pages are rendered from; null: they are read from Postgres. */
  readonly kept: { readonly runId: string; readonly chunk: number } | null;
}

/**
 * The chunks of a run: the sampled pages first (a record that does not
 * hold stops the run early), then the pages rendered from kept content,
 * one chunk per content object, then the pages that are read, by page id.
 *
 * A content object few of whose pages are rendered here is not worth a
 * chunk of its own: its pages are read again and packed into full chunks,
 * which also keeps the kept content from fraying into small objects.
 */
export function planChunks(args: {
  readonly sampled: readonly PageRow[];
  readonly reached: readonly PageRow[];
  readonly recorded: ReadonlyMap<string, RecordRow> | null;
  readonly reusable: ReadonlySet<string> | null;
  readonly chunkPages: number;
  /**
   * Per page, where its rows lie on disk ({@link readPhysicalOrder}): the
   * pages read from Postgres are cut into chunks in that order. Absent: by
   * page id.
   */
  readonly physical?: ReadonlyMap<string, number>;
}): { readonly chunks: PlannedChunk[]; readonly sampleChunks: number } {
  const floor = Math.min(REUSE_FLOOR_PAGES, Math.ceil(args.chunkPages / 4));
  const groups = new Map<string, { runId: string; chunk: number; pages: PageRow[] }>();
  for (const page of args.reached) {
    const row = args.recorded?.get(page.page_id);
    if (!args.reusable?.has(page.page_id) || !row || row.contentRun === null) continue;
    const key = `${row.contentRun}/${row.contentChunk}`;
    const group = groups.get(key) ?? {
      runId: row.contentRun,
      chunk: row.contentChunk as number,
      pages: [],
    };
    group.pages.push(page);
    groups.set(key, group);
  }
  const reused = new Set<string>();
  const kept: PlannedChunk[] = [];
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key) as { runId: string; chunk: number; pages: PageRow[] };
    if (group.pages.length < floor) continue;
    for (const page of group.pages) reused.add(page.page_id);
    // A content object holds at most a chunk's pages.
    kept.push({ pages: group.pages, kept: { runId: group.runId, chunk: group.chunk } });
  }
  const fresh = (pages: readonly PageRow[]): PlannedChunk[] =>
    chunksOf(pages, args.chunkPages).map((chunk) => ({ pages: chunk, kept: null }));
  const sample = fresh(args.sampled);
  const read = args.reached.filter((p) => !reused.has(p.page_id));
  return {
    chunks: [
      ...sample,
      ...kept,
      ...(args.physical === undefined
        ? fresh(read)
        : chunksInOrder(read, args.physical, args.chunkPages).map((chunk) => ({
            pages: chunk,
            kept: null,
          }))),
    ],
    sampleChunks: sample.length,
  };
}

/**
 * `pages` cut into chunks of `size` in the order `at` gives them (where
 * their rows lie on disk), each chunk's pages by id. A page `at` does not
 * place (no placement) comes last, by id.
 */
export function chunksInOrder(
  pages: readonly PageRow[],
  at: ReadonlyMap<string, number>,
  size: number,
): PageRow[][] {
  const position = (p: PageRow): number => at.get(p.page_id) ?? Number.MAX_SAFE_INTEGER;
  const ordered = [...pages].sort(
    (a, b) =>
      position(a) - position(b) || (a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0),
  );
  const out: PageRow[][] = [];
  for (let from = 0; from < ordered.length; from += size) {
    out.push(
      ordered
        .slice(from, from + size)
        .sort((a, b) => (a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0)),
    );
  }
  return out;
}

/**
 * Pages read from Postgres at least this many are read in the order their
 * rows lie on disk ({@link readPhysicalOrder}); fewer are read by page id,
 * for which the order is not worth its statement.
 */
export const PHYSICAL_ORDER_PAGES = 1000;

/**
 * Per page, the first heap block of its placements (`page_modules`): where
 * its rows lie on disk. A page is built in one transaction, its
 * placements and their content instances together, so pages close here
 * hold their content close together too.
 *
 * Read in page id order, a cold Stage's chunks touched every block of the
 * content tables over and over: at 50,000 pages on db-f1-micro's memory
 * (614 MB, Postgres 16, its 0.2 vCPU) 14.2 blocks a page came from
 * outside shared buffers and 6.6 from the disk, 1.87 ms of Postgres CPU a
 * page; in this order 3.6 and 1.9, 1.27 ms (docs/dev/stage-pipeline.md,
 * section 14). One pass over `page_modules`, the smallest of the content
 * tables (24 MB at 50,000 pages).
 */
export async function readPhysicalOrder(tx: TransactionRunner): Promise<Map<string, number>> {
  const rows = (await tx.execute(sql`
    SELECT pm.page_id::text AS page_id, min((pm.ctid::text::point)[0])::bigint AS block
    FROM page_modules pm
    GROUP BY pm.page_id
  `)) as unknown as { page_id: string; block: string | number }[];
  return new Map(rows.map((r) => [r.page_id, Number(r.block)]));
}

/** A page's face digests, without the face (`FaceDigests`). */
type FaceKeys = Pick<FaceDigests, "digest" | "linkDigest">;

/** One rendered page as the record's statement group takes it. */
function ingestPageOf(
  page: PackPage,
  face: FaceKeys,
  hashes: ReadonlyMap<string, string>,
  content: IngestPage["content"],
): IngestPage {
  const files = page.files.map((f) => ({ path: f.path, hash: hashes.get(f.path) ?? "" }));
  const keys = storedKeys(page.pageId, page.reads.keys);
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
    content,
  };
}

/** Everything a rendered page read, as read keys: its pack's keys and the instances it holds. */
function readKeysOf(page: PackPage): string[] {
  return [...page.reads.keys, ...page.reads.held.map((id) => `instance:${id}`)];
}

/**
 * Read a few of the pages a Stage renders from kept content again from
 * Postgres and compare: each page's own rows and the instances it holds
 * must be what its kept content object holds.
 */
async function reusedContentSample(args: {
  readonly deps: PipelineDeps;
  readonly inputs: SiteInputs;
  readonly chunkPlan: readonly PlannedChunk[];
  readonly pathOf: (pageId: string) => string;
}): Promise<PipelineSampleMismatch[]> {
  const { deps, inputs } = args;
  const reused = args.chunkPlan.flatMap((chunk) =>
    chunk.kept === null ? [] : chunk.pages.map((page) => ({ page, kept: chunk.kept })),
  );
  const byId = new Map(reused.map((r) => [r.page.page_id, r]));
  const picked = pickSample([...byId.keys()], samplePagesOf(process.env)).map(
    (id) => byId.get(id) as (typeof reused)[number],
  );
  if (picked.length === 0) return [];
  const fresh = JSON.parse(
    JSON.stringify(
      (
        await deps.inTx("stage_pipeline.read_chunk", (tx) =>
          readChunkContent(tx, {
            pages: picked.map((p) => p.page),
            modules: inputs.host.moduleDefinitions,
            bundleVersions: new Map(inputs.site.modules.map((m) => [m.id, m.version])),
          }),
        )
      ).content,
    ),
  ) as ChunkContent;
  const objects = new Map<string, ChunkContent>();
  const mismatches: PipelineSampleMismatch[] = [];
  for (const { page, kept } of picked) {
    if (kept === null) continue;
    const key = pipelineKeys.content(kept.runId, kept.chunk);
    let object = objects.get(key);
    if (object === undefined) {
      const bytes = await deps.backend.store.get(key);
      if (bytes === null) {
        throw new PipelineRunError(
          `the kept content object ${key} is gone, and page ${page.page_id} of this Stage is rendered from it. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
        );
      }
      object = chunkContentSchema.parse(parseJson(bytes, "a kept content object"));
      objects.set(key, object);
    }
    const now = fresh.pages[page.page_id];
    const then = object.pages[page.page_id];
    const held = now === undefined ? new Set<string>() : heldInstancesOf(now, fresh.instances);
    const same =
      now !== undefined &&
      then !== undefined &&
      stableJson(now) === stableJson(then) &&
      [...held].every(
        (id) =>
          stableJson(fresh.instances[id] ?? null) === stableJson(object.instances[id] ?? null),
      );
    if (same) continue;
    mismatches.push({
      pageId: page.page_id,
      path: args.pathOf(page.page_id),
      differs: ["content"],
      reads: {
        deps: [`page:${page.page_id}`, ...[...held].map((id) => `instance:${id}`)],
        pageSets: false,
      },
    });
  }
  return mismatches;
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
  /** The run's spills (line-spill.ts): settled before a failed run's prefix goes. */
  const spills: LineSpill[] = [];
  // The install's consumers and their host parts: the plan, the manifest
  // and the record are written with them.
  installStageConsumers();
  installConsumerHosts();
  const attaching = stageConsumers().filter((c) => c.attaches === true);
  // Epic #1872 — the admin's own child loads its code beside the read and
  // the plan below (launcher.ts `warm`): a Stage the plan renders there
  // starts rendering at once. A run that renders elsewhere, or not at all,
  // ends the waiting process (`release`, finally).
  const localLauncher = (deps.local ?? deps.backend).launcher;
  localLauncher.warm?.();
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
    const contextParts = new Parts("plan");
    const ctx = siteContextOf(inputs);
    contextParts.lap("site-context");
    const planned =
      args.record === undefined
        ? null
        : await planRun(deps, { ...args, record: args.record }, inputs, ctx);
    const chunkParts = new Parts("plan");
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
    // Many pages read from Postgres: in the order their rows lie on disk.
    const readFromPostgres = reached.length - (planned?.reusable?.size ?? 0);
    const physical =
      readFromPostgres >= PHYSICAL_ORDER_PAGES
        ? await deps.inTx("stage_pipeline.read_order", readPhysicalOrder)
        : undefined;
    const planOfChunks = planChunks({
      sampled,
      reached,
      recorded: session?.recorded ?? null,
      reusable: planned?.reusable ?? null,
      chunkPages: chunkPagesOf(process.env),
      ...(physical ? { physical } : {}),
    });
    const chunkPlan = planOfChunks.chunks;
    const chunks = chunkPlan.map((c) => c.pages);
    /** The first chunks are the sampled pages'. */
    const sampleChunks = { length: planOfChunks.sampleChunks };
    const reusedPages = chunkPlan.reduce((n, c) => n + (c.kept === null ? 0 : c.pages.length), 0);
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
    chunkParts.lap("chunks");
    timer.record([...contextParts.phases, ...(planned?.phases ?? []), ...chunkParts.phases]);
    const keptParts = new Parts("kept-pages");

    // The build starts from the one staging serves where the output can:
    // every file of it is part of this build until it is written or removed.
    // Only where most pages are kept: a Stage that renders most pages
    // again would take every file over just to replace it.
    const linked =
      planned?.baseRunId != null &&
      args.output.startFrom !== undefined &&
      kept.length > renders.length
        ? await args.output.startFrom(planned.baseRunId)
        : false;
    // Named by how it was done: an older directory taken over and
    // repaired (no work per kept file), or one pass over the served tree.
    // An upload carries the served build's files over when it publishes,
    // and does not say here.
    keptParts.lap(
      linked && args.output.startedBy === "repair"
        ? "take-over-directory"
        : linked && args.output.startedBy === "copy"
          ? "copy-served-tree"
          : "start-from-served",
    );

    // What the last Stage kept of its pages, by segment: their entries for
    // the site files and their files' paths. A Stage that starts from the
    // served build reads the segments it renders or removes pages of, and
    // takes every other segment's summary; any other Stage with a record
    // reads every segment of it.
    const baseRunId = planned?.baseRunId ?? null;
    // A sampled page must come out as its record says, so its segment is
    // read for that and not folded again: what it gives the site files is
    // what the segment's summary holds.
    const touchedSegments = new Set<string>(
      plan?.kind === "incremental"
        ? [...reached.map((p) => p.page_id), ...plan.remove].map(segmentOf)
        : [],
    );
    const bySegment = baseRunId === null ? null : (planned?.entrySegments ?? null);
    const readSegment = async (segment: string): Promise<Map<string, string>> => {
      const run = bySegment?.[segment];
      if (run === undefined) return new Map();
      const bytes = await deps.backend.store.get(pipelineKeys.entriesSegment(run, segment));
      if (bytes === null) {
        throw new PipelineRunError(
          `what the last Stage (build ${baseRunId}) kept of the pages of segment ${segment} for the site files is gone. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
        );
      }
      return entryLinesOf(Buffer.from(bytes).toString("utf8"));
    };
    let baseSummary: SiteSummary | null = null;
    if (baseRunId !== null && bySegment !== null) {
      const run = planned?.summaryRun as string;
      const bytes = await deps.backend.store.get(pipelineKeys.entriesSummary(run));
      const parsed =
        bytes === null
          ? null
          : siteSummarySchema.safeParse(parseJson(bytes, "the last Stage's summary of its pages"));
      if (parsed === null || !parsed.success) {
        throw new PipelineRunError(
          `what the last Stage (build ${baseRunId}) kept of its segments for the site files is ${parsed === null ? "gone" : "not readable"}. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
        );
      }
      baseSummary = parsed.data;
    }
    /** Segments read per page: only the touched ones when the build starts from the served one. */
    const bySummary = linked && baseSummary !== null;
    const baseSegments = new Map<string, Map<string, string>>();
    if (bySegment !== null) {
      const wanted = bySummary
        ? [...new Set([...touchedSegments, ...sampled.map((p) => segmentOf(p.page_id))])]
        : Object.keys(bySegment);
      await runBatched(wanted.sort(), SEGMENT_READS, async (segment: string) => {
        baseSegments.set(segment, await readSegment(segment));
      });
    }
    const baseLineOf = (pageId: string): string | undefined =>
      baseSegments.get(segmentOf(pageId))?.get(pageId);
    keptParts.lap("read-entries");
    const baseAssets: BuildAssets = baseSummary?.assets ?? { scripts: [], delivered: [] };
    const keptSegments: KeptSegments | null = !bySummary
      ? null
      : {
          touched: touchedSegments,
          summaries: new Map(Object.entries(baseSummary?.segments ?? {})),
          load: async (segment) =>
            [...(await readSegment(segment))].map(([pageId, line]) => ({
              pageId,
              entries: (
                parseText(line.slice(line.indexOf("\t") + 1), "a kept page's entries") as KeptEntry
              ).e as PageEntries,
            })),
          readRoutingManifest: async () => {
            const bytes = await args.output.readBase?.("routing-manifest.json");
            if (bytes === undefined || bytes === null) {
              throw new PipelineRunError(
                `the build staging serves (build ${baseRunId}) has no routing manifest this Stage could start from. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
              );
            }
            return Buffer.from(bytes).toString("utf8");
          },
        };
    const assembly = new SiteAssembly({
      runId,
      root: args.root,
      outDir: target.outDir,
      inputs,
      ctx,
      output: args.output,
      delivery: args.mediaDelivery,
      base:
        baseRunId === null
          ? null
          : {
              runId: baseRunId,
              siteFiles: planned?.baseSiteFiles ?? {},
              assets: baseAssets,
              linked,
            },
      segments: keptSegments,
      syncCurrent: args.syncCurrent,
      ...(args.retainBuilds !== undefined ? { retainBuilds: args.retainBuilds } : {}),
      ...(args.onServing ? { onServing: args.onServing } : {}),
    });
    let pagesDone = 0;
    const pagesTotal = built.length;
    args.onProgress?.({ pagesDone: 0, pagesTotal });

    // The pages this Stage keeps: their entries from the segments read. A
    // sampled page's are what building it again must come out as.
    const sampleRecorded = new Map<string, { row: RecordRow; entries: unknown }>();
    const sampleMismatches: PipelineSampleMismatch[] = [];
    /**
     * The entries lines of the pages this Stage rendered, spilled to the
     * run store as the chunks come in (line-spill.ts): written by segment at the
     * end, never all held here.
     */
    const renderedLines =
      session === null
        ? null
        : new LineSpill(store, (part) => pipelineKeys.spill(runId, "entries", part));
    if (renderedLines !== null) spills.push(renderedLines);
    /** Paths the served build has that their pages no longer have (a build that started from it). */
    const dropped = new Set<string>();
    /**
     * The paths handed to the output, each once, with the hash of the bytes
     * handed over: a path a later pack writes again (a page script several
     * chunks carry) must hold the same bytes.
     */
    const handedOver = new Map<string, string>();
    if (bySegment !== null && session !== null && baseRunId !== null) {
      const from = baseRunId;
      for (const p of [...kept, ...sampled]) {
        // A page of a segment taken by its summary is not handed in.
        if (bySummary && !touchedSegments.has(segmentOf(p.page_id))) {
          pagesDone += 1;
          continue;
        }
        const row = session.recorded.get(p.page_id);
        const line = baseLineOf(p.page_id);
        if (row === undefined || !row.built || line === undefined) {
          throw new PipelineRunError(
            `the plan keeps page ${p.page_id}, which the record of build ${from} does not hold as built (a Caelo bug)`,
          );
        }
        // The line is text already: turning it into bytes and back cost as
        // much as parsing it.
        const entry = parseText(
          line.slice(line.indexOf("\t") + 1),
          "a kept page's entries",
        ) as KeptEntry;
        if (sample.has(p.page_id)) {
          sampleRecorded.set(p.page_id, { row, entries: entry.e });
          continue;
        }
        assembly.add({
          pageId: p.page_id,
          entries: entry.e as unknown as PageEntries,
          keptFrom: from,
        });
        pagesDone += 1;
      }
      args.onProgress?.({ pagesDone, pagesTotal });
      // On a build that started from the served one, the files of the
      // pages that left the build are taken out by name, once every page
      // is written (a page may now live where another one did).
      if (linked && plan?.kind === "incremental") {
        for (const pageId of plan.remove) {
          for (const path of pathsOf(baseLineOf(pageId))) dropped.add(path);
        }
      }
    }
    timer.lap("kept-pages");
    keptParts.lap("entries");
    timer.record(keptParts.phases);

    // Content reuse is checked on every Stage that uses it: a few of the
    // pages rendered from kept content are read from Postgres, and what
    // Postgres holds must be what their kept object holds.
    if (reusedPages > 0 && session !== null) {
      const mismatches = await reusedContentSample({
        deps,
        inputs,
        chunkPlan,
        pathOf: (pageId) => ctx.targets.page(pageId)?.path ?? "",
      });
      if (mismatches.length > 0) throw new PipelineSampleError(mismatches);
      timer.lap("content-sample");
    }

    const shardPhases = new Map<string, { ms: number; cpuMs: number }>();
    let streamMs = 0;
    let intakeMs = 0;
    let readMs = 0;
    let recordMs = 0;
    /** Where the intake's own time goes: the pack's checks, inflating, hashing, the output, the site files' entries. */
    let checkMs = 0;
    let inflateMs = 0;
    let hashMs = 0;
    let outputMs = 0;
    let entriesMs = 0;
    let pageFiles = 0;
    let same = 0;
    /**
     * The page rows of the generation this run writes, as the chunks'
     * statement groups committed them, and the pages that left the record:
     * written to the record's segments once every chunk is in.
     */
    const recordSpill =
      session === null
        ? null
        : new LineSpill(store, (part) => pipelineKeys.spill(runId, "record", part));
    if (recordSpill !== null) spills.push(recordSpill);
    const nextRecord =
      session === null || recordSpill === null
        ? null
        : new NextRecord(session.recorded, recordSpill);
    let shardPeakRssMb = 0;
    let shardCpuMs = 0;
    const verdicts = BuildVerdicts.over(inputs.verdicts, { install: false });

    if (chunks.length > 0) {
      // 3. The bundle and the manifest.
      // Its segments written side by side: a round trip each on a bucket.
      const bundle = await Promise.all(
        encodeBundle(inputs).map(async (segment) => {
          const key = pipelineKeys.segment(runId, segment.name, segment.sha256);
          await store.put(key, segment.bytes);
          return {
            name: segment.name,
            url: await store.readUrl(key),
            sha256: segment.sha256,
            bytes: segment.bytes.length,
          };
        }),
      );
      // Where a chunk's content object is: kept in the store that outlives
      // runs (this run's, or an earlier run's), and read by the shards
      // there. A run whose shards read another store, and a build without
      // a record, get a copy that ends with the run.
      const keepsContent = session !== null;
      const sameStore = store === deps.backend.store;
      const contentKeyOf = (index: number): { kept: string | null; read: string } => {
        const from = chunkPlan[index]?.kept ?? null;
        const kept = !keepsContent
          ? null
          : from === null
            ? pipelineKeys.content(runId, index)
            : pipelineKeys.content(from.runId, from.chunk);
        return {
          kept,
          read: kept !== null && sameStore ? kept : pipelineKeys.runContent(runId, index),
        };
      };
      const chunkRefs: ChunkRef[] = [];
      for (const [index, pages] of chunks.entries()) {
        chunkRefs.push({
          index,
          pages: pages.length,
          input: await store.readUrl(pipelineKeys.input(runId, index)),
          content: await store.readUrl(contentKeyOf(index).read),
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
        failureNotesUrl: await failureNotesUrl(store, runId),
        signal: abort.signal,
      });
      let ended: readonly ShardEnd[] | null = null;
      void run.ended.then((e) => {
        ended = e;
      });
      /** What the shards wrote is read as untrusted (shard-output.ts). */
      const shardOutput: ShardOutputSource = { store, startedAt: run.startedAt };
      /**
       * Why a shard failed, as the run's error: the launcher's words, and
       * what the shard itself said where it could leave a note and the
       * launcher saw none of it (a render task's log is out of reach).
       */
      const shardFailure = async (failed: ShardEnd): Promise<PipelineRunError> => {
        const base = failed.message ?? `shard ${failed.shard} failed`;
        const note = await readShardFailureNote(
          shardOutput,
          pipelineKeys.failureNote(runId, failed.shard),
          failed.shard,
        );
        return new PipelineRunError(withShardNote(base, note));
      };
      /** The files a pack may write (pack-check.ts in the generator). */
      let sitePageFiles: Set<string> | null = null;
      const pathRules: PackPathRules = {
        pageUrlStyle: inputs.site.target.pageUrlStyle,
        notFoundPageId: inputs.site.notFoundPageId,
        isPageFile: (path) => {
          sitePageFiles ??= new Set(
            built.map((p) =>
              plannedFileOf({ pageId: p.page_id, currentPath: p.current_path }, 0, pathRules),
            ),
          );
          return sitePageFiles.has(path);
        },
      };
      /** What the entries of every page are held to (entries-check.ts). */
      const entriesRules = {
        siteBaseUrl: inputs.site.seoSettings.siteBaseUrl,
        pageUrlStyle: inputs.site.target.pageUrlStyle,
      };
      // #2053 — the pages whose canonical URL is set by hand, a few: a
      // map of every page's row would cost about 100 bytes a page.
      let canonicals: Map<string, string> | null = null;
      const canonicalOf = (pageId: string): string | null => {
        canonicals ??= new Map(
          inputs.pages.flatMap((p) => (p.canonical === null ? [] : [[p.id, p.canonical]])),
        );
        return canonicals.get(pageId) ?? null;
      };
      // Only shards in the admin's own trust domain add to the CSP unseen.
      const verifiesCsp = backend.launcher.addsVerdicts !== true;
      let known: Set<string> | null = null;
      const knownCsp = (): Set<string> => {
        if (known === null) {
          known = new Set();
          for (const summary of Object.values(baseSummary?.segments ?? {})) {
            for (const item of cspItemsOf(summary.csp)) known.add(item);
          }
        }
        return known;
      };
      const watch = new ResultWatch(store, runId, shards, chunks.length);
      watch.listen(run.onChunk?.bind(run));
      let written = 0;
      /** Chunks the intake has picked up: their results are written. */
      let pickedUp = 0;
      let sampleTaken = 0;
      const window = readAheadOf(shards);
      const intakeBudget = new ByteBudget(intakeBytes);
      /**
       * Settled once the chunk picked up last has taken its bytes (or
       * failed before). The intake takes chunks in in the order it picked
       * them up, so they take their bytes in that order too: a chunk whose
       * result came back first must not hold bytes the chunk before it waits
       * for, while the intake waits for that chunk.
       */
      let lastReserved: Promise<void> = Promise.resolve();
      const streamBudget = new ByteBudget(STREAM_BYTES);

      /**
       * Read chunk `index`'s content from Postgres (or name the kept object
       * it is rendered from), and answer the writes of its objects: the
       * content object first, the head last, so a head that is there means
       * its content is. The stream writes them while it reads the next
       * chunk's content.
       */
      const readInput = async (
        index: number,
      ): Promise<{ readonly write: () => Promise<void>; readonly bytes: number }> => {
        const pages = chunks[index] as PageRow[];
        const keys = contentKeyOf(index);
        const writeHead = (head: ChunkHead): Promise<void> =>
          store.put(pipelineKeys.input(runId, index), JSON.stringify(head));
        if (chunkPlan[index]?.kept != null) {
          // Rendered from the content an earlier run read: Postgres is not asked.
          const write = async (): Promise<void> => {
            if (keys.read !== keys.kept) {
              const bytes = await deps.backend.store.get(keys.kept as string);
              if (bytes === null) {
                throw new PipelineRunError(
                  `the kept content object ${keys.kept} is gone, and ${pages.length} page(s) of this Stage are rendered from it. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
                );
              }
              await store.put(keys.read, bytes);
            }
            await writeHead({
              v: PIPELINE_FORMAT,
              runId,
              chunk: index,
              reuse: true,
              modules: [],
              gone: [],
              pages: pages.map(headPageOf),
            });
          };
          // A copy of the kept object, when the run reads another store, is
          // about a chunk's content; else only the head.
          return { write, bytes: keys.read !== keys.kept ? 6 * 1024 * 1024 : 64 * 1024 };
        }
        const read = await deps.inTx("stage_pipeline.read_chunk", (tx) =>
          readChunkContent(tx, {
            pages,
            modules: inputs.host.moduleDefinitions,
            bundleVersions,
          }),
        );
        const bytes = JSON.stringify(read.content);
        const write = async (): Promise<void> => {
          // The content object first: it is there once the head is.
          if (keys.kept !== null) await deps.backend.store.put(keys.kept, bytes);
          if (keys.read !== keys.kept) await store.put(keys.read, bytes);
          await writeHead({
            v: PIPELINE_FORMAT,
            runId,
            chunk: index,
            reuse: false,
            modules: [...read.modules],
            gone: [...read.gone],
            pages: pages.map(headPageOf),
          });
        };
        return { write, bytes: bytes.length };
      };

      /**
       * Read chunk `index`'s result, then its pack index, pack and
       * attachments at once. Only reads and checks that need no more than
       * the result: what the bytes say is {@link takeIn}'s.
       */
      const readChunk = (index: number): Promise<ChunkObjects> => {
        const turn = lastReserved;
        let reserved = (): void => undefined;
        lastReserved = new Promise<void>((go) => {
          reserved = go;
        });
        // Settled when its bytes are taken, or when it failed before.
        return readChunkIn(index, turn, reserved).finally(reserved);
      };
      const readChunkIn = async (
        index: number,
        turn: Promise<void>,
        reserved: () => void,
      ): Promise<ChunkObjects> => {
        const at = Date.now();
        const resultBytes = await readShardObject(
          shardOutput,
          pipelineKeys.result(runId, index),
          "result",
          `the result of chunk ${index}`,
        );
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
        // At most one attachment per consumer that attaches, named before a
        // byte of any is read: a result is untrusted, and the same 64 MiB
        // attachment named over and over would be read and held each time.
        const named = new Set<string>();
        for (const att of result.attachments ?? []) {
          if (!attaching.some((c) => c.name === att.consumer)) {
            throw new PipelineRunError(
              `chunk ${index} carries an attachment of ${att.consumer}, which attaches nothing here`,
            );
          }
          if (named.has(att.consumer)) {
            throw new PipelineRunError(
              `the result of chunk ${index} names the attachment of ${att.consumer} more than once, and is refused. Nothing of this Stage was kept; Stage again, and if it happens again report it with bug_report.`,
            );
          }
          named.add(att.consumer);
        }
        // The chunk's bytes are taken before they are read, and given back
        // when its statement group has ended.
        const heldBytes =
          result.pack.bytes +
          result.packIndex.bytes +
          (result.attachments ?? []).reduce((sum, att) => sum + att.bytes, 0);
        await turn;
        await intakeBudget.take(heldBytes);
        reserved();
        // Each is a stat and a range read on a bucket: asked side by side,
        // the chunk costs two round trips instead of eight.
        const [indexBytes, pack, attached] = await Promise.all([
          readSizedShardObject(
            shardOutput,
            pipelineKeys.packIndex(runId, index),
            "packIndex",
            `the pack index of chunk ${index}`,
            result.packIndex.bytes,
          ),
          readSizedShardObject(
            shardOutput,
            pipelineKeys.pack(runId, index),
            "pack",
            `the pack of chunk ${index}`,
            result.pack.bytes,
          ),
          Promise.all(
            (result.attachments ?? []).map(
              async (att) =>
                [
                  att,
                  await readSizedShardObject(
                    shardOutput,
                    pipelineKeys.attachment(runId, index, att.consumer),
                    "attachment",
                    `the attachment of ${att.consumer} for chunk ${index}`,
                    att.bytes,
                  ),
                ] as const,
            ),
          ),
        ]);
        if (indexBytes === null || pack === null) {
          throw new PipelineRunError(`chunk ${index} has a result and no pack`);
        }
        return { index, result, indexBytes, pack, attached, heldBytes, readMs: Date.now() - at };
      };

      /**
       * Take chunk `fetched` in: check what its pack says, hand its files to
       * the output and its pages to the site files. Answers its statement
       * group, which {@link intake} runs after the group of the chunk taken
       * in before it, while the next chunk is taken in.
       */
      const takeIn = async (fetched: ChunkObjects): Promise<() => Promise<void>> => {
        const { index, result, indexBytes, pack } = fetched;
        const checkAt = performance.now();
        if (sha256Hex(indexBytes) !== result.packIndex.sha256) {
          throw new PipelineRunError(
            `the pack index of chunk ${index} is not the one its result names`,
          );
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
        // Every byte of the pack is one file's gzip member, each once: the
        // members are what is checked and hashed (format 2), so the pack
        // itself is hashed by nobody. Every file must start where the one
        // before it ended: two files on one member (an overlap) would each
        // be inflated and written while the size cap below counted one.
        const members = [...packIndex.pages.flatMap((p) => p.files), ...packIndex.shared].sort(
          (a, b) => a.start - b.start,
        );
        const notTiled = (): PipelineRunError =>
          new PipelineRunError(
            `the pack of chunk ${index} is not its files' gzip members back to back, each once, and is refused. Nothing of this Stage was kept; Stage again, and if it happens again report it with bug_report.`,
          );
        let tiled = 0;
        let plainBytes = 0;
        for (const file of members) {
          if (file.start !== tiled) throw notTiled();
          tiled += file.length;
          plainBytes += file.size;
        }
        if (tiled !== pack.length) throw notTiled();
        if (plainBytes > SHARD_OBJECT_LIMITS.packPlain) {
          throw new PipelineRunError(
            `the files of chunk ${index} would inflate to ${plainBytes} bytes, more than the ${SHARD_OBJECT_LIMITS.packPlain} a chunk's files may hold, and are refused unread. Nothing of this Stage was kept; Stage again, and if it happens again report it with bug_report.`,
          );
        }
        /**
         * One file inflated and checked (pack-member.ts). Nothing keeps it:
         * the intake's budget holds the pack's bytes, and a file's inflated
         * bytes and its gzip copy live only while that one file is scanned
         * or handed over. The few pages the CSP scan reads are inflated
         * again for the output.
         */
        const memberOf = (file: PackFile): PackMember => {
          const at = performance.now();
          try {
            return takeMember(
              packFileBytes(pack, file),
              file.size,
              `${file.path} in the pack of chunk ${index}`,
            );
          } catch (e) {
            if (!(e instanceof PackMemberError)) throw e;
            throw new PipelineRunError(
              `${e.message}, and the pack is refused. Nothing of this Stage was kept; Stage again, and if it happens again report it with bug_report.`,
            );
          } finally {
            inflateMs += performance.now() - at;
          }
        };
        const expected = new Map(
          (chunks[index] as PageRow[]).map((p) => [
            p.page_id,
            { pageId: p.page_id, currentPath: p.current_path },
          ]),
        );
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
        // Every file the pack writes is one the plan gives the chunk's own
        // pages: a pack cannot write another page's file or a site file.
        const pathIssues = packPathIssues(packIndex, expected, pathRules);
        if (pathIssues.length > 0) {
          throw new PipelineRunError(
            `the pack of chunk ${index} writes files the plan does not give its pages, and is refused: ${pathIssues.join("; ")}. Nothing of this Stage was kept; Stage again, and if it happens again report it with bug_report.`,
          );
        }
        // What its pages give the site files is held to the plan too: their
        // URLs, sitemap entries, states, CSP facts' form (entries-check.ts).
        const carried = new Set(packIndex.shared.map((f) => f.path));
        const rowOf = new Map((chunks[index] as PageRow[]).map((p) => [p.page_id, p]));
        const entryIssues = packIndex.pages.flatMap((page) => {
          const row = rowOf.get(page.pageId) as PageRow;
          return pageEntriesIssues(
            page,
            {
              pageId: page.pageId,
              slug: row.slug,
              currentPath: row.current_path,
              canonicalOverride: canonicalOf(page.pageId),
              live: inputs.host.contentStates.liveState(page.pageId),
            },
            carried,
            entriesRules,
          );
        });
        if (entryIssues.length > 0) {
          throw new PipelineRunError(
            `the pack of chunk ${index} gives the site files what the plan does not give its pages, and is refused: ${entryIssues.slice(0, 5).join("; ")}. Nothing of this Stage was kept; Stage again, and if it happens again report it with bug_report.`,
          );
        }
        // An untrusted shard's CSP facts widen the CSP of every page: what
        // neither the served build nor this run allowed yet is taken only
        // from the admin's own scan of the page (stage-pipeline.md, section 8).
        if (verifiesCsp) {
          for (const page of packIndex.pages) {
            for (const [at, c] of page.entries.csp.entries()) {
              const items = cspItemsOf(c.facts as unknown as CspPageFacts);
              if (items.every((item) => knownCsp().has(item))) continue;
              const file = page.files[at] as PackPage["files"][number];
              const scanned = pageCspFacts(
                inputs.site.seoSettings.siteBaseUrl,
                Buffer.from(memberOf(file).plain).toString("utf8"),
                c.path,
              );
              if (stableJson(scanned) !== stableJson(c.facts)) {
                throw new PipelineRunError(
                  `the pack of chunk ${index} says ${c.path} loads from other sources than the page does, and is refused. Nothing of this Stage was kept; Stage again, and if it happens again report it with bug_report.`,
                );
              }
              for (const item of items) knownCsp().add(item);
            }
          }
        }
        // What the chunk's consumers attached: each as its result names it.
        const attachments = new Map<string, Uint8Array>();
        for (const [att, bytes] of fetched.attached) {
          if (bytes === null || sha256Hex(bytes) !== att.sha256) {
            throw new PipelineRunError(
              `the attachment of ${att.consumer} for chunk ${index} is not the one its result names`,
            );
          }
          attachments.set(att.consumer, bytes);
        }
        checkMs += performance.now() - checkAt;
        // Each file's hash is taken from the bytes that are published.
        const hashes = new Map<string, string>();
        const shared = new Set(packIndex.shared.map((f) => f.path));
        for (const file of [...packIndex.pages.flatMap((p) => p.files), ...packIndex.shared]) {
          const member = memberOf(file);
          const bytes = member.plain;
          if (shared.has(file.path) && !pageScriptNameFits(file.path, bytes)) {
            throw new PipelineRunError(
              `the pack of chunk ${index} carries ${file.path}, whose bytes are not the script its name was made of, and is refused. Nothing of this Stage was kept; Stage again, and if it happens again report it with bug_report.`,
            );
          }
          const hashAt = performance.now();
          const hash = fileHash(bytes);
          hashMs += performance.now() - hashAt;
          // A path goes to the output once: a page script several chunks'
          // packs carry is the same file, byte for byte.
          const before = handedOver.get(file.path);
          if (before !== undefined && before !== hash) {
            throw new PipelineRunError(
              `the pack of chunk ${index} writes ${file.path} with other bytes than an earlier chunk did, and is refused. Nothing of this Stage was kept; Stage again, and if it happens again report it with bug_report.`,
            );
          }
          if (session !== null) hashes.set(file.path, hash);
          if (before !== undefined) continue;
          handedOver.set(file.path, hash);
          const outputAt = performance.now();
          await args.output.write({
            relPath: file.path,
            content: bytes,
            gzip: member.gzip,
            ...(file.contentType ? { contentType: file.contentType } : {}),
          });
          outputMs += performance.now() - outputAt;
          assembly.wrote(file.path);
          pageFiles += 1;
        }
        const entriesAt = performance.now();
        for (const page of packIndex.pages) {
          // A sampled page of a segment taken by its summary: its files are
          // written, and the summary says what it gives the site files.
          if (bySummary && !touchedSegments.has(segmentOf(page.pageId))) {
            assembly.renderedAside(page.files.length);
            continue;
          }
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
        let rows: IngestPage[] | null = null;
        if (session !== null && planned !== null) {
          // A page rendered again with fewer files (an overview that
          // lost a follow-up page): on a build that started from the
          // served one, the files it no longer has are taken out by name.
          if (linked && bySegment !== null) {
            for (const page of packIndex.pages) {
              const now = new Set(page.files.map((f) => f.path));
              // The record's digest of its paths says whether any changed.
              const before = session.recorded.get(page.pageId);
              if (
                before === undefined ||
                before.pathsDigest === digestOf(JSON.stringify([...now].sort()))
              )
                continue;
              for (const path of pathsOf(baseLineOf(page.pageId))) {
                if (!now.has(path)) dropped.add(path);
              }
            }
          }
          // The content object that holds the chunk's pages as last read:
          // this run's, or the kept one the chunk was rendered from.
          const from = chunkPlan[index]?.kept ?? null;
          const content = from ?? { runId, chunk: index };
          const ingested = packIndex.pages.map((page) => {
            const face = planned.faces.get(page.pageId);
            if (!face) throw new PipelineRunError(`page ${page.pageId} has no face (a Caelo bug)`);
            return ingestPageOf(page, face, hashes, content);
          });
          rows = ingested;
          // #1881 — a sampled page must come out as its record says: the
          // same files, byte for byte, and the same entries for the site files.
          for (const [at, page] of packIndex.pages.entries()) {
            const recorded = sampleRecorded.get(page.pageId);
            if (recorded === undefined) continue;
            const row = ingested[at] as IngestPage;
            const differs: ("files" | "entries")[] = [];
            if (row.filesDigest !== recorded.row.filesDigest) differs.push("files");
            if (stableJson(recorded.entries) !== stableJson(page.entries)) differs.push("entries");
            if (differs.length > 0) {
              sampleMismatches.push({
                pageId: page.pageId,
                path: ctx.targets.page(page.pageId)?.path ?? "",
                differs,
                reads: { deps: readKeysOf(page), pageSets: page.reads.pageSets !== null },
              });
            }
          }
          // What the next Stage needs of a page it keeps: its entries for
          // the site files, and its files' paths.
          // Only the pages of segments the end step writes: a sampled page
          // of a segment it keeps is rendered to check it, and its line is
          // the kept one.
          await (renderedLines as LineSpill).put(
            packIndex.pages
              .filter((page) => bySegment === null || touchedSegments.has(segmentOf(page.pageId)))
              .map((page) => {
                const entry: KeptEntry = { e: page.entries, f: page.files.map((f) => f.path) };
                return `${page.pageId}\t${JSON.stringify(entry)}`;
              }),
          );
        }

        entriesMs += performance.now() - entriesAt;

        // The chunk's statement group, and its objects let go: run by the
        // intake in the order the chunks were taken in.
        return async () => {
          try {
            await commitChunk();
          } finally {
            intakeBudget.give(fetched.heldBytes);
          }
        };

        async function commitChunk(): Promise<void> {
          const recordAt = Date.now();
          if (session !== null && rows !== null) {
            const ingested = rows;
            // The Stage stops once every sampled page is compared, before a
            // single file is kept.
            if (index < sampleChunks.length) sampleTaken += 1;
            if (sampleTaken === sampleChunks.length && sampleMismatches.length > 0) {
              throw new PipelineSampleError(sampleMismatches);
            }
            // The generation stays unseen until the Stage commits, so the
            // chunk's files need not be at their destination yet.
            const chunkFor = (name: string): ConsumerChunk => ({
              targetId: session.targetId,
              runId,
              gen: session.gen,
              chunk: index,
              pages: packIndex.pages.map((page, at) => ({
                pageId: page.pageId,
                path: ctx.targets.page(page.pageId)?.path ?? "",
                outputHash: (ingested[at] as IngestPage).outputHash,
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
              const written = await ingestChunk(tx, session, index, ingested);
              // The consumers' host parts, in the chunk's statement group.
              for (const host of consumerHosts()) {
                await host.ingest?.(tx, chunkFor(host.name));
              }
              return written;
            });
            same += wrote.same;
            await nextRecord?.put(wrote.rows);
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
          recordMs += Date.now() - recordAt;
        }
      };

      // The stream and the intake overlap: one waits on the database, the
      // other on the shards and the output, and neither holds the other up
      // beyond the read-ahead window.
      const moved = new Turn();
      const stream = async (): Promise<void> => {
        // The objects of a chunk are written while the next chunk's content
        // is read: on a bucket a 6 MB content object and its head are a
        // fifth of a second, which the database read need not wait for.
        const writes = new Set<Promise<void>>();
        const failed: { error: unknown }[] = [];
        const settled = async (): Promise<void> => {
          const at = Date.now();
          await Promise.all([...writes]);
          streamMs += Date.now() - at;
        };
        try {
          for (; written < chunks.length; written += 1) {
            while (written - pickedUp >= window && !abort.signal.aborted) await moved.next();
            if (abort.signal.aborted) break;
            const at = Date.now();
            const input = await readInput(written);
            await streamBudget.take(input.bytes);
            if (failed.length > 0) {
              streamBudget.give(input.bytes);
              break;
            }
            const job: Promise<void> = input
              .write()
              .catch((error: unknown) => {
                // A chunk without its input holds its shard up until the
                // input wait runs out: the run ends now, with this failure.
                failed.push({ error });
                abort.abort();
                moved.pass();
              })
              .finally(() => {
                streamBudget.give(input.bytes);
                writes.delete(job);
              });
            writes.add(job);
            streamMs += Date.now() - at;
          }
        } finally {
          await settled();
        }
        const [failure] = failed;
        if (failure !== undefined) throw failure.error;
      };
      /**
       * The intake overlaps its own steps too. On a cloud install each
       * chunk's objects are round trips to a bucket, its statement group a
       * transaction over the network, and its files the admin's CPU: so
       * the objects of the next {@link INTAKE_READ_AHEAD} chunks are read
       * while one is taken in, and a chunk's statement group runs while
       * the next one is taken in. The groups run one at a time, in the
       * order their chunks were taken in.
       */
      const intake = async (): Promise<void> => {
        const reading: Promise<ChunkObjects>[] = [];
        const commits = { last: Promise.resolve(), failure: null as { error: unknown } | null };
        const afterLast = (commit: () => Promise<void>): void => {
          commits.last = commits.last.then(async () => {
            if (commits.failure !== null) return;
            try {
              await commit();
            } catch (error) {
              commits.failure = { error };
              abort.abort();
              moved.pass();
            }
          });
        };
        const pickUp = (index: number): void => {
          const objects = readChunk(index);
          // Its failure is thrown where it is awaited; a run that stops
          // before that leaves nothing unhandled.
          objects.catch(() => undefined);
          reading.push(objects);
          pickedUp += 1;
          moved.pass();
        };
        let busySince: number | null = null;
        try {
          await takeAll();
        } finally {
          // A statement group in flight ends before the run does, whatever
          // happened to the chunks after it.
          await commits.last;
          if (busySince !== null) intakeMs += Date.now() - busySince;
        }
        if (commits.failure !== null) throw commits.failure.error;

        async function takeAll(): Promise<void> {
          while (pickedUp < chunks.length || reading.length > 0) {
            if (commits.failure !== null) throw commits.failure.error;
            if (abort.signal.aborted) throw new PipelineRunError("the build was stopped");
            while (reading.length < INTAKE_READ_AHEAD && pickedUp < chunks.length) {
              const index = await watch.next();
              if (index === null) break;
              pickUp(index);
            }
            const next = reading.shift();
            if (next !== undefined) {
              busySince ??= Date.now();
              const fetched = await next;
              readMs += fetched.readMs;
              const commit = await takeIn(fetched);
              // The group of the chunk before ends first: one group runs
              // beside the intake at most, so the chunks held for theirs
              // stay bounded however slow the database is.
              await commits.last;
              afterLast(commit);
              continue;
            }
            // No result yet. A shard that ended without its chunks has failed them.
            const done = ended as readonly ShardEnd[] | null;
            if (done !== null) {
              const late = await watch.next();
              if (late !== null) {
                pickUp(late);
                continue;
              }
              const failed = done.find((s) => !s.ok);
              if (failed) throw await shardFailure(failed);
              throw new PipelineRunError(
                `the shards ended with ${chunks.length - pickedUp} of ${chunks.length} chunks not rendered`,
              );
            }
            // Time the intake waited for a result is not the intake's.
            if (busySince !== null) intakeMs += Date.now() - busySince;
            busySince = null;
            await sleep(run.onChunk ? 20 : RESULT_POLL_MS);
          }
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
      if (failed) throw await shardFailure(failed);
      // What ran inside the chunk loop, and what the shards did meanwhile.
      timer.lap("chunks");
      timer.record([
        { phase: "chunks.content-stream", ms: streamMs },
        { phase: "chunks.intake", ms: intakeMs },
        { phase: "chunks.intake.read", ms: readMs },
        { phase: "chunks.intake.check", ms: Math.round(checkMs) },
        { phase: "chunks.intake.inflate", ms: Math.round(inflateMs) },
        { phase: "chunks.intake.hash", ms: Math.round(hashMs) },
        { phase: "chunks.intake.output", ms: Math.round(outputMs) },
        { phase: "chunks.intake.entries", ms: Math.round(entriesMs) },
        { phase: "chunks.record", ms: recordMs },
        ...[...shardPhases].map(([phase, sum]) => ({
          phase: `shard.${phase}`,
          ms: sum.ms,
          cpuMs: sum.cpuMs,
        })),
      ]);

      // The shards' summaries: what their checks did with the verdict
      // store, and how long each took to its first chunk.
      const shardStart = new Map<string, number>();
      for (let shard = 0; shard < shards; shard += 1) {
        const bytes = await readShardObject(
          shardOutput,
          pipelineKeys.summary(runId, shard),
          "summary",
          `the summary of shard ${shard}`,
        );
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
        // A clean verdict is a hash of what was checked, so it cannot be
        // checked again here, and every later build (production ones too)
        // skips the check for it. Only shards in the admin's own trust
        // domain may add one (`ShardLauncher.addsVerdicts`); what an
        // untrusted shard reports clean is never stored. Which kept keys it
        // used only decides what the store keeps (a key it lied about is
        // checked again, or a true one stays), so that is taken from every
        // shard.
        verdicts.absorb({
          added:
            backend.launcher.addsVerdicts === true
              ? Buffer.from(summary.verdicts.added, "base64")
              : Buffer.alloc(0),
          used: Buffer.from(summary.verdicts.used, "base64"),
        });
        shardPeakRssMb = Math.max(shardPeakRssMb, summary.peakRssMb);
        shardCpuMs += summary.cpuMs;
        for (const p of summary.phases) {
          shardStart.set(p.phase, Math.max(shardStart.get(p.phase) ?? 0, p.ms));
        }
      }
      // The shards start side by side: the slowest one's time counts.
      timer.record([...shardStart].map(([phase, ms]) => ({ phase: `shard.start.${phase}`, ms })));
    }

    // The files the served build has and their pages no longer have, now
    // that every page is written: a path another page took over stays.
    if (linked) {
      // Written means at its destination: a removal next to a file still
      // on its way could take the directory from under it.
      if (dropped.size > 0) await args.output.flush();
      for (const path of dropped) {
        if (!handedOver.has(path)) await args.output.remove?.(path);
      }
    }

    // The rest of the record: pages that are not built (their faces: drafts
    // are linked to) and pages that left the site.
    const retire: string[] = [];
    const retireRuns = new Set<string>();
    /** What this Stage writes for the next one that grows with the site, in KiB. */
    const storedKb = { entries: 0, faces: 0, record: 0 };
    /** The faces segments the committed record will name. */
    let faceSegmentsNow: Record<string, string> | null = null;
    /** The record segments it will name, and how many built pages name each key group. */
    let recordSegmentsNow: Record<string, string> | null = null;
    const groupPages: Record<string, number> = {};
    const retireGroups: string[] = [];
    if (session !== null && planned !== null) {
      const recordParts = new Parts("record");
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
          content: null,
        });
      }
      const gone = [...new Set([...session.recorded.keys(), ...planned.unnamed])].filter(
        (id) => !planned.faces.has(id),
      );
      let slot = -1;
      for (let at = 0; at < unbuilt.length; at += UNBUILT_ROWS, slot -= 1) {
        const rows = unbuilt.slice(at, at + UNBUILT_ROWS);
        const chunk = slot;
        const wrote = await deps.inTx("stage_pipeline.ingest_chunk", (tx) =>
          ingestChunk(tx, session, chunk, rows),
        );
        await nextRecord?.put(wrote.rows);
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
        for (const id of ids) nextRecord?.drop(id);
      }
      recordParts.lap("unbuilt-and-gone");
      // What page sets read of every page now, the next plan's "before",
      // kept by segment: only a segment with a page whose face moved (or
      // that came or went) is written again; the others stay the objects
      // the record names.
      const before = planned.faceSegments;
      const moved = new Set<string>();
      for (const [id, f] of planned.faces) {
        if (before === null || session.recorded.get(id)?.faceDigest !== f.digest) {
          moved.add(segmentOf(id));
        }
      }
      for (const id of session.recorded.keys()) {
        if (!planned.faces.has(id)) moved.add(segmentOf(id));
      }
      const bySegment = new Map<string, Record<string, StoredSetFace>>();
      // The faces of the moved segments, made again from the same inputs.
      for (const [id, f] of facesOf(inputs, (id) => moved.has(segmentOf(id)))) {
        if (planned.faces.get(id)?.digest !== f.digest) {
          throw new PipelineRunError(
            `page ${id}'s face is not the one the plan read (a Caelo bug)`,
          );
        }
        const segment = segmentOf(id);
        const faces = bySegment.get(segment) ?? {};
        faces[id] = setFaceOf(f.face);
        bySegment.set(segment, faces);
      }
      const segments: Record<string, string> = { ...(before ?? {}) };
      let facesBytes = 0;
      const facesToWrite: string[] = [];
      for (const segment of [...moved].sort()) {
        const old = segments[segment];
        if (bySegment.has(segment)) {
          facesToWrite.push(segment);
          segments[segment] = runId;
        } else delete segments[segment];
        if (old !== undefined && old !== runId) {
          retire.push(pipelineKeys.facesSegment(old, segment));
        }
      }
      await runBatched(facesToWrite, SEGMENT_WRITES, async (segment: string) => {
        const text = JSON.stringify(bySegment.get(segment));
        facesBytes += Buffer.byteLength(text);
        await deps.backend.store.put(pipelineKeys.facesSegment(runId, segment), text);
      });
      faceSegmentsNow = segments;
      storedKb.faces = Math.ceil(facesBytes / 1024);
      recordParts.lap("faces");
      // The record's page rows, by segment (record-segments.ts): a segment
      // with a row this Stage wrote or dropped is written again under its
      // run; the others stay the objects the record names. When every kept
      // content object goes (another code of the content read), the rows
      // this run did not write lose their pointer to one, and every
      // segment is written.
      const named = planned.recordSegments ?? {};
      const recordedBySegment = rowsBySegment(session.recorded);
      const next = nextRecord as NextRecord;
      const rewrite = new Set(next.segments());
      if (planned.contentReset)
        for (const segment of recordedBySegment.keys()) rewrite.add(segment);
      // Rows that could not be read are no rows: no segment of them stays.
      const recordNow: Record<string, string> = planned.recordUnread ? {} : { ...named };
      let recordBytes = 0;
      // The rows this run wrote come back from the spill a group of
      // segments at a time (line-spill.ts).
      for (const group of next.groups([...rewrite].sort(), SPILL_GROUPS)) {
        const written = await next.read(group);
        await runBatched(group, SEGMENT_WRITES, async (segment: string) => {
          const text = next.segmentText(
            segment,
            recordedBySegment.get(segment) ?? [],
            planned.contentReset,
            written.get(segment) ?? new Map(),
          );
          if (text === "") delete recordNow[segment];
          else {
            recordBytes += Buffer.byteLength(text);
            await deps.backend.store.put(pipelineKeys.recordSegment(runId, segment), text);
            recordNow[segment] = runId;
          }
        });
      }
      // Each object the record named that it names no more goes.
      for (const [segment, old] of Object.entries(named)) {
        if (recordNow[segment] !== old) retire.push(pipelineKeys.recordSegment(old, segment));
      }
      if (planned.recordUnread) {
        // What the unread rows named of earlier runs is known by run only:
        // the runs the record names a part of. This Stage keeps none of
        // their packs or content (it reads every page from Postgres).
        const runs = new Set<string>([
          ...Object.values(named),
          ...Object.values(planned.faceSegments ?? {}),
          ...Object.values(planned.entrySegments ?? {}),
          ...(planned.summaryRun === null ? [] : [planned.summaryRun]),
        ]);
        runs.delete(runId);
        for (const run of runs) {
          retireRuns.add(run);
          retire.push(`${pipelineKeys.contentPrefix(run)}/`);
        }
      }
      recordSegmentsNow = recordNow;
      storedKb.record = Math.ceil(recordBytes / 1024);
      // The key groups of the generation: how many built pages name each
      // (for an estimate that reads no rows), and which no row names now.
      Object.assign(groupPages, next.groupPages());
      for (const hash of session.groups.keys()) {
        if (groupPages[hash] === undefined) retireGroups.push(hash);
      }
      recordParts.lap("rows");
      // What the consumers kept of a chunk goes once no row names the
      // chunk: a whole run's by its prefix when no kept page is of that
      // run, else chunk by chunk.
      const keptPacks = new Set<string>();
      const keptRuns = new Set<string>([runId]);
      for (const p of kept) {
        const row = session.recorded.get(p.page_id);
        if (!row) continue;
        keptPacks.add(`${row.runId}/${row.chunk}`);
        keptRuns.add(row.runId);
      }
      const earlier = new Map<string, RecordRow>();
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
        for (const host of keeping) {
          retire.push(pipelineKeys.consumerKept(row.runId, row.chunk as number, host.name));
        }
      }
      for (const run of new Set([...session.recorded.values()].map((r) => r.runId))) {
        if (run !== runId) retire.push(pipelineKeys.faces(run), pipelineKeys.entries(run));
      }
      // A kept content object goes once no row names it: the pages this
      // Stage kept and the pages it rendered from kept content still do,
      // unless every kept object is of another code of the content read.
      const contentKept = new Set<string>();
      if (!planned.contentReset) {
        for (const p of kept) {
          const row = session.recorded.get(p.page_id);
          if (row && row.contentRun !== null) {
            contentKept.add(`${row.contentRun}/${row.contentChunk}`);
          }
        }
        for (const chunk of chunkPlan) {
          if (chunk.kept !== null) contentKept.add(`${chunk.kept.runId}/${chunk.kept.chunk}`);
        }
      }
      const contentBefore = new Map<string, RecordRow>();
      for (const row of session.recorded.values()) {
        if (row.contentRun !== null)
          contentBefore.set(`${row.contentRun}/${row.contentChunk}`, row);
      }
      for (const [key, row] of contentBefore) {
        if (contentKept.has(key)) continue;
        retire.push(pipelineKeys.content(row.contentRun as string, row.contentChunk as number));
      }
      timer.lap("record");
      recordParts.lap("retire");
      timer.record(recordParts.phases);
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
    timer.lap("reference-check");
    const assembled = await deps.inTx("stage_pipeline.site_files", (tx) => assembly.finish(tx));
    timer.lap("site-files");
    timer.record([...assembled.phases]);
    // Every built page's entries by segment, every segment's summary and
    // the build's shared assets, for the Stage that keeps pages of this
    // one. A segment this Stage rendered or removed no page of keeps the
    // object the record names.
    let entrySegmentsNow: Record<string, string> | null = null;
    if (session !== null && planned !== null) {
      const recordSegments = planned.entrySegments ?? {};
      const builtBySegment = new Map<string, string[]>();
      for (const p of built) {
        const segment = segmentOf(p.page_id);
        const ids = builtBySegment.get(segment);
        if (ids) ids.push(p.page_id);
        else builtBySegment.set(segment, [p.page_id]);
      }
      const now: Record<string, string> = bySegment === null ? {} : { ...bySegment };
      const write =
        bySegment === null
          ? new Set([...builtBySegment.keys(), ...Object.keys(recordSegments)])
          : touchedSegments;
      let entriesBytes = 0;
      const entriesToWrite: string[] = [];
      for (const segment of [...write].sort()) {
        const old = recordSegments[segment];
        if ((builtBySegment.get(segment) ?? []).length === 0) delete now[segment];
        else {
          entriesToWrite.push(segment);
          now[segment] = runId;
        }
        if (old !== undefined && old !== runId) {
          retire.push(pipelineKeys.entriesSegment(old, segment));
        }
      }
      // The rendered pages' lines come back from the spill a group of
      // segments at a time: the admin holds an eighth of them at most.
      const spilled = renderedLines as LineSpill;
      for (const group of spilled.groups(entriesToWrite, SPILL_GROUPS)) {
        const rendered = await spilled.read(group);
        await runBatched(group, SEGMENT_WRITES, async (segment: string) => {
          const lines = (builtBySegment.get(segment) ?? []).sort().map((id) => {
            const line = rendered.get(segment)?.get(id) ?? baseSegments.get(segment)?.get(id);
            if (line === undefined) {
              throw new PipelineRunError(`page ${id} has no entries in this Stage (a Caelo bug)`);
            }
            return line;
          });
          const text = lines.join("\n");
          entriesBytes += Buffer.byteLength(text);
          await deps.backend.store.put(pipelineKeys.entriesSegment(runId, segment), text);
        });
      }
      const summary: SiteSummary = {
        v: 1,
        segments: assembled.summaries,
        assets: assembled.assets,
      };
      const summaryText = JSON.stringify(summary);
      entriesBytes += Buffer.byteLength(summaryText);
      await deps.backend.store.put(pipelineKeys.entriesSummary(runId), summaryText);
      if (planned.summaryRun !== null && planned.summaryRun !== runId) {
        retire.push(pipelineKeys.entriesSummary(planned.summaryRun));
      }
      entrySegmentsNow = now;
      storedKb.entries = Math.ceil(entriesBytes / 1024);
      timer.lap("entries");
    }

    // The check verdicts, after the build, in a transaction of their own.
    const stored = await storeVerdictsAfterBuild(
      (fn) => deps.inTx("stage_pipeline.store_verdicts", fn),
      verdicts.finish(plan?.kind !== "incremental"),
    );
    timer.lap("verdicts");
    // Every spilled object is in, and none failed, before the run's prefix
    // goes: a segment the end step did not write leaves its spill unread.
    for (const spill of spills) await spill.flush();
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
                  ? {
                      kind: "full",
                      cause: plan.cause,
                      ...(reusedPages > 0 ? { reused: reusedPages } : {}),
                      storedKb,
                    }
                  : {
                      kind: "incremental",
                      rendered: reached.length,
                      sampled: sampled.length,
                      kept: kept.length,
                      removed: plan.remove.size,
                      reasons: plan.reasons,
                      ...(reusedPages > 0 ? { reused: reusedPages } : {}),
                      storedKb,
                    },
              baseRunId: planned.baseRunId,
              siteKey: planned.siteKey,
              facts: {
                keyFacts: {},
                siteFiles: assembled.siteFiles,
                ...(faceSegmentsNow !== null &&
                entrySegmentsNow !== null &&
                recordSegmentsNow !== null
                  ? {
                      segments: {
                        faces: faceSegmentsNow,
                        entries: entrySegmentsNow,
                        summary: runId,
                        record: recordSegmentsNow,
                      },
                      groupPages,
                    }
                  : {}),
              },
              throughSeq: planned.throughSeq,
              same,
              retire,
              retireRuns: [...retireRuns],
              contentReset: planned.contentReset,
              retireGroups,
              // A Stage by segment reports the changes of the pages it
              // folded and of the pages live shows that it does not build:
              // those are the pages whose change it compares. A sampled
              // page of a segment taken by its summary is built only to
              // check it and folds nothing (`renderedAside`): its change is
              // the one recorded, and comparing it against a feed without
              // it would close its row and write none (the release gate of
              // v0.12.38-rc.1).
              touched:
                !bySummary &&
                (plan.kind !== "incremental" ||
                  renders.length + plan.remove.size > TOUCHED_PAGES_MAX)
                  ? null
                  : [
                      ...renders
                        .filter(
                          (p) =>
                            !bySummary ||
                            !sample.has(p.page_id) ||
                            touchedSegments.has(segmentOf(p.page_id)),
                        )
                        .map((p) => p.page_id),
                      ...(plan.kind === "incremental" ? plan.remove : []),
                      ...outsideOf(inputs),
                    ],
            },
    };
  } catch (e) {
    abort.abort();
    // What the run wrote ends with it; its record rows are unseen and go
    // when the next Stage opens its generation. Its spills' puts on their
    // way end first: one that ended after the deletion listed the prefix
    // would leave its object behind.
    await Promise.all(spills.map((spill) => spill.close()));
    await runStore?.deletePrefix(pipelineKeys.runPrefix(runId)).catch(() => undefined);
    throw e;
  } finally {
    localLauncher.release?.();
    args.signal?.removeEventListener("abort", onStop);
    timer.close();
  }
}
