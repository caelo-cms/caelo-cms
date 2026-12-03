// SPDX-License-Identifier: MPL-2.0

/**
 * Cloud Storage buckets in memory, with the File and Bucket calls the GCS
 * static publisher makes (exists, download, getMetadata, save, copy,
 * delete, upload, createWriteStream, getFiles). A test hands them to the
 * publisher by mocking `@google-cloud/storage`'s `Storage` so
 * `bucket(name)` returns one.
 *
 * #1877 — every call is counted as the request it would be
 * ({@link MockBucket.requests}), writes take `latencyMs` so the writes the
 * publisher keeps in flight overlap as they would against Cloud Storage,
 * and the most writes in flight at once is kept ({@link MockBucket.peakWrites}).
 * The options of every upload are kept too: a single-request upload says
 * `resumable: false`. As Cloud Storage does, an upload that sends a
 * `crc32c` the body does not have is refused (400), and a copy answers with
 * the copy's CRC32C (`resource.crc32c`). Status codes pushed on
 * {@link MockBucket.faults} are answered, one per write, before any write
 * succeeds (a 429 under load).
 */

import { Writable } from "node:stream";
import { crc32cBase64 } from "../../deploy/crc32c.js";

/** Options an upload was given, as the publisher passes them. */
interface UploadOptions {
  contentType?: string;
  resumable?: boolean;
  validation?: boolean | string;
  metadata?: { cacheControl?: string; crc32c?: string };
}

/** One object of a {@link MockBucket}; `body` and `metadata` are what was stored. */
export interface MockFile {
  name: string;
  body?: Buffer;
  metadata?: Record<string, unknown>;
  exists: () => Promise<[boolean]>;
  download: () => Promise<[Buffer]>;
  getMetadata: () => Promise<[Record<string, unknown>]>;
  save: (body: Buffer | string, opts?: UploadOptions) => Promise<void>;
  createWriteStream: (opts?: UploadOptions) => Writable;
  copy: (
    dest: MockFile,
    opts?: { contentType?: string; metadata?: { cacheControl?: string } },
  ) => Promise<[MockFile, { resource: { crc32c: string } }]>;
  delete: (opts?: { ignoreNotFound?: boolean }) => Promise<void>;
}

/** The requests a bucket answered, by call. */
export interface MockRequests {
  exists: number;
  download: number;
  getMetadata: number;
  /** Object writes: `save`, a write stream, `upload`. One request each with `resumable: false`. */
  upload: number;
  /** Server-side copies into this bucket. */
  copy: number;
  delete: number;
  /** `getFiles` calls (a listing; one request per 1,000 objects in Cloud Storage). */
  list: number;
}

/** A bucket: its objects by name, and the calls the publisher makes on it. */
export interface MockBucket {
  name: string;
  files: Map<string, MockFile>;
  file: (key: string) => MockFile;
  upload: (absolutePath: string, opts: { destination: string } & UploadOptions) => Promise<void>;
  getFiles: (opts?: { prefix?: string }) => Promise<[MockFile[]]>;
  /** #1877 — the requests answered so far. */
  readonly requests: MockRequests;
  /** #1877 — the options of every upload, in order. */
  readonly uploadOptions: UploadOptions[];
  /** #1877 — the most writes (uploads, copies) in flight at once. */
  peakWrites: number;
  /** #1877 — how long each write takes. */
  latencyMs: number;
  /** #1877 — statuses the next writes fail with, one each, in order. */
  readonly faults: number[];
  /** #1877 — runs before every write (holds a Publish live mid-release in a test). */
  beforeWrite: (() => Promise<void>) | null;
}

/** #1877 — the writes of `bucket` running right now. */
export function writesInFlight(bucket: MockBucket): number {
  return inFlightOf.get(bucket)?.n ?? 0;
}

/** The error the storage library throws for an HTTP status. */
function apiError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const inFlightOf = new WeakMap<MockBucket, { n: number }>();

/** Run one write of `bucket`, counted in flight from its start to its end. */
async function asWrite(bucket: MockBucket, run: () => void): Promise<void> {
  const inFlight = inFlightOf.get(bucket);
  if (!inFlight) throw new Error(`bucket ${bucket.name} was not made by makeBucket`);
  inFlight.n += 1;
  bucket.peakWrites = Math.max(bucket.peakWrites, inFlight.n);
  try {
    await bucket.beforeWrite?.();
    if (bucket.latencyMs > 0) await Bun.sleep(bucket.latencyMs);
    const fault = bucket.faults.shift();
    if (fault !== undefined) throw apiError(fault, `fake ${bucket.name}: HTTP ${fault}`);
    run();
  } finally {
    inFlight.n -= 1;
  }
}

