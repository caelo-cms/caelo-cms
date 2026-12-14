// SPDX-License-Identifier: MPL-2.0

/**
 * The static generator as a subprocess of the admin (P6.2): spawned by the
 * deploy ops only, fed its config on stdin, streaming JSON-line events on
 * stdout — progress, the plugin calls it asks the admin's plugin host
 * (#605), and its final done / error event.
 *
 * The generator reads cms_admin over its own connections. The admin side
 * holds none while it waits (#1211): progress lands on the committed run
 * row through short `deploy.update_progress` ops.
 *
 * #1271 — given an `upload`, the generator streams every served file here
 * instead of writing it to the build directory, and each one goes straight
 * into the provider's staging version; the generator keeps a bounded window
 * of unacknowledged files, so neither process holds the site. Here a file is
 * held once while the upload takes it: decoded as its line is read, and
 * passed on without a copy. A few files grow with the site (the sitemap, the
 * routing manifest); each was held about four and a half times its size
 * before.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  decodeBuildPayload,
  encodeBuildPayload,
  localBuildPluginServicesFor,
  type PluginRenderReads,
  serveBuildPluginCall,
} from "@caelo-cms/plugin-host";
import {
  type DatabaseAdapter,
  execute,
  joinHeldTransaction,
  type OperationRegistry,
} from "@caelo-cms/query-api";
import {
  buildSearchFeedSchema,
  DB_POOL_MAX_ENV,
  DB_PUBLIC_POOL_MAX_ENV,
  databaseUrlFromEnv,
  type ExecutionContext,
  GENERATOR_POOL_MAX,
  phaseTimingSchema,
  robotsRulesSchema,
  siteHeaderSetSchema,
} from "@caelo-cms/shared";
import type { DeployTarget, MissingMetaDescriptions } from "@caelo-cms/static-generator";
import { z } from "zod";
import { describeError } from "../ai/tools/_describe-error.js";
import { SYSTEM_ACTOR_ID } from "../audit.js";
import { crossVariantLinkSchema } from "../links/link-notice.js";
import { buildRecordSummarySchema } from "../stage/build-record.js";
import { GracefulBuildStop, type GracefulStopKind, gracefulStopOf } from "./build-stop.js";
import { keepsFromRunsOf, takeBuildFile } from "./build-upload-intake.js";
import { ProgressThrottle } from "./progress-throttle.js";
import { type RenderFailure, renderFailureSchema } from "./render-failures.js";
import type { BuildUpload, BuildUploadFile } from "./static-publisher.js";
import { LineSplitter } from "./stdout-lines.js";
import { truncatedListSchema } from "./truncated-lists.js";
import { unpublishedLinkTargetSchema } from "./unpublished-links.js";

/** Minimum gap between two progress writes of one build (#1003). */
const PROGRESS_INTERVAL_MS = 1000;

/**
 * #1254 — the generator child's env: the admin's, with both pools cut to
 * the generator's own budget entry. Inherited unchanged, the child would
 * size its pools like the admin's cms_admin pool, and every concurrent
 * build would draw a whole admin instance's share of `max_connections`;
 * a build runs in one transaction and needs the minimum (pool-budget.ts).
 */
export function generatorEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...parent,
    [DB_POOL_MAX_ENV]: String(GENERATOR_POOL_MAX),
    [DB_PUBLIC_POOL_MAX_ENV]: String(GENERATOR_POOL_MAX),
  };
}

/**
 * The system actor for a run's internal steps (deploy.renew_run_lease,
 * deploy.update_progress, …), keeping the trigger's request id for log
 * correlation. Those ops are system callbacks: an AI-started Stage must
 * reach them too.
 */
export function systemContextOf(ctx: ExecutionContext): ExecutionContext {
  return { actorId: SYSTEM_ACTOR_ID, actorKind: "system", requestId: ctx.requestId };
}

/**
 * Resolve the path to the static-generator CLI. We look in three places
 * in order: an explicit env override, the workspace-relative path
 * `apps/static-generator/src/cli.ts` from the cwd, and a path relative to
 * this package. The cwd path is what the admin process uses (it runs from
 * apps/admin/, so we walk up); the package-relative path is the fallback
 * for tests that pass a tmpdir as `repoRoot`.
 */
