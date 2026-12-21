// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a build that starts from the build staging serves
 * (`BuildOutput.startFrom`): the disk output takes the base's files over as
 * hard links, a written path gets a file of its own, a removed path goes,
 * and the base's build is never touched.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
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

/** Every file under `dir` with its bytes, by relative path. */
async function tree(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out[relative(dir, p)] = await readFile(p, "utf8");
    }
  };
  await walk(dir);
  return out;
}

/** One build of a chain: start from `base`, apply `change`, close the build. */
async function build(
  root: string,
  run: string,
  base: string | null,
  change: (output: DiskOutput) => Promise<void>,
): Promise<DiskOutput> {
  const output = new DiskOutput(join(root, run));
  if (base !== null) expect(await output.startFrom(base)).toBe(true);
  await change(output);
  await output.flush();
  await output.complete();
  return output;
}

describe("a disk build that takes an older build's directory over", () => {
  it("copies the tree while no older directory can be repaired, then takes one over", async () => {
    const root = await mkdtemp(join(tmpdir(), "caelo-chain-"));
    dirs.push(root);
    // A build of every page: nothing is known about what it changed.
    const first = await build(root, "run-1", null, async (o) => {
      await o.write({ relPath: "index.html", content: "home 1" });
      await o.write({ relPath: "a/index.html", content: "a 1" });
      await o.write({ relPath: "b/index.html", content: "b 1" });
      await o.write({ relPath: "sitemap.xml", content: "map 1" });
    });
    expect(first.startedBy).toBeNull();
    // The first small build after it has no older directory: a copy.
    const second = await build(root, "run-2", "run-1", async (o) => {
      await o.write({ relPath: "a/index.html", content: "a 2" });
      await o.write({ relPath: "sitemap.xml", content: "map 2" });
    });
    expect(second.startedBy).toBe("copy");
    // The next one takes run-1's directory and repairs what run-2 changed.
    const third = await build(root, "run-3", "run-2", async (o) => {
      await o.write({ relPath: "c/index.html", content: "c 3" });
      await o.remove("b/index.html");
      await o.write({ relPath: "sitemap.xml", content: "map 3" });
    });
    expect(third.startedBy).toBe("repair");
    expect(await stat(join(root, "run-1")).catch(() => null)).toBeNull();
    expect(await tree(join(root, "run-3"))).toEqual({
      "index.html": "home 1",
      "a/index.html": "a 2",
      "c/index.html": "c 3",
      "sitemap.xml": "map 3",
    });
    // The removed page's directory went with its file.
    expect(await stat(join(root, "run-3/b")).catch(() => null)).toBeNull();
    // The base is untouched.
    expect(await tree(join(root, "run-2"))).toEqual({
      "index.html": "home 1",
      "a/index.html": "a 2",
      "b/index.html": "b 1",
      "sitemap.xml": "map 2",
    });
    // And the one after takes run-2's directory: what run-3 changed is
    // repaired from run-3, a path run-3 removed goes.
    const fourth = await build(root, "run-4", "run-3", async (o) => {
      await o.write({ relPath: "index.html", content: "home 4" });
    });
    expect(fourth.startedBy).toBe("repair");
    expect(await stat(join(root, "run-2")).catch(() => null)).toBeNull();
    expect(await tree(join(root, "run-4"))).toEqual({
      "index.html": "home 4",
      "a/index.html": "a 2",
      "c/index.html": "c 3",
      "sitemap.xml": "map 3",
    });
    expect(await tree(join(root, "run-3"))).toEqual({
      "index.html": "home 1",
      "a/index.html": "a 2",
      "c/index.html": "c 3",
      "sitemap.xml": "map 3",
    });
    // The records of builds no chain needs are gone with their directories.
    // The records stay while a chain is followed through them.
    const records = (await readdir(root)).filter((e) => e.endsWith(".base.json")).sort();
    expect(records).toEqual([
      "run-1.base.json",
      "run-2.base.json",
      "run-3.base.json",
      "run-4.base.json",
    ]);
  });

  it("follows the chain through a build whose directory is gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "caelo-chain-"));
    dirs.push(root);
    await build(root, "run-1", null, async (o) => {
      await o.write({ relPath: "index.html", content: "home 1" });
      await o.write({ relPath: "a/index.html", content: "a 1" });
    });
    await build(root, "run-2", "run-1", async (o) => {
      await o.write({ relPath: "a/index.html", content: "a 2" });
    });
    await build(root, "run-3", "run-2", async (o) => {
      await o.write({ relPath: "b/index.html", content: "b 3" });
    });
    // run-3 took run-1's directory. Now run-2's is lost (a Stage that took
    // it over and failed): the next build reaches no directory through
    // run-3's record and copies.
    await rm(join(root, "run-2"), { recursive: true });
    const fourth = await build(root, "run-4", "run-3", async (o) => {
      await o.write({ relPath: "c/index.html", content: "c 4" });
    });
    expect(fourth.startedBy).toBe("copy");
    // The one after it takes run-3's directory, through run-4's record.
    const fifth = await build(root, "run-5", "run-4", async (o) => {
      await o.write({ relPath: "a/index.html", content: "a 5" });
    });
    expect(fifth.startedBy).toBe("repair");
    expect(await stat(join(root, "run-3")).catch(() => null)).toBeNull();
    expect(await tree(join(root, "run-5"))).toEqual({
      "index.html": "home 1",
      "a/index.html": "a 5",
      "b/index.html": "b 3",
      "c/index.html": "c 4",
    });
  });

  it("a build that noted links it made itself has them repaired too", async () => {
    const root = await mkdtemp(join(tmpdir(), "caelo-chain-"));
    dirs.push(root);
    await build(root, "run-1", null, async (o) => {
      await o.write({ relPath: "index.html", content: "home" });
    });
    await build(root, "run-2", "run-1", async (o) => {
      // A media file the build linked into its directory itself, and one it dropped.
      await mkdir(join(root, "run-2/_caelo/media"), { recursive: true });
      await writeFile(join(root, "run-2/_caelo/media/new.png"), "pixels");
      o.noteChanged(["_caelo/media/new.png"]);
    });
    const third = await build(root, "run-3", "run-2", async () => {});
    expect(third.startedBy).toBe("repair");
    expect(await tree(join(root, "run-3"))).toEqual({
      "index.html": "home",
      "_caelo/media/new.png": "pixels",
    });
  });

  it("a build of every page ends the chain: the build after it copies", async () => {
    const root = await mkdtemp(join(tmpdir(), "caelo-chain-"));
    dirs.push(root);
    await build(root, "run-1", null, async (o) => {
      await o.write({ relPath: "index.html", content: "home 1" });
    });
    await build(root, "run-2", "run-1", async (o) => {
      await o.write({ relPath: "index.html", content: "home 2" });
    });
    // Every page again, into a directory of its own.
    await build(root, "run-3", null, async (o) => {
      await o.write({ relPath: "index.html", content: "home 3" });
    });
    const fourth = await build(root, "run-4", "run-3", async (o) => {
      await o.write({ relPath: "x/index.html", content: "x 4" });
    });
    expect(fourth.startedBy).toBe("copy");
    expect(await tree(join(root, "run-4"))).toEqual({
      "index.html": "home 3",
      "x/index.html": "x 4",
    });
    // The older directories are still there, whole.
    expect(await tree(join(root, "run-2"))).toEqual({ "index.html": "home 2" });
  });

  it("a record that cannot be read ends the chain", async () => {
    const root = await mkdtemp(join(tmpdir(), "caelo-chain-"));
    dirs.push(root);
    await build(root, "run-1", null, async (o) => {
      await o.write({ relPath: "index.html", content: "home 1" });
    });
    await build(root, "run-2", "run-1", async (o) => {
      await o.write({ relPath: "index.html", content: "home 2" });
    });
    await writeFile(join(root, "run-2.base.json"), "{ not json");
    const third = await build(root, "run-3", "run-2", async () => {});
    expect(third.startedBy).toBe("copy");
    expect(await tree(join(root, "run-3"))).toEqual({ "index.html": "home 2" });
  });

  it("a page that became a folder of pages, and a folder that became a page", async () => {
    const root = await mkdtemp(join(tmpdir(), "caelo-chain-"));
    dirs.push(root);
    // Pages without an extension: `a` is a file, `x` a folder with a page in it.
    await build(root, "run-1", null, async (o) => {
      await o.write({ relPath: "a", content: "a, a page" });
      await o.write({ relPath: "x/y", content: "y, under x" });
      await o.write({ relPath: "keep", content: "kept" });
    });
    // `a` becomes a folder (`a/b`), `x` becomes a page: the files are
    // written before the pages that left are removed, as a Stage does.
    const second = await build(root, "run-2", "run-1", async (o) => {
      await o.write({ relPath: "a/b", content: "b, under a" });
      await o.write({ relPath: "x", content: "x, a page" });
      await o.flush();
      await o.remove("a");
      await o.remove("x/y");
    });
    expect(second.startedBy).toBe("copy");
    const after = { "a/b": "b, under a", x: "x, a page", keep: "kept" };
    expect(await tree(join(root, "run-2"))).toEqual(after);
    expect(await tree(join(root, "run-1"))).toEqual({
      a: "a, a page",
      "x/y": "y, under x",
      keep: "kept",
    });
    // The build after it takes run-1's directory, where the old shapes still are.
    const third = await build(root, "run-3", "run-2", async () => {});
    expect(third.startedBy).toBe("repair");
    expect(await tree(join(root, "run-3"))).toEqual(after);
    // And back again, repaired into the directory of run-2.
    const fourth = await build(root, "run-4", "run-3", async (o) => {
      await o.write({ relPath: "a", content: "a, a page again" });
      await o.write({ relPath: "x/y", content: "y, under x again" });
      await o.flush();
      await o.remove("a/b");
      await o.remove("x");
    });
    expect(fourth.startedBy).toBe("repair");
    const back = { a: "a, a page again", "x/y": "y, under x again", keep: "kept" };
    expect(await tree(join(root, "run-4"))).toEqual(back);
    const fifth = await build(root, "run-5", "run-4", async () => {});
    expect(fifth.startedBy).toBe("repair");
    expect(await tree(join(root, "run-5"))).toEqual(back);
    expect(await tree(join(root, "run-4"))).toEqual(back);
  });
});

describe("the record a disk build leaves beside its directory", () => {
  it("never writes through a link left at its pending name, and keeps it to its own user", async () => {
    const root = await mkdtemp(join(tmpdir(), "caelo-record-"));
    dirs.push(root);
    const victim = join(root, "victim.txt");
    await writeFile(victim, "not the build's");
    await symlink(victim, join(root, "run-linked.base.json.tmp"));

    const output = new DiskOutput(join(root, "run-linked"));
    await output.write({ relPath: "index.html", content: "home" });
    await output.flush();
    await output.complete();

    expect(await readFile(victim, "utf8")).toBe("not the build's");
    const record = join(root, "run-linked.base.json");
    expect(JSON.parse(await readFile(record, "utf8"))).toEqual({ v: 1, base: null, changed: null });
    expect((await stat(record)).mode & 0o077).toBe(0);
    expect(await stat(join(root, "run-linked.base.json.tmp")).catch(() => null)).toBeNull();
  });
});
