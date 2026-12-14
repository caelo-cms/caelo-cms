// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a build that starts from the build staging serves
 * (`BuildOutput.startFrom`): the disk output takes the base's files over as
 * hard links, a written path gets a file of its own, a removed path goes,
 * and the base's build is never touched.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskOutput } from "./build-output.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function builds(): Promise<{ root: string; base: string }> {
  const root = await mkdtemp(join(tmpdir(), "caelo-base-"));
  dirs.push(root);
  const base = join(root, "run-base");
  await mkdir(join(base, "news/one"), { recursive: true });
  await writeFile(join(base, "index.html"), "home, as staged");
  await writeFile(join(base, "news/one/index.html"), "one, as staged");
  await writeFile(join(base, "old.html"), "a page that is gone");
  return { root, base };
}

describe("a disk build that starts from the served build", () => {
  it("holds the base's files without copying them, and its own for what it writes", async () => {
    const { root, base } = await builds();
    const output = new DiskOutput(join(root, "run-next"));
    expect(await output.startFrom("run-base")).toBe(true);

    await output.write({ relPath: "news/one/index.html", content: "one, changed" });
    await output.write({ relPath: "news/two/index.html", content: "two, new" });
    await output.remove("old.html");
    await output.flush();

    const next = join(root, "run-next");
    // Kept: the same file under a second name.
    expect(await readFile(join(next, "index.html"), "utf8")).toBe("home, as staged");
    expect((await stat(join(next, "index.html"))).ino).toBe(
      (await stat(join(base, "index.html"))).ino,
    );
    // Written: a file of its own; the base keeps its bytes.
    expect(await readFile(join(next, "news/one/index.html"), "utf8")).toBe("one, changed");
    expect(await readFile(join(base, "news/one/index.html"), "utf8")).toBe("one, as staged");
    expect(await readFile(join(next, "news/two/index.html"), "utf8")).toBe("two, new");
    // Removed here, still part of the base.
    expect(await stat(join(next, "old.html")).catch(() => null)).toBeNull();
    expect(await readFile(join(base, "old.html"), "utf8")).toBe("a page that is gone");
  });

  it("answers false when the base's build is not there, and writes as any build", async () => {
    const { root } = await builds();
    const output = new DiskOutput(join(root, "run-alone"));
    expect(await output.startFrom("run-missing")).toBe(false);
    await output.write({ relPath: "index.html", content: "written" });
    await output.flush();
    expect(await readFile(join(root, "run-alone/index.html"), "utf8")).toBe("written");
  });
});
