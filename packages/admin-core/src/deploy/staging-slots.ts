// SPDX-License-Identifier: MPL-2.0

/**
 * Issue #1330 — the staged site's full mirror in the private staging bucket
 * (decision 2026-11-04, D1), which the staging gateway serves behind the
 * gate and nothing else reads for visitors.
 *
 * The bucket holds two slots, `_slots/a` and `_slots/b`, each a complete
 * build with its manifest next to it (@caelo-cms/shared staged-site.ts). A
 * Stage syncs the slot staging does NOT serve, rsync-style: it compares
 * every file's hash with the slot's manifest, writes only what changed,
 * deletes what the build no longer has, and writes the new manifest last.
 * The Stage then points the projection at that slot in the transaction that
 * records the run (deploy.finish_trigger), so visitors of staging never see
 * a half-synced build. Epic #1872 — then it levels the other slot with its
 * build ({@link GcsSlotSync.level}), so the next Stage's slot differs from
 * the served one only by that Stage's own changes. (It used to stay one
 * Stage behind, and a Stage after one that rebuilt every page copied every
 * file on its path.)
 *
 * A sync deletes the slot's manifest before it writes anything: should it
 * stop halfway, the next sync finds no manifest and does not trust one that
 * no longer describes the slot. #1883 — it checkpoints instead what the
 * build wrote: one small object per chunk under `<slot>.partial/`, each
 * with that chunk's files and the run that wrote them, written by one
 * serialized writer (write-once objects, so Cloud Storage's one write per
 * second per object never applies). The next sync of the slot folds them in
 * order and relies on exactly those files, and a Stage continuing the
 * stopped build keeps them where they are, each from the run that wrote it.
 * A file a checkpoint names is never written over before a retraction is
 * stored: should the sync stop mid-write, no checkpoint names bytes that
 * may have changed. Files kept from the served build are not checkpointed:
 * a Stage that continues keeps them from the served build again.
 * The first Stage after the update fills a slot completely the same way: on
 * gcp by server-side copies from the live bucket (no byte passes the
 * admin), on gcp-firebase (Hosting files cannot be read back) by uploading
 * each file once.
 *
 * Epic #1872 — a build can also be told as "the served build, except these
 * paths" ({@link GcsSlotSync.startFrom}): the caller hands over what it
 * wrote and names what it removed, and the sync carries the rest over from
 * the served build's manifest in one pass in memory, with a server-side copy
 * only for a file the slot being filled lacks. So a Stage that changes one
 * page makes no call per file of the site. The two manifests are still read
 * whole when the sync opens and one is written whole at its end. Media and
 * fonts are not carried: every build names the ones it references, and the
 * manifest lists them apart (`assets`) so the next build knows which of its
 * base's paths they are.
 *
 * The per-file traffic (a file's write, a server-side copy) goes through
 * {@link SlotObjects} over one client, plain `fetch` against Cloud
 * Storage's JSON API (`@caelo-cms/static-generator/gcs`, the client the
 * pipeline's run store uses): one multipart request per write with the
 * CRC32C Cloud Storage checks, one `rewriteTo` per copy. The storage library
 * cost about 1 ms of the admin's CPU per call (52 s for the 50,000 copies of
 * the first incremental Stage after full ones on the 0.12.38-rc.1 cloud
 * test), the client a fraction of it. There is no other path for them: a
 * test hands in the same client over a fake endpoint
 * ({@link setStagingBucketForTests}), so what CI runs is what an install
 * runs. The few whole-slot calls (manifests, checkpoints, listing, deletes)
 * stay on the library.
 */

import {
  nextStagingSlot,
  runBatched,
  type SiteHeaderSet,
  type StagedFileEntry,
  type StagedManifest,
  stagedFileKey,
  stagedHeaderFields,
  stagedManifestKey,
  stagedManifestSchema,
  stagingSlotLocation,
} from "@caelo-cms/shared";
import {
  defaultGcsDeps,
  type GcsDeps,
  type GcsObjects,
  gcsObjects,
} from "@caelo-cms/static-generator/gcs";
import type { Bucket, File } from "@google-cloud/storage";
import { z } from "zod";
import { crc32cBase64 } from "./crc32c.js";
import { bucketWrite } from "./provider-writes.js";
import { StagedRunError } from "./staged-build-files.js";

const PARALLEL_DELETES = 100;
/**
 * Slot writes in flight at once. #1877 — 200 (50 before): after a header
 * change every page is a new object, one request each, and a bucket takes
 * about 1,000 writes a second at first.
 */
export const SLOT_PARALLEL_WRITES = 200;

/** What one slot sync did. */
export interface SlotSyncSummary {
  /** The slot it filled (`_slots/a`), to be recorded as served. */
  readonly location: string;
  readonly written: number;
  readonly unchanged: number;
  readonly deleted: number;
}

/** The env var naming the private staging bucket on the admin (gcp, gcp-firebase). */
export const STAGING_BUCKET_ENV = "CAELO_STAGING_BUCKET";

/** What a slot write sets on the object besides its bytes. */
export interface SlotWriteOptions {
  readonly contentType: string;
  readonly cacheControl?: string;
  /** The bytes' CRC32C (base64), when the caller computed it already. */
  readonly crc32c?: string;
}

/**
 * How a slot's files are written and copied, one call per file: the hot
 * path of a Stage (see the module comment). Same objects, same pacing
 * ({@link bucketWrite} wraps every call), same integrity check: Cloud
 * Storage refuses a write whose bytes do not match the CRC32C sent with it.
 */
export interface SlotObjects {
  /**
   * Write `bytes` as object `key`, replacing what is there. `crc32c`: their
   * CRC32C when the caller has it already (computed here otherwise).
   */
  save(key: string, bytes: Uint8Array, opts: SlotWriteOptions): Promise<void>;
  /** Copy object `from` to `to` in the bucket, server-side, over what `to` holds. */
  copy(from: string, to: string): Promise<void>;
}

