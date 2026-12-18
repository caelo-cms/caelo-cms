// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — how a shard reads and writes the
 * objects its manifest names (`docs/dev/stage-pipeline.md`, section 3).
 *
 * A URL's scheme picks the transport. `file` (a self-hosted shard, the
 * admin's child on the same machine) and `https` (a signed URL) ship here;
 * a cloud install registers the scheme of its own bucket, which its job's
 * identity reads and writes without a signature per object. A transport is
 * two calls and nothing else: a shard never lists and never deletes.
 */

import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/** Reads and writes whole objects by URL. */
export interface ObjectTransport {
  /** The object's bytes, or null when it is not there (yet). */
  read(url: string): Promise<Uint8Array | null>;
  /**
   * Create the object whole; a reader never sees a part of it. Create-only:
   * an object that is there already is a failure, unless it holds exactly
   * these bytes (the same write tried again after its answer was lost).
   * Something else at a shard's output was put there by someone else, and
   * the shard must not count it as its own.
   */
  write(url: string, bytes: Uint8Array): Promise<void>;
}

const fileTransport: ObjectTransport = {
  async read(url) {
    try {
      return await readFile(fileURLToPath(url));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  },
  async write(url, bytes) {
    const path = fileURLToPath(url);
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${randomUUID()}`;
    await writeFile(tmp, bytes);
    try {
      // A link is made whole or not at all, and never over a file.
      await link(tmp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const there = await readFile(path);
      if (!there.equals(bytes)) {
        throw new Error(
          `${path} is there already with other bytes: this shard did not write it, and does not take it for its own`,
        );
      }
    } finally {
      await rm(tmp, { force: true });
    }
  },
};

const httpsTransport: ObjectTransport = {
  async read(url) {
    const res = await fetch(url);
    if (res.status === 404) return null;
    if (res.status !== 200) {
      throw new Error(`reading an object of the run answered ${res.status} ${res.statusText}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  },
  async write(url, bytes) {
    const res = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
    });
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`writing an object of the run answered ${res.status} ${res.statusText}`);
    }
  },
};

const transports = new Map<string, ObjectTransport>([
  ["file", fileTransport],
  ["https", httpsTransport],
]);

/**
 * Thrown by a transport for an object its process may not read or write:
 * a missing grant (Cloud Storage's 401 or 403), or an object outside the
 * place the process works in. No wait or retry repairs it, so a shard ends
 * with exit 2 on it, the code of "could not start": the grant is set up by
 * `cms-provision upgrade`, not by staging again. Its message names the
 * object and the grant.
 */
export class ObjectAccessRefusedError extends Error {
  override readonly name = "ObjectAccessRefusedError";
}

/** Thrown for a URL whose scheme no transport takes: a shard ends with exit 2 on it. */
export class UnknownTransportError extends Error {
  override readonly name = "UnknownTransportError";
}

/**
 * Register the transport of another scheme (`gs`, say), before the shard
 * starts. `file` and `https` cannot be replaced.
 */
export function registerTransport(scheme: string, transport: ObjectTransport): void {
  if (scheme === "file" || scheme === "https" || scheme === "http") {
    throw new Error(`the "${scheme}" transport is fixed`);
  }
  transports.set(scheme, transport);
}

/** The transport of `url`'s scheme. */
export function transportFor(url: string): ObjectTransport {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//.exec(url)?.[1];
  const transport = scheme === undefined ? undefined : transports.get(scheme);
  if (transport === undefined) {
    throw new UnknownTransportError(
      `no transport takes ${scheme === undefined ? "this URL" : `"${scheme}://" URLs`}; this shard knows ${[...transports.keys()].join(", ")}`,
    );
  }
  return transport;
}

/** Read the object at `url`, or null when it is not there. */
export function readObject(url: string): Promise<Uint8Array | null> {
  return transportFor(url).read(url);
}

/** Write the object at `url`. */
export function writeObject(url: string, body: Uint8Array | string): Promise<void> {
  return transportFor(url).write(url, typeof body === "string" ? Buffer.from(body, "utf8") : body);
}
