// SPDX-License-Identifier: MPL-2.0

/**
 * The run store of a Google Cloud install (gcs-pipeline-store.ts) against a
 * fake Cloud Storage, with both of the bucket's callers: the admin's
 * account behind the store, and the render job's account behind the `gs`
 * transport a shard uses on the URLs the store hands out.
 */

import { describe, expect, it } from "bun:test";
import { gcsObjects } from "@caelo-cms/static-generator/gcs";
import { type FakeGcsCaller, fakeGcs } from "@caelo-cms/static-generator/testing/fake-gcs";
import { gcsPipelineStore } from "./gcs-pipeline-store.js";
import { readShardObject } from "./shard-output.js";
import { DirectoryStore, failureNotesUrl, keyClass, pipelineKeys } from "./store.js";

const BUCKET = "acme-caelo-production-pipeline";
const RUN = "0b8f6c1e-6c55-4c6e-9d0a-0d6a3a0f7a11";
const OTHER = "7d1c3a52-0f0e-4f0b-8a53-3f2f9a6f4c02";
const SHA = "a".repeat(64);
const text = (b: Uint8Array | null | undefined) =>
  b === null || b === undefined ? null : new TextDecoder().decode(b);

/** The render job's account, as render-job-setup.ts grants it. */
const RENDER_JOB: FakeGcsCaller = {
  read: true,
  create: (object) => /^runs\/[^/]+\/out\//.test(object),
  replace: false,
};

/** Every key the pipeline has, for one run. */
function everyKey(run: string): string[] {
  return [
    pipelineKeys.manifest(run),
    pipelineKeys.segment(run, "site", SHA),
    pipelineKeys.input(run, 3),
    pipelineKeys.runContent(run, 3),
    pipelineKeys.pack(run, 3),
    pipelineKeys.packIndex(run, 3),
    pipelineKeys.result(run, 3),
    pipelineKeys.attachment(run, 3, "core:references"),
    pipelineKeys.summary(run, 1),
    // The coordinator's own: no shard reads or writes it.
    pipelineKeys.spill(run, "entries", 3),
    pipelineKeys.entries(run),
    pipelineKeys.entriesSegment(run, "3f"),
    pipelineKeys.entriesSummary(run),
    pipelineKeys.consumerKept(run, 3, "core:references"),
    pipelineKeys.faces(run),
    pipelineKeys.content(run, 3),
  ];
}

