// SPDX-License-Identifier: MPL-2.0

/**
 * #1330 — an in-memory staging bucket with exactly the Cloud Storage calls
 * the staging slots make (staging-slots.ts, the Firebase publisher's slot
 * uploads, the audit's slot source), for tests that must not reach GCS.
 *
 * Epic #1872 — the slots' per-file writes and copies go through the JSON
 * API client an install runs, over a fake endpoint into this bucket
 * (`slotClient`, fake-slot-client.ts): `setStagingBucketForTests(fake)`
 * hands both to the code under test.
 */

import { Writable } from "node:stream";
import type { Bucket, File } from "@google-cloud/storage";
import { crc32cBase64 } from "../../deploy/crc32c.js";
import { jsonApiSlotObjects, type SlotClient, type SlotObjects } from "../../deploy/staging-slots.js";
import { fakeSlotClient } from "./fake-slot-client.js";

/** The fake and what was written into it. */
export interface FakeStagingBucket {
  readonly bucket: Bucket;
  /** The slots' JSON API client, writing and copying into {@link bucket}. */
  readonly slotClient: SlotClient;
  readonly objects: Map<string, Buffer>;
  readonly writes: string[];
  /** #1881 — server-side copies into the slot (kept files), by destination. */
  readonly copies: string[];
  /** Epic #1872 — objects read (`download`), by name, in order. */
  readonly reads: string[];
  /** Epic #1872 — objects deleted, by name, in order. */
  readonly deletes: string[];
  /**
   * #1877 — the options of every write (`save` or a write stream), in order:
   * a slot write's as its JSON request set them (`contentType`, and
   * `metadata` with the `crc32c` Cloud Storage checks and `cacheControl`).
   */
  readonly writeOptions: Record<string, unknown>[];
  /** #1877 — `getFiles` calls: a listing of the slot. */
  readonly listings: { count: number };
  /** #1877 — the most writes in flight at once. */
  readonly peak: { writes: number };
  /** #1877 — statuses the next writes fail with, one each, in order (a 429 under load). */
  readonly faults: number[];
}

/**
 * A fresh, empty fake staging bucket. `keepBodies: false` stores only
 * manifests (a memory test must not count the fake's own copies).
 * `onSave` sees the bytes each slot write is handed, before the client
 * builds its request.
 */
export function fakeStagingBucket(
  opts: {
    keepBodies?: boolean;
    onSave?: (name: string, body: string | Buffer | Uint8Array) => void;
    /** #1877 — how long each write takes, so writes in flight overlap. */
    latencyMs?: number;
  } = {},
): FakeStagingBucket {
  const writeOptions: Record<string, unknown>[] = [];
  const faults: number[] = [];
  const listings = { count: 0 };
  const peak = { writes: 0 };
  let inFlight = 0;
  /** One write, counted in flight from its start to its end. */
  const asWrite = async (run: () => void): Promise<void> => {
    inFlight += 1;
    peak.writes = Math.max(peak.writes, inFlight);
    try {
      if (opts.latencyMs) await Bun.sleep(opts.latencyMs);
      const fault = faults.shift();
      if (fault !== undefined) {
        throw Object.assign(new Error(`fake staging bucket: HTTP ${fault}`), { code: fault });
      }
      run();
    } finally {
      inFlight -= 1;
    }
  };
  const keep = (name: string) =>
    opts.keepBodies !== false || name.endsWith(".manifest.json") || name.includes(".partial/");
  const objects = new Map<string, Buffer>();
  const generations = new Map<string, number>();
  let generation = 0;
  const writes: string[] = [];
  const copies: string[] = [];
  const reads: string[] = [];
  const deletes: string[] = [];
  const stored = (name: string, body: Buffer) => {
    objects.set(name, body);
    generations.set(name, ++generation);
  };
  const file = (name: string): File =>
    ({
      name,
      async exists() {
        return [objects.has(name)];
      },
      async download() {
        reads.push(name);
        const body = objects.get(name);
        if (!body) throw Object.assign(new Error(`No such object: ${name}`), { code: 404 });
        return [body];
      },
      async delete() {
        deletes.push(name);
        objects.delete(name);
        generations.delete(name);
        return [{}];
      },
      async getMetadata() {
        if (!objects.has(name)) {
          throw Object.assign(new Error(`No such object: ${name}`), { code: 404 });
        }
        return [{ generation: String(generations.get(name)) }];
      },
      /** #1881 — a server-side copy (a kept file): counted as a copy, not a write. */
      async copy(destination: File) {
        const body = objects.get(name);
        if (!body) throw Object.assign(new Error(`No such object: ${name}`), { code: 404 });
        await asWrite(() => {
          copies.push(destination.name);
          stored(destination.name, Buffer.from(body));
        });
        return [destination];
      },
      async save(body: string | Buffer | Uint8Array, options: Record<string, unknown> = {}) {
        writeOptions.push(options);
        await asWrite(() => {
          // As Cloud Storage: a CRC32C sent along must be the body's.
          const sent = (options.metadata as { crc32c?: string } | undefined)?.crc32c;
          if (sent !== undefined && sent !== crc32cBase64(Buffer.from(body))) {
            throw Object.assign(new Error(`fake staging bucket: wrong CRC32C for ${name}`), {
              code: 400,
            });
          }
          writes.push(name);
          stored(name, keep(name) ? Buffer.from(body) : Buffer.alloc(0));
        });
        return [{}];
      },
      createWriteStream(options: Record<string, unknown> = {}) {
        writeOptions.push(options);
        const chunks: Buffer[] = [];
        return new Writable({
          write(chunk, _enc, done) {
            chunks.push(Buffer.from(chunk));
            done();
          },
          final(done) {
            asWrite(() => {
              writes.push(name);
              stored(name, keep(name) ? Buffer.concat(chunks) : Buffer.alloc(0));
            }).then(() => done(), done);
          },
        });
      },
    }) as unknown as File;
  const bucket = {
    name: "fake-staging",
    file,
    async getFiles({ prefix }: { prefix?: string } = {}) {
      listings.count += 1;
      return [[...objects.keys()].filter((k) => k.startsWith(prefix ?? "")).map((k) => file(k))];
    },
  } as unknown as Bucket;
  const slotClient = fakeSlotClient(bucket, opts.onSave ? { onWrite: opts.onSave } : {});
  return {
    bucket,
    slotClient,
    objects,
    writes,
    copies,
    reads,
    deletes,
    writeOptions,
    listings,
    peak,
    faults,
  };
}

/** The slot writes and copies of `fake`, as an install's slot sync makes them (GcsSlotSync.open). */
export function slotObjectsOf(fake: Pick<FakeStagingBucket, "bucket" | "slotClient">): SlotObjects {
  return jsonApiSlotObjects(fake.bucket.name, fake.slotClient);
}
