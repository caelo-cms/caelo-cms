// SPDX-License-Identifier: MPL-2.0

/**
 * #1330 — the staged site's full mirror in two slots of the staging bucket:
 * a Stage writes only what differs from the slot it fills, deletes what the
 * build lost, never touches the served slot, and writes the manifest last.
 */

import { heapStats } from "bun:jsc";
import { describe, expect, it } from "bun:test";
import { stagedManifestKey, stagingSlotLocation } from "@caelo-cms/shared";
import { gcsObjects } from "@caelo-cms/static-generator/gcs";
import { fakeCrc32c, fakeGcs } from "@caelo-cms/static-generator/testing/fake-gcs";
import type { Bucket, File } from "@google-cloud/storage";
import { fakeSlotClient } from "../../__tests__/fixtures/fake-slot-client.js";
import {
  GcsSlotSync,
  jsonApiSlotObjects,
  SLOT_PARALLEL_WRITES,
  type SlotObjects,
  setStagingBucketForTests,
  stagingSlotObjects,
} from "../staging-slots.js";

const RUN_A = "0b7c0d6e-1111-4111-8111-111111111111";
const RUN_B = "0b7c0d6e-2222-4222-8222-222222222222";

/** An in-memory bucket with the calls GcsSlotSync makes, and a write log. */
function fakeBucket() {
  const objects = new Map<string, string>();
  const writes: string[] = [];
  const deletes: string[] = [];
  const file = (name: string) =>
    ({
      name,
      async exists() {
        return [objects.has(name)];
      },
      async download() {
        return [Buffer.from(objects.get(name) ?? "")];
      },
      async delete() {
        deletes.push(name);
        objects.delete(name);
        return [{}];
      },
      async save(body: string | Buffer) {
        writes.push(name);
        objects.set(name, body.toString());
        return [{}];
      },
    }) as unknown as File;
  const bucket = {
    file,
    async getFiles({ prefix }: { prefix: string }) {
      return [[...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => file(k))];
    },
  } as unknown as Bucket;
  return { bucket, objects, writes, deletes };
}

/** The slot writes and copies over `bucket`, through the client an install runs. */
function slotObjects(bucket: Bucket): SlotObjects {
  return jsonApiSlotObjects("fake-slots", fakeSlotClient(bucket));
}

async function stage(
  bucket: Bucket,
  served: string | null,
  runId: string,
  files: Record<string, string>,
) {
  const sync = await GcsSlotSync.open(bucket, served, slotObjects(bucket));
  for (const [path, body] of Object.entries(files)) {
    await sync.take(path, { type: "text/html", hash: `h:${body}` }, async (dest) => {
      await dest.save(body);
    });
  }
  return sync.finish({ runId, pageUrlStyle: "directory" });
}

describe("#1330 GcsSlotSync", () => {
  it("fills the slot staging does not serve, completely, manifest last", async () => {
    const b = fakeBucket();
    const first = await stage(b.bucket, null, RUN_A, {
      "index.html": "one",
      "about/index.html": "a",
    });
    expect(first.location).toBe(stagingSlotLocation("a"));
    expect(first.written).toBe(2);
    expect(b.writes.at(-1)).toBe(stagedManifestKey("_slots/a"));
    const manifest = JSON.parse(b.objects.get(stagedManifestKey("_slots/a")) ?? "{}");
    expect(manifest.runId).toBe(RUN_A);
    expect(Object.keys(manifest.files).sort()).toEqual(["about/index.html", "index.html"]);
  });

  it("writes only what differs from the slot and deletes what the build lost", async () => {
    const b = fakeBucket();
    await stage(b.bucket, null, RUN_A, { "index.html": "one", "old.html": "x", "keep.html": "k" });
    // Stage 2 fills slot b (a is served), Stage 3 fills a again.
    await stage(b.bucket, "_slots/a", RUN_B, { "index.html": "one", "keep.html": "k" });
    b.writes.length = 0;
    const third = await stage(b.bucket, "_slots/b", RUN_A, {
      "index.html": "two",
      "keep.html": "k",
    });
    expect(third.location).toBe("_slots/a");
    expect(third.written).toBe(1);
    expect(third.unchanged).toBe(1);
    expect(third.deleted).toBe(1);
    expect(b.objects.has("_slots/a/old.html")).toBe(false);
    expect(b.objects.get("_slots/a/index.html")).toBe("two");
    // Nothing of the served slot b was written or deleted.
    expect(b.writes.filter((w) => w.startsWith("_slots/b"))).toEqual([]);
    expect(b.deletes.filter((d) => d.startsWith("_slots/b"))).toEqual([]);
  });

  it("after a sync that stopped halfway, trusts nothing and writes everything again", async () => {
    const b = fakeBucket();
    await stage(b.bucket, null, RUN_A, { "index.html": "one", "keep.html": "k" });
    // A sync of slot a that dies after deleting the manifest and writing one file.
    const broken = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjects(b.bucket));
    await broken.take("index.html", { type: "text/html", hash: "h:half" }, async (d) => {
      await d.save("half");
    });
    expect(b.objects.has(stagedManifestKey("_slots/a"))).toBe(false);
    const next = await stage(b.bucket, "_slots/b", RUN_B, {
      "index.html": "one",
      "keep.html": "k",
    });
    expect(next.written).toBe(2);
    expect(b.objects.get("_slots/a/index.html")).toBe("one");
  });

  it("fails the finish when a write failed, and serves nothing of it", async () => {
    const b = fakeBucket();
    const sync = await GcsSlotSync.open(b.bucket, null, slotObjects(b.bucket));
    await sync.take("index.html", { type: "text/html", hash: "h" }, async () => {
      throw new Error("quota");
    });
    await expect(sync.finish({ runId: RUN_A, pageUrlStyle: "directory" })).rejects.toThrow(/quota/);
    expect(b.objects.has(stagedManifestKey("_slots/a"))).toBe(false);
  });
});

