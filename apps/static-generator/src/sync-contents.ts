// SPDX-License-Identifier: MPL-2.0

import { copyFile, link, lstat, mkdir, readdir, rename, rm, rmdir, unlink } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { isContentHashedPath, runBatched } from "@caelo-cms/shared";
import { BUILD_INTERNAL_FILES } from "./asset-references.js";

/**
 * Files in flight at once. One at a time cost a full syscall round trip
 * per file (#1003); unbounded would run out of file descriptors (macOS
 * defaults to 256).
 */
const FS_PARALLELISM = 32;

/** What one {@link syncContents} did. */
export interface SyncSummary {
  /** Files `dst` now names by a link to the source's (or a copy across filesystems). */
  readonly linked: number;
  /** Files `dst` already had: the same file, or a content-hashed file of the same size. */
  readonly kept: number;
  /** Files of `dst` the source does not have, removed. */
  readonly removed: number;
}

/**
 * Mirror `src` into `dst` so dst contains exactly src's tree. Files the
 * source no longer has are removed, and directories left empty by that are
 * pruned bottom-up.
 *
 * #1877 — every file is hard-linked, never copied: `dst/<path>` becomes
 * another name of `src/<path>`, through a temporary name and a rename over
 * the old one, so a visitor reading the path gets the old file or the new
 * one, never a half-written one (a copy truncated and rewrote the file in
 * place). A build directory is immutable once written, which is what makes
 * sharing its files safe; in return NOTHING may write into a file of `dst`
 * in place (it would rewrite the archived build): whoever changes a file
 * there writes a new file and renames it over (the redirect sync does). A
 * file the source already shares with `dst`, or a content-hashed file
 * (`_assets/<slug>.<hash>.<ext>`, fonts, plugin bundles: its name is its
 * hash) of the same size, is kept as it is. Across filesystems the kernel
 * copies instead of linking.
 *
 * `files` — the source's files, when the caller knows them (the generator
 * knows every file it wrote): the source is then not walked. Without it,
 * the source is walked.
 *
 * `dst` is synced in place rather than swapped: the serving layer's bind
 * mounts follow paths, and Docker Desktop's do not follow a symlink.
 *
 * A path can change kind between builds — a page `/kontakt` that
 * shipped as `kontakt/index.html` and now ships as a file, or the
 * reverse — so the sync clears whatever of the other kind stands in its
 * way. Tolerates EFAULT on removal (Docker Desktop quirk on
 * rm-inside-bind-mount on macOS) so a build never fails the whole deploy
 * because a stale child couldn't be unlinked.
 *
 * #1271 — the build's internal files (asset references) are not part of
 * the site and never reach `dst`.
 */
export async function syncContents(
  src: string,
  dst: string,
  files?: Iterable<string>,
): Promise<SyncSummary> {
  const tolerate = async (op: () => Promise<unknown>) => {
    try {
      await op();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EFAULT" && code !== "ENOENT") throw e;
    }
  };

  // A missing source throws: mirroring nothing would empty the served tree.
  const sourceFiles = new Set(files ?? (await listTree(src, "throw")).files);
  for (const name of BUILD_INTERNAL_FILES) sourceFiles.delete(name);
  const sourceDirs = new Set<string>();
  for (const rel of sourceFiles) {
    for (let d = parentOf(rel); d !== ""; d = parentOf(d)) {
      if (sourceDirs.has(d)) break;
      sourceDirs.add(d);
    }
  }
  const mirrored = await listTree(dst, "empty");

  // A file in dst where src now has a directory blocks the directory.
  await runBatched(
    [...sourceDirs].filter((d) => mirrored.files.has(d)),
    FS_PARALLELISM,
    async (rel) => {
      await tolerate(() => rm(join(dst, rel), { force: true }));
      mirrored.files.delete(rel);
    },
  );
  // A directory in dst where src now has a file blocks the file.
  await runBatched(
    [...sourceFiles].filter((f) => mirrored.dirs.has(f)),
    FS_PARALLELISM,
    async (rel) => {
      await tolerate(() => rm(join(dst, rel), { recursive: true, force: true }));
      for (const f of mirrored.files) if (f.startsWith(`${rel}${sep}`)) mirrored.files.delete(f);
      for (const d of mirrored.dirs) {
        if (d === rel || d.startsWith(`${rel}${sep}`)) mirrored.dirs.delete(d);
      }
    },
  );
  // Every missing directory once, parents first, instead of a mkdir per file.
  const missing = new Set([...sourceDirs].filter((d) => !mirrored.dirs.has(d)));
  for (const level of byDepth(missing, "shallowest-first")) {
    await runBatched(level, FS_PARALLELISM, async (rel) => {
      await mkdir(join(dst, rel), { recursive: true });
    });
  }

  let linked = 0;
  let kept = 0;
  await runBatched([...sourceFiles], FS_PARALLELISM, async (rel) => {
    const from = join(src, rel);
    const target = join(dst, rel);
    if (mirrored.files.has(rel) && (await sameFile(from, target, rel))) {
      kept += 1;
      return;
    }
    await replaceWithLink(from, target);
    linked += 1;
  });

  const stale = [...mirrored.files].filter((rel) => !sourceFiles.has(rel));
  await runBatched(stale, FS_PARALLELISM, (rel) => tolerate(() => unlink(join(dst, rel))));
  // Only the directories a removal can have emptied, deepest first, so a
  // directory emptied by pruning its children goes too. rmdir, not rm: only
  // an EMPTY directory may go (and a directory the source has stays).
  const emptied = new Set<string>();
  for (const rel of stale) {
    for (let d = parentOf(rel); d !== ""; d = parentOf(d)) {
      if (sourceDirs.has(d) || emptied.has(d)) break;
      emptied.add(d);
    }
  }
  for (const level of byDepth(emptied, "deepest-first")) {
    await runBatched(level, FS_PARALLELISM, async (rel) => {
      const remaining = await readdir(join(dst, rel)).catch(() => []);
      if (remaining.length === 0) await tolerate(() => rmdir(join(dst, rel)));
    });
  }
  return { linked, kept, removed: stale.length };
}

