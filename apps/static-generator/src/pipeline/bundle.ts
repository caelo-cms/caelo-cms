// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — a run's bundle as objects: the
 * segments the coordinator writes once and every shard reads
 * (`docs/dev/stage-pipeline.md`, section 5).
 *
 * `site` is one JSON object. The pages are two segments of JSON lines in
 * the same page order:
 *
 * - `targets`: the valid-targets table, what a link needs of a page: its
 *   id, path, status and title, a row each;
 * - `pages`: what a page list, a breadcrumb and a date read of a page (its
 *   short title, parent, type, properties, terms, dates, summary, share
 *   image, canonical, noindex and what is live of it). A row names no id:
 *   it belongs to the target at its place. Page types and terms repeat
 *   across pages, so the first line holds them once and a row names them
 *   by number; a parent is named by its place.
 *
 * `media` is JSON lines, a row per asset; `verdicts` is the stored key
 * runs back to back, each a count and its 32-byte keys.
 */

import { createHash } from "node:crypto";
import type { VerdictRun } from "../check-verdicts.js";
import type { SegmentName } from "./formats.js";
import type { MediaRow, PageFaceRow, SiteSegment } from "./site-inputs.js";

const KEY_BYTES = 32;

/** One segment as an object: its bytes and their digest. */
export interface EncodedSegment {
  readonly name: SegmentName;
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

/** The hex SHA-256 of `bytes`. */
export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function lines(rows: readonly unknown[]): Uint8Array {
  return Buffer.from(rows.map((r) => `${JSON.stringify(r)}\n`).join(""), "utf8");
}

function rowsOf<T>(bytes: Uint8Array): T[] {
  const text = Buffer.from(bytes).toString("utf8");
  const out: T[] = [];
  let at = 0;
  while (at < text.length) {
    const end = text.indexOf("\n", at);
    const line = end === -1 ? text.slice(at) : text.slice(at, end);
    if (line.length > 0) out.push(JSON.parse(line) as T);
    if (end === -1) break;
    at = end + 1;
  }
  return out;
}

/** The stored verdict runs as one object: per run its key count (u32 LE), then its keys. */
export function encodeVerdicts(runs: readonly VerdictRun[]): Uint8Array {
  const parts: Buffer[] = [];
  for (const run of runs) {
    const keys = Buffer.from(run.keys);
    const count = Buffer.alloc(4);
    count.writeUInt32LE(keys.length / KEY_BYTES);
    parts.push(count, keys);
  }
  return Buffer.concat(parts);
}

/** The runs of a `verdicts` segment, in order; a run's id is its place. */
export function decodeVerdicts(bytes: Uint8Array): VerdictRun[] {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const runs: VerdictRun[] = [];
  let at = 0;
  while (at < buf.length) {
    if (at + 4 > buf.length) throw new Error("the verdicts segment ends inside a run's count");
    const size = buf.readUInt32LE(at) * KEY_BYTES;
    at += 4;
    if (at + size > buf.length) throw new Error("the verdicts segment ends inside a run's keys");
    runs.push({ id: String(runs.length), keys: buf.subarray(at, at + size) });
    at += size;
  }
  return runs;
}

/** A date as a segment carries it: milliseconds when that says the same, else the text. */
function packDate(value: string | null): number | string | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : value;
}

function unpackDate(value: number | string | null): string | null {
  return typeof value === "number" ? new Date(value).toISOString() : value;
}

/** One row of the `targets` segment: id, path, published, title. */
type TargetRow = [id: string, path: string, published: 0 | 1, title: string];

/** One row of the `pages` segment (see the file header); its id is the target's at its place. */
type PageListRow = [
  shortTitle: string,
  parent: number | string | null,
  pageType: number,
  properties: Readonly<Record<string, unknown>>,
  terms: number[],
  firstPublishedAt: number | string | null,
  updatedAt: number | string | null,
  seo: [md: string, og: string | null] | null,
  canonical: string | null,
  noindex: 0 | 1,
  live:
    | [
        url: string | null,
        fingerprint: string | null,
        fingerprintVersion: number,
        pluginFingerprint: string | null,
        changedAt: number | string | null,
        liveAt: number | string | null,
      ]
    | null,
];

/** The first line of the `pages` segment: what its rows name by number. */
interface PageListHead {
  readonly pageTypes: string[];
  readonly terms: string[];
}

/** A value's number in a table that holds each value once. */
function numbered(table: Map<string, number>, value: string): number {
  let n = table.get(value);
  if (n === undefined) {
    n = table.size;
    table.set(value, n);
  }
  return n;
}