export function resolveGeneratorCli(): string {
  const override = process.env.CAELO_GENERATOR_CLI;
  if (override) return override;
  // Walk up from cwd until we find apps/static-generator/src/cli.ts.
  // This survives `cd` into a subdir (the test runner's cwd) without
  // requiring the test to plumb a workspace path in.
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const candidate = resolve(dir, "apps/static-generator/src/cli.ts");
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(import.meta.dirname, "../../../../apps/static-generator/src/cli.ts");
}

interface SubprocessProgress {
  kind: "progress";
  pagesDone: number;
  pagesTotal: number;
}

/**
 * The generator's final event. Parsed (not cast) — it crosses a process
 * boundary, and its link report feeds the Stage warning (#724).
 */
/** #1881 — one sampled page that did not build as its record says. */
const sampleMismatchSchema = z
  .object({
    pageId: z.string(),
    path: z.string(),
    // `content`: the Stage pipeline's check of a page it renders from kept
    // content (`stage/pipeline/coordinator.ts`); the generator names the others.
    differs: z.array(z.enum(["files", "entries", "content"])).min(1),
  })
  .strict();

/** #1883 — how long a build asked to stop may take to end its chunk before it is killed. */
const STOP_GRACE_MS = 60_000;
/** #1883 — how long a build asked to stop has to say it is stopping. */
const STOP_ACK_MS = 3_000;

/** #1883 — a build that stopped between two chunks: how far it got. */
const buildStoppedSchema = z
  .object({ pagesDone: z.number().int().nonnegative(), pagesTotal: z.number().int().nonnegative() })
  .strict();

/** Review of #1927 — a kept page whose record entries this Caelo cannot read. */
const recordUnreadableSchema = z.object({ pageId: z.string() }).strict();

