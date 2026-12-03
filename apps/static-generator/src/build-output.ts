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
 * and only the build's description stays local: the asset references and
 * the parity digests (`BUILD_INTERNAL_FILES`).
 *
 * Every pass writes through the one output, so the parity digests and the
 * list of served paths are complete by construction.
 */

import { copyFile, link, mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** One file the build writes. */
export interface BuildFileWrite {
  /** Build-relative, `/`-separated — the served path. */
  readonly relPath: string;
  readonly content: string | Uint8Array;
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
  /** Write one served file. Resolves once the destination accepted it. */
  write(file: BuildFileWrite): Promise<void>;
  /**
   * Epic #1872 (#1881) — whether this output can take a file over from an
   * earlier build unread ({@link keep}); a Stage builds every page where it
   * cannot. Undefined: it cannot.
   */
  canKeepFrom?(runId: string): Promise<boolean>;
  /** Take `relPath` over, byte for byte, from the build of run `runId`. */
  keep?(relPath: string, runId: string): Promise<void>;
}

/** Writes every file into the build directory. */
export class DiskOutput implements BuildOutput {
  readonly local = true;
  constructor(readonly buildDir: string) {}

  async write(file: BuildFileWrite): Promise<void> {
    const path = resolve(this.buildDir, file.relPath);
    if (!path.startsWith(`${this.buildDir}/`)) {
      throw new Error(`static-generator: output path "${file.relPath}" escapes build directory`);
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.content);
  }

  /** The earlier build lies beside this one (`builds/<runId>/`), as self-hosted keeps them. */
  #baseDir(runId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(runId))
      throw new Error(`static-generator: invalid run id "${runId}"`);
    return resolve(this.buildDir, "..", runId);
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
 * Hands each file to the admin over the generator's stdio and waits for the
 * admin's acknowledgement (the publisher accepted it). At most
 * {@link StreamOutput.WINDOW} files and {@link StreamOutput.WINDOW_BYTES}
 * bytes are in flight, so the bytes in the pipe and in both processes stay
 * bounded whatever the size of the site and of its pages.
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
  readonly #send: (event: StreamedFile) => void;
  readonly #pending = new Map<
    number,
    { resolve: () => void; reject: (e: Error) => void; bytes: number }
  >();
  readonly #waiting: (() => void)[] = [];
  #inFlightBytes = 0;
  #nextId = 0;
  /** Why the channel closed, once it did. */
  #closed: string | null = null;

  /** @param send writes one event line to the admin. */
  constructor(send: (event: StreamedFile) => void) {
    this.#send = send;
  }

  async write(file: BuildFileWrite): Promise<void> {
    const size =
      typeof file.content === "string"
        ? Buffer.byteLength(file.content, "utf8")
        : file.content.byteLength;
    while (this.#closed === null && this.#full(size)) {
      await new Promise<void>((r) => this.#waiting.push(r));
    }
    if (this.#closed !== null) throw new Error(this.#closed);
    const id = ++this.#nextId;
    const bytes =
      typeof file.content === "string"
        ? Buffer.from(file.content, "utf8")
        : Buffer.from(file.content);
    this.#inFlightBytes += size;
    const done = new Promise<void>((resolve, reject) =>
      this.#pending.set(id, { resolve, reject, bytes: size }),
    );
    this.#send({
      kind: "file",
      id,
      relPath: file.relPath,
      body: bytes.toString("base64"),
      ...(file.contentType ? { contentType: file.contentType } : {}),
      ...(file.alwaysUpload ? { alwaysUpload: true } : {}),
    });
    await done;
  }

  /** True while a file of `size` bytes has to wait for acknowledgements. */
  #full(size: number): boolean {
    if (this.#pending.size >= StreamOutput.WINDOW) return true;
    return this.#pending.size > 0 && this.#inFlightBytes + size > StreamOutput.WINDOW_BYTES;
  }

  /** The admin's answer to file `id`. */
  acknowledge(id: number, error: string | null): void {
    const waiter = this.#pending.get(id);
    if (!waiter) return;
    this.#pending.delete(id);
    this.#inFlightBytes -= waiter.bytes;
    if (error === null) waiter.resolve();
    else waiter.reject(new Error(error));
    // Every waiter checks again: one acknowledgement can make room for several.
    for (const w of this.#waiting.splice(0)) w();
  }

  /** The admin went away: fail everything in flight. */
  close(reason: string): void {
    this.#closed = reason;
    for (const w of this.#pending.values()) w.reject(new Error(reason));
    this.#pending.clear();
    this.#inFlightBytes = 0;
    for (const w of this.#waiting.splice(0)) w();
  }
}