/**
 * Whether `target` already is `from` for a visitor: the same file (a
 * re-sync of the build `dst` mirrors, or a media file both link from the
 * store), or a content-hashed file of the same size.
 */
async function sameFile(from: string, target: string, rel: string): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(from), lstat(target).catch(() => null)]);
  if (b === null || !b.isFile()) return false;
  if (a.ino === b.ino && a.dev === b.dev) return true;
  return isContentHashedPath(rel) && a.size === b.size;
}

/** Name `from` at `target` too, atomically replacing what `target` named. */
async function replaceWithLink(from: string, target: string): Promise<void> {
  const temporary = `${target}.caelo-sync-${process.pid}`;
  try {
    await link(from, temporary);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      // A sync that stopped between its link and its rename left it.
      await unlink(temporary);
      await link(from, temporary);
    } else if (code === "EXDEV" || code === "EPERM") {
      // Another filesystem (or one without hard links): the kernel copies.
      await copyFile(from, temporary);
    } else {
      throw e;
    }
  }
  await rename(temporary, target);
}

/** `rel`'s parent directory, "" at the root. */
function parentOf(rel: string): string {
  const parent = dirname(rel);
  return parent === "." ? "" : parent;
}

/** Every file and directory under `root`, as paths relative to it. */
async function listTree(
  root: string,
  whenMissing: "throw" | "empty",
): Promise<{ files: Set<string>; dirs: Set<string> }> {
  const files = new Set<string>();
  const dirs = new Set<string>();
  // Level by level, FS_PARALLELISM directories at a time: a directory-style
  // site has a directory per page, and reading them one after another was a
  // round trip each.
  let level = [""];
  while (level.length > 0) {
    const next: string[] = [];
    await runBatched(level, FS_PARALLELISM, async (rel) => {
      const entries = await readdir(join(root, rel), { withFileTypes: true }).catch(
        (e: NodeJS.ErrnoException) => {
          if (e.code === "ENOENT" && (rel !== "" || whenMissing === "empty")) return [];
          throw e;
        },
      );
      for (const entry of entries) {
        const childRel = rel ? join(rel, entry.name) : entry.name;
        if (entry.isDirectory()) {
          dirs.add(childRel);
          next.push(childRel);
        } else files.add(childRel);
      }
    });
    level = next;
  }
  return { files, dirs };
}

/** `paths` grouped by directory depth; paths of one level never contain each other. */
function byDepth(
  paths: ReadonlySet<string>,
  order: "shallowest-first" | "deepest-first",
): string[][] {
  const levels = new Map<number, string[]>();
  for (const p of paths) {
    const depth = p.split(sep).length;
    const level = levels.get(depth);
    if (level) level.push(p);
    else levels.set(depth, [p]);
  }
  const depths = [...levels.keys()].sort((a, b) => (order === "shallowest-first" ? a - b : b - a));
  return depths.map((d) => levels.get(d) ?? []);
}
