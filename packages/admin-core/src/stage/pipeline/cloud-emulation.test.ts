// SPDX-License-Identifier: MPL-2.0

/**
 * perf/stage-cloud-bounds — the stage-time harness's cloud emulation
 * (cloud-emulation.ts): asked for only in a measurement and only for this
 * machine, every store call and every file put makes its round trip to the
 * far end, and the objects and files stay where the local backend keeps
 * them.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskOutput } from "@caelo-cms/static-generator";
import {
  BENCH_CLOUD_ENV,
  cloudEmulationOf,
  emulatedCloudOutput,
  emulatedCloudStore,
  pollingLauncher,
} from "./cloud-emulation.js";
import type { ShardLauncher } from "./launcher.js";
import { DirectoryStore } from "./store.js";

/** The far end: counts the calls by kind and the bytes each way. */
const calls: { kind: string; sent: number; asked: number }[] = [];
let server: ReturnType<typeof Bun.serve>;
let origin = "";
const dirs: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const sent = req.body ? (await req.arrayBuffer()).byteLength : 0;
      const asked = Number(url.searchParams.get("bytes") ?? 0);
      calls.push({ kind: url.pathname.replace("/op/", ""), sent, asked });
      return asked > 0 ? new Response(new Uint8Array(asked)) : Response.json({ ok: true });
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});
afterAll(async () => {
  server.stop(true);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function dir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "caelo-cloud-emulation-"));
  dirs.push(d);
  return d;
}

describe("the cloud emulation of a measurement (cloud-emulation.ts)", () => {
  it("is asked for only with the measurement's throwaway database and a loopback origin", () => {
    expect(cloudEmulationOf({})).toBeNull();
    expect(() => cloudEmulationOf({ [BENCH_CLOUD_ENV]: "http://127.0.0.1:4399" })).toThrow(
      "needs CAELO_SCALE_GATE_THROWAWAY_DB=1",
    );
    expect(() =>
      cloudEmulationOf({
        [BENCH_CLOUD_ENV]: "https://storage.googleapis.com",
        CAELO_SCALE_GATE_THROWAWAY_DB: "1",
      }),
    ).toThrow("loopback origin");
    expect(
      cloudEmulationOf({
        [BENCH_CLOUD_ENV]: "http://127.0.0.1:4399",
        CAELO_SCALE_GATE_THROWAWAY_DB: "1",
      }),
    ).toEqual({ origin: "http://127.0.0.1:4399" });
  });

  it("puts a round trip before each store call and keeps the objects in the store", async () => {
    calls.length = 0;
    const inner = new DirectoryStore(await dir());
    const store = emulatedCloudStore(inner, { origin });
    const key = "runs/00000000-0000-4000-8000-000000000001/out/chunks/0.pack";
    await store.put(key, "twelve bytes");
    expect(await store.stat(key)).toMatchObject({ bytes: 12 });
    expect(Buffer.from((await store.getRange(key, 0, 6)) as Uint8Array).toString()).toBe("twelve");
    expect(Buffer.from((await store.get(key)) as Uint8Array).toString()).toBe("twelve bytes");
    await store.delete([key]);
    expect(await inner.get(key)).toBeNull();
    // A missing object costs a round trip that brings nothing back.
    expect(await store.get(key)).toBeNull();
    expect(calls.map((c) => [c.kind, c.sent, c.asked])).toEqual([
      ["put", 12, 0],
      ["stat", 0, 0],
      ["get", 0, 6],
      ["get", 0, 12],
      ["delete", 0, 0],
      ["stat", 0, 0],
    ]);
    expect(await store.readUrl(key)).toBe(await inner.readUrl(key));
  });

  it("puts each file as the Firebase upload does: the plain bytes and the gzip sent, the file kept", async () => {
    calls.length = 0;
    const build = await dir();
    const output = emulatedCloudOutput(new DiskOutput(build), { origin });
    const html = `<html><body>${"<p>Some text of a page.</p>".repeat(200)}</body></html>`;
    await output.write({ relPath: "a/index.html", content: html });
    await output.flush();
    expect(await readFile(join(build, "a/index.html"), "utf8")).toBe(html);
    const uploads = calls.filter((c) => c.kind === "upload").map((c) => c.sent);
    expect(uploads).toHaveLength(2);
    // The plain bytes to the staging slot, the gzip (much smaller) to Hosting.
    expect(uploads).toContain(Buffer.byteLength(html));
    expect(Math.min(...uploads)).toBeLessThan(Buffer.byteLength(html) / 4);
  });

  it("takes the chunk events away: a render job's tasks report nothing", async () => {
    const launcher: ShardLauncher = {
      addsVerdicts: true,
      shardsFor: async () => 3,
      start: async () => ({
        startedAt: new Date(0),
        ended: Promise.resolve([]),
        onChunk: () => undefined,
      }),
    };
    const polling = pollingLauncher(launcher);
    expect(polling.addsVerdicts).toBe(true);
    expect(await polling.shardsFor(10)).toBe(3);
    const run = await polling.start({
      runId: "r",
      manifestUrl: "file:///m",
      shards: 3,
      signal: new AbortController().signal,
    });
    expect(run.onChunk).toBeUndefined();
    expect(run.startedAt).toEqual(new Date(0));
  });
});
