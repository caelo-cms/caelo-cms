// SPDX-License-Identifier: MPL-2.0

/**
 * #1271 — where the files of a build go.
 *
 * Self-hosted serves the build directory (`current/` is its mirror), so the
 * build is written to disk ({@link DiskOutput}). An uploading publisher
 * (Firebase, GCS) does not need the files on the admin's disk at all, and on
 * Cloud Run that disk is memory (tmpfs): a 50,000-page build written there
 * first would take gigabytes. So the generator hands each file to the admin
 * as it is written ({@link StreamOutput}, over the generator's stdio), the
 * admin's publisher puts it into the provider's staging version right away,
 * and nothing of the build lands on the admin's disk: its description (the
 * asset references, `BUILD_INTERNAL_FILES`) goes over the stream too.
 *
 * #1877 — a write does not wait for its destination. It waits only for room
 * in a bounded window of files in flight ({@link FilesInFlight}), so the
 * build composes the next pages while the destination takes these: the
 * upload of one chunk overlaps the compose of the next. {@link BuildOutput.flush}
 * waits for the destination at the end, and the first failure of any file
 * fails the next write or the flush.
 *
 * Every pass writes through the one output, so the list of served paths is
 * complete by construction.
 */

import {
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/** One file the build writes. */
export interface BuildFileWrite {
  /** Build-relative, `/`-separated — the served path. */
  readonly relPath: string;
  readonly content: string | Uint8Array;
  /**
   * `content`'s Hosting gzip, when the writer holds it already (a pipeline
   * Stage: the shard compressed it and the coordinator checked that it
   * inflates to `content`, admin-core `pack-member.ts`). A publisher that
   * keeps files gzipped uploads these bytes instead of compressing them
   * again, and hashes them itself.
   */
  readonly gzip?: Uint8Array;
  /**
   * The Content-Type a provider must serve it with when its extension does
   * not say (a bare-slug page in the `no-extension` URL style) or a static
   * file declares it (#1461).
   */
  readonly contentType?: string;
  /**
   * Upload even when the bytes equal the live file's: the Content-Type may be
   * what changed (#1461, a static file's type), and a hash cannot tell.
   */
  readonly alwaysUpload?: true;
}

/** Where the build's served files go. */
export interface BuildOutput {
  /** True when the files land in the build directory (self-hosted). */
  readonly local: boolean;
  /**
   * Hand one file over. Resolves once the file is in the output's window of
   * files in flight, not once its destination has it: the build goes on
   * while the destination takes it. Rejects with the first failure of an
   * earlier file.
   */
  write(file: BuildFileWrite): Promise<void>;
  /** Resolves once every file written is at its destination; rejects with the first failure. */
  flush(): Promise<void>;
  /**
   * Epic #1872 (#1881) — whether this output can take a file over from an
   * earlier build unread ({@link keep}); a Stage builds every page where it
   * cannot. Undefined: it cannot.
   */
  canKeepFrom?(runId: string): Promise<boolean>;
  /** Take `relPath` over, byte for byte, from the build of run `runId`. */
  keep?(relPath: string, runId: string): Promise<void>;
  /**
   * Epic #1872 — make this build the build of run `baseRunId`, except for
   * what is written or removed after this call. Called once, before the
   * first file, with the run staging serves. A Stage of few pages then
   * hands over those pages' files and nothing about the others: no
   * {@link keep} per kept file.
   *
   * False: the output has no such base; the caller hands over every file
   * (or keeps them one by one). Undefined: it cannot start from a base.
   */
  startFrom?(baseRunId: string): Promise<boolean>;
  /**
   * How {@link startFrom} made this build the base's, for the run's
   * timings: `repair` (an older build's directory taken over and repaired,
   * no work per kept file) or `copy` (one pass over every file of the
   * base). Absent or null: not started from a base, or the output does not
   * tell.
   */
  readonly startedBy?: "repair" | "copy" | null;
  /**
   * Epic #1872 — with a base ({@link startFrom}): the bytes the base build
   * has at `relPath`, null when it has none. A Stage that changes few
   * pages patches the base's routing manifest instead of writing it from
   * every page's entries. Every output with {@link startFrom} has it.
   */
  readBase?(relPath: string): Promise<Uint8Array | null>;
  /**
   * With a base ({@link startFrom}): `relPath` is not part of this build
   * (a deleted page's file, a sitemap part that is gone). The output
   * cannot tell a removal by itself: it no longer sees every file. A path
   * is written or removed at most once.
   */
  remove?(relPath: string): Promise<void>;
  /**
   * With a base, in a local build directory: files the build linked into
   * the directory or dropped from it itself (media and fonts, which are no
   * files of the output's). The output's account of what this build
   * changed against its base ({@link complete}) needs them.
   */
  noteChanged?(relPaths: readonly string[]): void;
  /**
   * The build is whole: every file is written, kept or removed. An output
   * that later builds start from records here what this build changed
   * against its base. Called once, after {@link flush}.
   */
  complete?(): Promise<void>;
  /**
   * #1883 — at a chunk's end: the files of the chunks before it are at
   * their destination and recorded there (a provider slot's checkpoint),
   * while the chunk's own files upload on; `final`: every file. The build
   * commits a chunk's record one chunk later (or at the final one), so a
   * stopped build's record never names a file its destination may lack.
   */
  checkpoint?(final: boolean): Promise<void>;
}

/**
 * A bounded window of files on their way to a destination: at most
 * `maxFiles` files and `maxBytes` bytes at once (a file larger than
 * `maxBytes` still goes, alone). The first failure is kept: every later
 * {@link enter} and {@link drain} rejects with it, so a build stops at its
 * next file instead of composing the rest of the site for nothing.
 */
export class FilesInFlight {
  #count = 0;
  #bytes = 0;
  #failure: Error | null = null;
  readonly #waiting: (() => void)[] = [];

  constructor(
    readonly maxFiles: number,
    readonly maxBytes: number,
  ) {}

  /** Files in flight now. */
  get count(): number {
    return this.#count;
  }

  /** Wait for room for a file of `size` bytes, then count it in. */
  async enter(size: number): Promise<void> {
    while (this.#failure === null && this.#full(size)) {
      await new Promise<void>((r) => this.#waiting.push(r));
    }
    if (this.#failure !== null) throw this.#failure;
    this.#count += 1;
    this.#bytes += size;
  }

  /** A file of `size` bytes arrived (`error` null) or failed. */
  leave(size: number, error: Error | null): void {
    this.#count -= 1;
    this.#bytes -= size;
    if (error !== null) this.#failure ??= error;
    this.#wake();
  }

  /** Fail the window: everything waiting, and every later call, rejects with `error`. */
  fail(error: Error): void {
    this.#failure ??= error;
    this.#wake();
  }

  /** Resolves once nothing is in flight; rejects with the first failure. */
  async drain(): Promise<void> {
    while (this.#failure === null && this.#count > 0) {
      await new Promise<void>((r) => this.#waiting.push(r));
    }
    if (this.#failure !== null) throw this.#failure;
  }

  #full(size: number): boolean {
    if (this.#count >= this.maxFiles) return true;
    return this.#count > 0 && this.#bytes + size > this.maxBytes;
  }

  /** Every waiter checks again: one arrival can make room for several. */
  #wake(): void {
    for (const w of this.#waiting.splice(0)) w();
  }
}

async function isDirectory(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isDirectory() ?? false;
}

async function isFile(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => null))?.isFile() ?? false;
}

function byteLengthOf(content: string | Uint8Array): number {
  return typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;
}

/**
 * What a build in a local directory changed against the build it started
 * from, kept beside the directory (`builds/<runId>.base.json`). A later
 * build reads the chain of these to take an older directory over: the
 * paths changed in between are all it has to repair.
 */
interface BuildBase {
  readonly v: 1;
  /** The run this build started from; null: it started from nothing. */
  readonly base: string | null;
  /**
   * Every path whose bytes or presence differ from the base's. Null: not
   * known (a build that wrote or kept every file), so no directory older
   * than this build can be repaired into a newer one.
   */
  readonly changed: readonly string[] | null;
}

const RUN_ID = /^[a-zA-Z0-9_-]+$/;

/** Writes every file into the build directory, {@link DiskOutput.WINDOW} at a time. */
export class DiskOutput implements BuildOutput {
  /**
   * Files being written at once. One at a time cost a full syscall round
   * trip per file (#1003); the runtime writes on its worker threads, so the
   * composer goes on meanwhile.
   */
  static readonly WINDOW = 32;
  readonly local = true;
  readonly #window = new FilesInFlight(DiskOutput.WINDOW, 64 * 1024 * 1024);
  /** How far back the chain of builds is followed ({@link startFrom}). */
  static readonly CHAIN_MAX = 16;
  /** The directory's files are an earlier build's under a second name ({@link startFrom}). */
  #linked = false;
  /** The run this build started from. */
  #base: string | null = null;
  /** With a base: every path written, removed or noted since. */
  readonly #changed = new Set<string>();
  /** How {@link startFrom} made this build the base's ({@link BuildOutput.startedBy}). */
  startedBy: "repair" | "copy" | null = null;

  constructor(readonly buildDir: string) {}

  async write(file: BuildFileWrite): Promise<void> {
    const path = resolve(this.buildDir, file.relPath);
    if (!path.startsWith(`${this.buildDir}/`)) {
      throw new Error(`static-generator: output path "${file.relPath}" escapes build directory`);
    }
    if (this.#linked) this.#changed.add(file.relPath);
    const size = byteLengthOf(file.content);
    await this.#window.enter(size);
    // Bun.write creates the parent directories: one call per file instead of
    // a mkdir and a write (#1877: 0.34 against 0.59 ms per 68 KB page).
    (this.#linked ? this.#replace(path, file.content) : Bun.write(path, file.content)).then(
      () => this.#window.leave(size, null),
      (e: unknown) => this.#window.leave(size, e instanceof Error ? e : new Error(String(e))),
    );
  }

  /**
   * Write a file of a build that started from a base. A file taken over
   * from the base is the base's own file under a second name: writing into
   * it would change the base's build, so the name goes first and the new
   * file is written then. Where the base has a directory at the path, or a
   * file where the path needs a directory (a page that became a folder of
   * pages, or the other way round), what is in the way is the base's and
   * no part of this build: it goes too.
   */
  async #replace(path: string, content: string | Uint8Array): Promise<void> {
    if (!(await this.#unlinkFile(path))) await rm(path, { recursive: true, force: true });
    try {
      await Bun.write(path, content);
    } catch {
      // A file where the path needs a directory. Another write of the
      // window may have cleared it already, so the write is tried again
      // either way: what it fails with then is the error.
      await this.#dropFileAbove(path);
      await Bun.write(path, content);
    }
  }

  /** Remove the file at `path`; true when none is there afterwards, false when a directory is. */
  async #unlinkFile(path: string): Promise<boolean> {
    try {
      await unlink(path);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // Nothing there, or a parent of it is a file.
      if (code === "ENOENT" || code === "ENOTDIR") return true;
      // A directory: EISDIR on Linux, EPERM elsewhere.
      if ((code === "EISDIR" || code === "EPERM") && (await isDirectory(path))) return false;
      throw e;
    }
  }

  /** Remove the file that sits where `path` needs a directory; false when there is none. */
  async #dropFileAbove(path: string): Promise<boolean> {
    for (let dir = dirname(path); dir.startsWith(`${this.buildDir}/`); dir = dirname(dir)) {
      const found = await lstat(dir).catch(() => null);
      if (found === null) continue;
      if (found.isDirectory()) return false;
      await unlink(dir);
      // It was a file of the base's: this build has none there.
      if (this.#linked) this.#changed.add(dir.slice(this.buildDir.length + 1));
      return true;
    }
    return false;
  }

  /**
   * The build directory becomes the base's tree, every file a hard link.
   *
   * Where it can, without touching the files that stay: the directory of
   * an older build on the base's chain is renamed into this build's (one
   * operation), and only the paths that changed between that build and the
   * base are repaired from the base's directory. Every build records what
   * it changed against its base ({@link complete}); the chain of those
   * records is what tells the paths. A Stage of one page on a site of
   * 50,000 then links a handful of files, where a copy of the tree made a
   * directory and a link per page (0.13 ms a page, measured), and no
   * directory is added, so the pruning has none to delete either. The
   * build that owned the directory is gone, as it would be once pruned:
   * staging serves the base, and an older build's audit is superseded.
   *
   * Otherwise (no older directory with a known, complete chain: the first
   * small Stage after a build of every page) the tree is copied as links,
   * `cp -al`: one pass over every directory and file.
   *
   * Neither way writes into a file the base holds ({@link write} replaces
   * a name, {@link remove} drops one), so the base stays intact.
   */
  async startFrom(baseRunId: string): Promise<boolean> {
    const base = this.#baseDir(baseRunId);
    if (!(await this.canKeepFrom(baseRunId))) return false;
    // An empty directory a caller made goes first: both ways make it.
    await rmdir(this.buildDir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    await mkdir(dirname(this.buildDir), { recursive: true });
    this.#base = baseRunId;
    const older = await this.#olderDirectory(baseRunId);
    if (older !== null) {
      const paths = [...older.differs].map((relPath) => {
        const to = resolve(this.buildDir, relPath);
        const from = resolve(base, relPath);
        if (!to.startsWith(`${this.buildDir}/`) || !from.startsWith(`${base}/`)) {
          throw new Error(
            `static-generator: recorded path "${relPath}" escapes its build directory`,
          );
        }
        return { from, to };
      });
      await rename(this.#baseDir(older.runId), this.buildDir);
      // First every recorded path goes, with the directories that leaves
      // empty: a path that is a file in one build and a directory in the
      // other is then free whichever comes first. Then the base's files
      // are linked.
      for (const { to } of paths) {
        if (await this.#unlinkFile(to)) await this.#dropEmptyParents(to);
      }
      for (const { from, to } of paths) {
        if (!(await isFile(from))) continue;
        // The base has a file here: a directory at the path, or a file
        // where the path needs a directory, is the older build's.
        if (await isDirectory(to)) await rm(to, { recursive: true, force: true });
        try {
          await mkdir(dirname(to), { recursive: true });
        } catch (e) {
          if (!(await this.#dropFileAbove(to))) throw e;
          await mkdir(dirname(to), { recursive: true });
        }
        await link(from, to);
      }
      this.#linked = true;
      this.startedBy = "repair";
      return true;
    }
    const copy = Bun.spawn(["cp", "-al", base, this.buildDir], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([copy.exited, new Response(copy.stderr).text()]);
    if (code !== 0) {
      // Another file system than the base's cannot link: the caller hands
      // over every file instead.
      await rm(this.buildDir, { recursive: true, force: true });
      if (/cross-device|Invalid cross-device link|EXDEV/i.test(stderr)) return false;
      throw new Error(
        `static-generator: the build of run ${baseRunId} could not be taken over into ${this.buildDir}: ${stderr.trim()}`,
      );
    }
    this.#linked = true;
    this.startedBy = "copy";
    return true;
  }

  /**
   * The newest directory on the chain behind `baseRunId` that can be
   * repaired into the base's tree, with the paths it differs in: every
   * build from it up to the base recorded what it changed. A build whose
   * directory is gone (taken over earlier) still has its record, so the
   * chain is followed through it. Null: none.
   */
  async #olderDirectory(
    baseRunId: string,
  ): Promise<{ readonly runId: string; readonly differs: ReadonlySet<string> } | null> {
    const differs = new Set<string>();
    let at = baseRunId;
    for (let step = 0; step < DiskOutput.CHAIN_MAX; step += 1) {
      const record = await this.#readBase(at);
      if (record === null || record.changed === null || record.base === null) return null;
      for (const path of record.changed) differs.add(path);
      at = record.base;
      // A directory with its own record is a whole build that was a base.
      if ((await this.canKeepFrom(at)) && (await this.#readBase(at)) !== null) {
        return { runId: at, differs };
      }
    }
    return null;
  }

  /** A build's record of what it changed against its base; null when there is none to read. */
  async #readBase(runId: string): Promise<BuildBase | null> {
    if (!RUN_ID.test(runId)) return null;
    let text: string;
    try {
      text = await readFile(`${this.#baseDir(runId)}.base.json`, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    let value: Partial<BuildBase>;
    try {
      value = JSON.parse(text) as Partial<BuildBase>;
    } catch {
      // A record that cannot be read tells nothing: the chain ends here and
      // the build copies the base's tree, which is the same build.
      return null;
    }
    if (value === null || typeof value !== "object" || value.v !== 1) return null;
    return {
      v: 1,
      base: typeof value.base === "string" ? value.base : null,
      changed: Array.isArray(value.changed) ? value.changed.map(String) : null,
    };
  }

  async remove(relPath: string): Promise<void> {
    const path = resolve(this.buildDir, relPath);
    if (!path.startsWith(`${this.buildDir}/`)) {
      throw new Error(`static-generator: removed path "${relPath}" escapes build directory`);
    }
    if (this.#linked) this.#changed.add(relPath);
    // A directory at the path is no file of the base's: nothing to remove.
    if (await this.#unlinkFile(path)) await this.#dropEmptyParents(path);
  }

  /** The directories a removed file leaves empty go with it: a taken-over tree would collect them. */
  async #dropEmptyParents(path: string): Promise<void> {
    for (let dir = dirname(path); dir.startsWith(`${this.buildDir}/`); dir = dirname(dir)) {
      try {
        await rmdir(dir);
      } catch {
        // Not empty (or gone already): its parents stay too.
        return;
      }
    }
  }

  /** Links the build made in the directory itself, or dropped from it ({@link BuildOutput.noteChanged}). */
  noteChanged(relPaths: readonly string[]): void {
    if (!this.#linked) return;
    for (const relPath of relPaths) this.#changed.add(relPath);
  }

  /**
   * Record beside the directory what this build changed against its base,
   * for the builds that start after it, and drop the records no chain
   * needs any more (of builds whose directory is gone and that no kept
   * directory is reached through).
   */
  async complete(): Promise<void> {
    const record: BuildBase = this.#linked
      ? { v: 1, base: this.#base, changed: [...this.#changed].sort() }
      : { v: 1, base: null, changed: null };
    const path = `${this.buildDir}.base.json`;
    const pending = `${path}.tmp`;
    // The name is predictable and, on Cloud Run, lies under /tmp: a file or
    // link left there by a build that was cut off (or planted) is removed
    // first, and the record is created exclusively, readable by this user
    // only, so the write never follows a link to another file.
    await rm(pending, { force: true });
    await writeFile(pending, JSON.stringify(record), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(pending, path);
    // The chain behind this build, as far as a later build would follow it.
    const needed = new Set<string>();
    let at: string | null = this.buildDir.slice(this.buildDir.lastIndexOf("/") + 1);
    for (let step = 0; step <= DiskOutput.CHAIN_MAX && at !== null; step += 1) {
      needed.add(at);
      at = (await this.#readBase(at))?.base ?? null;
    }
    const buildsDir = dirname(this.buildDir);
    for (const entry of await readdir(buildsDir)) {
      if (!entry.endsWith(".base.json")) continue;
      const runId = entry.slice(0, -".base.json".length);
      if (needed.has(runId) || (await this.canKeepFrom(runId))) continue;
      await rm(join(buildsDir, entry), { force: true });
    }
  }

  flush(): Promise<void> {
    return this.#window.drain();
  }

  /** The earlier build lies beside this one (`builds/<runId>/`), as self-hosted keeps them. */
  #baseDir(runId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(runId))
      throw new Error(`static-generator: invalid run id "${runId}"`);
    return resolve(this.buildDir, "..", runId);
  }

  async readBase(relPath: string): Promise<Uint8Array | null> {
    if (this.#base === null) {
      throw new Error(
        `static-generator: ${relPath} of the base was asked, but the build started from none`,
      );
    }
    const base = this.#baseDir(this.#base);
    const from = resolve(base, relPath);
    if (!from.startsWith(`${base}/`)) {
      throw new Error(`static-generator: base path "${relPath}" escapes its build directory`);
    }
    try {
      return await readFile(from);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  async canKeepFrom(runId: string): Promise<boolean> {
    try {
      return (await stat(this.#baseDir(runId))).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * A hard link to the earlier build's file: no byte is read or written, and
   * neither build directory is ever written in place, so both stay intact.
   */
  async keep(relPath: string, runId: string): Promise<void> {
    const base = this.#baseDir(runId);
    const from = resolve(base, relPath);
    const to = resolve(this.buildDir, relPath);
    if (!from.startsWith(`${base}/`) || !to.startsWith(`${this.buildDir}/`)) {
      throw new Error(`static-generator: kept path "${relPath}" escapes its build directory`);
    }
    await mkdir(dirname(to), { recursive: true });
    try {
      await link(from, to);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EXDEV") {
        await copyFile(from, to);
        return;
      }
      if (code === "ENOENT") {
        throw new Error(
          `static-generator: the build record keeps ${relPath} from build ${runId}, but that file is gone. Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll), which writes every file anew.`,
        );
      }
      throw e;
    }
  }
}

/** #1881 — a file kept from the build staging serves: the admin takes it over unread. */
export interface StreamedKeep {
  readonly kind: "keep";
  readonly id: number;
  readonly relPath: string;
  /** #1883 — the run whose files hold it (the served build's, or a stopped Stage's). */
  readonly runId: string;
}

/** #1883 — the admin records what the upload took so far; answered like a file. */
export interface StreamedCheckpoint {
  readonly kind: "checkpoint";
  readonly id: number;
  readonly final: boolean;
}

/** A file event sent to the admin, and its answer. */
export interface StreamedFile {
  readonly kind: "file";
  readonly id: number;
  readonly relPath: string;
  /** base64 of the bytes. */
  readonly body: string;
  readonly contentType?: string;
  readonly alwaysUpload?: true;
}

/**
 * #1877 — a file event as the JSON line the admin reads, put together around
 * its body instead of serialising it: base64 holds no character JSON would
 * escape, and scanning a page's ~90 KB of it took most of the event's CPU
 * (48 of ~65 µs for a 68 KB page). The admin parses it like any event line.
 */
export function fileEventLine(event: StreamedFile): string {
  const { body, ...rest } = event;
  const head = JSON.stringify(rest);
  return `${head.slice(0, -1)},"body":"${body}"}\n`;
}

/**
 * Hands each file to the admin over the generator's stdio. At most
 * {@link StreamOutput.WINDOW} files and {@link StreamOutput.WINDOW_BYTES}
 * bytes are unacknowledged at once, so the bytes in the pipe and in both
 * processes stay bounded whatever the size of the site and of its pages.
 * The admin acknowledges a file once its publisher took it into its own
 * bounded upload window, so this window covers the pipe, not the upload.
 */
export class StreamOutput implements BuildOutput {
  /** Files sent but not yet acknowledged. */
  static readonly WINDOW = 64;
  /**
   * Bytes sent but not yet acknowledged. A file in flight is held several
   * times over (its bytes, their base64, the event line, the pipe buffer;
   * the admin gzips it), so 64 pages of 170 KB kept ~100 MB in the
   * generator alone. A file larger than this still goes, alone.
   */
  static readonly WINDOW_BYTES = 8 * 1024 * 1024;
  readonly local = false;
  readonly #send: (event: StreamedFile | StreamedKeep | StreamedCheckpoint) => void;
  /** Size of each file sent and not yet acknowledged, by id. */
  readonly #pending = new Map<number, number>();
  readonly #window = new FilesInFlight(StreamOutput.WINDOW, StreamOutput.WINDOW_BYTES);
  #nextId = 0;
  /** #1881, #1883 — the runs whose files the admin's upload can keep. */
  #keepFrom: readonly string[] = [];

  /** #1883 — checkpoints sent and not yet answered, by id. */
  readonly #checkpoints = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();

  /** @param send writes one event line to the admin. */
  constructor(send: (event: StreamedFile | StreamedKeep | StreamedCheckpoint) => void) {
    this.#send = send;
  }

  /** #1881, #1883 — the admin said which builds its upload can keep files from (cli.ts config). */
  keepsFrom(runIds: readonly string[]): void {
    this.#keepFrom = runIds;
  }

  async canKeepFrom(runId: string): Promise<boolean> {
    return this.#keepFrom.includes(runId);
  }

  /** #1881 — ask the admin to take `relPath` over from build `runId`; counted in the window as nothing. */
  async keep(relPath: string, runId: string): Promise<void> {
    if (!this.#keepFrom.includes(runId)) {
      throw new Error(
        `static-generator: cannot keep ${relPath} from build ${runId}: the upload keeps from ${this.#keepFrom.join(", ") || "none"}`,
      );
    }
    await this.#window.enter(0);
    const id = ++this.#nextId;
    this.#pending.set(id, 0);
    this.#send({ kind: "keep", id, relPath, runId });
  }

  /**
   * #1883 — every file sent is taken (the pipe's window, not the upload's),
   * then the admin records the earlier chunks' files in the slot.
   */
  async checkpoint(final: boolean): Promise<void> {
    await this.flush();
    const id = ++this.#nextId;
    await new Promise<void>((resolve, reject) => {
      this.#checkpoints.set(id, { resolve, reject });
      this.#send({ kind: "checkpoint", id, final });
    });
  }

  async write(file: BuildFileWrite): Promise<void> {
    const size = byteLengthOf(file.content);
    await this.#window.enter(size);
    const id = ++this.#nextId;
    const bytes =
      typeof file.content === "string"
        ? Buffer.from(file.content, "utf8")
        : Buffer.from(file.content.buffer, file.content.byteOffset, file.content.byteLength);
    this.#pending.set(id, size);
    this.#send({
      kind: "file",
      id,
      relPath: file.relPath,
      body: bytes.toString("base64"),
      ...(file.contentType ? { contentType: file.contentType } : {}),
      ...(file.alwaysUpload ? { alwaysUpload: true } : {}),
    });
  }

  flush(): Promise<void> {
    return this.#window.drain();
  }

  /** The admin's answer to file `id`. */
  acknowledge(id: number, error: string | null): void {
    const checkpoint = this.#checkpoints.get(id);
    if (checkpoint) {
      this.#checkpoints.delete(id);
      if (error === null) checkpoint.resolve();
      else checkpoint.reject(new Error(error));
      return;
    }
    const size = this.#pending.get(id);
    if (size === undefined) return;
    this.#pending.delete(id);
    this.#window.leave(size, error === null ? null : new Error(error));
  }

  /** The admin went away: fail everything in flight and every later write. */
  close(reason: string): void {
    this.#pending.clear();
    for (const c of this.#checkpoints.values()) c.reject(new Error(reason));
    this.#checkpoints.clear();
    this.#window.fail(new Error(reason));
  }
}