describe("gcsPipelineStore", () => {
  it("stores an object under its key and reads it back, whole and in ranges", async () => {
    const gcs = fakeGcs();
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    await store.put(pipelineKeys.manifest(RUN), '{"v":1}');
    await store.put(pipelineKeys.input(RUN, 0), new TextEncoder().encode("0123456789"));
    expect([...gcs.objects.keys()].sort()).toEqual([
      `${BUCKET}/runs/${RUN}/in/chunks/0.json`,
      `${BUCKET}/runs/${RUN}/in/manifest.json`,
    ]);
    expect(text(await store.get(pipelineKeys.manifest(RUN)))).toBe('{"v":1}');
    expect(text(await store.getRange(pipelineKeys.input(RUN, 0), 4, 3))).toBe("456");
    expect(await store.get(pipelineKeys.result(RUN, 0))).toBeNull();
    await expect(store.getRange(pipelineKeys.pack(RUN, 0), 0, 4)).rejects.toThrow("is not there");
  });

  it("answers an object's size and the bucket's creation time without reading it", async () => {
    const at = new Date("2026-12-16T21:00:00.000Z");
    const gcs = fakeGcs({ now: () => at });
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    expect(await store.stat(pipelineKeys.pack(RUN, 3))).toBeNull();
    gcs.objects.set(`${BUCKET}/${pipelineKeys.pack(RUN, 3)}`, new Uint8Array(1234));
    expect(await store.stat(pipelineKeys.pack(RUN, 3))).toEqual({ bytes: 1234, createdAt: at });
    // Metadata only: no media download.
    expect(gcs.requests.every((r) => r.query.alt !== "media")).toBe(true);
    await expect(store.stat("elsewhere/x")).rejects.toThrow();
  });

  it("lets the coordinator refuse an output created before the run's tasks started", async () => {
    let clock = new Date("2026-12-16T21:00:00.000Z");
    const gcs = fakeGcs({ now: () => clock });
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    // Planted by someone holding the job's token, ahead of the run.
    gcs.objects.set(`${BUCKET}/${pipelineKeys.result(RUN, 3)}`, new TextEncoder().encode("{}"));
    clock = new Date("2026-12-16T21:00:05.000Z");
    const startedAt = new Date("2026-12-16T21:00:04.000Z");
    await expect(
      readShardObject(
        { store, startedAt },
        pipelineKeys.result(RUN, 3),
        "result",
        "chunk 3's result",
      ),
    ).rejects.toThrow("before this run's shards started");
    // Created by a task after the start: read, exactly its bytes.
    gcs.objects.set(`${BUCKET}/${pipelineKeys.result(RUN, 4)}`, new TextEncoder().encode("{}"));
    expect(
      text(
        await readShardObject(
          { store, startedAt },
          pipelineKeys.result(RUN, 4),
          "result",
          "chunk 4's result",
        ),
      ),
    ).toBe("{}");
  });

  it("replaces what the admin writes again", async () => {
    const gcs = fakeGcs();
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    await store.put(pipelineKeys.entries(RUN), "one");
    await store.put(pipelineKeys.entries(RUN), "two");
    expect(text(await store.get(pipelineKeys.entries(RUN)))).toBe("two");
  });

  it("hands a shard gs:// URLs: read for a run's inputs and kept content, write for its outputs, nothing else", async () => {
    const store = gcsPipelineStore(BUCKET, fakeGcs().deps);
    for (const key of everyKey(RUN)) {
      const cls = keyClass(key);
      if (cls === "run-in" || cls === "kept-in") {
        expect(await store.readUrl(key)).toBe(`gs://${BUCKET}/${key}`);
      } else await expect(store.readUrl(key)).rejects.toThrow("a shard reads only a run's inputs");
      if (cls === "run-out") expect(await store.writeUrl(key)).toBe(`gs://${BUCKET}/${key}`);
      else await expect(store.writeUrl(key)).rejects.toThrow("a shard writes only a run's outputs");
    }
  });

  it("makes no call for a URL: a manifest of a thousand objects costs nothing", async () => {
    const gcs = fakeGcs();
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    for (let chunk = 0; chunk < 250; chunk += 1) {
      await store.readUrl(pipelineKeys.input(RUN, chunk));
      await store.writeUrl(pipelineKeys.pack(RUN, chunk));
      await store.writeUrl(pipelineKeys.packIndex(RUN, chunk));
      await store.writeUrl(pipelineKeys.result(RUN, chunk));
    }
    expect(gcs.requests).toHaveLength(0);
    expect(gcs.tokenAsks).toHaveLength(0);
  });

  it("refuses a key that is none of the pipeline's, before it touches the bucket", async () => {
    const gcs = fakeGcs();
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    for (const key of ["runs/x/in/manifest.json", `runs/${RUN}/kept.json`, "anything", ""]) {
      await expect(store.put(key, "x")).rejects.toThrow("is no key of the Stage pipeline");
      await expect(store.get(key)).rejects.toThrow("is no key of the Stage pipeline");
      await expect(store.delete([key])).rejects.toThrow("is no key of the Stage pipeline");
    }
    expect(gcs.requests).toHaveLength(0);
  });

  it("deletes keys, and takes one that is gone as done", async () => {
    const gcs = fakeGcs();
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    await store.put(pipelineKeys.input(RUN, 0), "a");
    await store.put(pipelineKeys.input(RUN, 1), "b");
    await store.delete([pipelineKeys.input(RUN, 0), pipelineKeys.input(RUN, 7)]);
    expect([...gcs.objects.keys()]).toEqual([`${BUCKET}/runs/${RUN}/in/chunks/1.json`]);
  });

  it("deletes a run whole and leaves the other runs and what the admin keeps", async () => {
    const gcs = fakeGcs({ pageSize: 3 });
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    for (const key of [...everyKey(RUN), ...everyKey(OTHER)]) {
      gcs.objects.set(`${BUCKET}/${key}`, new Uint8Array([1]));
    }
    await store.deletePrefix(pipelineKeys.runPrefix(RUN));
    // What outlives a run stays: the kept content, the pages' entries, a
    // consumer's kept object, the faces.
    expect([...gcs.objects.keys()].filter((k) => k.includes(RUN)).sort()).toEqual([
      `${BUCKET}/content/${RUN}/3.json`,
      `${BUCKET}/entries/${RUN}.jsonl`,
      `${BUCKET}/entries/${RUN}/3f.jsonl`,
      `${BUCKET}/entries/${RUN}/summary.json`,
      `${BUCKET}/faces/${RUN}.json`,
      `${BUCKET}/packs/${RUN}/3.core.references`,
    ]);
    // The spill went with its run; the other run keeps all of its own.
    expect([...gcs.objects.keys()].filter((k) => k.includes(OTHER))).toHaveLength(
      everyKey(OTHER).length,
    );
    await store.deletePrefix(pipelineKeys.keptPrefix(RUN));
    // A run that never committed: its content and its entries go whole too.
    await store.deletePrefix(pipelineKeys.contentPrefix(RUN));
    await store.deletePrefix(pipelineKeys.entriesPrefix(RUN));
    // The one-object keeps are deleted by key.
    expect([...gcs.objects.keys()].filter((k) => k.includes(RUN)).sort()).toEqual([
      `${BUCKET}/entries/${RUN}.jsonl`,
      `${BUCKET}/faces/${RUN}.json`,
    ]);
    await store.delete([pipelineKeys.faces(RUN), pipelineKeys.entries(RUN)]);
    expect([...gcs.objects.keys()].some((k) => k.includes(RUN))).toBe(false);
    // A run that left nothing is fine.
    await store.deletePrefix(pipelineKeys.runPrefix(RUN));
  });

  it("deletes whole only a run's prefix: never the bucket, runs/, packs/ or content/", async () => {
    const gcs = fakeGcs();
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    for (const prefix of [
      "",
      "/",
      "runs",
      "runs/",
      "packs/",
      "content/",
      `runs/${RUN}/in`,
      "runs/abc",
      `faces/${RUN}`,
      "entries/abc",
    ]) {
      await expect(store.deletePrefix(prefix)).rejects.toThrow("is no run's prefix");
    }
    expect(gcs.requests).toHaveLength(0);
  });

  it("says when the admin's account lacks its grant", async () => {
    const gcs = fakeGcs();
    gcs.as({ read: false, create: null, replace: false });
    const store = gcsPipelineStore(BUCKET, gcs.deps);
    await expect(store.put(pipelineKeys.manifest(RUN), "{}")).rejects.toThrow(
      "cms-provision upgrade",
    );
    await expect(store.get(pipelineKeys.manifest(RUN))).rejects.toThrow("was refused (403)");
  });

  it("refuses a name that is no bucket", () => {
    expect(() => gcsPipelineStore("gs://bucket", fakeGcs().deps)).toThrow("is not a bucket name");
  });
});

