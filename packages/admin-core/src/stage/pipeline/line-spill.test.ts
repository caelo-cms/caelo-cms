// SPDX-License-Identifier: MPL-2.0

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LineSpill } from "./line-spill.js";
import { DirectoryStore, type PipelineStore, pipelineKeys, SEGMENTS, segmentOf } from "./store.js";

const RUN = "00000000-0000-4000-8000-0000000000aa";
const dirs: string[] = [];

afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function store(): Promise<DirectoryStore> {
  const dir = await mkdtemp(join(tmpdir(), "line-spill-"));
  dirs.push(dir);
  return new DirectoryStore(dir);
}

/** A page id in segment `segment`, the `n`th of it. */
const idIn = (segment: string, n: number): string =>
  `${segment}${n.toString(16).padStart(6, "0")}-0000-4000-8000-000000000000`;
const lineOf = (id: string): string => `${id}\t{"e":"of ${id}","é":"ü"}`;

describe("#2053 — the lines a run writes by segment, spilled as the chunks come in", () => {
  it("reads back every line of the asked segments, a group at a time", async () => {
    const spill = new LineSpill(await store(), (part) => pipelineKeys.spill(RUN, "entries", part));
    // Three chunks, each with pages of many segments (as chunks in disk order are).
    const all = new Map<string, string>();
    for (let chunk = 0; chunk < 3; chunk += 1) {
      const lines: string[] = [];
      for (let i = 0; i < 40; i += 1) {
        const id = idIn(SEGMENTS[(i * 37 + chunk * 11) % 256] as string, chunk * 100 + i);
        lines.push(lineOf(id));
        all.set(id, lineOf(id));
      }
      await spill.put(lines);
    }
    const asked = [...new Set([...all.keys()].map(segmentOf))].sort();
    const groups = spill.groups(asked, 4);
    expect(groups.length).toBeGreaterThanOrEqual(3);
    expect(groups.flat()).toEqual(asked);
    const read = new Map<string, string>();
    for (const group of groups) {
      const bySegment = await spill.read(group);
      expect([...bySegment.keys()]).toEqual(group);
      for (const [segment, lines] of bySegment) {
        for (const [id, line] of lines) {
          expect(segmentOf(id)).toBe(segment);
          read.set(id, line);
        }
      }
    }
    expect(read).toEqual(all);
  });

  it("gathers the lines of many chunks into objects of a few MB", async () => {
    const dir = await store();
    const spill = new LineSpill(dir, (part) => pipelineKeys.spill(RUN, "entries", part));
    // Ten chunks of about 1 MB each: four objects (three of three chunks, the
    // last one's at the flush), not ten.
    const payload = "x".repeat(10_000);
    const all = new Map<string, string>();
    for (let chunk = 0; chunk < 10; chunk += 1) {
      const lines: string[] = [];
      for (let i = 0; i < 100; i += 1) {
        const id = idIn(SEGMENTS[(i * 7 + chunk) % 256] as string, chunk * 1000 + i);
        lines.push(`${id}\t${payload}`);
        all.set(id, `${id}\t${payload}`);
      }
      await spill.put(lines);
    }
    await spill.flush();
    const objects = [0, 1, 2, 3, 4, 5].map((n) => pipelineKeys.spill(RUN, "entries", n));
    const stored = await Promise.all(objects.map((key) => dir.stat(key)));
    expect(stored.map((s) => s !== null)).toEqual([true, true, true, true, false, false]);
    const read = new Map<string, string>();
    const asked = [...new Set([...all.keys()].map(segmentOf))].sort();
    for (const group of spill.groups(asked, 8)) {
      for (const lines of (await spill.read(group)).values()) {
        for (const [id, line] of lines) read.set(id, line);
      }
    }
    expect(read).toEqual(all);
  });

  it("reads only the asked segments, also where a chunk's range passes others", async () => {
    const spill = new LineSpill(await store(), (part) => pipelineKeys.spill(RUN, "record", part));
    const lines = ["10", "20", "30"].map((s) => lineOf(idIn(s, 1)));
    await spill.put(lines);
    const read = await spill.read(["10", "30"]);
    expect([...read.keys()]).toEqual(["10", "30"]);
    expect([...(read.get("10") as Map<string, string>).values()]).toEqual([lines[0]]);
    expect([...(read.get("30") as Map<string, string>).values()]).toEqual([lines[2]]);
  });

  it("refuses a line that is no page's line", async () => {
    const spill = new LineSpill(await store(), (part) => pipelineKeys.spill(RUN, "entries", part));
    await expect(spill.put(["no tab here"])).rejects.toThrow("no page's line");
    await expect(spill.put([`${idIn("aa", 1)}\ttwo\nlines`])).rejects.toThrow("no page's line");
  });

  // Codex on #2059: a failed run deletes its prefix, and a put still on its
  // way when the bucket lists it would leave its object behind.
  it("a run that ends waits for the puts on their way, failed or not, and takes no more", async () => {
    const inner = await store();
    const held: (() => void)[] = [];
    let landed = 0;
    const slow: PipelineStore = {
      put: async (key, body) => {
        await new Promise<void>((resolve) => held.push(resolve));
        if (key.endsWith("/1.jsonl")) throw new Error("the bucket said no");
        await inner.put(key, body);
        landed += 1;
      },
      get: (key) => inner.get(key),
      stat: (key) => inner.stat(key),
      getRange: (key, start, length) => inner.getRange(key, start, length),
      delete: (keys) => inner.delete(keys),
      deletePrefix: (prefix) => inner.deletePrefix(prefix),
      readUrl: (key) => inner.readUrl(key),
      writeUrl: (key) => inner.writeUrl(key),
    };
    const spill = new LineSpill(slow, (part) => pipelineKeys.spill(RUN, "entries", part));
    // Each line fills an object: two objects on their way, the second fails.
    const big = "x".repeat(2 * 1024 * 1024);
    await spill.put([`${idIn("01", 1)}\t${big}`]);
    await spill.put([`${idIn("02", 1)}\t${big}`]);
    expect(held).toHaveLength(2);
    let closed = false;
    const closing = spill.close().then(() => {
      closed = true;
    });
    await Bun.sleep(5);
    expect(closed).toBeFalse();
    for (const release of held.splice(0)) release();
    await closing;
    expect(landed).toBe(1);
    await expect(spill.put([lineOf(idIn("03", 1))])).rejects.toThrow("the run has ended");
  });

  it("ends the run with a put that failed, at the next put or the read", async () => {
    const inner = await store();
    let fail = false;
    const failing: PipelineStore = {
      put: async (key, body) => {
        if (fail) throw new Error("the bucket said no");
        await inner.put(key, body);
      },
      get: (key) => inner.get(key),
      stat: (key) => inner.stat(key),
      getRange: (key, start, length) => inner.getRange(key, start, length),
      delete: (keys) => inner.delete(keys),
      deletePrefix: (prefix) => inner.deletePrefix(prefix),
      readUrl: (key) => inner.readUrl(key),
      writeUrl: (key) => inner.writeUrl(key),
    };
    const spill = new LineSpill(failing, (part) => pipelineKeys.spill(RUN, "entries", part));
    fail = true;
    await spill.put([lineOf(idIn("01", 1))]);
    await expect(spill.read(["01"])).rejects.toThrow("the bucket said no");
  });
});
