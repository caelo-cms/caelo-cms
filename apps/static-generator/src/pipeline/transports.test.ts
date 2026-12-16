// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a shard's writes are create-only: an object at its output
 * that someone else put there is never counted as the shard's own
 * (`docs/dev/stage-pipeline.md`, section 3).
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readObject, writeObject } from "./transports.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function dir(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "caelo-transport-"));
  dirs.push(d);
  return d;
}

describe("#1872 — the file transport", () => {
  it("creates an object whole and reads it back; a missing one is not there yet", async () => {
    const d = await dir();
    const url = pathToFileURL(join(d, "out/chunks/0.result.json")).href;
    expect(await readObject(url)).toBeNull();
    await writeObject(url, "{}");
    expect(Buffer.from((await readObject(url)) as Uint8Array).toString()).toBe("{}");
    // No temporary file is left beside it.
    expect(await readdir(join(d, "out/chunks"))).toEqual(["0.result.json"]);
  });

  it("refuses to write over an object someone else put there, and leaves it as it was", async () => {
    const d = await dir();
    const path = join(d, "0.pack");
    await writeFile(path, "planted");
    await expect(writeObject(pathToFileURL(path).href, "the shard's own")).rejects.toThrow(
      "does not take it for its own",
    );
    expect(await readFile(path, "utf8")).toBe("planted");
    expect(await readdir(d)).toEqual(["0.pack"]);
  });

  it("takes the same bytes written again (a write whose answer was lost) as done", async () => {
    const d = await dir();
    const url = pathToFileURL(join(d, "0.index.json")).href;
    await writeObject(url, "same");
    await writeObject(url, "same");
    expect(Buffer.from((await readObject(url)) as Uint8Array).toString()).toBe("same");
  });
});