/** #1882 — the pages a Stage would build without a meta description. */
const missingSeoSchema = z
  .object({
    count: z.number().int().positive(),
    pages: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          path: z.string(),
          alreadyAutofilled: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

/** #1881 — a page the sample check found different from its build record. */
export type SampleMismatch = z.infer<typeof sampleMismatchSchema>;

const subprocessDoneSchema = z.object({
  kind: z.literal("done"),
  pageCount: z.number().int(),
  /** #1883 — the page batches the build rendered, and the transactions it opened (one per chunk). */
  batches: z.number().int(),
  transactions: z.number().int(),
  fileCount: z.number().int(),
  durationMs: z.number(),
  phases: z.array(phaseTimingSchema),
  buildDir: z.string(),
  /** #1271 — the generator's peak resident memory over the build, in MiB. */
  peakRssMb: z.number().int().nonnegative(),
  unpublishedLinkTargets: z.array(unpublishedLinkTargetSchema),
  /** #1240 — links rendered into another language (a Stage's report). */
  crossVariantLinks: z.array(crossVariantLinkSchema),
  /** #1257 — page lists cut at the query cap (a Stage warning). */
  truncatedLists: z.array(truncatedListSchema),
  /**
   * #1604 — the content a full staging build could not render (the first
   * of them); the run records it and Publish live refuses the build.
   */
  renderFailures: z.array(renderFailureSchema),
  /** How many render failures there were in all. */
  renderFailureCount: z.number().int().nonnegative(),
  /** #1454 — the headers of the build's pages. */
  securityHeaders: siteHeaderSetSchema,
  /** #1706 — the Owner's robots.txt rules the build was made with. */
  robotsRules: robotsRulesSchema,
  /** #1843 — the content feed of a Stage; null when no plugin subscribes or the build is no Stage. */
  pageOutput: z
    .object({
      failed: z.array(z.object({ pluginId: z.string(), slug: z.string(), error: z.string() })),
      /** Plugins the Stage skipped because they were catching up: its index waits for them. */
      waiting: z.array(z.object({ pluginId: z.string(), slug: z.string() })),
    })
    .nullable(),
  /** What the build changes live per page, its feed and IndexNow key (docs/dev/search-engine-feed.md). */
  searchFeed: buildSearchFeedSchema,
  /**
   * #1875 D2 — whether the build's check verdicts were stored after it. A
   * failure there never fails the build, which committed; it is logged.
   */
  verdicts: z.union([
    z.object({ stored: z.literal(true) }),
    z.object({ stored: z.literal(false), error: z.string() }),
  ]),
  /** #1878 — a Stage's build record: how it was planned; null for other builds. */
  record: buildRecordSummarySchema.nullable().default(null),
});

/** What a finished generator run reports. */
export type GeneratorDone = z.infer<typeof subprocessDoneSchema>;

interface SubprocessError {
  kind: "error";
  message: string;
  /** #1240 — set when the render gate stopped the build. */
  renderFailures?: unknown;
  /** #1484 — the generator refused the site's content, it did not fail. */
  refusal?: true;
  /** #1881 — the sample check found kept pages that differ from their record. */
  sampleMismatch?: unknown;
  /** Review of #1927 — a kept page's record entries could not be read. */
  recordUnreadable?: unknown;
  /** #1883 — the build stopped between two chunks. */
  stopped?: unknown;
  /** #1882 — pages the Stage builds have no meta description. */
  missingSeo?: unknown;
}
/** #1271 — one served file the generator streams to the upload. */
interface SubprocessFile {
  kind: "file";
  id: number;
  relPath: string;
  /** base64 */
  body: string;
  contentType?: string;
  alwaysUpload?: true;
}
/** #1881 — a file the generator keeps from the build staging serves (no bytes). */
interface SubprocessKeep {
  kind: "keep";
  id: number;
  relPath: string;
  /** #1883 — the run whose files hold it (the served build's, or a stopped Stage's). */
  runId: string;
}
/** #1883 — record what the upload took so far, before the generator commits a chunk. */
interface SubprocessCheckpoint {
  kind: "checkpoint";
  id: number;
  /** The build's last checkpoint: every file, not only the chunks' before. */
  final: boolean;
}
/**
 * #1271 — a streamed file as the upload takes it: its bytes, decoded from
 * the event's base64. Throws when the event carries no body text.
 */
function uploadFileOf(ev: SubprocessFile): BuildUploadFile {
  if (typeof ev.body !== "string") {
    throw new Error(`the generator streamed ${String(ev.relPath)} without its body`);
  }
  return {
    relPath: ev.relPath,
    body: Buffer.from(ev.body, "base64"),
    ...(ev.contentType ? { contentType: ev.contentType } : {}),
    ...(ev.alwaysUpload ? { alwaysUpload: true } : {}),
  };
}

/** #605 — the generator asks the admin's plugin host (build-services.ts). */
interface SubprocessPluginCall {
  kind: "plugin-call";
  id: number;
  method: unknown;
  args: unknown;
}
/**
 * #1211 — the generator started mirroring the build into `current/`: it
 * ignores SIGTERM from now on (static-generator serving-guard.ts), and a
 * `done` after it means the build is served.
 */
interface SubprocessServing {
  kind: "serving";
}
/** #1883 — the generator took the admin's stop: it ends after its chunk. */
interface SubprocessStopping {
  kind: "stopping";
}
type SubprocessEvent =
  | SubprocessCheckpoint
  | SubprocessStopping
  | SubprocessProgress
  | SubprocessServing
  | GeneratorDone
  | SubprocessError
  | SubprocessPluginCall
  | SubprocessFile
  | SubprocessKeep;

/** Everything one generator run is told on stdin. */
export interface GeneratorRunArgs {
  readonly cliPath: string;
  readonly runId: string;
  readonly target: DeployTarget;
  readonly repoRoot: string;
  /** Epic #1107 — first-publication time of never-live pages (see generateSite). */
  readonly publishAt: string;
  /**
   * false: leave `<outDir>/current/` alone — #650 Publish live's rebuild,
   * and #1003 every build on a publisher that does not serve `current/`.
   */
  readonly syncCurrent?: boolean;
  /**
   * #1211 — how many older builds to keep under `<outDir>/builds/`. 0: none
   * are pruned by the generator — on a cloud publisher the admin deletes
   * each build once it is uploaded, so nothing accumulates in `/tmp`
   * (memory on Cloud Run). Omitted: the generator's default retention.
   */
  readonly retainBuilds?: number;
  /**
   * #1271 — how the build carries its media and fonts: `link` into the
   * build directory (a publisher that serves it, self-hosted), or
   * `reference` (an uploading publisher delivers them from their stores).
   * See {@link mediaDeliveryFor}.
   */
  readonly mediaDelivery: "link" | "reference";
  /**
   * #1271 — the provider upload every served file goes into as it is
   * written ({@link StaticPublisher.openBuildUpload}); the build directory
   * then holds only the build's description. Omitted: files go to disk.
   */
  readonly upload?: BuildUpload;
  /**
   * #1211 — kills the generator (SIGTERM) when it aborts, until the
   * generator reports that it mirrors the build into `current/`: from then
   * on the build is being published and runs to its end.
   */
  readonly signal?: AbortSignal;
  /**
   * Review of #1883 — ends the generator at once (its lease is lost), also
   * while it ends its chunk after a graceful stop on {@link signal}.
   */
  readonly killSignal?: AbortSignal;
  /**
   * Epic #1872 (#1878) — a Stage of a target with a build record: the
   * generator plans from the record (see generateSite's `record`), and what
   * the plugins' per-page calls read is noted in `pluginReads` for it.
   */
  readonly record?: {
    readonly targetId: string;
    readonly force: string | null;
    readonly pluginReads: PluginRenderReads;
    /** The highest changed key the Stage's own drain noted (null: it builds every page). */
    readonly keysThrough: string | null;
  };
}

/** Answers a build's plugin calls (see {@link pluginCallChannel}). */
type PluginCallChannel = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * #1254 — the build's plugin calls, one at a time, each on ONE admin
 * transaction. The generator asks this process's plugin host hundreds of
 * questions (link and list resolution, head contributions, URLs); each
 * answer read plugin storage and core through ops of their own — a
 * connection per read, several at once — so with agents writing at the same
 * time the reads waited out the pool's acquire timeout (searchVIU,
 * 2026-10-30: "no free connection for plugin_storage.list"). Now every read
 * of an answer joins that answer's transaction as a savepoint (the broker
 * the page writes use), and the build's answers run one after another: a
 * build holds at most one admin connection, and none between answers (no
 * transaction idles across the build, #1211).
 */
function pluginCallChannel(adapter: DatabaseAdapter, ctx: ExecutionContext): PluginCallChannel {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const answer = () =>
      adapter.withAdminTransaction(systemContextOf(ctx), () => joinHeldTransaction(fn), {
        holder: "static-generator.plugin-call",
      });
    const next = tail.then(answer, answer);
    tail = next.catch(() => undefined);
    return next;
  };
}

