// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1883 — a staging slot's checkpoints: one small write-once
 * object per chunk under `<slot>.partial/`, written by one serialized
 * writer, each file with the run that wrote it; a file a checkpoint names
 * is retracted before it is written over; a chunk's checkpoint never waits
 * for the chunk that just ended; and files kept from the served build are
 * never checkpointed.
 */

import { describe, expect, it } from "bun:test";
import { stagedManifestKey } from "@caelo-cms/shared";
import { fakeStagingBucket, slotObjectsOf } from "../../__tests__/fixtures/fake-staging-bucket.js";
import { GcsSlotSync } from "../staging-slots.js";

const RUN_A = "0b7c0d6e-1111-4111-8111-111111111111";
const RUN_B = "0b7c0d6e-2222-4222-8222-222222222222";
const RUN_C = "0b7c0d6e-3333-4333-8333-333333333333";

const html = (body: string) => ({ type: "text/html", hash: `h:${body}` });

/** Write `body` at `path` for `run` (a file of the build). */
async function put(sync: GcsSlotSync, path: string, body: string, run: string): Promise<void> {
  await sync.take(path, html(body), async (dest) => void (await dest.save(body)), run);
}

/** The checkpoint objects of slot `a`, by name. */
function checkpoints(objects: ReadonlyMap<string, Buffer>): string[] {
  return [...objects.keys()].filter((k) => k.startsWith("_slots/a.partial/")).sort();
}