/** The JSON API client calls a slot's per-file traffic makes. */
export type SlotClient = Pick<GcsObjects, "write" | "copy">;

/**
 * {@link SlotObjects} of `bucket` over Cloud Storage's JSON API, through
 * `objects` (the client an install builds over its credentials,
 * {@link stagingSlotObjects}; a test's over a fake endpoint).
 */
export function jsonApiSlotObjects(bucket: string, objects: SlotClient): SlotObjects {
  return {
    async save(key, bytes, opts) {
      await objects.write(bucket, key, bytes, {
        metadata: {
          contentType: opts.contentType,
          crc32c: opts.crc32c ?? crc32cBase64(bytes),
          ...(opts.cacheControl ? { cacheControl: opts.cacheControl } : {}),
        },
      });
    },
    async copy(from, to) {
      await objects.copy({ bucket, object: from }, { bucket, object: to });
    },
  };
}

/**
 * Epic #1872 — bring the slot `servedLocation` does not name level with the
 * build staging serves ({@link GcsSlotSync.level}), in `bucket`, through
 * `objects` ({@link stagingSlotObjects}).
 */
export async function levelIdleSlot(
  bucket: Bucket,
  servedLocation: string,
  objects: SlotObjects,
  opts: { readonly renew?: () => Promise<void> } = {},
): Promise<SlotSyncSummary> {
  // Review of #2054 — the lease is confirmed before the open deletes the
  // slot's manifest, as before every later change.
  const sync = await GcsSlotSync.open(
    bucket,
    servedLocation,
    objects,
    opts.renew ? { beforeChange: opts.renew } : {},
  );
  try {
    return await sync.level(opts.renew ? { renew: opts.renew } : {});
  } catch (e) {
    await sync.abort();
    throw e;
  }
}

/** A file a build took over unchanged from the served build it started from: its path and entry. */
export type CarriedFile = readonly [path: string, entry: StagedFileEntry];

