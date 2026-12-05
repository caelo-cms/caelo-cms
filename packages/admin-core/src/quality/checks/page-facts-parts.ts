// SPDX-License-Identifier: MPL-2.0

/**
 * #1885 — a page's facts kept as parts, each part once by its content.
 *
 * Most of a page's facts come from markup every page carries: the header's
 * and the footer's links, roots and listings are the same on every page of
 * a site. Kept per page, they made the audit read and hold the same bytes
 * once per page (about 20 KB of JSON a page, 83 % of it the chrome's links).
 * So a check names the array fields of its facts whose items carry the
 * module they sit in (`PageFactsExtractor.shared`), and each such array is
 * cut into runs of items of one module (and one list, where an item names
 * the list entry it sits in), in document order. A run is a part:
 * stored once per staging target under the digest of its JSON
 * (`quality_fact_parts`), and held once in the audit's memory, every page
 * that carries it pointing at the same items.
 *
 * Lossless by construction: a page's record holds, in place of each such
 * array, the ordered digests of its runs ({@link PARTS_REF}); joining the
 * runs in that order gives back the array as it was taken, item for item.
 * Which runs repeat across pages decides only how much is shared, never
 * what a check reads. Only the fields a check declares are read as
 * references: a value of another field that looks like one stays a value.
 * The audit checks each part it reads against its digest
 * (page-facts-pipeline.ts): the key a part is kept under is what vouches
 * for its items.
 */

import { createHash } from "node:crypto";

/** The key a record holds in place of an array it keeps as parts. */
export const PARTS_REF = "$parts";

/** One part: the items of one run, and the digest of their JSON. */
export interface FactsPart {
  readonly digest: string;
  readonly items: readonly unknown[];
}

/** Check id → the fields of its facts kept as parts. */
export type SharedFields = ReadonlyMap<string, readonly string[]>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Where an item sits: its module, and the list its entry comes from (a
 * shared list's stamp `<listId>/<itemId>`, a local list's `local/…`). A
 * header that renders the shared menu and the page's own breadcrumbs is
 * then two runs: the menu's, the same on every page, and the trail's.
 */
function runOf(item: unknown): string {
  if (!isRecord(item)) return "";
  const module = typeof item.moduleId === "string" ? item.moduleId : "";
  const entry = typeof item.listItem === "string" ? (item.listItem.split("/")[0] ?? "") : "";
  return `${module}\u0000${entry}`;
}

/**
 * The digest of a run: the first 128 bits of the SHA-256 of its JSON,
 * base64url (22 characters). Records name every run they carry, so the
 * digest is most of a record's bytes.
 */
export function partDigest(items: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(items)).digest("base64url").slice(0, 22);
}

/**
 * Cut every shared field of `facts` into parts. Returns the page's record
 * (each shared array replaced by its runs' digests), its parts in order
 * (a part a page carries twice is listed twice), and every digest it names.
 */
export function splitFacts(
  facts: Readonly<Record<string, unknown>>,
  shared: SharedFields,
): { record: Record<string, unknown>; parts: FactsPart[] } {
  const record: Record<string, unknown> = { ...facts };
  const parts: FactsPart[] = [];
  for (const [checkId, fields] of shared) {
    const value = facts[checkId];
    if (!isRecord(value)) continue;
    const copy: Record<string, unknown> = { ...value };
    for (const field of fields) {
      const items = value[field];
      if (!Array.isArray(items)) continue;
      const digests: string[] = [];
      let start = 0;
      for (let i = 1; i <= items.length; i += 1) {
        if (i < items.length && runOf(items[i]) === runOf(items[start])) continue;
        const run = items.slice(start, i);
        const part = { digest: partDigest(run), items: run };
        parts.push(part);
        digests.push(part.digest);
        start = i;
      }
      copy[field] = { [PARTS_REF]: digests };
    }
    record[checkId] = copy;
  }
  return { record, parts };
}

/** The digests a shared field of a record holds, or null when it holds none. */
function refsOf(field: unknown): string[] | null {
  if (!isRecord(field)) return null;
  const refs = field[PARTS_REF];
  if (!Array.isArray(refs) || !refs.every((d) => typeof d === "string")) return null;
  return refs as string[];
}

/** Every digest the shared fields of `record` name, once each. */
export function partRefs(
  record: Readonly<Record<string, unknown>>,
  shared: SharedFields,
): string[] {
  const out = new Set<string>();
  for (const [checkId, fields] of shared) {
    const value = record[checkId];
    if (!isRecord(value)) continue;
    for (const field of fields) for (const d of refsOf(value[field]) ?? []) out.add(d);
  }
  return [...out];
}

/**
 * The facts of `record`, every part of its shared fields taken from
 * `parts`: the arrays a page carries hold the same item objects as every
 * other page carrying the part. Returns null when a part is missing, or a
 * shared field holds no references (the page is then read again).
 */
export function joinFacts(
  record: Readonly<Record<string, unknown>>,
  parts: ReadonlyMap<string, readonly unknown[]>,
  shared: SharedFields,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = { ...record };
  for (const [checkId, fields] of shared) {
    const value = record[checkId];
    if (!isRecord(value)) continue;
    const copy: Record<string, unknown> = { ...value };
    for (const field of fields) {
      if (!(field in value)) continue;
      const refs = refsOf(value[field]);
      if (refs === null) return null;
      const items: unknown[] = [];
      for (const d of refs) {
        const part = parts.get(d);
        if (part === undefined) return null;
        for (const item of part) items.push(item);
      }
      copy[field] = items;
    }
    out[checkId] = copy;
  }
  return out;
}
