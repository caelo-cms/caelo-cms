// SPDX-License-Identifier: MPL-2.0

import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncContents } from "./sync-contents.js";

const dirs: string[] = [];
async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "sync-contents-"));
  dirs.push(root);
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(root, rel, ".."), { recursive: true });
    await writeFile(join(root, rel), body);
  }
  return root;
}
async function listing(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(`${childRel}/`, ...(await listing(root, childRel)));
    else out.push(childRel);
  }
  return out.sort();
}

afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("syncContents", () => {
  it("removes a page that is gone, including its now-empty directory", async () => {
    // Regression: the empty-directory prune called rm() without
    // `recursive`, which always throws EISDIR — the first build after a
    // page disappeared failed the whole staging deploy.
    const dst = await tree({ "index.html": "old", "kontakt/index.html": "k" });
    const src = await tree({ "index.html": "new" });
    await syncContents(src, dst);
    expect(await listing(dst)).toEqual(["index.html"]);
    expect(await readFile(join(dst, "index.html"), "utf8")).toBe("new");
  });

  it("replaces a directory with a file and a file with a directory at the same path", async () => {
    const dst = await tree({ "a/index.html": "dir-form", b: "file-form" });
    const src = await tree({ a: "file-now", "b/index.html": "dir-now" });
    await syncContents(src, dst);
    expect(await listing(dst)).toEqual(["a", "b/", "b/index.html"]);
    expect(await readFile(join(dst, "a"), "utf8")).toBe("file-now");
  });

  it("keeps nested files and prunes only empty directories", async () => {
    const dst = await tree({ "x/y/z.html": "1", "x/keep.html": "2" });
    const src = await tree({ "x/keep.html": "3" });
    await syncContents(src, dst);
    expect(await listing(dst)).toEqual(["x/", "x/keep.html"]);
  });

  it("#1003 mirrors a large tree exactly, with stale files and kind changes at every depth", async () => {
    // More files than the parallelism, nested directories, and conflicts at
    // depth 1 and 3: the batched copy must end in exactly src's tree.
    const srcFiles: Record<string, string> = {};
    const dstFiles: Record<string, string> = {};
    for (let i = 0; i < 300; i++) {
      srcFiles[`p-${i}/index.html`] = `new ${i}`;
      if (i % 3 === 0) dstFiles[`p-${i}/index.html`] = `old ${i}`;
    }
    srcFiles["deep/a/b/leaf"] = "file now";
    dstFiles["deep/a/b/leaf/index.html"] = "was a dir";
    srcFiles["swap/index.html"] = "dir now";
    dstFiles.swap = "was a file";
    dstFiles["gone/x/y/old.html"] = "stale";
    const src = await tree(srcFiles);
    const dst = await tree(dstFiles);
    await syncContents(src, dst);
    expect(await listing(dst)).toEqual(await listing(src));
    expect(await readFile(join(dst, "p-299/index.html"), "utf8")).toBe("new 299");
    expect(await readFile(join(dst, "p-0/index.html"), "utf8")).toBe("new 0");
    expect(await readFile(join(dst, "deep/a/b/leaf"), "utf8")).toBe("file now");
  });

  it("#1877 links every file instead of copying it, and keeps what is already the same file", async () => {
    const src = await tree({ "index.html": "home", "p/index.html": "page" });
    const dst = await tree({ "index.html": "old home" });
    const first = await syncContents(src, dst);
    expect(first).toEqual({ linked: 2, kept: 0, removed: 0 });
    // The same file under two names: nothing was copied.
    for (const rel of ["index.html", "p/index.html"]) {
      const [a, b] = await Promise.all([stat(join(src, rel)), stat(join(dst, rel))]);
      expect(b.ino).toBe(a.ino);
    }
    // Synced again (a rollback to the build `dst` mirrors): nothing to do.
    expect(await syncContents(src, dst)).toEqual({ linked: 0, kept: 2, removed: 0 });
    expect(await listing(dst)).toEqual(["index.html", "p/", "p/index.html"]);
  });

  it("#1877 replaces a file by a rename, so the build it came from stays as it was", async () => {
    const first = await tree({ "index.html": "build 1" });
    const second = await tree({ "index.html": "build 2" });
    const dst = await tree({});
    await syncContents(first, dst);
    await syncContents(second, dst);
    expect(await readFile(join(dst, "index.html"), "utf8")).toBe("build 2");
    // A copy over the shared file would have rewritten build 1's archive.
    expect(await readFile(join(first, "index.html"), "utf8")).toBe("build 1");
    // No temporary name is left behind.
    expect(await listing(dst)).toEqual(["index.html"]);
  });

  it("#1877 takes the source's files from the caller, without walking it", async () => {
    const src = await tree({ "a.html": "a", "b/index.html": "b", "not-listed.html": "x" });
    const dst = await tree({ "stale.html": "s" });
    const summary = await syncContents(src, dst, ["a.html", "b/index.html"]);
    expect(summary).toEqual({ linked: 2, kept: 0, removed: 1 });
    expect(await listing(dst)).toEqual(["a.html", "b/", "b/index.html"]);
  });

  it("refuses to mirror a source that does not exist (it would empty what is served)", async () => {
    const dst = await tree({ "index.html": "served" });
    await expect(syncContents(join(dst, "missing-build"), dst)).rejects.toThrow();
    expect(await readFile(join(dst, "index.html"), "utf8")).toBe("served");
  });
});