/** Promise reactions alive now, after a full collection. */
function liveReactions(): number {
  Bun.gc(true);
  const counts = heapStats().objectTypeCounts as Record<string, number>;
  return (counts.SlimPromiseReaction ?? 0) + (counts.FullPromiseReaction ?? 0);
}

describe("#1971 GcsSlotSync's write window", () => {
  it("a take waiting for a write to end leaves nothing on the writes in flight", async () => {
    const WAITING = 300;
    // The metric sees what the window used to do: a race over every write
    // in flight leaves a reaction on each until it settles.
    const pending = Array.from({ length: SLOT_PARALLEL_WRITES }, () => new Promise<void>(() => {}));
    const raceBefore = liveReactions();
    for (let i = 0; i < WAITING; i++) void Promise.race(pending);
    expect(liveReactions() - raceBefore).toBeGreaterThan(WAITING * SLOT_PARALLEL_WRITES * 0.9);

    const b = fakeBucket();
    const sync = await GcsSlotSync.open(b.bucket, null, slotObjects(b.bucket));
    const release: (() => void)[] = [];
    const held = async (dest: File) => {
      await new Promise<void>((resolve) => release.push(resolve));
      await dest.save("held");
    };
    for (let i = 0; i < SLOT_PARALLEL_WRITES; i++) {
      await sync.take(`held-${i}.html`, { type: "text/html", hash: `h${i}` }, held);
    }
    const before = liveReactions();
    const waiting = Array.from({ length: WAITING }, (_, i) =>
      sync.take(`waiting-${i}.html`, { type: "text/html", hash: `w${i}` }, async (dest) => {
        await dest.save("w");
      }),
    );
    await Bun.sleep(10);
    // One waiter each, not one reaction per write in flight per waiter.
    expect(liveReactions() - before).toBeLessThan(WAITING * 10);
    // Every write that ends lets one waiting take start, until all are written.
    while (release.length < SLOT_PARALLEL_WRITES) await Bun.sleep(1);
    for (const go of release.splice(0)) go();
    await Promise.all(waiting);
    const summary = await sync.finish({ runId: RUN_A, pageUrlStyle: "directory" });
    expect(summary.written).toBe(SLOT_PARALLEL_WRITES + WAITING);
  });

  /**
   * #1971 review — 200 writes held in flight and 300 takes waiting behind
   * them; `end` ends the held writes its way. Every take must settle: a
   * write that ends wakes one waiting take, and a take that then stops must
   * not keep the wake-up from the others.
   */
  async function waitingBehindHeldWrites(
    end: (sync: GcsSlotSync, release: ((ok: boolean) => void)[]) => Promise<void>,
  ): Promise<{ settled: number; waiting: number }> {
    const WAITING = 300;
    const { bucket } = fakeBucket();
    const sync = await GcsSlotSync.open(bucket, null, slotObjects(bucket));
    const release: ((ok: boolean) => void)[] = [];
    const held = async (dest: File) => {
      if (!(await new Promise<boolean>((resolve) => release.push(resolve)))) {
        throw new Error("quota");
      }
      await dest.save("held");
    };
    for (let i = 0; i < SLOT_PARALLEL_WRITES; i++) {
      await sync.take(`held-${i}.html`, { type: "text/html", hash: `h${i}` }, held);
    }
    let settled = 0;
    const waiting = Array.from({ length: WAITING }, (_, i) =>
      sync
        .take(`waiting-${i}.html`, { type: "text/html", hash: `w${i}` }, async (dest) => {
          await dest.save("w");
        })
        .then(
          () => {
            settled += 1;
          },
          () => {
            settled += 1;
          },
        ),
    );
    while (release.length < SLOT_PARALLEL_WRITES) await Bun.sleep(1);
    await end(sync, release);
    await Promise.race([Promise.all(waiting), Bun.sleep(2_000)]);
    return { settled, waiting: WAITING };
  }

  it("every waiting take settles when a write fails", async () => {
    const r = await waitingBehindHeldWrites(async (sync, release) => {
      release[0]?.(false);
      await Bun.sleep(5);
      for (const go of release.slice(1)) go(true);
      await expect(sync.finish({ runId: RUN_A, pageUrlStyle: "directory" })).rejects.toThrow(
        /quota/,
      );
    });
    expect(r.settled).toBe(r.waiting);
  });

  it("every waiting take settles when the sync is given up", async () => {
    const r = await waitingBehindHeldWrites(async (sync, release) => {
      const aborted = sync.abort();
      for (const go of release) go(true);
      await aborted;
    });
    expect(r.settled).toBe(r.waiting);
  });

  it("a retraction that fails while its take stops fails the sync and is never unhandled", async () => {
    // A stopped sync's checkpoint names `r.html`; the next sync retracts it
    // before writing over it. Here the retraction's object cannot be
    // written, and the take stops before its write would chain on it,
    // because an earlier write failed.
    const b = fakeBucket();
    const stopped = await GcsSlotSync.open(b.bucket, null, slotObjects(b.bucket));
    await stopped.take(
      "r.html",
      { type: "text/html", hash: "old" },
      async (d) => {
        await d.save("old");
      },
      RUN_A,
    );
    await stopped.checkpoint({ final: true });
    const next = await GcsSlotSync.open(b.bucket, null, slotObjects(b.bucket));
    const original = b.bucket.file.bind(b.bucket);
    (b.bucket as unknown as { file: typeof original }).file = (name: string) => {
      const f = original(name);
      if (name.includes(".partial/")) {
        (f as unknown as { save: () => Promise<never> }).save = async () => {
          throw new Error("checkpoint quota");
        };
      }
      return f;
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await next.take("first.html", { type: "text/html", hash: "f" }, async () => {
        throw new Error("write quota");
      });
      await Bun.sleep(5);
      await expect(
        next.take(
          "r.html",
          { type: "text/html", hash: "new" },
          async (d) => {
            await d.save("new");
          },
          RUN_B,
        ),
      ).rejects.toThrow(/write quota/);
      await Bun.sleep(20);
      expect(unhandled).toEqual([]);
      await expect(next.finish({ runId: RUN_B, pageUrlStyle: "directory" })).rejects.toThrow(
        /write quota/,
      );
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("readStagedSlotManifest", () => {
  it("turns a manifest that is not JSON, or not a manifest, into a Stage-again refusal", async () => {
    const { readStagedSlotManifest } = await import("../staging-slots.js");
    const { StagedRunError } = await import("../staged-build-files.js");
    const location = stagingSlotLocation("a");
    for (const body of ["{not json", JSON.stringify({ version: 1, files: {} })]) {
      const bucket = {
        file: () => ({
          async exists() {
            return [true];
          },
          async download() {
            return [Buffer.from(body)];
          },
        }),
      } as unknown as Bucket;
      const read = readStagedSlotManifest(bucket, location, RUN_A);
      await expect(read).rejects.toBeInstanceOf(StagedRunError);
      await expect(readStagedSlotManifest(bucket, location, RUN_A)).rejects.toThrow(/Stage again/);
    }
  });
});

describe("epic #1872 — a slot's files over Cloud Storage's JSON API", () => {
  const SLOT = "acme-caelo-production-staging";

  it("writes a file in one request, typed and checked against its CRC32C, and copies server-side", async () => {
    const gcs = fakeGcs();
    const objects = jsonApiSlotObjects(SLOT, gcsObjects(gcs.deps));
    const page = new TextEncoder().encode("<!doctype html><p>a page</p>");
    await objects.save("_slots/a/index.html", page, {
      contentType: "text/html; charset=utf-8",
      cacheControl: "no-store",
    });
    expect(gcs.metadata.get(`${SLOT}/_slots/a/index.html`)).toEqual({
      contentType: "text/html; charset=utf-8",
      cacheControl: "no-store",
      crc32c: fakeCrc32c(page),
    });
    await objects.copy("_slots/a/index.html", "_slots/b/index.html");
    expect(gcs.objects.get(`${SLOT}/_slots/b/index.html`)).toEqual(page);
    // One request per write and per copy, nothing else.
    expect(gcs.requests.map((r) => r.method)).toEqual(["POST", "POST"]);
  });

  it("is the one client: an install's writes go through the endpoint and credentials it is given, a test's through the seam's", async () => {
    const gcs = fakeGcs();
    const bucket = { name: SLOT } as unknown as Bucket;
    const page = new TextEncoder().encode("<p>x</p>");
    // No runtime is consulted: the client is the JSON API's over the given deps.
    await stagingSlotObjects(bucket, gcs.deps).save("_slots/a/x.html", page, {
      contentType: "text/html",
    });
    expect(gcs.objects.get(`${SLOT}/_slots/a/x.html`)).toEqual(page);
    expect(gcs.requests).toHaveLength(1);
    expect(gcs.requests[0]?.authorization).toMatch(/^Bearer /);
    // A test's bucket and client: the same JSON API client, over its fake endpoint.
    const other = fakeGcs();
    setStagingBucketForTests({ bucket, slotClient: gcsObjects(other.deps) });
    try {
      await stagingSlotObjects(bucket, gcs.deps).save("_slots/a/y.html", page, {
        contentType: "text/html",
      });
      expect(other.objects.get(`${SLOT}/_slots/a/y.html`)).toEqual(page);
      expect(gcs.requests).toHaveLength(1);
    } finally {
      setStagingBucketForTests(null);
    }
  });
});
