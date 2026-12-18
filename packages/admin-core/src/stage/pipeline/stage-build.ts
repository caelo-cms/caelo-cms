// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the pipeline as `deploy.trigger` runs
 * it: in place of the generator subprocess for a Stage of an install on
 * which no plugin is active (`docs/dev/stage-pipeline.md`, section 1).
 *
 * It answers in the generator's own terms ({@link GeneratorOutcome}), so
 * everything after the build (the publish, the run's record, the audit) is
 * the same code for both. What differs travels beside the outcome: the
 * pipeline's record generation, committed with the Stage, and the link
 * check it made while it rendered.
 */

import { join, resolve } from "node:path";
import {
  isPluginDisabled,
  loadedPlugins,
  localBuildPluginServicesFor,
} from "@caelo-cms/plugin-host";
import {
  type DatabaseAdapter,
  execute,
  type OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import {
  type BuildOutput,
  BuildRefusal,
  type DeployTarget,
  DiskOutput,
  MissingMetaDescriptionRefusal,
} from "@caelo-cms/static-generator";
import { sql } from "drizzle-orm";
import { uploadOutput } from "../../deploy/build-upload-intake.js";
import {
  abortMessage,
  type GeneratorDone,
  type GeneratorOutcome,
  systemContextOf,
} from "../../deploy/generator-subprocess.js";
import { ProgressThrottle } from "../../deploy/progress-throttle.js";
import type { BuildUpload } from "../../deploy/static-publisher.js";
import type { RecordedReads } from "../later-changes.js";
import {
  cloudEmulationOf,
  emulatedCloudOutput,
  emulatedCloudStore,
  pollingLauncher,
} from "./cloud-emulation.js";
import {
  type PipelineBackend,
  type PipelineRecordSummary,
  PipelineRunError,
  PipelineSampleError,
  runPipelineBuild,
} from "./coordinator.js";
import { type InstallPipelineBackend, installPipelineBackendFromEnv } from "./install-backend.js";
import { childProcessLauncher } from "./launcher.js";
import { DirectoryStore, type PipelineStore } from "./store.js";

/** The build's directory as its output; with the cloud emulation, each file put as Hosting's are. */
function diskOutputOf(buildDir: string): BuildOutput {
  const emulation = cloudEmulationOf(process.env);
  const disk = new DiskOutput(buildDir);
  return emulation === null ? disk : emulatedCloudOutput(disk, emulation);
}

/** How often a build's progress lands on its run row. */
const PROGRESS_INTERVAL_MS = 1000;

/**
 * Where this install's Stages render (install-backend.ts): a cloud
 * install's bucket and render job, or the admin's own disk and children.
 * Read from the environment once.
 */
let installBackend: InstallPipelineBackend | null = null;

function install(): InstallPipelineBackend {
  if (installBackend === null) {
    installBackend = installPipelineBackendFromEnv(process.env);
    if (installBackend.kind === "local" && installBackend.note) {
      console.warn(`[stage-pipeline] ${installBackend.note}`);
    }
  }
  return installBackend;
}

/** Test seam — pin the install's backend (null re-reads the environment). */
export function setInstallPipelineBackendForTests(next: InstallPipelineBackend | null): void {
  installBackend = next;
}

/**
 * The directory store of a target on the admin's own disk, with child-process
 * shards. In a measurement with the cloud emulation (cloud-emulation.ts)
 * each object is a bucket's round trip too, and the shards report nothing.
 */
function localBackend(repoRoot: string, target: DeployTarget): PipelineBackend {
  const store = new DirectoryStore(join(resolve(repoRoot, target.outDir), "pipeline"));
  const emulation = cloudEmulationOf(process.env);
  return emulation === null
    ? { store, launcher: childProcessLauncher() }
    : {
        store: emulatedCloudStore(store, emulation),
        launcher: pollingLauncher(childProcessLauncher()),
      };
}

/**
 * The store that keeps what outlives a run (the kept pack indexes, the
 * faces): the install's bucket, or the target's directory on the admin's
 * disk. It is the store the build kept them in, so `deploy.trigger`
 * collects the superseded ones through it.
 *
 * @throws on an install whose pipeline is not set up: it has no kept store,
 *   and the admin's disk is not one (no fallbacks pre-1.0).
 */
export function pipelineKeptStore(repoRoot: string, target: DeployTarget): PipelineStore {
  const where = install();
  if (where.kind === "unavailable") throw new Error(where.message);
  return where.kind === "job" ? where.backend.store : localBackend(repoRoot, target).store;
}

/**
 * Whether this Stage builds on the pipeline: switched on
 * (`CAELO_STAGE_PIPELINE=1`, while the program runs), a staging target, and
 * no plugin active here or in the database. With a plugin active the
 * generator builds.
 */
export async function stageBuildsOnPipeline(
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  target: { readonly env: string },
): Promise<boolean> {
  if (process.env.CAELO_STAGE_PIPELINE !== "1" || target.env !== "staging") return false;
  if (loadedPlugins.all().some((lp) => !isPluginDisabled(lp.slug))) return false;
  const active = await adapter.withAdminTransaction(
    systemContextOf(ctx),
    async (tx: TransactionRunner) =>
      (await tx.execute(sql`
        SELECT 1 AS one FROM plugins WHERE status = 'active' LIMIT 1
      `)) as unknown as unknown[],
    { holder: "stage_pipeline.gate" },
  );
  return active.length === 0;
}

/** What `deploy.trigger` gives the pipeline (the generator's arguments, without its process). */
export interface StagePipelineArgs {
  readonly runId: string;
  readonly target: DeployTarget;
  readonly repoRoot: string;
  readonly publishAt: string;
  readonly syncCurrent: boolean;
  readonly retainBuilds?: number;
  readonly mediaDelivery: "link" | "reference";
  readonly upload?: BuildUpload;
  readonly signal?: AbortSignal;
  readonly record: {
    readonly targetId: string;
    readonly force: string | null;
    readonly keysThrough: string | null;
  };
}

/** A pipeline build's outcome: the generator's, and what only the pipeline has. */
export type StagePipelineOutcome = GeneratorOutcome & {
  /** The record generation it wrote, to commit with the Stage. */
  readonly pipelineRecord?: PipelineRecordSummary;
  /** The warnings of its link check. */
  readonly linkWarnings?: readonly string[];
  /** Every file of its build directory, by path (`AssembledSite.files`); absent without a directory. */
  readonly files?: readonly string[];
  /** With `sampleMismatch`: what each of those pages read when it was built again. */
  readonly sampleReads?: readonly RecordedReads[];
};

/** Build one Stage on the pipeline, as `runGenerator` builds one in its subprocess. */
export async function runStagePipeline(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  args: StagePipelineArgs,
): Promise<StagePipelineOutcome> {
  if (args.signal?.aborted) {
    return { ok: false, message: abortMessage(args.signal), stderr: "" };
  }
  // An install whose pipeline is not set up is refused before anything is
  // read: its message names the step (`cms-provision upgrade`).
  const where = install();
  if (where.kind === "unavailable") {
    return { ok: false, message: where.message, stderr: "", refusal: true };
  }
  const sys = systemContextOf(ctx);
  const progress = new ProgressThrottle<{ pagesDone: number; pagesTotal: number }>(
    (p) => execute(registry, adapter, sys, "deploy.update_progress", { runId: args.runId, ...p }),
    PROGRESS_INTERVAL_MS,
  );
  const buildDir = join(resolve(args.repoRoot, args.target.outDir), "builds", args.runId);
  // The admin's own directory and children render alone on an install
  // without a render job, and render a run the job's launcher plans no
  // shard for (a small Stage) on one that has it.
  const local = localBackend(args.repoRoot, args.target);
  try {
    const done = await runPipelineBuild(
      {
        inTx: (holder, fn) => adapter.withAdminTransaction(sys, fn, { holder }),
        backend: where.kind === "job" ? where.backend : local,
        ...(where.kind === "job" ? { local } : {}),
        plugins: localBuildPluginServicesFor(args.runId),
      },
      {
        runId: args.runId,
        target: args.target,
        root: args.repoRoot,
        publishAt: args.publishAt,
        output: args.upload ? uploadOutput(args.upload) : diskOutputOf(buildDir),
        mediaDelivery: args.mediaDelivery,
        syncCurrent: args.syncCurrent,
        ...(args.retainBuilds !== undefined ? { retainBuilds: args.retainBuilds } : {}),
        ...(args.signal ? { signal: args.signal } : {}),
        onProgress: (p) => progress.offer(p),
        record: args.record,
      },
    );
    await progress.flush();
    const result: GeneratorDone = {
      kind: "done",
      pageCount: done.pageCount,
      batches: done.chunks,
      // One per chunk read, one per chunk ingested, and the plan's and the end's.
      transactions: done.chunks * 2 + 6,
      fileCount: done.totalFiles,
      durationMs: done.durationMs,
      phases: [...done.phases],
      buildDir,
      peakRssMb: Math.round(done.shardPeakRssMb),
      unpublishedLinkTargets: [...done.unpublishedLinkTargets],
      crossVariantLinks: [...done.crossVariantLinks],
      truncatedLists: [...done.truncatedLists],
      renderFailures: [...done.renderFailures],
      renderFailureCount: done.renderFailureCount,
      securityHeaders: done.securityHeaders,
      robotsRules: done.robotsRules,
      pageOutput: null,
      searchFeed: done.searchFeed,
      verdicts: done.verdicts,
      record: null,
    };
    return {
      ok: true,
      result,
      ...(done.record ? { pipelineRecord: done.record } : {}),
      linkWarnings: done.linkWarnings,
      ...(done.files ? { files: done.files } : {}),
    };
  } catch (e) {
    await progress.flush();
    if (e instanceof MissingMetaDescriptionRefusal) {
      return { ok: false, message: e.message, stderr: "", refusal: true, missingSeo: e.missing };
    }
    if (e instanceof PipelineSampleError) {
      return {
        ok: false,
        message: e.message,
        stderr: "",
        sampleMismatch: e.mismatches.map((m) => ({
          pageId: m.pageId,
          path: m.path,
          differs: [...m.differs],
        })),
        sampleReads: e.mismatches.map((m) => ({ pageId: m.pageId, ...m.reads })),
      };
    }
    if (e instanceof BuildRefusal || (e instanceof PipelineRunError && e.refusal)) {
      return { ok: false, message: e.message, stderr: "", refusal: true };
    }
    if (args.signal?.aborted) {
      return { ok: false, message: abortMessage(args.signal), stderr: "" };
    }
    return {
      ok: false,
      message: e instanceof Error ? e.message : String(e),
      stderr: e instanceof Error ? (e.stack ?? "") : "",
    };
  }
}