describe("staging slot checkpoints (review of #1883)", () => {
  it("names each chunk's files once in an object of its own, a chunk after they were written", async () => {
    const b = fakeStagingBucket({ latencyMs: 5 });
    const sync = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    await put(sync, "one.html", "1", RUN_A);
    await sync.checkpoint();
    // The chunk that just ended is not checkpointed yet: its writes run on.
    expect(checkpoints(b.objects)).toEqual([]);
    await put(sync, "two.html", "2", RUN_A);
    await sync.checkpoint();
    const first = checkpoints(b.objects);
    expect(first).toHaveLength(1);
    expect(JSON.parse((b.objects.get(first[0] as string) as Buffer).toString())).toEqual({
      version: 2,
      files: { "one.html": { ...html("1"), run: RUN_A } },
      retract: [],
    });
    await sync.checkpoint({ final: true });
    expect(checkpoints(b.objects)).toHaveLength(2);
  });

  it("checkpoints every write of a chunk in one object, also while many run at once", async () => {
    const b = fakeStagingBucket({ latencyMs: 20 });
    const sync = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    await Promise.all(
      Array.from({ length: 300 }, (_, i) => put(sync, `p${i}.html`, String(i), RUN_A)),
    );
    await sync.checkpoint({ final: true });
    const names = checkpoints(b.objects);
    expect(names).toHaveLength(1);
    const files = JSON.parse((b.objects.get(names[0] as string) as Buffer).toString()).files;
    expect(Object.keys(files)).toHaveLength(300);
  });

  it("writes its objects one after another, never the same object twice", async () => {
    const b = fakeStagingBucket({ latencyMs: 15 });
    const sync = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    // Checkpoints asked for while earlier ones are still being written.
    const asked: Promise<void>[] = [];
    for (let i = 0; i < 6; i += 1) {
      await put(sync, `c${i}.html`, String(i), RUN_A);
      asked.push(sync.checkpoint());
    }
    await Promise.all(asked);
    await sync.checkpoint({ final: true });
    const writes = b.writes.filter((w) => w.startsWith("_slots/a.partial/"));
    expect(new Set(writes).size).toBe(writes.length);
    expect(writes).toEqual([...writes].sort());
  });

  it("lets a Stage that continues keep a file only from the run that wrote it", async () => {
    const b = fakeStagingBucket();
    const stopped = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    await put(stopped, "a.html", "a", RUN_A);
    await stopped.checkpoint({ final: true });
    // The sync stopped: no manifest, its checkpoints stay.
    const next = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    expect(next.partialRuns).toEqual([RUN_A]);
    await expect(next.keepTaken("a.html", RUN_B)).rejects.toThrow(/Stage .* wrote there/);
    const other = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    expect(await other.keepTaken("a.html", RUN_A)).toEqual(html("a"));
  });

  it("keeps a file a later stopped run wrote again unchanged from either run (second review of #1883)", async () => {
    const b = fakeStagingBucket({ latencyMs: 5 });
    // X writes a page and a script its pages share, and stops.
    const x = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    await put(x, "p.html", "p", RUN_A);
    await put(x, "s.js", "s", RUN_A);
    await x.checkpoint({ final: true });
    // Y continues: the sample check builds X's page again, identically, and
    // a page of its own writes the shared script again; Y stops too.
    const y = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    await put(y, "p.html", "p", RUN_B);
    await put(y, "s.js", "s", RUN_B);
    await put(y, "q.html", "q", RUN_B);
    await y.checkpoint({ final: true });
    // Z keeps the page from X (its record row still names X) and the
    // script from either run whose pages it keeps.
    const z = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    expect(z.partialRuns).toEqual([RUN_A, RUN_B].sort());
    expect(await z.keepTaken("p.html", RUN_A)).toEqual(html("p"));
    expect(await z.keepTaken("s.js", RUN_A)).toEqual(html("s"));
    expect(await z.keepTaken("q.html", RUN_B)).toEqual(html("q"));
    const z2 = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    expect(await z2.keepTaken("s.js", RUN_B)).toEqual(html("s"));
    expect(await z2.keepTaken("p.html", RUN_B)).toEqual(html("p"));
    // A run that never wrote those bytes is still refused.
    await expect(z2.keepTaken("q.html", RUN_A)).rejects.toThrow(/wrote there/);
  });

  it("names only the later run for a file it wrote over with other bytes (second review of #1883)", async () => {
    const b = fakeStagingBucket({ latencyMs: 5 });
    const x = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    await put(x, "p.html", "old", RUN_A);
    await x.checkpoint({ final: true });
    const y = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    await put(y, "p.html", "new", RUN_B);
    await y.checkpoint({ final: true });
    const z = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    await expect(z.keepTaken("p.html", RUN_A)).rejects.toThrow(/wrote there/);
    const z2 = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    expect(await z2.keepTaken("p.html", RUN_B)).toEqual(html("new"));
  });

  it("retracts a checkpointed file before it writes over it, in one object for many", async () => {
    const b = fakeStagingBucket({ latencyMs: 10 });
    const stopped = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    for (let i = 0; i < 5; i += 1) await put(stopped, `r${i}.html`, "old", RUN_A);
    await stopped.checkpoint({ final: true });
    const before = checkpoints(b.objects).length;
    const next = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    // Each retraction is stored before its file's bytes change.
    const order: string[] = [];
    const original = b.bucket.file.bind(b.bucket);
    (b.bucket as unknown as { file: typeof original }).file = (name: string) => {
      const f = original(name);
      const save = f.save.bind(f);
      (f as unknown as { save: typeof save }).save = async (...args: Parameters<typeof save>) => {
        order.push(name);
        return save(...args);
      };
      return f;
    };
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        next.take(`r${i}.html`, html("new"), async (dest) => void (await dest.save("new")), RUN_B),
      ),
    );
    await next.checkpoint({ final: true });
    const retractions = checkpoints(b.objects).slice(before);
    const firstFile = order.findIndex((n) => n.startsWith("_slots/a/"));
    const firstRetraction = order.findIndex((n) => n.startsWith("_slots/a.partial/"));
    expect(firstRetraction).toBeGreaterThanOrEqual(0);
    expect(firstRetraction).toBeLessThan(firstFile);
    // One object retracts them all, one names them again.
    expect(retractions).toHaveLength(2);
    const folded = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    expect(folded.partialRuns).toEqual([RUN_B]);
  });

  it("names no file kept from the served build: a one-page Stage writes a small checkpoint", async () => {
    const b = fakeStagingBucket();
    // A complete served build in slot b.
    const served = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    for (let i = 0; i < 500; i += 1) await put(served, `k${i}.html`, String(i), RUN_A);
    await served.finish({ runId: RUN_A, pageUrlStyle: "directory", siteHeaders: null });
    const sync = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    for (let i = 0; i < 500; i += 1) await sync.keep(`k${i}.html`);
    await put(sync, "changed.html", "c", RUN_B);
    await sync.checkpoint({ final: true });
    const bytes = checkpoints(b.objects).reduce(
      (n, k) => n + (b.objects.get(k) as Buffer).length,
      0,
    );
    expect(bytes).toBeLessThan(300);
  });

  it("deletes its checkpoints before the manifest, so a slot with a manifest has none", async () => {
    const b = fakeStagingBucket();
    const sync = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    await put(sync, "x.html", "x", RUN_C);
    await sync.checkpoint({ final: true });
    expect(checkpoints(b.objects)).toHaveLength(1);
    await sync.finish({ runId: RUN_C, pageUrlStyle: "directory", siteHeaders: null });
    expect(checkpoints(b.objects)).toEqual([]);
    expect(b.objects.has(stagedManifestKey("_slots/a"))).toBe(true);
  });
});
