// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a staging slot filled from "the served build, except these
 * paths": the build hands over what it wrote and names what it removed, and
 * the sync carries the rest over from the served build's manifest. No
 * request per unchanged file: the only per-file requests are server-side
 * copies of what the Stage before changed (the slot being filled is one
 * Stage behind the served one). Media and fonts are never carried: every
 * build names the ones it references.
 */

import { describe, expect, it } from "bun:test";
import { type StagedManifest, stagedManifestKey } from "@caelo-cms/shared";
import {
  type FakeStagingBucket,
  fakeStagingBucket,
  slotObjectsOf,
} from "../../__tests__/fixtures/fake-staging-bucket.js";
import {
  START_WRITES_PER_SECOND,
  setBucketWriteRateForTests,
  setWriteBackoffForTests,
  setWriteClockForTests,
} from "../provider-writes.js";
import { GcsSlotSync, levelIdleSlot } from "../staging-slots.js";

const RUN_A = "0b7c0d6e-1111-4111-8111-111111111111";
const RUN_B = "0b7c0d6e-2222-4222-8222-222222222222";
const RUN_C = "0b7c0d6e-3333-4333-8333-333333333333";

const html = (body: string) => ({ type: "text/html", hash: `h:${body}` });
const image = (body: string) => ({ type: "image/png", hash: `m:${body}` });

/** Hand `body` over as the build's file at `path`. */
async function put(sync: GcsSlotSync, path: string, body: string): Promise<void> {
  await sync.take(path, html(body), async (dest) => void (await dest.save(body)));
}

/** Hand `body` over as a media file the build references. */
async function asset(sync: GcsSlotSync, path: string, body: string): Promise<void> {
  await sync.takeAsset(path, image(body), async (dest) => void (await dest.save(body)));
}

const finish = (sync: GcsSlotSync, runId: string) =>
  sync.finish({ runId, pageUrlStyle: "directory", siteHeaders: null });

/** A Stage that hands over every file (no base). */
async function stageAll(
  b: FakeStagingBucket,
  served: string | null,
  runId: string,
  files: Record<string, string>,
  assets: Record<string, string> = {},
): Promise<void> {
  const sync = await GcsSlotSync.open(b.bucket, served, slotObjectsOf(b));
  for (const [path, body] of Object.entries(files)) await put(sync, path, body);
  for (const [path, body] of Object.entries(assets)) await asset(sync, path, body);
  await finish(sync, runId);
}

function manifest(b: FakeStagingBucket, slot: "a" | "b"): StagedManifest {
  const body = b.objects.get(stagedManifestKey(`_slots/${slot}`));
  if (!body) throw new Error(`slot ${slot} has no manifest`);
  return JSON.parse(body.toString()) as StagedManifest;
}