/** A slot of a GCS staging bucket being synced to one build. */
export class GcsSlotSync {
  readonly #bucket: Bucket;
  /** The per-file writes and copies ({@link SlotObjects}). */
  readonly #objects: SlotObjects;
  readonly #location: string;
  readonly #previous: StagedManifest | null;
  /** #1881 — the slot staging serves now, and its manifest: what a kept file is copied from. */
  readonly #served: { readonly location: string; readonly manifest: StagedManifest } | null;
  /**
   * #1883 — what stopped syncs of this slot checkpointed (folded from
   * `<slot>.partial/`), when no manifest describes the slot: each file the
   * slot holds as they wrote it, with the runs that wrote those bytes, less
   * any this sync writes again (retracted before the write starts).
   */
  readonly #known = new Map<string, FoldedFile>();
  /** #1883 — the runs whose files the stopped syncs' checkpoints name. */
  readonly #partialRuns: readonly string[];
  /** #1883 — whether `<slot>.partial/` holds objects (to delete at the end). */
  #hasCheckpoints: boolean;
  /** #1883 — the next checkpoint object's number. */
  #nextCheckpoint: number;
  readonly #files = new Map<string, StagedFileEntry>();
  /**
   * #1883 — files a run of the build wrote whose bytes are in the slot and
   * no checkpoint names yet, with the chunk (epoch) they were taken in.
   */
  #unrecorded: {
    readonly path: string;
    readonly file: CheckpointedFile;
    readonly epoch: number;
  }[] = [];
  /** #1883 — writes in flight, with the chunk they were taken in. */
  readonly #inflight = new Map<Promise<void>, number>();
  /**
   * #1971 — the takes waiting for a write to end, woken one per write that
   * ends, and all at once when no write may start any more (a write failed,
   * the sync was given up or finished: {@link #wakeAllWaiters}). Not
   * `Promise.race` over the writes in flight: every race leaves a reaction
   * on each of the 200 writes until that write settles, so a write that
   * stays in flight while thousands of others end holds thousands of them
   * (379,306 reactions, 13 MB, after a 1,000-page Stage in the build-memory
   * test), and each write that ended woke every waiting take to race again
   * (about 1.8 ms of CPU per write with 200 takes waiting).
   */
  readonly #slotWaiters: (() => void)[] = [];
  /** #1883 — the chunk takes belong to now ({@link checkpoint} closes it). */
  #epoch = 0;
  /** #1883 — the one writer of checkpoint objects: each waits for the one before. */
  #writer: Promise<void> = Promise.resolve();
  /** #1883 — retractions waiting for the next checkpoint object, and that object's write. */
  #retracting: { readonly paths: string[]; readonly stored: Promise<void> } | null = null;
  #failure: Error | null = null;
  #written = 0;
  #unchanged = 0;
  #state: "open" | "finished" | "aborted" = "open";
  /**
   * Epic #1872 — the served build this sync starts from ({@link startFrom}):
   * the slot's build is that build except for what is taken or removed.
   * Null: every file of the build is handed over ({@link take}, {@link keep}).
   */
  #startedFrom: {
    readonly files: StagedManifest["files"];
    /** Its media and fonts: never carried over, never removed. */
    readonly assets: ReadonlySet<string>;
  } | null = null;
  /** With a served build to start from: its paths this build drops ({@link remove}). */
  readonly #removed = new Set<string>();
  /** With a served build to start from: its untouched files, once they are in the slot's list ({@link carryBaseOver}). */
  #carried: Promise<readonly CarriedFile[]> | null = null;
  /** The media and fonts the build references ({@link takeAsset}); the manifest names them. */
  readonly #assets = new Set<string>();

  private constructor(
    bucket: Bucket,
    objects: SlotObjects,
    location: string,
    previous: StagedManifest | null,
    served: { readonly location: string; readonly manifest: StagedManifest } | null,
    checkpoints: FoldedCheckpoints,
  ) {
    this.#bucket = bucket;
    this.#objects = objects;
    this.#location = location;
    this.#previous = previous;
    this.#served = served;
    for (const [path, file] of checkpoints.files) this.#known.set(path, file);
    this.#partialRuns = checkpoints.runs;
    this.#hasCheckpoints = checkpoints.objects > 0;
    this.#nextCheckpoint = checkpoints.next;
  }

  /**
   * Start syncing the slot `servedLocation` does not name: read its
   * manifest as the base of the diff, then delete it (see the module
   * comment). `objects` carries the per-file writes and copies
   * ({@link stagingSlotObjects}). `beforeChange` runs right before the
   * first change to the slot (its manifest's deletion) and may refuse it
   * by throwing: a levelling confirms it still holds the slot's lease.
   */
  static async open(
    bucket: Bucket,
    servedLocation: string | null,
    objects: SlotObjects,
    opts: { readonly beforeChange?: () => Promise<void> } = {},
  ): Promise<GcsSlotSync> {
    const location = stagingSlotLocation(nextStagingSlot(servedLocation));
    const manifestFile = bucket.file(stagedManifestKey(location));
    const previous = await readManifest(manifestFile);
    if (previous !== undefined) {
      await opts.beforeChange?.();
      await bucketWrite(bucket.name, () => manifestFile.delete({ ignoreNotFound: true }));
    }
    // #1883 — no manifest: a sync stopped halfway; its checkpoints say what
    // its build wrote. A slot with a manifest has none (finish deletes them
    // before it writes the manifest).
    const checkpoints =
      previous === undefined ? await readCheckpoints(bucket, location) : NO_CHECKPOINTS;
    // #1881 — the served slot's manifest: an incremental Stage keeps files
    // from the build it describes.
    const servedManifest =
      servedLocation === null
        ? undefined
        : await readManifest(bucket.file(stagedManifestKey(servedLocation)));
    return new GcsSlotSync(
      bucket,
      objects,
      location,
      previous ?? null,
      servedLocation !== null && servedManifest
        ? { location: servedLocation, manifest: servedManifest }
        : null,
      checkpoints,
    );
  }

  /** #1883 — the runs of stopped syncs whose files this slot still holds (their checkpoints'). */
  get partialRuns(): readonly string[] {
    return this.#partialRuns;
  }

  /**
   * #1883 — take `path` over from a stopped sync of this slot: its bytes
   * are here already, written by run `runId` (the run whose record row
   * keeps the page), so nothing is written. Bytes another run wrote there
   * are never taken over under this run's record. Second review of #1883 —
   * a later run that wrote the same bytes again (the sample check, a page
   * an observer needed, a script two runs' pages share) adds itself to the
   * runs that wrote them: either run's record keeps the file.
   */
  async keepTaken(path: string, runId: string): Promise<StagedFileEntry> {
    const known = this.#known.get(path);
    if (known === undefined || !known.runs.includes(runId)) {
      throw new Error(
        known === undefined
          ? `staging slot: the build record keeps ${path} from the stopped Stage ${runId}, but no checkpoint of its slot names it. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`
          : `staging slot: the build record keeps ${path} from the stopped Stage ${runId}, but the slot holds what Stage ${known.runs.join(", ")} wrote there. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
      );
    }
    const entry = { type: known.type, hash: known.hash };
    await this.take(path, entry, async () => {
      throw new Error(`staging slot: ${path} of a stopped Stage was to be written again`);
    });
    return entry;
  }

  /** #1883 — the bytes of `path` in the slot being filled (a file kept from a stopped sync). */
  async bytesHere(path: string): Promise<Buffer> {
    return (await this.#bucket.file(stagedFileKey(this.#location, path)).download())[0];
  }

  /**
   * #1883 — close the build's chunk and checkpoint the one before it: the
   * files of earlier chunks are written and named in one new object under
   * `<slot>.partial/` (the build commits that chunk's record after this),
   * while the closed chunk's writes run on behind the build. `final` waits
   * for every write and names them all (the build's last record rows).
   */
  async checkpoint(opts: { readonly final?: boolean } = {}): Promise<void> {
    if (this.#state !== "open") throw new Error(`slot sync is ${this.#state}`);
    const closed = this.#epoch;
    this.#epoch += 1;
    const through = opts.final ? closed : closed - 1;
    await Promise.all([...this.#inflight].filter(([, e]) => e <= through).map(([p]) => p));
    if (this.#failure) throw this.#failure;
    const due = this.#unrecorded.filter((u) => u.epoch <= through);
    if (due.length === 0) return;
    this.#unrecorded = this.#unrecorded.filter((u) => u.epoch > through);
    await this.#store({
      version: 2,
      files: Object.fromEntries(due.map((u) => [u.path, u.file])),
      retract: [],
    });
  }

  /** #1883 — write the next checkpoint object, after every one before it. */
  #store(checkpoint: CheckpointObject): Promise<void> {
    const n = this.#nextCheckpoint;
    this.#nextCheckpoint += 1;
    this.#hasCheckpoints = true;
    const stored = this.#writer.then(() =>
      bucketWrite(this.#bucket.name, () =>
        this.#bucket.file(checkpointKey(this.#location, n)).save(JSON.stringify(checkpoint), {
          contentType: "application/json",
          resumable: false,
          metadata: { cacheControl: "no-store" },
        }),
      ),
    );
    this.#writer = stored.catch(() => {});
    return stored;
  }

  /**
   * #1883 — stop naming `path` in the checkpoints before its bytes change:
   * retractions wait together for the next object, so a build that writes
   * many such files writes one object, not one per file.
   */
  #retract(path: string): Promise<void> {
    if (this.#retracting !== null) {
      this.#retracting.paths.push(path);
      return this.#retracting.stored;
    }
    const paths = [path];
    const stored = this.#writer.then(() => {
      // Later retractions join a new object from here on.
      this.#retracting = null;
      return this.#store({ version: 2, files: {}, retract: paths });
    });
    this.#retracting = { paths, stored };
    return stored;
  }

  /** #1881 — the run of the build staging serves now (whose files {@link keep} takes over); null: none. */
  get servedRunId(): string | null {
    return this.#served?.manifest.runId ?? null;
  }

  /** #1881 — the served build's entry for `path` (its type and the provider's hash of it). */
  servedEntry(path: string): StagedFileEntry {
    const entry = this.#served?.manifest.files[path];
    if (!this.#served || entry === undefined) {
      throw new Error(
        `staging slot: the build record keeps ${path}, but the build staging serves does not list it. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
      );
    }
    return entry;
  }

  /**
   * Epic #1872 — the provider's hash of `path` in the build staging serves,
   * or null when that build has no such path (or there is none).
   */
  servedHash(path: string): string | null {
    const files = this.#served?.manifest.files;
    return files && Object.hasOwn(files, path) ? (files[path]?.hash ?? null) : null;
  }

  /**
   * Epic #1872 — with a served build to start from ({@link startFrom}): the
   * bytes it has at `path`, null when it lists none.
   */
  async readServed(path: string): Promise<Buffer | null> {
    if (this.#startedFrom === null) {
      throw new Error(
        `staging slot: ${path} of the served build was asked, but the build names no base`,
      );
    }
    return Object.hasOwn(this.#startedFrom.files, path) ? this.servedBytes(path) : null;
  }

  /** #1881 — the bytes of `path` in the served build (a provider that lacks them asks). */
  async servedBytes(path: string): Promise<Buffer> {
    const served = this.#served;
    if (!served) throw new Error(`staging slot: no served build to read ${path} from`);
    return (await this.#bucket.file(stagedFileKey(served.location, path)).download())[0];
  }

  /**
   * #1881 — take `path` over from the build staging serves: nothing when the
   * slot being filled holds the same bytes, else a server-side copy (no
   * byte passes the admin).
   */
  async keep(path: string): Promise<StagedFileEntry> {
    const entry = this.servedEntry(path);
    const served = this.#served as { readonly location: string };
    await this.#takeKey(path, entry, (key) =>
      this.#objects.copy(stagedFileKey(served.location, path), key),
    );
    return entry;
  }

  /**
   * Take `path` with these bytes: written as one object of type
   * `opts.contentType` (with the CRC32C Cloud Storage checks) when the slot
   * holds other bytes, else only recorded. The put path of every build;
   * {@link take} with the write done by {@link SlotObjects}.
   */
  async takeBytes(
    path: string,
    entry: StagedFileEntry,
    bytes: Uint8Array,
    opts: SlotWriteOptions,
    writtenBy?: string,
  ): Promise<void> {
    await this.#takeKey(path, entry, (key) => this.#objects.save(key, bytes, opts), writtenBy);
  }

  /** {@link take} whose write gets the object's key ({@link SlotObjects}) instead of a library file. */
  async #takeKey(
    path: string,
    entry: StagedFileEntry,
    write: (key: string) => Promise<void>,
    writtenBy?: string,
  ): Promise<void> {
    if (this.#carried !== null) {
      throw new Error(
        `staging slot: ${path} arrived after the base's files were carried over; a file of the build comes before that`,
      );
    }
    this.#removed.delete(path);
    await this.#takeWith(path, entry, write, writtenBy);
  }

  /**
   * Epic #1872 — make the slot's build the build staging serves, except for
   * what is taken or removed after this call: the caller hands over only
   * what changed, not one call per file of the site. Before the first file.
   *
   * @returns false when staging serves no build of run `runId`, or one
   *   staged before manifests named their assets (the sync could not tell
   *   that build's files from its media); the caller then hands over every
   *   file.
   */
  startFrom(runId: string): boolean {
    if (this.#state !== "open") throw new Error(`slot sync is ${this.#state}`);
    if (this.#startedFrom !== null || this.#files.size > 0) {
      throw new Error("staging slot: a build names its base once, before its first file");
    }
    const served = this.#served?.manifest;
    if (!served || served.runId !== runId || served.assets === undefined) return false;
    this.#startedFrom = { files: served.files, assets: new Set(served.assets) };
    return true;
  }

  /**
   * With a served build to start from ({@link startFrom}): `path` is not
   * part of this build. Only a file that build wrote: its media and fonts
   * come and go with the build's references ({@link takeAsset}). A path
   * taken after its removal is part of the build again; a path removed
   * after it was taken is refused (its bytes may be in the slot already).
   */
  remove(path: string): void {
    if (this.#state !== "open") throw new Error(`slot sync is ${this.#state}`);
    const from = this.#startedFrom;
    if (from === null) {
      throw new Error(
        `staging slot: ${path} was to be removed, but the build names no base it could be removed from`,
      );
    }
    if (this.#carried !== null) {
      throw new Error(`staging slot: ${path} was removed after the base's files were carried over`);
    }
    if (!Object.hasOwn(from.files, path)) {
      throw new Error(
        `staging slot: ${path} was to be removed, but the build staging serves does not list it. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
      );
    }
    if (from.assets.has(path)) {
      throw new Error(
        `staging slot: ${path} was to be removed, but it is a media file or font the served build references, not a file a build writes. A build's references say which of those it has.`,
      );
    }
    if (this.#files.has(path)) {
      throw new Error(`staging slot: ${path} was written to the build and then removed`);
    }
    if (this.#removed.has(path)) throw new Error(`staging slot: ${path} was removed twice`);
    this.#removed.add(path);
  }

  /**
   * Take a media file or font the build references (not a file it wrote).
   * The manifest names these apart: a later build that starts from this one
   * takes its own references, so one this build no longer names is gone
   * from that build without anyone removing it.
   *
   * Where the served build this one starts from has a file of its own at
   * `path`, the build must have removed that file (the path is the asset's
   * now); a file it took over cannot also be an asset.
   */
  async takeAsset(
    path: string,
    entry: StagedFileEntry,
    write: (destination: File) => Promise<void>,
  ): Promise<void> {
    const from = this.#startedFrom;
    if (
      from !== null &&
      !this.#files.has(path) &&
      Object.hasOwn(from.files, path) &&
      !from.assets.has(path) &&
      !this.#removed.has(path)
    ) {
      throw new Error(
        `staging slot: ${path} is both a file the build took over from the served build and a media file or font it references. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
      );
    }
    this.#assets.add(path);
    await this.take(path, entry, write);
  }

  /**
   * With a served build to start from ({@link startFrom}): put its files
   * that this build neither wrote nor removed into the slot's list, once,
   * after the build's last file and last asset. A file the slot being filled
   * already holds costs nothing; one it lacks or holds with other bytes is
   * copied from the served slot, server-side. The Stage before this one
   * levelled this slot with its build ({@link level}), so usually there are
   * none; a levelling cut off left no manifest here, and then every carried
   * file is copied. The served build's media and fonts are not carried: the build
   * took the ones it references ({@link takeAsset}).
   *
   * One pass over the served manifest in memory, no request per file: both
   * manifests were read when the sync opened.
   *
   * @returns the files carried over, for a provider that names every file
   *   of a build (Hosting); empty for a build that hands over every file.
   */
  carryBaseOver(): Promise<readonly CarriedFile[]> {
    // Asked twice (the publisher, then finish): carried once.
    this.#carried ??= this.#carryBaseOver();
    return this.#carried;
  }

  async #carryBaseOver(): Promise<readonly CarriedFile[]> {
    if (this.#state !== "open") throw new Error(`slot sync is ${this.#state}`);
    const from = this.#startedFrom;
    const served = this.#served;
    if (from === null || served === null) return [];
    const carried: CarriedFile[] = [];
    for (const [path, entry] of Object.entries(from.files)) {
      if (this.#files.has(path) || this.#removed.has(path) || from.assets.has(path)) continue;
      carried.push([path, entry]);
      await this.#takeWith(path, entry, (key) =>
        this.#objects.copy(stagedFileKey(served.location, path), key),
      );
    }
    return carried;
  }

  /** Whether the build names `path` (a file taken so far, or carried over). */
  has(path: string): boolean {
    return this.#files.has(path);
  }

  /** The paths the build names so far (after {@link carryBaseOver}: every path of the build). */
  paths(): IterableIterator<string> {
    return this.#files.keys();
  }

  /** The slot being filled. */
  get location(): string {
    return this.#location;
  }

  /** Whether `path` with `hash` must be written (the slot holds something else, or nothing). */
  needs(path: string, hash: string): boolean {
    const base = this.#previous ? this.#previous.files[path] : this.#known.get(path);
    return base?.hash !== hash;
  }

  /**
   * Take `path`: write it with `write` when the slot holds other bytes,
   * otherwise only record it. `write` gets the object to write. Writes run
   * {@link SLOT_PARALLEL_WRITES} at a time: this resolves once the write is
   * queued, and waits only while that many are running, so a caller that
   * streams a whole build (the first Stage after the update) is never held
   * to one upload at a time. A failed write fails {@link finish}.
   *
   * @param writtenBy #1883 — the run whose build wrote the file (a file of
   *   the build, not one kept from another): its next checkpoint names it,
   *   so a Stage continuing that run keeps it. Bytes the slot holds already
   *   are named too: the checkpoints then name both runs for them.
   */
  async take(
    path: string,
    entry: StagedFileEntry,
    write: (destination: File) => Promise<void>,
    writtenBy?: string,
  ): Promise<void> {
    if (this.#carried !== null) {
      throw new Error(
        `staging slot: ${path} arrived after the base's files were carried over; a file of the build comes before that`,
      );
    }
    // A path the build removed and then wrote is part of the build again,
    // with the bytes written (a deleted page's path that a site file takes:
    // the build names its pages' removals before it writes the site files).
    this.#removed.delete(path);
    await this.#take(path, entry, write, writtenBy);
  }

  /** {@link take}, also for the base's files as they are carried over. */
  async #take(
    path: string,
    entry: StagedFileEntry,
    write: (destination: File) => Promise<void>,
    writtenBy?: string,
  ): Promise<void> {
    await this.#takeWith(path, entry, (key) => write(this.#bucket.file(key)), writtenBy);
  }

  /** {@link #take} with a write that gets the object's key. */
  async #takeWith(
    path: string,
    entry: StagedFileEntry,
    write: (key: string) => Promise<void>,
    writtenBy?: string,
  ): Promise<void> {
    if (this.#state !== "open") throw new Error(`slot sync is ${this.#state}`);
    if (this.#files.has(path)) throw new Error(`staging slot: ${path} was taken twice`);
    this.#files.set(path, entry);
    const epoch = this.#epoch;
    const recorded = (): void => {
      if (writtenBy !== undefined)
        this.#unrecorded.push({ path, file: { ...entry, run: writtenBy }, epoch });
    };
    if (!this.needs(path, entry.hash)) {
      this.#unchanged += 1;
      recorded();
      return;
    }
    // #1883 — a file a checkpoint names is written over: the checkpoints
    // stop naming it before its bytes may change (one object for all the
    // retractions that wait together).
    const retracted = this.#known.delete(path) ? this.#retract(path) : null;
    // #1971 review — this take may stop below before its write chains on the
    // retraction, and a retraction that fails must still fail the sync, not
    // go unhandled.
    retracted?.catch((e: unknown) => this.#fail(e));
    while (
      this.#inflight.size >= SLOT_PARALLEL_WRITES &&
      this.#state === "open" &&
      this.#failure === null
    )
      await new Promise<void>((resolve) => this.#slotWaiters.push(resolve));
    // Again after the wait: the sync may have been given up meanwhile, and a
    // write started now would land after abort() returned.
    if (this.#state !== "open") throw new Error(`slot sync is ${this.#state}`);
    if (this.#failure) throw this.#failure;
    const key = stagedFileKey(this.#location, path);
    // #1877 — at the bucket's pace, retried when Cloud Storage says later.
    const running: Promise<void> = (retracted ?? Promise.resolve())
      .then(() => bucketWrite(this.#bucket.name, () => write(key)))
      .then(
        () => {
          this.#written += 1;
          recorded();
        },
        (e: unknown) => this.#fail(e),
      )
      .finally(() => {
        this.#inflight.delete(running);
        this.#slotWaiters.shift()?.();
      });
    this.#inflight.set(running, epoch);
  }

  /** A write failed: the sync fails, and no waiting take may start one. */
  #fail(e: unknown): void {
    this.#failure ??= e instanceof Error ? e : new Error(String(e));
    this.#wakeAllWaiters();
  }

  /**
   * #1971 review — wake every waiting take once no write may start any more.
   * A write that ends wakes one take; a take that then stops (the sync
   * failed, was given up or finished) would not pass that on, and with more
   * takes waiting than writes in flight the rest would wait for good.
   */
  #wakeAllWaiters(): void {
    for (const wake of this.#slotWaiters.splice(0)) wake();
  }

  /**
   * #1877 — give the sync up: no write starts any more, and this resolves
   * once every write in flight ended (their failures no longer matter). The
   * slot keeps no manifest, so nothing serves it, and the Stage that gives
   * up releases its staging publication lease only after this: the next
   * Stage refills the same slot, and a write of this one landing after that
   * would mix the two builds.
   */
  async abort(): Promise<void> {
    if (this.#state === "finished") return;
    this.#state = "aborted";
    this.#wakeAllWaiters();
    await Promise.allSettled(this.#inflight.keys());
    await this.#writer;
  }

  /**
   * Delete what the build no longer has, then write the manifest that makes
   * the slot complete. Only after this may the slot be served.
   */
  async finish(args: {
    runId: string;
    pageUrlStyle: "directory" | "no-extension";
    /** #1454 — the headers of the build's pages. */
    siteHeaders: SiteHeaderSet | null;
  }): Promise<SlotSyncSummary> {
    if (this.#state !== "open") throw new Error(`slot sync is ${this.#state}`);
    // A build that starts from the served one: what nobody wrote or removed
    // is the base's (a caller that needs the list first has carried it over).
    await this.carryBaseOver();
    return this.#complete({
      version: 1,
      runId: args.runId,
      pageUrlStyle: args.pageUrlStyle,
      files: Object.fromEntries([...this.#files].sort(([a], [b]) => (a < b ? -1 : 1))),
      ...(args.siteHeaders ? stagedHeaderFields(args.siteHeaders) : {}),
      // Epic #1872 — always written, also when empty: it is what lets the
      // next Stage start from this build.
      assets: [...this.#assets].sort(),
    });
  }

  /**
   * Epic #1872 — make this slot (the one staging does not serve) a twin of
   * the build staging serves, right after a Stage was recorded
   * (deploy-trigger.ts `levelIdleSlot`): copy server-side exactly the files
   * whose hash differs from what this slot holds, delete what that build
   * does not have, and write its manifest here, the same run's. The next
   * Stage fills this slot and then finds it identical but for its own
   * changes: no carry-over copies on its path, also right after a Stage
   * that rebuilt every page (the 0.12.38-rc.1 cloud test measured 54.6 s
   * for those copies on a one-page Stage).
   *
   * The slot's manifest was deleted when this sync opened, as for any sync:
   * a levelling cut off midway leaves the slot without one, and the next
   * Stage reads it as not levelled and copies what it needs, as before.
   *
   * @param opts.renew keeps the slot's lease while the copies run (called
   *   between files at most every `renewEveryMs`).
   */
  async level(
    opts: {
      readonly renew?: () => Promise<void>;
      readonly renewEveryMs?: number;
      readonly now?: () => number;
    } = {},
  ): Promise<SlotSyncSummary> {
    if (this.#state !== "open") throw new Error(`slot sync is ${this.#state}`);
    const served = this.#served;
    if (served === null) {
      throw new Error(
        "staging slot: there is no served build (with a manifest) to bring the other slot level with",
      );
    }
    if (this.#files.size > 0 || this.#startedFrom !== null) {
      throw new Error("staging slot: a slot is levelled with the served build, not built into");
    }
    // Review of #2054 — the slot's lease is renewed through the whole
    // levelling: the copies, the deletes and the manifest, which is written
    // only after a renewal confirmed the slot is still this levelling's.
    const lease = slotLease(opts.renew, opts.renewEveryMs ?? 30_000, opts.now ?? Date.now);
    // Still this levelling's slot after the reads that opened it: checked
    // before the first copy, and the renewals count from here.
    await lease.confirm();
    for (const [path, entry] of Object.entries(served.manifest.files)) {
      await this.#takeWith(path, entry, (key) =>
        this.#objects.copy(stagedFileKey(served.location, path), key),
      );
      await lease.beat();
      if (this.#failure) break;
    }
    for (const asset of served.manifest.assets ?? []) this.#assets.add(asset);
    return this.#complete(served.manifest, lease);
  }

  /**
   * Wait for every write, delete what `manifest` does not list, write
   * `manifest`: the slot is complete. `lease` (a levelling's): renewed
   * between the steps and before every delete, and confirmed right before
   * the manifest; a lease that is gone stops it there, without a manifest.
   */
  async #complete(manifest: StagedManifest, lease: SlotLease = NO_LEASE): Promise<SlotSyncSummary> {
    this.#state = "finished";
    this.#wakeAllWaiters();
    await Promise.all(this.#inflight.keys());
    await this.#writer;
    if (this.#failure) {
      throw new Error(
        `the staging slot ${this.#location} could not be written (${this.#failure.message}); staging keeps serving the previous build. Stage again.`,
      );
    }
    await lease.beat();
    const stale = await this.#stale();
    await runBatched(stale, PARALLEL_DELETES, async (o) => {
      await lease.beat();
      await bucketWrite(this.#bucket.name, () => o.delete({ ignoreNotFound: true }));
    });
    // #1883 — the slot is complete: its checkpoints (a stopped sync's, or
    // this one's) go before the manifest says so, so a slot with a manifest
    // never has checkpoints a later sync would trust.
    if (this.#hasCheckpoints) await deleteCheckpoints(this.#bucket, this.#location, lease);
    await lease.confirm();
    await bucketWrite(this.#bucket.name, () =>
      this.#bucket.file(stagedManifestKey(this.#location)).save(JSON.stringify(manifest), {
        contentType: "application/json",
        metadata: { cacheControl: "no-store" },
      }),
    );

    return {
      location: this.#location,
      written: this.#written,
      unchanged: this.#unchanged,
      deleted: stale.length,
    };
  }

  /**
   * The objects of the slot the new build does not list. #1877 — with a
   * base manifest the slot holds exactly what it lists (a sync that stopped
   * halfway deleted it first, see the module comment), so they are the
   * base's paths the build dropped, and the slot is not listed. Without one
   * the slot is listed: the previous manifest's leftovers and whatever a
   * stopped sync wrote.
   */
  async #stale(): Promise<File[]> {
    if (this.#previous !== null) {
      return Object.keys(this.#previous.files)
        .filter((path) => !this.#files.has(path))
        .map((path) => this.#bucket.file(stagedFileKey(this.#location, path)));
    }
    const prefix = `${this.#location}/`;
    const [objects] = await this.#bucket.getFiles({ prefix });
    return objects.filter((o) => !this.#files.has(o.name.slice(prefix.length)));
  }
}

/** #1883 — a file a checkpoint names: its type, the provider's hash, and the run that wrote it. */
const checkpointedFileSchema = z
  .object({
    type: z.string().min(1).max(200),
    hash: z.string().min(1).max(200),
    run: z.string().uuid(),
  })
  .strict();
type CheckpointedFile = z.infer<typeof checkpointedFileSchema>;

/**
 * Second review of #1883 — a file as the checkpoints, folded, name it: its
 * type, the provider's hash, and every run that wrote those bytes (oldest
 * first). A run that wrote other bytes there retracted the file first.
 */
interface FoldedFile {
  readonly type: string;
  readonly hash: string;
  readonly runs: readonly string[];
}

/**
 * #1883 — one checkpoint object: files a chunk of the build wrote, or the
 * files the sync is about to write over (`retract`), which the checkpoints
 * before it named.
 */
const checkpointObjectSchema = z
  .object({
    version: z.literal(2),
    files: z.record(z.string(), checkpointedFileSchema),
    retract: z.array(z.string()),
  })
  .strict();
type CheckpointObject = z.infer<typeof checkpointObjectSchema>;

/** #1883 — a slot's checkpoints, folded in order. */
interface FoldedCheckpoints {
  readonly files: ReadonlyMap<string, FoldedFile>;
  readonly runs: readonly string[];
  /** How many objects there were. */
  readonly objects: number;
  /** The number the next object gets. */
  readonly next: number;
}

const NO_CHECKPOINTS: FoldedCheckpoints = { files: new Map(), runs: [], objects: 0, next: 0 };

/** The prefix a slot's checkpoint objects sit under (next to its manifest, outside its files). */
function checkpointPrefix(location: string): string {
  return `${location}.partial/`;
}

/** Storage key of a slot's checkpoint object `n` (zero-padded: listed in order). */
function checkpointKey(location: string, n: number): string {
  return `${checkpointPrefix(location)}${String(n).padStart(10, "0")}.json`;
}

/**
 * A slot's checkpoints, folded in order. One this release cannot read
 * makes the slot's checkpoints unusable: nothing is kept from them.
 */
async function readCheckpoints(bucket: Bucket, location: string): Promise<FoldedCheckpoints> {
  const [objects] = await bucket.getFiles({ prefix: checkpointPrefix(location) });
  if (objects.length === 0) return NO_CHECKPOINTS;
  const sorted = [...objects].sort((a, b) => (a.name < b.name ? -1 : 1));
  const files = new Map<string, FoldedFile>();
  let next = 0;
  for (const object of sorted) {
    const n = Number(object.name.slice(checkpointPrefix(location).length, -".json".length));
    if (Number.isInteger(n)) next = Math.max(next, n + 1);
    const parsed = checkpointObjectSchema.safeParse(
      JSON.parse((await object.download())[0].toString("utf8")),
    );
    if (!parsed.success) return { files: new Map(), runs: [], objects: objects.length, next };
    for (const path of parsed.data.retract) files.delete(path);
    for (const [path, file] of Object.entries(parsed.data.files)) {
      const was = files.get(path);
      files.set(
        path,
        was !== undefined && was.hash === file.hash && was.type === file.type
          ? { ...was, runs: was.runs.includes(file.run) ? was.runs : [...was.runs, file.run] }
          : { type: file.type, hash: file.hash, runs: [file.run] },
      );
    }
  }
  const runs = [...new Set([...files.values()].flatMap((f) => f.runs))].sort();
  return { files, runs, objects: objects.length, next };
}

/** Delete a slot's checkpoint objects. */
async function deleteCheckpoints(
  bucket: Bucket,
  location: string,
  lease: SlotLease = NO_LEASE,
): Promise<void> {
  const [objects] = await bucket.getFiles({ prefix: checkpointPrefix(location) });
  await runBatched(objects, PARALLEL_DELETES, async (o) => {
    await lease.beat();
    await bucketWrite(bucket.name, () => o.delete({ ignoreNotFound: true }));
  });
}

/**
 * A levelling's hold on its slot's lease ({@link GcsSlotSync.level}):
 * `beat` renews it once `every` ms passed since the last renewal (callers
 * at once share one renewal), `confirm` renews it now. A renewal that
 * failed fails every later call: once the lease is gone, nothing more is
 * deleted or written.
 */
interface SlotLease {
  beat(): Promise<void>;
  confirm(): Promise<void>;
}

/** A sync that holds no lease of its own (a Stage's: its run holds the slot). */
const NO_LEASE: SlotLease = { beat: async () => undefined, confirm: async () => undefined };

function slotLease(
  renew: (() => Promise<void>) | undefined,
  every: number,
  now: () => number,
): SlotLease {
  if (!renew) return NO_LEASE;
  let renewed = now();
  let running: Promise<void> | null = null;
  let lost: unknown = null;
  const renewNow = (): Promise<void> => {
    if (lost !== null) return Promise.reject(lost);
    running ??= renew()
      .then(
        () => {
          renewed = now();
        },
        (e: unknown) => {
          lost = e;
          throw e;
        },
      )
      .finally(() => {
        running = null;
      });
    return running;
  };
  return {
    beat: () => (lost !== null || now() - renewed >= every ? renewNow() : Promise.resolve()),
    confirm: renewNow,
  };
}

/** A slot's manifest, or undefined when it has none (or one this release cannot read). */
async function readManifest(file: File): Promise<StagedManifest | undefined> {
  const [exists] = await file.exists();
  if (!exists) return undefined;
  const parsed = stagedManifestSchema.safeParse(
    JSON.parse((await file.download())[0].toString("utf8")),
  );
  // A manifest this release cannot read is no base: everything is written.
  return parsed.success ? parsed.data : undefined;
}

/** A staging bucket and the client its slots' per-file traffic goes through. */
export interface StagingSlotStorage {
  readonly bucket: Bucket;
  readonly slotClient: SlotClient;
}

let storageForTests: StagingSlotStorage | null = null;

/**
 * Test seam — the bucket {@link stagingBucket} returns and the client
 * {@link stagingSlotObjects} writes through (the JSON API client over a
 * fake endpoint, `__tests__/fixtures/fake-slot-client.ts`); null restores
 * the real ones.
 */
export function setStagingBucketForTests(storage: StagingSlotStorage | null): void {
  storageForTests = storage;
}

/**
 * The per-file writes and copies of a slot of `bucket` ({@link SlotObjects}):
 * Cloud Storage's JSON API through `deps`. An install's are the admin's own
 * service account from the metadata server, as for the pipeline's run store
 * (install-backend.ts): staging slots exist only on Google Cloud installs,
 * whose admin runs on Cloud Run. A test's client comes from
 * {@link setStagingBucketForTests}.
 */
export function stagingSlotObjects(bucket: Bucket, deps: GcsDeps = defaultGcsDeps()): SlotObjects {
  return jsonApiSlotObjects(bucket.name, storageForTests?.slotClient ?? gcsObjects(deps));
}

/** The private staging bucket the admin's env names. */
export async function stagingBucket(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Bucket> {
  if (storageForTests) return storageForTests.bucket;
  const name = env[STAGING_BUCKET_ENV];
  if (!name) {
    throw new Error(
      `${STAGING_BUCKET_ENV} is not set on the admin service — the staged site is mirrored into the private staging bucket for the staging gateway (#1330). Next step: run \`cms-provision upgrade\` (it creates the bucket and sets the variable), then Stage again.`,
    );
  }
  const { Storage } = await import("@google-cloud/storage");
  return new Storage().bucket(name);
}

/**
 * #1550 — the files of the staged build `runId` in its slot `location`
 * (`_slots/a`), from the slot's manifest: what the staging gateway serves
 * and what Publish live of that build ships. Throws when the slot has no
 * manifest (a Stage is resyncing it) or holds another run (a later Stage
 * replaced it): the next step is a new Stage.
 */
export async function stagedSlotFiles(location: string, runId: string): Promise<Set<string>> {
  return new Set(
    Object.keys((await readStagedSlotManifest(await stagingBucket(), location, runId)).files),
  );
}

/**
 * The manifest of staged build `runId` in its slot `location` of `bucket`:
 * every file with its type and hash. #1877 — what a GCS Publish live copies
 * from. Throws, with "Stage again", as {@link stagedSlotFiles}.
 */
export async function readStagedSlotManifest(
  bucket: Bucket,
  location: string,
  runId: string,
): Promise<StagedManifest> {
  const file = bucket.file(stagedManifestKey(location));
  const [exists] = await file.exists();
  if (!exists) {
    throw new Error(
      `the staging slot ${location} has no manifest (a Stage is resyncing it), so the files of build ${runId} cannot be read. Stage again.`,
    );
  }
  let parsed: ReturnType<typeof stagedManifestSchema.safeParse>;
  try {
    parsed = stagedManifestSchema.safeParse(
      JSON.parse((await file.download())[0].toString("utf8")),
    );
  } catch (e) {
    throw new StagedRunError(
      `the manifest of staging slot ${location} is not JSON (${e instanceof Error ? e.message : String(e)}), so build ${runId} cannot be read. Stage again.`,
    );
  }
  if (!parsed.success) {
    throw new StagedRunError(
      `the manifest of staging slot ${location} is not a staged-build manifest (${parsed.error.issues[0]?.message ?? "invalid"}), so build ${runId} cannot be read. Stage again.`,
    );
  }
  const manifest = parsed.data;
  if (manifest.runId !== runId) {
    throw new Error(
      `the staging slot ${location} holds build ${manifest.runId}, not ${runId}: a later Stage replaced it. Stage again.`,
    );
  }
  return manifest;
}
