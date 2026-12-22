// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (#1881) — the sample check of an incremental Stage.
 *
 * A Stage keeps every page its changes do not reach, on the planner's word.
 * So that word is checked on every Stage: a few kept pages are built again
 * and must come out as their record says — the same files, byte for byte,
 * and the same contributions to the site files. A difference means the
 * dependency model missed a read: the Stage stops before it keeps a single
 * file (`SampleMismatchError`), the admin files the bug and builds every
 * page in the same Stage. That is the rebuild from source, loud and filed,
 * never a silent fallback (CLAUDE.md §2).
 */

import { randomInt } from "node:crypto";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { sql } from "drizzle-orm";
import { readPageEntries } from "./entries.js";
import { stableJson } from "./faces.js";

/** How many kept pages a Stage builds again to check them. */
const SAMPLE_PAGES = 3;

/**
 * The sample size of this run: {@link SAMPLE_PAGES}, or the count
 * `CAELO_STAGE_SAMPLE_PAGES` sets (tests check every kept page with it).
 */
export function samplePagesOf(env: Readonly<Record<string, string | undefined>>): number {
  const set = env.CAELO_STAGE_SAMPLE_PAGES;
  if (set === undefined) return SAMPLE_PAGES;
  const n = Number(set);
  if (!Number.isInteger(n) || n < 0)
    throw new Error(
      `static-generator: CAELO_STAGE_SAMPLE_PAGES must be a whole number of pages, not "${set}"`,
    );
  return n;
}

/** `count` of `ids`, picked at random: every kept page has its turn over many Stages. */
export function pickSample(ids: readonly string[], count: number): string[] {
  const pool = [...ids];
  const out: string[] = [];
  while (out.length < count && pool.length > 0) {
    const at = randomInt(pool.length);
    out.push(pool[at] as string);
    pool[at] = pool[pool.length - 1] as string;
    pool.pop();
  }
  return out;
}

/** At most this many pages a Stage samples beyond the random ones (strata). */
export const SAMPLE_STRATA_CAP = 24;

/** One kept page as the sample's strata see it. */
export interface SampleCandidate {
  readonly id: string;
  readonly template: string;
  readonly pageType: string;
}

/**
 * Review of #1927 — the sample of a Stage: `count` kept pages at random,
 * and one of every template, every page type and every plugin whose region
 * kept pages carry (`withPlugin`: one kept page per plugin), so a planner
 * miss that reaches a kind of page is checked even when few pages are of
 * that kind. Bounded: at most {@link SAMPLE_STRATA_CAP} pages beyond the
 * random ones, each stratum's page at random.
 */
export function stratifiedSample(
  kept: readonly SampleCandidate[],
  withPlugin: readonly string[],
  count: number,
): string[] {
  const out = new Set(
    pickSample(
      kept.map((p) => p.id),
      count,
    ),
  );
  if (count === 0) return [...out];
  const strata = new Map<string, string[]>();
  for (const p of kept) {
    for (const key of [`template:${p.template}`, `pageType:${p.pageType}`]) {
      const list = strata.get(key);
      if (list) list.push(p.id);
      else strata.set(key, [p.id]);
    }
  }
  const extra = [
    ...withPlugin,
    ...[...strata.keys()].sort().flatMap((key) => pickSample(strata.get(key) ?? [], 1)),
  ];
  for (const id of extra) {
    if (out.size >= count + SAMPLE_STRATA_CAP) break;
    out.add(id);
  }
  return [...out];
}

/** What the record says a sampled page builds to. */
export interface RecordedOutput {
  readonly files: readonly { readonly path: string; readonly hash: string }[];
  readonly entries: unknown;
}

/** The recorded outputs of `pageIds` on the target. */
export async function recordedOutputs(
  tx: TransactionRunner,
  targetId: string,
  pageIds: readonly string[],
): Promise<Map<string, RecordedOutput>> {
  if (pageIds.length === 0) return new Map();
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id, files, entries FROM stage_page_records
    WHERE target_id = ${targetId}::uuid
      AND page_id = ANY(${uuidArray(pageIds)})
  `)) as unknown as { page_id: string; files: RecordedOutput["files"]; entries: unknown }[];
  // Review of #1927 — entries this Caelo cannot read are their own cause,
  // not a page that built differently.
  for (const r of rows)
    if (readPageEntries(r.entries) === null) throw new RecordUnreadableError(r.page_id);
  return new Map(rows.map((r) => [r.page_id, { files: r.files, entries: r.entries }]));
}

/** One sampled page that did not build as its record says. */
export interface SampleMismatch {
  readonly pageId: string;
  /** Its public path. */
  readonly path: string;
  /** What differed: its files' bytes, or what it gives the site files. */
  readonly differs: readonly ("files" | "entries")[];
}

/** How the page built now differs from its record; null when it does not. */
export function compareSample(
  pageId: string,
  path: string,
  recorded: RecordedOutput,
  built: RecordedOutput,
): SampleMismatch | null {
  const differs: ("files" | "entries")[] = [];
  if (stableJson(recorded.files) !== stableJson(built.files)) differs.push("files");
  // Through JSON, as the record stores them: an absent field and an
  // undefined one are the same entry.
  if (stableJson(recorded.entries) !== stableJson(JSON.parse(JSON.stringify(built.entries))))
    differs.push("entries");
  return differs.length > 0 ? { pageId, path, differs } : null;
}

/**
 * Review of #1927 — a kept page's record entries do not parse: the record
 * was written by another Caelo. The admin builds every page in the same
 * Stage, as after a failed sample check.
 */
export class RecordUnreadableError extends Error {
  constructor(readonly pageId: string) {
    super(
      `the build record's entries of page ${pageId} are not what this Caelo writes, so the Stage cannot keep it`,
    );
    this.name = "RecordUnreadableError";
  }
}

/**
 * The sample check failed: the Stage stops before it keeps a file, and the
 * admin builds every page in the same Stage.
 */
export class SampleMismatchError extends Error {
  constructor(readonly mismatches: readonly SampleMismatch[]) {
    super(
      `the sample check built ${mismatches.length} kept page(s) differently from the build record (${mismatches
        .slice(0, 5)
        .map((m) => `${m.path}: ${m.differs.join(" and ")}`)
        .join("; ")}): the planner missed what reaches them`,
    );
    this.name = "SampleMismatchError";
  }
}