/** The pages as the `targets` and `pages` segments. */
export function encodePages(pages: readonly PageFaceRow[]): {
  targets: Uint8Array;
  pages: Uint8Array;
} {
  const place = new Map(pages.map((p, i) => [p.id, i]));
  const pageTypes = new Map<string, number>();
  const terms = new Map<string, number>();
  const targets: TargetRow[] = [];
  const rows: PageListRow[] = [];
  for (const p of pages) {
    if (p.published !== (p.status === "published")) {
      throw new Error(`page ${p.id} is "${p.status}" and ${p.published ? "" : "not "}published`);
    }
    targets.push([p.id, p.path, p.published ? 1 : 0, p.title]);
    rows.push([
      p.shortTitle,
      // A parent outside the table (deleted, or on a chat's branch) keeps its id.
      p.parentId === null ? null : (place.get(p.parentId) ?? p.parentId),
      numbered(pageTypes, p.pageTypeId),
      p.properties,
      p.terms.map((t) => numbered(terms, t)),
      packDate(p.firstPublishedAt),
      packDate(p.updatedAt),
      p.seo === null ? null : [p.seo.md, p.seo.og],
      p.canonical,
      p.noindex ? 1 : 0,
      p.live === null
        ? null
        : [
            p.live.url,
            p.live.fingerprint,
            p.live.fingerprintVersion,
            p.live.pluginFingerprint,
            packDate(p.live.changedAt),
            packDate(p.live.liveAt),
          ],
    ]);
  }
  const head: PageListHead = { pageTypes: [...pageTypes.keys()], terms: [...terms.keys()] };
  return { targets: lines(targets), pages: lines([head, ...rows]) };
}

/** The pages from their two segments. */
export function decodePages(targetBytes: Uint8Array, pageBytes: Uint8Array): PageFaceRow[] {
  const targets = rowsOf<TargetRow>(targetBytes);
  const [head, ...rows] = rowsOf<PageListHead | PageListRow>(pageBytes) as [
    PageListHead | undefined,
    ...PageListRow[],
  ];
  if (head === undefined || rows.length !== targets.length) {
    throw new Error(
      `the bundle's pages segment holds ${rows.length} rows for ${targets.length} targets`,
    );
  }
  const named = <T>(table: readonly T[], n: number, what: string): T => {
    const value = table[n];
    if (value === undefined) throw new Error(`the bundle's pages segment names ${what} ${n}`);
    return value;
  };
  return rows.map((row, i): PageFaceRow => {
    const [id, path, published, title] = targets[i] as TargetRow;
    const [
      shortTitle,
      parent,
      pageType,
      properties,
      terms,
      first,
      updated,
      seo,
      canonical,
      noindex,
      live,
    ] = row;
    return {
      id,
      title,
      shortTitle,
      parentId: typeof parent === "number" ? named(targets, parent, "parent")[0] : parent,
      pageTypeId: named(head.pageTypes, pageType, "page type"),
      properties,
      terms: terms.map((t) => named(head.terms, t, "term")),
      firstPublishedAt: unpackDate(first),
      updatedAt: unpackDate(updated) ?? "",
      published: published === 1,
      path,
      status: published === 1 ? "published" : "draft",
      seo: seo === null ? null : { md: seo[0], og: seo[1] },
      canonical,
      noindex: noindex === 1,
      live:
        live === null
          ? null
          : {
              url: live[0],
              fingerprint: live[1],
              fingerprintVersion: live[2],
              pluginFingerprint: live[3],
              changedAt: unpackDate(live[4]) ?? "",
              liveAt: unpackDate(live[5]) ?? "",
            },
    };
  });
}

/** The bundle's segments as objects. */
export function encodeBundle(bundle: {
  readonly site: SiteSegment;
  readonly pages: readonly PageFaceRow[];
  readonly media: readonly MediaRow[];
  readonly verdicts: readonly VerdictRun[];
}): EncodedSegment[] {
  const segment = (name: SegmentName, bytes: Uint8Array): EncodedSegment => ({
    name,
    bytes,
    sha256: sha256Hex(bytes),
  });
  const pages = encodePages(bundle.pages);
  return [
    segment("site", Buffer.from(JSON.stringify(bundle.site), "utf8")),
    segment("targets", pages.targets),
    segment("pages", pages.pages),
    segment("media", lines(bundle.media)),
    segment("verdicts", encodeVerdicts(bundle.verdicts)),
  ];
}

/** The bundle from its segments' bytes, by name. */
export function decodeBundle(segments: ReadonlyMap<SegmentName, Uint8Array>): {
  site: SiteSegment;
  pages: PageFaceRow[];
  media: MediaRow[];
  verdicts: VerdictRun[];
} {
  const of = (name: SegmentName): Uint8Array => {
    const bytes = segments.get(name);
    if (bytes === undefined) throw new Error(`the bundle lacks its "${name}" segment`);
    return bytes;
  };
  const site = JSON.parse(Buffer.from(of("site")).toString("utf8")) as SiteSegment;
  if (site.v !== 1) throw new Error(`the bundle's site segment is of format ${String(site.v)}`);
  return {
    site,
    pages: decodePages(of("targets"), of("pages")),
    media: rowsOf<MediaRow>(of("media")),
    verdicts: decodeVerdicts(of("verdicts")),
  };
}
