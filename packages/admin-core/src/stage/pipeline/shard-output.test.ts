// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — what a shard wrote is read as untrusted (shard-output.ts):
 * its size is asked first and held to a limit and to what its result
 * names, an object older than the run's shards is refused, and never more
 * bytes are read than were checked.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PipelineRunError } from "./errors.js";
import {
  readShardObject,
  readSizedShardObject,
  SHARD_OBJECT_LIMITS,
  shardObjectThere,
} from "./shard-output.js";
import { DirectoryStore } from "./store.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const KEY = "runs/00000000-0000-4000-8000-000000000001/out/chunks/0.pack";

/** A directory store that counts the bytes it was asked for. */
class CountingStore extends DirectoryStore {
  read = 0;
  override async get(key: string): Promise<Uint8Array | null> {
    const bytes = await super.get(key);
    this.read += bytes?.length ?? 0;
    return bytes;
  }
  override async getRange(key: string, start: number, length: number): Promise<Uint8Array> {
    this.read += length;
    return super.getRange(key, start, length);
  }
}

async function storeWith(write: (path: string) => Promise<void>): Promise<CountingStore> {
  const root = await mkdtemp(join(tmpdir(), "caelo-shard-output-"));
  dirs.push(root);
  const path = join(root, KEY);
  await mkdir(dirname(path), { recursive: true });
  await write(path);
  return new CountingStore(root);
}

const since = (ms: number) => new Date(Date.now() - ms);

describe("#1872 — reading a shard's object", () => {
  it("reads an object of its run as large as its result names", async () => {
    const store = await storeWith((p) => writeFile(p, "pack bytes"));
    const bytes = await readShardObject(
      { store, startedAt: since(5000) },
      KEY,
      "pack",
      "the pack",
      10,
    );
    expect(Buffer.from(bytes as Uint8Array).toString()).toBe("pack bytes");
    expect(await shardObjectThere(store, KEY)).toBe(true);
  });

  it("an object that is not there is null", async () => {
    const store = await storeWith(async () => {});
    expect(
      await readShardObject({ store, startedAt: since(0) }, KEY, "pack", "the pack"),
    ).toBeNull();
    expect(await shardObjectThere(store, KEY)).toBe(false);
  });

  it("refuses an object larger than its kind may hold, without reading a byte of it", async () => {
    // A sparse file: 300 MiB on paper, nothing on the disk.
    const store = await storeWith(async (p) => {
      await writeFile(p, "");
      await truncate(p, SHARD_OBJECT_LIMITS.pack + 1);
    });
    const read = readShardObject(
      { store, startedAt: since(5000) },
      KEY,
      "pack",
      "the pack of chunk 0",
    );
    await expect(read).rejects.toBeInstanceOf(PipelineRunError);
    await expect(read).rejects.toThrow("more than the 268435456 a shard's pack may hold");
    expect(store.read).toBe(0);
  });

  it("refuses an object of another size than its result names, without reading it", async () => {
    const store = await storeWith((p) => writeFile(p, "a pack of other bytes"));
    await expect(
      readShardObject({ store, startedAt: since(5000) }, KEY, "pack", "the pack of chunk 0", 10),
    ).rejects.toThrow("and the chunk's result names 10");
    expect(store.read).toBe(0);
  });

  it("refuses an object created before the run's shards started: someone else put it there", async () => {
    const store = await storeWith(async (p) => {
      await writeFile(p, "planted");
      const before = new Date(Date.now() - 60_000);
      await utimes(p, before, before);
    });
    await expect(
      readShardObject({ store, startedAt: since(1000) }, KEY, "pack", "the pack of chunk 0"),
    ).rejects.toThrow("before this run's shards started");
    expect(store.read).toBe(0);
  });
});

describe("perf/stage-cloud-bounds — reading a shard's object of a size its result names", () => {
  it("reads the object, its metadata and bytes asked at once", async () => {
    const store = await storeWith((p) => writeFile(p, "pack bytes"));
    const bytes = await readSizedShardObject(
      { store, startedAt: since(5000) },
      KEY,
      "pack",
      "the pack",
      10,
    );
    expect(Buffer.from(bytes as Uint8Array).toString()).toBe("pack bytes");
    expect(store.read).toBe(10);
  });

  it("an object that is not there is null", async () => {
    const store = await storeWith(async () => {});
    expect(
      await readSizedShardObject({ store, startedAt: since(0) }, KEY, "pack", "the pack", 10),
    ).toBeNull();
  });

  it("refuses a size above the limit of its kind before asking the store anything", async () => {
    const store = await storeWith((p) => writeFile(p, "pack bytes"));
    const read = readSizedShardObject(
      { store, startedAt: since(5000) },
      KEY,
      "pack",
      "the pack of chunk 0",
      SHARD_OBJECT_LIMITS.pack + 1,
    );
    await expect(read).rejects.toThrow("more than the 268435456 a shard's pack may hold");
    expect(store.read).toBe(0);
  });

  it("refuses an object of another size, having read no more than the size named", async () => {
    // Larger than named: the range read takes the named bytes, the metadata refuses them.
    const larger = await storeWith((p) => writeFile(p, "a pack of other bytes"));
    await expect(
      readSizedShardObject(
        { store: larger, startedAt: since(5000) },
        KEY,
        "pack",
        "the pack of chunk 0",
        10,
      ),
    ).rejects.toThrow("and the chunk's result names 10");
    expect(larger.read).toBeLessThanOrEqual(10);
    // Shorter than named: the range read fails, the metadata names why.
    const shorter = await storeWith((p) => writeFile(p, "short"));
    await expect(
      readSizedShardObject(
        { store: shorter, startedAt: since(5000) },
        KEY,
        "pack",
        "the pack of chunk 0",
        10,
      ),
    ).rejects.toThrow("is 5 bytes, and the chunk's result names 10");
  });

  it("refuses an object created before the run's shards started", async () => {
    const store = await storeWith(async (p) => {
      await writeFile(p, "planted!!!");
      const before = new Date(Date.now() - 60_000);
      await utimes(p, before, before);
    });
    await expect(
      readSizedShardObject(
        { store, startedAt: since(1000) },
        KEY,
        "pack",
        "the pack of chunk 0",
        10,
      ),
    ).rejects.toThrow("before this run's shards started");
  });
});
