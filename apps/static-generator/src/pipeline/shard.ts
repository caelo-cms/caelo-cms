// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the shard: renders the chunks of one
 * run that its number names, with no database access
 * (`docs/dev/stage-pipeline.md`, section 9).
 *
 * Its inputs are the run's manifest, the bundle the manifest names and one
 * chunk input per chunk; its outputs are a pack and a result per chunk and
 * one summary. It reads and writes them by the manifest's URLs, verifies
 * the bundle against the manifest's digests, and never builds a URL of its
 * own. The same function runs in the admin's child on a self-hosted
 * install and in a task of a cloud install's render job.
 */

import { useVerdictStore } from "@caelo-cms/shared";
import { BuildRefusal } from "../build-refusal.js";
import { BuildVerdicts } from "../check-verdicts.js";
import { peakRssBytes } from "../process-memory.js";
import { decodeBundle, sha256Hex } from "./bundle.js";
import { consumerVersions, renderedPageOf, runConsumers, stageConsumers } from "./consumers.js";
import { chunkInputOf, heldInstancesOf, type PageTypeSeo } from "./content.js";
import { chunkContentSchema } from "./content-format.js";
import {
  type ChunkInput,
  type ChunkRef,
  type ChunkResult,
  chunkHeadSchema,
  chunksOfShard,
  INPUT_POLL_MS,
  PIPELINE_FORMAT,
  type RunManifest,
  runManifestSchema,
  type SegmentName,
  type ShardSummary,
} from "./formats.js";
import { buildPack } from "./pack.js";
import { ChunkRenderer } from "./render-chunk.js";
import { siteContextOf } from "./site-context.js";
import { ObjectAccessRefusedError, readObject, writeObject } from "./transports.js";

/** A shard could not start: its invocation, manifest or bundle is not usable (exit 2). */
export class ShardSetupError extends Error {
  override readonly name = "ShardSetupError";
}

/** What a shard says of each chunk as it ends. */
export interface ShardChunkEvent {
  readonly kind: "chunk";
  readonly index: number;
  readonly ok: boolean;
  readonly ms: number;
}