/** `n` pages, `p0.html` … with their number as body. */
function pages(n: number): Record<string, string> {
  return Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}.html`, String(i)]));
}

/** What a sync asked of the bucket, counted from `mark()` on. */
function requestCounter(b: FakeStagingBucket) {
  const at = () => ({
    writes: b.writes.length,
    copies: b.copies.length,
    reads: b.reads.length,
    deletes: b.deletes.length,
    listings: b.listings.count,
  });
  let from = at();
  return {
    mark: () => {
      from = at();
    },
    since: () => {
      const now = at();
      return {
        writes: now.writes - from.writes,
        copies: now.copies - from.copies,
        reads: now.reads - from.reads,
        deletes: now.deletes - from.deletes,
        listings: now.listings - from.listings,
      };
    },
  };
}

/**
 * Two Stages that hand over every file (slot a, then slot b), so the third
 * fills slot a again, one Stage behind. The second changes `changedBefore`.
 */
async function twoStages(
  b: FakeStagingBucket,
  files: Record<string, string>,
  changedBefore: Record<string, string> = {},
  assets: Record<string, string> = {},
): Promise<void> {
  await stageAll(b, null, RUN_A, files, assets);
  await stageAll(b, "_slots/a", RUN_B, { ...files, ...changedBefore }, assets);
}

describe("epic #1872 — a staging slot filled from the served build", () => {
  it("names every file of the served build and writes only what the build handed over", async () => {
    const b = fakeStagingBucket();
    await twoStages(b, pages(40));
    const counted = requestCounter(b);
    const sync = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    expect(sync.startFrom(RUN_B)).toBe(true);
    await put(sync, "p7.html", "seven, edited");
    const summary = await finish(sync, RUN_C);

    expect(summary).toEqual({ location: "_slots/a", written: 1, unchanged: 39, deleted: 0 });
    const built = manifest(b, "a");
    expect(built.runId).toBe(RUN_C);
    expect(Object.keys(built.files)).toHaveLength(40);
    expect(built.files["p7.html"]).toEqual(html("seven, edited"));
    expect(built.files["p8.html"]).toEqual(html("8"));
    expect(b.objects.get("_slots/a/p7.html")?.toString()).toBe("seven, edited");
    // The page and the manifest: no copy, no listing, no read but the two manifests.
    expect(counted.since()).toEqual({ writes: 2, copies: 0, reads: 2, deletes: 1, listings: 0 });
    // The served slot is never touched.
    expect(b.objects.get("_slots/b/p7.html")?.toString()).toBe("7");
    expect(manifest(b, "b").runId).toBe(RUN_B);
  });

  it("copies from the served slot what the Stage before changed, and nothing else", async () => {
    const b = fakeStagingBucket();
    // Stage 2 changed p3 and added a page: slot a (Stage 1) holds neither.
    await twoStages(b, pages(20), { "p3.html": "three, edited", "new.html": "new" });
    b.copies.length = 0;
    b.writes.length = 0;
    const sync = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    expect(sync.startFrom(RUN_B)).toBe(true);
    await put(sync, "p5.html", "five, edited");
    const summary = await finish(sync, RUN_C);

    expect(b.copies.sort()).toEqual(["_slots/a/new.html", "_slots/a/p3.html"]);
    expect(b.objects.get("_slots/a/p3.html")?.toString()).toBe("three, edited");
    expect(b.objects.get("_slots/a/new.html")?.toString()).toBe("new");
    // No byte of a carried file passes the admin: only the edited page is written.
    expect(b.writes.filter((w) => w.startsWith("_slots/a/"))).toEqual(["_slots/a/p5.html"]);
    expect(summary).toMatchObject({ written: 3, unchanged: 18, deleted: 0 });
    expect(Object.keys(manifest(b, "a").files)).toHaveLength(21);
  });

  it("makes the same requests for a one-page Stage whatever the site's size", async () => {
    const requests = async (n: number) => {
      const b = fakeStagingBucket();
      await twoStages(b, pages(n), { "p1.html": "one, edited" });
      const counted = requestCounter(b);
      const sync = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
      sync.startFrom(RUN_B);
      await put(sync, "p2.html", "two, edited");
      await finish(sync, RUN_C);
      expect(Object.keys(manifest(b, "a").files)).toHaveLength(n);
      return counted.since();
    };
    const small = await requests(30);
    expect(small).toEqual({ writes: 2, copies: 1, reads: 2, deletes: 1, listings: 0 });
    expect(await requests(3_000)).toEqual(small);
  });

  it("drops what the build removed, from the list and from the slot", async () => {
    const b = fakeStagingBucket();
    await twoStages(b, { ...pages(5), "old.html": "old" });
    const sync = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    sync.startFrom(RUN_B);
    sync.remove("old.html");
    const summary = await finish(sync, RUN_C);

    expect(summary.deleted).toBe(1);
    expect(manifest(b, "a").files["old.html"]).toBeUndefined();
    expect(b.objects.has("_slots/a/old.html")).toBe(false);
    expect(Object.keys(manifest(b, "a").files)).toHaveLength(5);
    // The served build keeps it until the next Stage serves this slot.
    expect(b.objects.has("_slots/b/old.html")).toBe(true);
  });

  it("drops what the Stage before removed, which this build never names", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, { ...pages(5), "gone.html": "gone" });
    await stageAll(b, "_slots/a", RUN_B, pages(5));
    const sync = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    sync.startFrom(RUN_B);
    await finish(sync, RUN_C);

    expect(b.objects.has("_slots/a/gone.html")).toBe(false);
    expect(Object.keys(manifest(b, "a").files).sort()).toEqual(Object.keys(pages(5)).sort());
  });

  it("fills an empty slot with server-side copies of the served build", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(12));
    b.writes.length = 0;
    const sync = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    expect(sync.startFrom(RUN_A)).toBe(true);
    await put(sync, "p0.html", "zero, edited");
    const summary = await finish(sync, RUN_B);

    expect(summary.location).toBe("_slots/b");
    expect(b.copies).toHaveLength(11);
    expect(b.writes.filter((w) => w.startsWith("_slots/b/"))).toEqual(["_slots/b/p0.html"]);
    expect(b.objects.get("_slots/b/p4.html")?.toString()).toBe("4");
  });

  it("after a sync of the slot that stopped, trusts nothing it holds and copies every carried file", async () => {
    const b = fakeStagingBucket();
    await twoStages(b, pages(6));
    // A sync of slot a that died: its manifest is gone, one file half-written.
    const broken = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    await broken.take("p1.html", html("half"), async (d) => void (await d.save("half")));
    await broken.abort();
    b.copies.length = 0;

    const sync = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    expect(sync.startFrom(RUN_B)).toBe(true);
    await put(sync, "p0.html", "zero, edited");
    await finish(sync, RUN_C);

    expect(b.copies.sort()).toEqual([1, 2, 3, 4, 5].map((i) => `_slots/a/p${i}.html`));
    expect(b.objects.get("_slots/a/p1.html")?.toString()).toBe("1");
  });
});

describe("epic #1872 — media and fonts of a build that starts from the served one", () => {
  it("names the build's assets in the manifest, also when it has none", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(2), { "media/b.png": "b", "media/a.png": "a" });
    expect(manifest(b, "a").assets).toEqual(["media/a.png", "media/b.png"]);
    await stageAll(b, "_slots/a", RUN_B, pages(2));
    expect(manifest(b, "b").assets).toEqual([]);
  });

  it("carries no asset over: one the build no longer references is gone, without a removal", async () => {
    const b = fakeStagingBucket();
    const media = { "media/kept.png": "kept", "media/dropped.png": "dropped" };
    await twoStages(b, pages(4), {}, media);
    b.writes.length = 0;
    const sync = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    expect(sync.startFrom(RUN_B)).toBe(true);
    // The build references one of the two; the slot holds its bytes already.
    await asset(sync, "media/kept.png", "kept");
    await finish(sync, RUN_C);

    const built = manifest(b, "a");
    expect(built.assets).toEqual(["media/kept.png"]);
    expect(built.files["media/dropped.png"]).toBeUndefined();
    expect(b.objects.has("_slots/a/media/dropped.png")).toBe(false);
    expect(b.objects.has("_slots/a/media/kept.png")).toBe(true);
    expect(b.writes.filter((w) => w.startsWith("_slots/a/"))).toEqual([]);
    expect(Object.keys(built.files)).toHaveLength(5);
  });

  it("an asset takes the path of a file the build removed, never of one it took over", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, { ...pages(2), "logo.png": "as a file" });
    const sync = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    sync.startFrom(RUN_A);
    // The served build's own file is still part of this build: no asset may shadow it.
    await expect(asset(sync, "logo.png", "as media")).rejects.toThrow(
      /both a file the build took over .* and a media file or font/,
    );
    sync.remove("logo.png");
    await asset(sync, "logo.png", "as media");
    await finish(sync, RUN_B);

    expect(manifest(b, "b").files["logo.png"]).toEqual(image("as media"));
    expect(manifest(b, "b").assets).toEqual(["logo.png"]);
    expect(b.objects.get("_slots/b/logo.png")?.toString()).toBe("as media");
  });

  it("knows a path by the served build's own list, not by what every object has", async () => {
    const b = fakeStagingBucket();
    // A no-extension page can be named like a property every object inherits.
    await stageAll(b, null, RUN_A, { constructor: "a page", "p0.html": "0" });
    const sync = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    sync.startFrom(RUN_A);
    expect(() => sync.remove("toString")).toThrow(/does not list it/);
    sync.remove("constructor");
    await finish(sync, RUN_B);
    expect(Object.keys(manifest(b, "b").files)).toEqual(["p0.html"]);
  });

  it("a build staged before manifests named their assets is no base", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(3), { "media/x.png": "x" });
    // As an older release wrote it: the same manifest without `assets`.
    const { assets: _assets, ...older } = manifest(b, "a");
    b.objects.set(stagedManifestKey("_slots/a"), Buffer.from(JSON.stringify(older)));

    const sync = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    expect(sync.startFrom(RUN_A)).toBe(false);
    // The caller hands over every file instead, as before.
    for (const [path, body] of Object.entries(pages(3))) await put(sync, path, body);
    await finish(sync, RUN_B);
    expect(Object.keys(manifest(b, "b").files)).toHaveLength(3);
    expect(manifest(b, "b").assets).toEqual([]);
  });
});

describe("epic #1872 — what a slot sync refuses of a build that starts from the served one", () => {
  it("has no base without a served build, or for another run than the served one", async () => {
    const b = fakeStagingBucket();
    const first = await GcsSlotSync.open(b.bucket, null, slotObjectsOf(b));
    expect(first.startFrom(RUN_A)).toBe(false);
    await put(first, "p0.html", "0");
    await finish(first, RUN_A);

    const second = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    expect(second.startFrom(RUN_C)).toBe(false);
    expect(() => second.remove("p0.html")).toThrow(/names no base/);
    // Nothing is carried: a build without a base lists what it handed over.
    await put(second, "only.html", "only");
    expect(await second.carryBaseOver()).toEqual([]);
    await finish(second, RUN_B);
    expect(Object.keys(manifest(b, "b").files)).toEqual(["only.html"]);
  });

  it("takes the base once, before the first file", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(2));
    const late = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    await put(late, "p0.html", "0");
    expect(() => late.startFrom(RUN_A)).toThrow(/once, before its first file/);
    await late.abort();

    const twice = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    expect(twice.startFrom(RUN_A)).toBe(true);
    expect(() => twice.startFrom(RUN_A)).toThrow(/once, before its first file/);
  });

  it("refuses a removal the served build cannot honour, and a path both written and removed", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(3), { "media/x.png": "x" });
    const sync = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    sync.startFrom(RUN_A);

    expect(() => sync.remove("never.html")).toThrow(/does not list it.*Build everything again/);
    expect(() => sync.remove("media/x.png")).toThrow(/media file or font/);
    sync.remove("p0.html");
    expect(() => sync.remove("p0.html")).toThrow(/removed twice/);
    await put(sync, "p1.html", "one, edited");
    expect(() => sync.remove("p1.html")).toThrow(/written to the build and then removed/);
  });

  it("a path written after its removal is part of the build again, with the new bytes", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(3));
    const sync = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    sync.startFrom(RUN_A);
    // A deleted page's path that a site file of this build takes.
    sync.remove("p0.html");
    await put(sync, "p0.html", "a site file now");
    await finish(sync, RUN_B);

    expect(manifest(b, "b").files["p0.html"]).toEqual(html("a site file now"));
    expect(b.objects.get("_slots/b/p0.html")?.toString()).toBe("a site file now");
    expect(Object.keys(manifest(b, "b").files)).toHaveLength(3);
  });

  it("takes no file and no removal once the served build's files were carried over", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(3));
    const sync = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    sync.startFrom(RUN_A);
    await put(sync, "p0.html", "zero, edited");
    const carried = await sync.carryBaseOver();
    expect(carried.map(([path]) => path).sort()).toEqual(["p1.html", "p2.html"]);
    expect([...sync.paths()].sort()).toEqual(["p0.html", "p1.html", "p2.html"]);
    expect(sync.has("p2.html")).toBe(true);
    // Asked again (the publisher, then finish): the same files, carried once.
    expect(await sync.carryBaseOver()).toBe(carried);

    await expect(put(sync, "late.html", "late")).rejects.toThrow(
      /after the base's files were carried over/,
    );
    expect(() => sync.remove("p1.html")).toThrow(/after the base's files were carried over/);
    await finish(sync, RUN_B);
    expect(Object.keys(manifest(b, "b").files)).toHaveLength(3);
  });

  it("fails the Stage when a carried file's copy fails, and serves nothing of the slot", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(3));
    // The served slot lost a file its manifest names.
    b.objects.delete("_slots/a/p2.html");
    const sync = await GcsSlotSync.open(b.bucket, "_slots/a", slotObjectsOf(b));
    sync.startFrom(RUN_A);
    await expect(finish(sync, RUN_B)).rejects.toThrow(/could not be written/);
    expect(b.objects.has(stagedManifestKey("_slots/b"))).toBe(false);
  });
});

describe("epic #1872 — a Stage levels the other slot with its build once recorded", () => {
  it("copies what differs, drops what the build lacks, and writes the served manifest: a twin", async () => {
    const b = fakeStagingBucket();
    // Slot a holds Stage 1, slot b Stage 2, which changed p3, added a page and dropped p19.
    await stageAll(b, null, RUN_A, pages(20), { "media/a.png": "a" });
    const { "p19.html": _dropped, ...kept } = pages(20);
    await stageAll(
      b,
      "_slots/a",
      RUN_B,
      { ...kept, "p3.html": "three, edited", "new.html": "new" },
      { "media/a.png": "a" },
    );
    b.copies.length = 0;
    const summary = await levelIdleSlot(b.bucket, "_slots/b", slotObjectsOf(b));
    expect(summary).toMatchObject({ location: "_slots/a", written: 2, deleted: 1 });
    expect(b.copies.sort()).toEqual(["_slots/a/new.html", "_slots/a/p3.html"]);
    // Slot a is now what staging serves (slot b): the same manifest, the same run.
    expect(manifest(b, "a")).toEqual(manifest(b, "b"));
    expect(b.objects.get("_slots/a/p3.html")?.toString()).toBe("three, edited");
    expect(b.objects.has("_slots/a/p19.html")).toBe(false);
    // The next Stage fills slot a and carries nothing over: no copy at all.
    b.copies.length = 0;
    const next = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    expect(next.startFrom(RUN_B)).toBe(true);
    await put(next, "p5.html", "five, edited");
    await asset(next, "media/a.png", "a");
    expect(await finish(next, RUN_C)).toMatchObject({ written: 1 });
    expect(b.copies).toEqual([]);
  });

  it("renews the slot's lease through its deletes and right before its manifest, and stops without a manifest once the lease is gone (review of #2054)", async () => {
    // Slot a holds 130 pages, slot b (served) 10 of them: levelling a
    // deletes 120 files (more than run at once), then writes the manifest.
    const setUp = async () => {
      const b = fakeStagingBucket();
      await stageAll(b, null, RUN_A, pages(130));
      await stageAll(b, "_slots/a", RUN_B, pages(10));
      return b;
    };
    const slotADeletes = (b: FakeStagingBucket) =>
      b.deletes.filter((d) => d.startsWith("_slots/a/")).length;

    // Renewed at every step (renewEveryMs 0): during the deletes, and after the last of them.
    const b = await setUp();
    const deletesAtRenewal: number[] = [];
    const sync = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    await sync.level({
      renew: async () => {
        deletesAtRenewal.push(slotADeletes(b));
      },
      renewEveryMs: 0,
    });
    expect(slotADeletes(b)).toBe(120);
    // Confirmed before the first change (only the manifest the open deleted).
    expect(deletesAtRenewal[0]).toBe(0);
    expect(deletesAtRenewal.some((n) => n > 0 && n < 120)).toBe(true);
    // The last renewal confirmed the lease after every delete, before the manifest.
    expect(deletesAtRenewal.at(-1)).toBe(120);
    expect(manifest(b, "a")).toEqual(manifest(b, "b"));

    // The lease is gone mid-deletes: nothing more is deleted, no manifest is written.
    const lost = await setUp();
    let renewals = 0;
    const cut = await GcsSlotSync.open(lost.bucket, "_slots/b", slotObjectsOf(lost));
    await expect(
      cut.level({
        renew: async () => {
          renewals += 1;
          if (slotADeletes(lost) > 0) throw new Error("another run holds staging slot a");
        },
        renewEveryMs: 0,
      }),
    ).rejects.toThrow("another run holds staging slot a");
    // Deletes already past their renewal may finish; none starts after it failed.
    const atFailure = slotADeletes(lost);
    expect(atFailure).toBeLessThan(120);
    expect(lost.objects.has(stagedManifestKey("_slots/a"))).toBe(false);
    await cut.abort();
    expect(slotADeletes(lost)).toBe(atFailure);
    expect(renewals).toBeGreaterThan(0);
  });

  it("opens no slot whose lease is gone: its manifest stays, nothing is copied (review of #2054)", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(10));
    await stageAll(b, "_slots/a", RUN_B, { ...pages(10), "p1.html": "one, edited" });
    const before = b.objects.get(stagedManifestKey("_slots/a"));
    b.copies.length = 0;
    await expect(
      levelIdleSlot(b.bucket, "_slots/b", slotObjectsOf(b), {
        renew: async () => {
          throw new Error("another run holds staging slot a");
        },
      }),
    ).rejects.toThrow("another run holds staging slot a");
    // The slot is another run's now: its manifest and its files are untouched.
    expect(b.objects.get(stagedManifestKey("_slots/a"))).toEqual(before);
    expect(b.copies).toEqual([]);
  });

  it("leaves a slot it could not finish without a manifest, and the next Stage copies what it needs", async () => {
    const b = fakeStagingBucket();
    await stageAll(b, null, RUN_A, pages(10));
    await stageAll(b, "_slots/a", RUN_B, {
      ...pages(10),
      "p1.html": "one, edited",
      "p2.html": "two, edited",
    });
    // The levelling is cut off: its second copy fails for good.
    let copied = 0;
    const objects = slotObjectsOf(b);
    const failing = {
      ...objects,
      copy: async (from: string, to: string) => {
        copied += 1;
        if (copied === 2) throw Object.assign(new Error("the carrier went away"), { code: 400 });
        await objects.copy(from, to);
      },
    };
    await expect(levelIdleSlot(b.bucket, "_slots/b", failing)).rejects.toThrow();
    // Not level: no manifest, so no Stage trusts what it holds.
    expect(b.objects.has(stagedManifestKey("_slots/a"))).toBe(false);
    // The next Stage fills slot a and copies what it needs, correctly.
    b.copies.length = 0;
    const next = await GcsSlotSync.open(b.bucket, "_slots/b", slotObjectsOf(b));
    expect(next.startFrom(RUN_B)).toBe(true);
    await put(next, "p5.html", "five, edited");
    await finish(next, RUN_C);
    // Without a manifest it cannot tell what the slot holds: it copies every carried file.
    expect(b.copies).toHaveLength(9);
    const built = manifest(b, "a");
    expect(built.runId).toBe(RUN_C);
    expect(b.objects.get("_slots/a/p1.html")?.toString()).toBe("one, edited");
    expect(b.objects.get("_slots/a/p5.html")?.toString()).toBe("five, edited");
  });

  it("takes about 50 s for 50,000 changed files at Cloud Storage's first write rate (the tail, off the next Stage's path)", async () => {
    // The pace of every slot write (provider-writes.ts): 1,000 writes a
    // second per bucket at first. A clock of the test's own advances by the
    // waits the pace asks for, so this measures the pace, not this machine.
    let now = 0;
    setWriteClockForTests({
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    });
    setBucketWriteRateForTests(null);
    setWriteBackoffForTests(1);
    try {
      const b = fakeStagingBucket({ keepBodies: false });
      const n = 50_000;
      const full = (tag: string) =>
        Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}/index.html`, `${tag}${i}`]));
      await stageAll(b, null, RUN_A, full("a"));
      // A Stage that changed every page (a header change), into slot b.
      await stageAll(b, "_slots/a", RUN_B, full("b"));
      const started = now;
      const summary = await levelIdleSlot(b.bucket, "_slots/b", slotObjectsOf(b));
      const seconds = (now - started) / 1000;
      expect(summary.written).toBe(n);
      expect(START_WRITES_PER_SECOND).toBe(1_000);
      // 50,000 copies at 1,000 a second, and the manifest.
      expect(seconds).toBeGreaterThanOrEqual(49.9);
      expect(seconds).toBeLessThan(51);
      console.info(`[measure] levelling 50,000 changed files: ${seconds.toFixed(1)} s at the pace`);
    } finally {
      setWriteClockForTests(null);
      setBucketWriteRateForTests(null);
      setWriteBackoffForTests(null);
    }
  }, 120_000);
});
