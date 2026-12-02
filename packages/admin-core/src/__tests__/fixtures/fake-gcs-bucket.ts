// SPDX-License-Identifier: MPL-2.0

/**
 * Cloud Storage buckets in memory, with the File and Bucket calls the GCS
 * static publisher makes (exists, download, getMetadata, save, copy,
 * delete, upload, getFiles). A test hands them to the publisher by mocking
 * `@google-cloud/storage`'s `Storage` so `bucket(name)` returns one.
 */

/** One object of a {@link MockBucket}; `body` and `metadata` are what was stored. */
export interface MockFile {
  name: string;
  body?: Buffer;
  metadata?: Record<string, unknown>;
  exists: () => Promise<[boolean]>;
  download: () => Promise<[Buffer]>;
  getMetadata: () => Promise<[Record<string, unknown>]>;
  save: (
    body: Buffer | string,
    opts?: { contentType?: string; metadata?: { cacheControl?: string } },
  ) => Promise<void>;
  copy: (
    dest: MockFile,
    opts?: { contentType?: string; metadata?: { cacheControl?: string } },
  ) => Promise<void>;
  delete: () => Promise<void>;
}

/** A bucket: its objects by name, and the calls the publisher makes on it. */
export interface MockBucket {
  name: string;
  files: Map<string, MockFile>;
  file: (key: string) => MockFile;
  upload: (
    absolutePath: string,
    opts: { destination: string; contentType?: string; metadata?: { cacheControl?: string } },
  ) => Promise<void>;
  getFiles: (opts?: { prefix?: string }) => Promise<[MockFile[]]>;
}

/** A handle on object `key` of `bucket`, stored or not (as `bucket.file(key)` gives one). */
export function makeFile(bucket: MockBucket, key: string): MockFile {
  const f: MockFile = {
    name: key,
    exists: () => Promise.resolve([bucket.files.has(key)]),
    download: () => {
      const cached = bucket.files.get(key);
      if (!cached?.body) throw new Error(`no body for ${key}`);
      return Promise.resolve([cached.body]);
    },
    getMetadata: () => Promise.resolve([bucket.files.get(key)?.metadata ?? {}]),
    save: async (
      body: Buffer | string,
      opts?: { contentType?: string; metadata?: { cacheControl?: string } },
    ) => {
      bucket.files.set(key, {
        ...f,
        body: typeof body === "string" ? Buffer.from(body) : body,
        metadata: { contentType: opts?.contentType, ...opts?.metadata },
      });
    },
    copy: async (
      dest: MockFile,
      opts?: { contentType?: string; metadata?: { cacheControl?: string } },
    ) => {
      const src = bucket.files.get(key);
      if (!src?.body) throw new Error(`no source body for copy from ${key}`);
      // The destination's bucket, as `bucket.file()` recorded it: a copy
      // onto an object that exists replaces it, as Cloud Storage does.
      const destBucket = destBucketRegistry.get(dest);
      if (!destBucket) throw new Error(`copy to ${dest.name}: not a handle of a fake bucket`);
      destBucket.files.set(dest.name, {
        ...dest,
        body: src.body,
        metadata: { contentType: opts?.contentType, ...opts?.metadata },
      });
    },
    delete: async () => {
      bucket.files.delete(key);
    },
  };
  return f;
}

const destBucketRegistry = new WeakMap<MockFile, MockBucket>();

/** A fresh, empty bucket called `name`. */
export function makeBucket(name: string): MockBucket {
  const bucket: MockBucket = {
    name,
    files: new Map(),
    file: (key: string) => {
      const f = bucket.files.get(key) ?? makeFile(bucket, key);
      destBucketRegistry.set(f, bucket);
      return f;
    },
    upload: async (
      absolutePath: string,
      opts: { destination: string; contentType?: string; metadata?: { cacheControl?: string } },
    ) => {
      const body = await Bun.file(absolutePath).bytes();
      bucket.files.set(opts.destination, {
        ...makeFile(bucket, opts.destination),
        body: Buffer.from(body),
        metadata: { contentType: opts.contentType, ...opts.metadata },
      });
    },
    getFiles: async (opts?: { prefix?: string }) => {
      const prefix = opts?.prefix ?? "";
      const result: MockFile[] = [];
      for (const [key, f] of bucket.files.entries()) {
        if (key.startsWith(prefix)) result.push(f);
      }
      return [result];
    },
  };
  return bucket;
}