/** The outcome of {@link runGenerator}. */
export type GeneratorOutcome =
  | { readonly ok: true; readonly result: GeneratorDone }
  | {
      readonly ok: false;
      readonly message: string;
      readonly stderr: string;
      /** #1240 — what the render gate refused; absent for any other failure. */
      readonly renderFailures?: readonly RenderFailure[];
      /**
       * #1484 — the build refused the site's content (`BuildRefusal`):
       * `message` names what to fix. Absent on every other failure.
       */
      readonly refusal?: true;
      /**
       * #1881 — the sample check found kept pages that did not build as
       * their record says. The build stopped before it kept a file.
       */
      readonly sampleMismatch?: readonly SampleMismatch[];
      /**
       * Review of #1927 — a kept page's record entries are not what this
       * Caelo writes. The build stopped before it kept a file.
       */
      readonly recordUnreadable?: { readonly pageId: string };
      /**
       * #1883 — the build stopped between two chunks: what it built is
       * committed with its record, and the next Stage continues it.
       */
      readonly stopped?: {
        readonly pagesDone: number;
        readonly pagesTotal: number;
        /** Why: the request limit, or the operator's Stop (deploy/build-stop.ts). */
        readonly kind: GracefulStopKind;
      };
      /** #1882 — pages the Stage builds have no meta description (a refusal). */
      readonly missingSeo?: MissingMetaDescriptions;
    };

/**
 * Spawn the generator CLI and stream its JSON-line stdout. Progress lands
 * on the committed run row (throttled, as the system actor); returns the
 * final done / error event. Aborting `args.signal` kills the subprocess and
 * resolves with a failure naming the abort reason.
 */