describe("one run through the store and the render job's account", () => {
  it("the shard reads what the admin wrote, the admin reads what the shard created, and neither path lets the shard change an object", async () => {
    const gcs = fakeGcs();
    const store = gcsPipelineStore(BUCKET, gcs.deps);

    // The admin writes the manifest and an input.
    await store.put(pipelineKeys.manifest(RUN), '{"v":1}');
    await store.put(pipelineKeys.input(RUN, 0), '{"chunk":0}');
    const inputUrl = await store.readUrl(pipelineKeys.input(RUN, 0));
    const packUrl = await store.writeUrl(pipelineKeys.pack(RUN, 0));
    const resultUrl = await store.writeUrl(pipelineKeys.result(RUN, 0));

    // The shard, as the render job's account, on those URLs.
    gcs.as(RENDER_JOB);
    const shard = gcsObjects(gcs.deps);
    const name = (url: string) => url.slice(`gs://${BUCKET}/`.length);
    expect(text(await shard.read(BUCKET, name(inputUrl)))).toBe('{"chunk":0}');
    // ... and a page's kept content, which the admin wrote for an earlier run.
    gcs.as({ read: true, create: () => true, replace: true });
    await store.put(pipelineKeys.content(OTHER, 0), '{"pages":[]}');
    const contentUrl = await store.readUrl(pipelineKeys.content(OTHER, 0));
    gcs.as(RENDER_JOB);
    expect(text(await shard.read(BUCKET, name(contentUrl)))).toBe('{"pages":[]}');
    await expect(
      shard.write(BUCKET, pipelineKeys.content(RUN, 0), new Uint8Array([1]), { createOnly: true }),
    ).rejects.toThrow("was refused (403)");
    await shard.write(BUCKET, name(packUrl), new TextEncoder().encode("PACK"), {
      createOnly: true,
    });
    await shard.write(BUCKET, name(resultUrl), new TextEncoder().encode('{"ok":true}'), {
      createOnly: true,
    });
    // It cannot replace its own output, write an input or touch what the admin keeps.
    expect(
      await shard.write(BUCKET, name(resultUrl), new TextEncoder().encode('{"ok":false}'), {
        createOnly: true,
      }),
    ).toBe("exists");
    await expect(
      shard.write(BUCKET, pipelineKeys.input(RUN, 1), new Uint8Array([1]), { createOnly: true }),
    ).rejects.toThrow("was refused (403)");
    await expect(
      shard.write(BUCKET, pipelineKeys.entries(RUN), new Uint8Array([1]), {
        createOnly: true,
      }),
    ).rejects.toThrow("was refused (403)");
    await expect(shard.remove(BUCKET, name(packUrl))).rejects.toThrow("was refused (403)");

    // The admin reads the outputs and keeps the pages' entries.
    gcs.as({ read: true, create: () => true, replace: true });
    expect(text(await store.get(pipelineKeys.result(RUN, 0)))).toBe('{"ok":true}');
    expect(text(await store.getRange(pipelineKeys.pack(RUN, 0), 1, 2))).toBe("AC");
    await store.put(pipelineKeys.entries(RUN), "{}");
    await store.deletePrefix(pipelineKeys.runPrefix(RUN));
    expect([...gcs.objects.keys()].sort()).toEqual([
      `${BUCKET}/content/${OTHER}/0.json`,
      `${BUCKET}/entries/${RUN}.jsonl`,
    ]);
  });
});