/** Read and check a run's manifest. */
export async function readManifest(manifestUrl: string): Promise<RunManifest> {
  const bytes = await readObject(manifestUrl);
  if (bytes === null) throw new ShardSetupError(`the manifest is not at ${manifestUrl}`);
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new ShardSetupError("the manifest is not JSON");
  }
  const parsed = runManifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new ShardSetupError(
      `the manifest is not a version ${PIPELINE_FORMAT} manifest: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A JSON object of a run, parsed. */
function parsed(bytes: Uint8Array): unknown {
  return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
}

/**
 * The chunk's input, waited for while the coordinator still writes it: its
 * head, and the content object the head's pages are in (there before the
 * head is).
 */
async function awaitInput(
  chunk: ChunkRef,
  waitMs: number,
  signal: AbortSignal | undefined,
  pageTypes: ReadonlyMap<string, PageTypeSeo>,
): Promise<ChunkInput> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const bytes = await readObject(chunk.input);
    if (bytes !== null) {
      const head = chunkHeadSchema.parse(parsed(bytes));
      if (head.chunk !== chunk.index) {
        throw new Error(`the input of chunk ${chunk.index} names chunk ${head.chunk}`);
      }
      const content = await readObject(chunk.content);
      if (content === null) {
        throw new Error(
          `the content object of chunk ${chunk.index} is not where the manifest names it`,
        );
      }
      return chunkInputOf(head, chunkContentSchema.parse(parsed(content)), pageTypes);
    }
    if (signal?.aborted) throw new Error("the shard was stopped while it waited for a chunk");
    if (Date.now() >= deadline) {
      throw new Error(
        `the input of chunk ${chunk.index} was not written within ${Math.round(waitMs / 1000)} s`,
      );
    }
    await sleep(INPUT_POLL_MS);
  }
}

/**
 * Run shard `shard` of the run whose manifest is at `manifestUrl`.
 *
 * @returns whether every chunk of the shard rendered. A chunk that fails
 *   ends the shard: its result names the failure, the later chunks are not
 *   rendered (the run has failed).
 * @throws ShardSetupError when the shard cannot start.
 */
export async function runShard(args: {
  readonly manifestUrl: string;
  readonly shard: number;
  readonly onChunk?: (event: ShardChunkEvent) => void;
  readonly signal?: AbortSignal;
  /** How many shards whoever started this one runs (`CLOUD_RUN_TASK_COUNT`): must be the manifest's. */
  readonly expectedShards?: number;
  /**
   * How long the shard's process took to get here (its runtime and the
   * modules it loads), for the summary. Absent for a shard in the
   * caller's own process.
   */
  readonly bootMs?: number;
}): Promise<{ readonly ok: boolean }> {
  const started = Date.now();
  const cpuStarted = process.cpuUsage();
  const manifest = await readManifest(args.manifestUrl);
  if (args.expectedShards !== undefined && args.expectedShards !== manifest.shards) {
    throw new ShardSetupError(
      `this shard was started as one of ${args.expectedShards}, the manifest plans ${manifest.shards}`,
    );
  }
  // The consumers behind every batch are this process's: the coordinator
  // planned and recorded with the ones the manifest names.
  const consumers = stageConsumers();
  if (manifest.consumers !== undefined) {
    const mine = consumerVersions(consumers);
    if (mine.join(",") !== manifest.consumers.join(",")) {
      throw new ShardSetupError(
        `this shard checks its batches with ${mine.join(", ")}, and the run was planned with ${manifest.consumers.join(", ")}: the shard was started from another entry point or release than the admin`,
      );
    }
  }
  if (!Number.isInteger(args.shard) || args.shard < 0 || args.shard >= manifest.shards) {
    throw new ShardSetupError(
      `shard ${args.shard} is not one of the run's ${manifest.shards} shards (0 to ${manifest.shards - 1})`,
    );
  }
  const segments = new Map<SegmentName, Uint8Array>();
  for (const ref of manifest.bundle) {
    const bytes = await readObject(ref.url);
    if (bytes === null) throw new ShardSetupError(`the bundle's "${ref.name}" segment is missing`);
    if (bytes.length !== ref.bytes || sha256Hex(bytes) !== ref.sha256) {
      throw new ShardSetupError(
        `the bundle's "${ref.name}" segment is not the one the manifest names (its digest differs)`,
      );
    }
    segments.set(ref.name, bytes);
  }
  const bundle = decodeBundle(segments);
  segments.clear();
  if (bundle.site.runId !== manifest.runId) {
    throw new ShardSetupError("the bundle belongs to another run than the manifest");
  }
  const verdicts = BuildVerdicts.over(bundle.verdicts);
  const setupMs = Date.now() - started;
  const mine = chunksOfShard(manifest, args.shard);
  const done: number[] = [];
  let ok = true;
  try {
    const contextAt = Date.now();
    const renderer = new ChunkRenderer(siteContextOf(bundle));
    const ctx = renderer.context;
    const contextMs = Date.now() - contextAt;
    for (const chunk of mine) {
      const at = Date.now();
      const base = {
        v: PIPELINE_FORMAT,
        runId: manifest.runId,
        chunk: chunk.index,
        shard: args.shard,
      } as const;
      let result: ChunkResult;
      try {
        const input = await awaitInput(chunk, manifest.inputWaitMs, args.signal, ctx.pageTypeSeo);
        const rendered = await renderer.render(input);
        const sharedText = new Map(rendered.shared.map((f) => [f.relPath, f.content]));
        const checked = await runConsumers(
          rendered.pages.map(renderedPageOf),
          {
            targets: ctx.targets,
            env: "staging",
            site: ctx.site,
            module: rendered.moduleOf,
            sharedFile: (relPath) => sharedText.get(relPath),
          },
          consumers,
        );
        const held = new Map(
          input.pages.map((page) => [page.id, heldInstancesOf(page, input.instances)]),
        );
        const pack = buildPack(
          { runId: manifest.runId, chunk: chunk.index },
          rendered,
          checked,
          held,
        );
        const index = Buffer.from(JSON.stringify(pack.index), "utf8");
        await writeObject(chunk.pack, pack.files);
        await writeObject(chunk.packIndex, index);
        const attachments: { consumer: string; bytes: number; sha256: string }[] = [];
        for (const [consumer, bytes] of checked.attachments) {
          const to = chunk.attachments?.[consumer];
          if (to === undefined) {
            throw new Error(
              `consumer ${consumer} answered an attachment and the manifest names no place for it`,
            );
          }
          await writeObject(to, bytes);
          attachments.push({ consumer, bytes: bytes.length, sha256: sha256Hex(bytes) });
        }
        result = {
          ...base,
          ok: true,
          pages: pack.index.pages.length,
          files:
            pack.index.pages.reduce((n, p) => n + p.files.length, 0) + pack.index.shared.length,
          pack: { bytes: pack.files.length },
          packIndex: { bytes: index.length, sha256: sha256Hex(index) },
          ...(attachments.length > 0 ? { attachments } : {}),
          phases: [...rendered.phases, ...checked.phases],
        };
      } catch (e) {
        // A refused read or write is the task's grant, not the chunk: the
        // shard ends with exit 2 (shard-cli.ts), and a result it might not
        // be allowed to write would only hide the message.
        if (e instanceof ObjectAccessRefusedError) throw e;
        ok = false;
        result = {
          ...base,
          ok: false,
          error: {
            kind: e instanceof BuildRefusal ? "refusal" : "failure",
            message: (e instanceof Error ? (e.stack ?? e.message) : String(e)).slice(0, 20_000),
          },
        };
      }
      // Last: a result that exists means its pack is complete.
      await writeObject(chunk.result, JSON.stringify(result));
      args.onChunk?.({ kind: "chunk", index: chunk.index, ok: result.ok, ms: Date.now() - at });
      if (!result.ok) break;
      done.push(chunk.index);
    }
    if (ok) {
      const usage = verdicts.usage();
      const cpu = process.cpuUsage(cpuStarted);
      const summary: ShardSummary = {
        v: PIPELINE_FORMAT,
        runId: manifest.runId,
        shard: args.shard,
        chunks: done,
        peakRssMb: Math.round(peakRssBytes() / (1024 * 1024)),
        cpuMs: Math.round((cpu.user + cpu.system) / 1000),
        // What a shard does before its first chunk: each part is paid by
        // every shard of every run, and the last two grow with the site.
        phases: [
          ...(args.bootMs === undefined ? [] : [{ phase: "boot", ms: args.bootMs }]),
          { phase: "bundle", ms: setupMs },
          { phase: "context", ms: contextMs },
        ],
        verdicts: { added: usage.added.toString("base64"), used: usage.used.toString("base64") },
      };
      await writeObject(manifest.summaries[args.shard] as string, JSON.stringify(summary));
    }
  } finally {
    useVerdictStore(null);
  }
  return { ok };
}
