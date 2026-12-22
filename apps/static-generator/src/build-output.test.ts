// SPDX-License-Identifier: MPL-2.0

/**
 * #1877 — a build's write waits for room in its window of files in flight,
 * never for the destination: the next pages compose while these upload.
 * The window stays bounded, the first failure stops the build, and
 * `flush` waits for every file.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeBuildPayload, encodeBuildPayload } from "@caelo-cms/plugin-host";
import {
  DiskOutput,
  FilesInFlight,
  fileEventLine,
  type StreamedFile,
  StreamOutput,
} from "./build-output.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("FilesInFlight", () => {
  it("lets a file in while there is room, then waits until one arrives", async () => {
    const window = new FilesInFlight(2, 1_000);
    await window.enter(10);
    await window.enter(10);
    let third = false;
    const waiting = window.enter(10).then(() => {
      third = true;
    });
    await Bun.sleep(5);
    expect(third).toBe(false);
    window.leave(10, null);
    await waiting;
    expect(third).toBe(true);
    expect(window.count).toBe(2);
  });

  it("bounds the bytes too, but a file larger than the window still goes, alone", async () => {
    const window = new FilesInFlight(100, 50);
    await window.enter(500);
    let second = false;
    const waiting = window.enter(10).then(() => {
      second = true;
    });
    await Bun.sleep(5);
    expect(second).toBe(false);
    window.leave(500, null);
    await waiting;
    expect(second).toBe(true);
  });

  it("keeps the first failure: every later enter and the drain reject with it", async () => {
    const window = new FilesInFlight(1, 1_000);
    await window.enter(1);
    const waiting = window.enter(1);
    window.leave(1, new Error("the provider refused p1"));
    await expect(waiting).rejects.toThrow("the provider refused p1");
    await expect(window.enter(1)).rejects.toThrow("the provider refused p1");
    await expect(window.drain()).rejects.toThrow("the provider refused p1");
  });
});

describe("StreamOutput", () => {
  it("sends files without waiting for their acknowledgement, up to the window", async () => {
    const sent: StreamedFile[] = [];
    const out = new StreamOutput((e) => sent.push(e));
    for (let i = 0; i < StreamOutput.WINDOW; i += 1) {
      await out.write({ relPath: `p${i}/index.html`, content: `<p>${i}</p>` });
    }
    expect(sent).toHaveLength(StreamOutput.WINDOW);
    let next = false;
    const blocked = out.write({ relPath: "last.html", content: "x" }).then(() => {
      next = true;
    });
    await Bun.sleep(5);
    expect(next).toBe(false);
    out.acknowledge(sent[0]?.id ?? 0, null);
    await blocked;
    expect(sent.at(-1)?.relPath).toBe("last.html");
    expect(Buffer.from(sent[1]?.body ?? "", "base64").toString()).toBe("<p>1</p>");
    // flush waits for every acknowledgement.
    let flushed = false;
    const flushing = out.flush().then(() => {
      flushed = true;
    });
    for (const e of sent.slice(1)) out.acknowledge(e.id, null);
    await flushing;
    expect(flushed).toBe(true);
  });

  it("fails the next write and the flush with the admin's refusal of an earlier file", async () => {
    const sent: StreamedFile[] = [];
    const out = new StreamOutput((e) => sent.push(e));
    await out.write({ relPath: "a.html", content: "a" });
    out.acknowledge(sent[0]?.id ?? 0, "the upload refused a.html");
    await expect(out.write({ relPath: "b.html", content: "b" })).rejects.toThrow(
      "the upload refused a.html",
    );
    await expect(out.flush()).rejects.toThrow("the upload refused a.html");
  });

  it("fails everything once the admin closed the channel", async () => {
    const out = new StreamOutput(() => undefined);
    await out.write({ relPath: "a.html", content: "a" });
    out.close("the admin went away");
    await expect(out.flush()).rejects.toThrow("the admin went away");
    await expect(out.write({ relPath: "b.html", content: "b" })).rejects.toThrow(
      "the admin went away",
    );
  });
});

describe("fileEventLine", () => {
  it("reads back as the event the build payload encoding writes", () => {
    const event: StreamedFile = {
      kind: "file",
      id: 7,
      relPath: 'a "quoted"/päge\\x.html',
      body: Buffer.from("<p>ü</p>").toString("base64"),
      contentType: "text/html; charset=utf-8",
      alwaysUpload: true,
    };
    const line = fileEventLine(event);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1).includes("\n")).toBe(false);
    expect(decodeBuildPayload(line.slice(0, -1))).toEqual(
      decodeBuildPayload(encodeBuildPayload(event)) as StreamedFile,
    );
  });
});

describe("DiskOutput", () => {
  it("writes behind the build and flush waits for every file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "caelo-disk-output-"));
    dirs.push(dir);
    const out = new DiskOutput(dir);
    for (let i = 0; i < 100; i += 1) {
      await out.write({ relPath: `p${i}/index.html`, content: `<p>${i}</p>` });
    }
    await out.flush();
    expect(await readFile(join(dir, "p99/index.html"), "utf8")).toBe("<p>99</p>");
    expect(await readFile(join(dir, "p0/index.html"), "utf8")).toBe("<p>0</p>");
  });

  it("refuses a path outside the build directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "caelo-disk-output-"));
    dirs.push(dir);
    await expect(new DiskOutput(dir).write({ relPath: "../x.html", content: "x" })).rejects.toThrow(
      /escapes build directory/,
    );
  });
});