/** A handle on object `key` of `bucket`, stored or not (as `bucket.file(key)` gives one). */
export function makeFile(bucket: MockBucket, key: string): MockFile {
  // Cloud Storage keeps every object's CRC32C, sent along or not.
  const store = (body: Buffer, opts?: UploadOptions) => {
    bucket.files.set(key, {
      ...f,
      body,
      metadata: { contentType: opts?.contentType, ...opts?.metadata, crc32c: crc32cBase64(body) },
    });
  };
  const f: MockFile = {
    name: key,
    exists: () => {
      bucket.requests.exists += 1;
      return Promise.resolve([bucket.files.has(key)]);
    },
    download: () => {
      bucket.requests.download += 1;
      const cached = bucket.files.get(key);
      if (!cached?.body) throw new Error(`no body for ${key}`);
      return Promise.resolve([cached.body]);
    },
    getMetadata: () => {
      bucket.requests.getMetadata += 1;
      return Promise.resolve([bucket.files.get(key)?.metadata ?? {}]);
    },
    save: async (body: Buffer | string, opts?: UploadOptions) => {
      bucket.requests.upload += 1;
      bucket.uploadOptions.push(opts ?? {});
      const bytes = typeof body === "string" ? Buffer.from(body) : body;
      await asWrite(bucket, () => {
        const sent = opts?.metadata?.crc32c;
        if (sent !== undefined && sent !== crc32cBase64(bytes)) {
          throw apiError(400, `fake ${bucket.name}: the CRC32C sent for ${key} is not the body's`);
        }
        store(bytes, opts);
      });
    },
    createWriteStream: (opts?: UploadOptions) => {
      bucket.requests.upload += 1;
      bucket.uploadOptions.push(opts ?? {});
      const chunks: Buffer[] = [];
      return new Writable({
        write(chunk, _enc, done) {
          chunks.push(Buffer.from(chunk));
          done();
        },
        final(done) {
          asWrite(bucket, () => store(Buffer.concat(chunks), opts)).then(() => done(), done);
        },
      });
    },
    copy: async (
      dest: MockFile,
      opts?: { contentType?: string; metadata?: { cacheControl?: string } },
    ): Promise<[MockFile, { resource: { crc32c: string } }]> => {
      const src = bucket.files.get(key);
      // As Cloud Storage answers a copy of an object that is gone.
      if (!src?.body) throw apiError(404, `No such object: ${bucket.name}/${key}`);
      // The destination's bucket, as `bucket.file()` recorded it: a copy
      // onto an object that exists replaces it, as Cloud Storage does.
      const destBucket = destBucketRegistry.get(dest);
      if (!destBucket) throw new Error(`copy to ${dest.name}: not a handle of a fake bucket`);
      // Counted where it writes.
      destBucket.requests.copy += 1;
      const body = src.body;
      // Cloud Storage keeps the source's CRC32C on a copy.
      const crc32c = (src.metadata as { crc32c?: unknown } | undefined)?.crc32c;
      await asWrite(destBucket, () => {
        destBucket.files.set(dest.name, {
          ...dest,
          body,
          metadata: { contentType: opts?.contentType, ...opts?.metadata, crc32c },
        });
      });
      return [dest, { resource: { crc32c: crc32cBase64(body) } }];
    },
    delete: async () => {
      bucket.requests.delete += 1;
      await asWrite(bucket, () => {
        bucket.files.delete(key);
      });
    },
  };
  return f;
}

const destBucketRegistry = new WeakMap<MockFile, MockBucket>();

/** A fresh, empty bucket called `name`; each write takes `latencyMs` (default none). */
export function makeBucket(name: string, opts: { latencyMs?: number } = {}): MockBucket {
  const bucket: MockBucket = {
    name,
    files: new Map(),
    requests: { exists: 0, download: 0, getMetadata: 0, upload: 0, copy: 0, delete: 0, list: 0 },
    uploadOptions: [],
    peakWrites: 0,
    latencyMs: opts.latencyMs ?? 0,
    faults: [],
    beforeWrite: null,
    file: (key: string) => {
      const f = bucket.files.get(key) ?? makeFile(bucket, key);
      destBucketRegistry.set(f, bucket);
      return f;
    },
    upload: async (absolutePath: string, opts: { destination: string } & UploadOptions) => {
      bucket.requests.upload += 1;
      bucket.uploadOptions.push(opts);
      const body = await Bun.file(absolutePath).bytes();
      await asWrite(bucket, () => {
        bucket.files.set(opts.destination, {
          ...makeFile(bucket, opts.destination),
          body: Buffer.from(body),
          metadata: {
            contentType: opts.contentType,
            ...opts.metadata,
            crc32c: crc32cBase64(Buffer.from(body)),
          },
        });
      });
    },
    getFiles: async (opts?: { prefix?: string }) => {
      bucket.requests.list += 1;
      const prefix = opts?.prefix ?? "";
      const result: MockFile[] = [];
      for (const [key, f] of bucket.files.entries()) {
        if (key.startsWith(prefix)) result.push(f);
      }
      return [result];
    },
  };
  inFlightOf.set(bucket, { n: 0 });
  return bucket;
}