describe("epic #1872 — where a failed render task leaves its message", () => {
  const RUN_ID = "0b8f6c1e-6c55-4c6e-9d0a-0d6a3a0f7a11";

  it("is a prefix under the run's outputs, from a key the store hands a write URL for", async () => {
    // Codex review of #2052: a store gives URLs for whole keys only (the
    // bucket store only for outputs), never for a prefix.
    const gcs = gcsPipelineStore("acme-caelo-production-pipeline", fakeGcs().deps);
    await expect(gcs.readUrl(pipelineKeys.failureNotesPrefix(RUN_ID))).rejects.toThrow();
    const url = await failureNotesUrl(gcs, RUN_ID);
    expect(url).toBe(`gs://acme-caelo-production-pipeline/runs/${RUN_ID}/out/failed/`);
    expect(keyClass(pipelineKeys.failureNote(RUN_ID, 4))).toBe("run-out");
    expect(await gcs.writeUrl(pipelineKeys.failureNote(RUN_ID, 4))).toBe(`${url}4.txt`);
    const local = await failureNotesUrl(new DirectoryStore("/tmp/caelo-pipeline"), RUN_ID);
    expect(local).toBe(`file:///tmp/caelo-pipeline/runs/${RUN_ID}/out/failed/`);
  });
});
