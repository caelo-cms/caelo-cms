// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 — a build upload that is still being opened.
 *
 * Opening a Stage's upload on gcp-firebase took 2 to 3.6 s on the
 * 0.12.38-rc.1 cloud test (the Stage's `prepare`): an access token, the two
 * staging slots' manifests (one of them deleted) and a new Hosting version.
 * None of that is needed before the Stage's plan asks whether it can keep
 * the served build's files, so deploy.trigger starts the open and hands the
 * pipeline this wrapper, and the open runs beside the site's read and the
 * plan. The open still starts where it did, after the staging leases are
 * held: only the wait for it moves.
 *
 * Every call waits for the open, then goes to the opened upload. The
 * served build it keeps from ({@link keepsFrom}, {@link keepsFromRuns}) is
 * known only once it is open: a reader awaits {@link ready} first
 * (build-upload-intake.ts does). A `describe` before the open ended is
 * handed on when it does. An open that failed fails every call with its
 * error, and {@link abort} then has nothing to give up.
 */

import type { AssetReferences } from "@caelo-cms/static-generator";
import type { BuildUpload, BuildUploadFile } from "./static-publisher.js";

/** A {@link BuildUpload} whose provider side is still being opened (see the file comment). */
export class DeferredBuildUpload implements BuildUpload {
  readonly #opening: Promise<BuildUpload>;
  #opened: BuildUpload | null = null;
  /** A `describe` that came before the open ended. */
  #pendingReferences: AssetReferences | null = null;

  constructor(opening: Promise<BuildUpload>) {
    this.#opening = opening.then((upload) => {
      this.#opened = upload;
      if (this.#pendingReferences !== null) upload.describe(this.#pendingReferences);
      this.#pendingReferences = null;
      return upload;
    });
    // A failed open is told where it is awaited; never as an unhandled rejection.
    this.#opening.catch(() => undefined);
  }

  /** The opened upload (rejects with the open's error). */
  opened(): Promise<BuildUpload> {
    return this.#opening;
  }

  async ready(): Promise<void> {
    await this.#opening;
  }

  /** The opened upload, for a getter: read after {@link ready}. */
  #now(what: string): BuildUpload {
    if (this.#opened === null) {
      throw new Error(`the build upload is still being opened: ${what} is read after ready()`);
    }
    return this.#opened;
  }

  get keepsFrom(): string | null {
    return this.#now("keepsFrom").keepsFrom ?? null;
  }

  get keepsFromRuns(): readonly string[] {
    const upload = this.#now("keepsFromRuns");
    return upload.keepsFromRuns ?? (upload.keepsFrom ? [upload.keepsFrom] : []);
  }

  async put(file: BuildUploadFile): Promise<void> {
    await (await this.#opening).put(file);
  }

  describe(references: AssetReferences): void {
    if (this.#opened !== null) this.#opened.describe(references);
    else this.#pendingReferences = references;
  }

  async keep(relPath: string, runId?: string): Promise<void> {
    const upload = await this.#opening;
    if (!upload.keep) throw new Error(`the upload cannot keep ${relPath}: it keeps no build`);
    await upload.keep(relPath, runId);
  }

  async checkpoint(opts: { readonly final: boolean }): Promise<void> {
    await (await this.#opening).checkpoint?.(opts);
  }

  async startFrom(baseRunId: string): Promise<boolean> {
    return (await (await this.#opening).startFrom?.(baseRunId)) ?? false;
  }

  async readBase(relPath: string): Promise<Uint8Array | null> {
    const upload = await this.#opening;
    if (!upload.readBase) {
      throw new Error(`the upload cannot read ${relPath} of its base: it takes no base build`);
    }
    return upload.readBase(relPath);
  }

  async remove(relPath: string): Promise<void> {
    const upload = await this.#opening;
    if (!upload.remove) {
      throw new Error(`the upload cannot remove ${relPath}: it takes no base build`);
    }
    await upload.remove(relPath);
  }

  async abort(): Promise<void> {
    const upload = await this.#opening.catch(() => null);
    await upload?.abort();
  }
}
