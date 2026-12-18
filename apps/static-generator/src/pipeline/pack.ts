// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the pack of one rendered chunk
 * (`docs/dev/stage-pipeline.md`, section 7): each file as its Hosting gzip
 * (`gzipHostingBytes`), the members back to back, and an index that names
 * each member's range and the file's size and carries, per page,
 * everything the record keeps of it. The shard compresses: on a cloud
 * install the coordinator's one vCPU gzipped every file of the site before
 * it could upload it, and the shards' CPU is spread over five of them.
 */

import { gzipHostingBytes } from "../published-digest.js";
import type { Finding, PackFile, PackIndex, PackPage } from "./formats.js";
import { PIPELINE_FORMAT } from "./formats.js";
import type { RenderedChunk } from "./render-chunk.js";

const INSTANCE_KEY = "instance:";

/** A pack as its two objects. */
export interface BuiltPack {
  readonly files: Uint8Array;
  readonly index: PackIndex;
}

/**
 * Pack a rendered chunk.
 *
 * @param checked what the consumers found and keep, per page.
 * @param held per page, the content instances it holds by structure
 *   (`content.ts` `heldInstancesOf`).
 */
export function buildPack(
  at: { readonly runId: string; readonly chunk: number },
  rendered: RenderedChunk,
  checked: {
    readonly findings: ReadonlyMap<string, readonly Finding[]>;
    readonly perPage: ReadonlyMap<string, Record<string, unknown>>;
  },
  held: ReadonlyMap<string, ReadonlySet<string>>,
): BuiltPack {
  const bodies: Buffer[] = [];
  let offset = 0;
  const put = (file: {
    readonly relPath: string;
    readonly content: string;
    readonly contentType?: string;
  }): PackFile => {
    const plain = Buffer.from(file.content, "utf8");
    const body = Buffer.from(gzipHostingBytes(plain));
    bodies.push(body);
    const entry: PackFile = {
      path: file.relPath,
      start: offset,
      length: body.length,
      size: plain.length,
      ...(file.contentType ? { contentType: file.contentType } : {}),
    };
    offset += body.length;
    return entry;
  };
  const pages: PackPage[] = rendered.pages.map((p) => {
    const kept = checked.perPage.get(p.pageId) ?? {};
    const references = kept["core:references"] as { pages: string[]; media: string[] } | undefined;
    const { "core:references": _refs, ...consumers } = kept;
    // A read of an instance the page holds by structure is named by the
    // instance, not by a key.
    const own = held.get(p.pageId);
    const keys: string[] = [];
    const heldRead: string[] = [];
    for (const key of p.reads.keys) {
      const id = key.startsWith(INSTANCE_KEY) ? key.slice(INSTANCE_KEY.length) : null;
      if (id !== null && own?.has(id)) heldRead.push(id);
      else keys.push(key);
    }
    return {
      pageId: p.pageId,
      files: p.files.map(put),
      entries: p.entries as unknown as PackPage["entries"],
      reads: {
        keys,
        held: heldRead,
        pageSets: p.reads.pageSets as PackPage["reads"]["pageSets"],
        clock: p.reads.clock,
      },
      references: references ?? { pages: [], media: [] },
      findings: [...(checked.findings.get(p.pageId) ?? [])],
      ...(Object.keys(consumers).length > 0 ? { consumers } : {}),
    };
  });
  const shared = rendered.shared.map(put);
  return {
    files: Buffer.concat(bodies, offset),
    index: { v: PIPELINE_FORMAT, runId: at.runId, chunk: at.chunk, shared, pages },
  };
}

/** The gzip member of one file of a pack, as the pack holds it. */
export function packFileBytes(pack: Uint8Array, file: PackFile): Uint8Array {
  if (file.start + file.length > pack.length) {
    throw new Error(
      `pack file ${file.path} names bytes ${file.start}..${file.start + file.length} of a pack of ${pack.length}`,
    );
  }
  return pack.subarray(file.start, file.start + file.length);
}