export async function runGenerator(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  args: GeneratorRunArgs,
): Promise<GeneratorOutcome> {
  // The generator gets the composed URLs on stdin, never on argv or env.
  const adminUrl = databaseUrlFromEnv(["ADMIN_DATABASE_URL"]);
  const publicUrl = databaseUrlFromEnv(["PUBLIC_ADMIN_DATABASE_URL", "PUBLIC_DATABASE_URL"]);
  if (!adminUrl || !publicUrl) {
    return { ok: false, message: "ADMIN_DATABASE_URL / PUBLIC_DATABASE_URL not set", stderr: "" };
  }
  if (args.signal?.aborted) {
    return { ok: false, message: abortMessage(args.signal), stderr: "" };
  }
  return runGeneratorProcess(
    registry,
    adapter,
    ctx,
    args,
    pluginCallChannel(adapter, ctx),
    adminUrl,
    publicUrl,
  );
}

/** The subprocess half of {@link runGenerator}. */
async function runGeneratorProcess(
  registry: OperationRegistry,
  adapter: DatabaseAdapter,
  ctx: ExecutionContext,
  args: GeneratorRunArgs,
  channel: PluginCallChannel,
  adminUrl: string,
  publicUrl: string,
): Promise<GeneratorOutcome> {
  // #1003 — progress lands on the run row the run's start step committed, at
  // most once per interval (it was one transaction per page), as the system
  // actor: update_progress is an internal callback whoever started the run.
  const progress = new ProgressThrottle<{ pagesDone: number; pagesTotal: number }>(
    (p) =>
      execute(registry, adapter, systemContextOf(ctx), "deploy.update_progress", {
        runId: args.runId,
        ...p,
      }),
    PROGRESS_INTERVAL_MS,
  );
  return await new Promise((respond) => {
    // The last progress is written before the caller finishes the run, so
    // no progress write can land after the run's final update.
    const finish = (r: GeneratorOutcome): void => {
      args.signal?.removeEventListener("abort", onAbort);
      args.killSignal?.removeEventListener("abort", onKill);
      void progress.flush().then(() => respond(r));
    };
    const child = spawn("bun", ["run", args.cliPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: generatorEnv(process.env),
    });
    let aborted: string | null = null;
    let stopKind: GracefulStopKind | null = null;
    let killLater: ReturnType<typeof setTimeout> | null = null;
    function onAbort(): void {
      aborted = abortMessage(args.signal);
      stopKind = gracefulStopOf(args.signal?.reason);
      // Review of #1883 — a lost lease or carrier ends the build at once:
      // another build may already run, or nothing would record this one.
      if (stopKind === null) {
        child.kill("SIGTERM");
        return;
      }
      const reason = args.signal?.reason;
      if (reason instanceof GracefulBuildStop) reason.onKill(() => child.kill("SIGTERM"));
      // #1883 — the request limit and the operator's Stop let the build
      // stop between two chunks, keeping what it built for the next Stage:
      // it says it is stopping at once, and one that does not (an older or
      // hung generator) or does not end within the grace is killed.
      if (!child.stdin.destroyed) child.stdin.write(`${encodeBuildPayload({ kind: "stop" })}\n`);
      killLater = setTimeout(() => child.kill("SIGTERM"), STOP_ACK_MS);
    }
    /** #1883 — the generator took the stop: it gets the grace to end its chunk. */
    function onStopping(): void {
      if (aborted === null || killLater === null) return;
      clearTimeout(killLater);
      killLater = setTimeout(() => child.kill("SIGTERM"), STOP_GRACE_MS);
    }
    // Set once the generator reported it is writing `current/`: a stop
    // after that cannot undo the publication, so its `done` counts.
    let serving = false;
    args.signal?.addEventListener("abort", onAbort, { once: true });
    // Review of #1883 — a lost lease ends the build at once, also while it
    // ends its chunk after a graceful stop.
    const onKill = (): void => {
      aborted ??= abortMessage(args.killSignal);
      child.kill("SIGTERM");
    };
    if (args.killSignal?.aborted) onKill();
    else args.killSignal?.addEventListener("abort", onKill, { once: true });
    const stderrChunks: Buffer[] = [];
    let finalEvent: GeneratorDone | SubprocessError | null = null;

    // The config is the first line; stdin then stays open for the answers
    // to the generator's plugin calls (#605) until the child exits.
    child.stdin.write(
      `${JSON.stringify({
        adminDatabaseUrl: adminUrl,
        publicDatabaseUrl: publicUrl,
        target: args.target,
        runId: args.runId,
        repoRoot: args.repoRoot,
        publishAt: args.publishAt,
        ...(args.syncCurrent === false ? { syncCurrent: false } : {}),
        ...(args.retainBuilds !== undefined ? { retainBuilds: args.retainBuilds } : {}),
        mediaDelivery: args.mediaDelivery,
        ...(args.upload ? { outputMode: "stream" } : {}),
        ...(args.record
          ? {
              record: {
                targetId: args.record.targetId,
                force: args.record.force,
                keysThrough: args.record.keysThrough,
                // #1881 — the run the upload can keep files from.
                keepsFrom: args.upload?.keep ? keepsFromRunsOf(args.upload) : [],
              },
            }
          : {}),
      })}\n`,
    );
    // Answer one plugin call with THIS process's plugin host — the same
    // resolvers the editor preview uses. A failure is handed back to the
    // generator, which fails the build with it.
    // #1843 — every render point of this build under one pass id (the
    // run's): plugins share what they read across the build's points and
    // page batches. #1878 — a Stage notes what the per-page calls read.
    const services = localBuildPluginServicesFor(args.runId, args.record?.pluginReads);
    // Review of #1883 — what the plugin calls read is stored before the call
    // that read something new is answered, so every page the run commits has
    // its reads stored for a Stage that continues the run.
    let storedReads = "{}";
    const storeNewReads = async (): Promise<void> => {
      const reads = args.record?.pluginReads.toJSON();
      if (reads === undefined) return;
      const json = JSON.stringify(reads);
      if (json === storedReads) return;
      const r = await execute(
        registry,
        adapter,
        systemContextOf(ctx),
        "stage_build.note_run_plugin_reads",
        { runId: args.runId, pluginReads: reads },
      );
      if (!r.ok)
        throw new Error(`could not store what the plugin calls read: ${describeError(r.error)}`);
      storedReads = json;
    };
    const answerPluginCall = async (call: SubprocessPluginCall): Promise<void> => {
      let reply: Record<string, unknown>;
      try {
        const value = await channel(() => serveBuildPluginCall(call.method, call.args, services));
        await storeNewReads();
        reply = { kind: "plugin-result", id: call.id, ok: true, value };
      } catch (e) {
        reply = {
          kind: "plugin-result",
          id: call.id,
          ok: false,
          message: e instanceof Error ? e.message : String(e),
        };
      }
      if (!child.stdin.destroyed) child.stdin.write(`${encodeBuildPayload(reply)}\n`);
    };

    // #1271 — answer a streamed file: taken, or why not.
    const ackFile = (id: number, error: unknown): void => {
      const reply =
        error === null
          ? { kind: "file-ack", id, ok: true }
          : {
              kind: "file-ack",
              id,
              ok: false,
              message: error instanceof Error ? error.message : String(error),
            };
      if (!child.stdin.destroyed) child.stdin.write(`${encodeBuildPayload(reply)}\n`);
    };
    // #1271 — hand a streamed file to the upload and answer when it took it.
    // It arrives decoded (see the line handler): while the provider takes
    // it, the admin holds the file's bytes, not its event as well.
    // #1877 — the upload takes it into its window and returns; the ack lets
    // the generator compose on while the uploads run.
    const takeFile = async (id: number, file: BuildUploadFile): Promise<void> => {
      try {
        if (!args.upload) throw new Error("the generator streamed a file but no upload is open");
        await takeBuildFile(args.upload, file);
        ackFile(id, null);
      } catch (e) {
        ackFile(id, e);
      }
    };

    // #1271 — stdout as whole lines, each decoded once (stdout-lines.ts).
    const stdoutLines = new LineSplitter();
    const onLine = (text: string): void => {
      const line = text.trim();
      if (line.length === 0) return;
      let ev: SubprocessEvent;
      try {
        ev = decodeBuildPayload(line) as SubprocessEvent;
      } catch {
        return;
      }
      if (ev.kind === "plugin-call") {
        void answerPluginCall(ev);
      } else if (ev.kind === "file") {
        // Decoded here: once this handler returns, the event's base64 (a
        // third larger than the bytes) and its line are garbage, and the
        // upload's awaits hold the bytes only.
        let file: BuildUploadFile;
        try {
          file = uploadFileOf(ev);
        } catch (e) {
          ackFile(ev.id, e);
          return;
        }
        void takeFile(ev.id, file);
      } else if (ev.kind === "keep") {
        // #1881 — a file of the build staging serves, taken over unread.
        void (async () => {
          try {
            if (!args.upload?.keep) {
              throw new Error("the generator kept a file but the upload cannot keep files");
            }
            await args.upload.keep(ev.relPath, ev.runId);
            ackFile(ev.id, null);
          } catch (e) {
            ackFile(ev.id, e);
          }
        })();
      } else if (ev.kind === "checkpoint") {
        // #1883 — the files taken so far, recorded in the slot before the
        // generator commits the chunk's record.
        void (async () => {
          try {
            await args.upload?.checkpoint?.({ final: ev.final === true });
            ackFile(ev.id, null);
          } catch (e) {
            ackFile(ev.id, e);
          }
        })();
      } else if (ev.kind === "stopping") {
        onStopping();
      } else if (ev.kind === "serving") {
        serving = true;
      } else if (ev.kind === "progress") {
        progress.offer({ pagesDone: ev.pagesDone, pagesTotal: ev.pagesTotal });
      } else if (ev.kind === "done") {
        const done = subprocessDoneSchema.safeParse(ev);
        if (done.success && !done.data.verdicts.stored) {
          console.warn(
            `[deploy] the build's check verdicts were not stored (the build stands; the next one checks again): ${done.data.verdicts.error}`,
          );
        }
        finalEvent = done.success
          ? done.data
          : {
              kind: "error",
              message: `generator reported a malformed done event: ${done.error.message}`,
            };
      } else if (ev.kind === "error") {
        finalEvent = ev;
      }
    };
    child.stdout.on("data", (chunk: Buffer) => stdoutLines.push(chunk, onLine));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", (e) => {
      finish({ ok: false, message: e.message, stderr: Buffer.concat(stderrChunks).toString() });
    });
    child.on("close", (code) => {
      if (killLater !== null) clearTimeout(killLater);
      if (!child.stdin.destroyed) child.stdin.end();
      const stderr = Buffer.concat(stderrChunks).toString();
      const stopped =
        finalEvent?.kind === "error" ? buildStoppedSchema.safeParse(finalEvent.stopped) : null;
      if (aborted !== null && !(serving && finalEvent?.kind === "done")) {
        finish({
          ok: false,
          message: stopped?.success
            ? `${aborted}. ${stopped.data.pagesDone} of the ${stopped.data.pagesTotal} pages it planned were built`
            : aborted,
          stderr,
          ...(stopped?.success
            ? { stopped: { ...stopped.data, kind: stopKind ?? "operator" } }
            : {}),
        });
      } else if (stopped?.success && finalEvent?.kind === "error") {
        // A test stop (`CAELO_TEST_BUILD_STOP_AFTER`) asks like the limit.
        finish({
          ok: false,
          message: finalEvent.message,
          stderr,
          stopped: { ...stopped.data, kind: "request-limit" },
        });
      } else if (finalEvent && finalEvent.kind === "done") {
        finish({ ok: true, result: finalEvent });
      } else if (finalEvent && finalEvent.kind === "error") {
        const failures = z.array(renderFailureSchema).safeParse(finalEvent.renderFailures);
        const sample = z.array(sampleMismatchSchema).min(1).safeParse(finalEvent.sampleMismatch);
        const seo = missingSeoSchema.safeParse(finalEvent.missingSeo);
        const unreadable = recordUnreadableSchema.safeParse(finalEvent.recordUnreadable);
        finish({
          ok: false,
          message: finalEvent.message,
          stderr,
          ...(failures.success ? { renderFailures: failures.data } : {}),
          ...(finalEvent.refusal === true ? { refusal: true as const } : {}),
          ...(sample.success ? { sampleMismatch: sample.data } : {}),
          ...(unreadable.success ? { recordUnreadable: unreadable.data } : {}),
          ...(seo.success ? { missingSeo: seo.data } : {}),
        });
      } else {
        finish({
          ok: false,
          message: `generator exited ${code} without a done event`,
          stderr,
        });
      }
    });
  });
}

/** The operator-facing text of an aborted run. */
export function abortMessage(signal: AbortSignal | undefined): string {
  const reason = signal?.reason;
  const why = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "";
  return `stopped before it finished${why ? ` (${why})` : ""}; nothing it built was published`;
}
