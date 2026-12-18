// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1927 — whether a change that landed after a Stage's drain can
 * explain a kept page the sample check found different from its record.
 *
 * The Stage plans from the changes drained up to its mark; the build then
 * reads the site as it is. A chat that merges in between changes what the
 * build reads without the plan knowing, so a kept page can differ from its
 * record without the planner having missed anything. A Caelo bug is filed
 * only for a page none of whose own reads changed after the mark: the
 * changes since are drained again and matched against the page's recorded
 * read keys, as the planner would match them, widened wherever the planner
 * reaches readers through the state it compares rather than through a key
 * (faces, page sets). A plugin's declared page data names its keys exactly
 * (epic #1893): a page that shows a source holds `pluginSource:` and the
 * keys its rows were read by.
 */

import { defineOperation, type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { drainStageChanges } from "./build-record.js";

/** One kept page's reads as its record holds them. */
export interface RecordedReads {
  readonly pageId: string;
  readonly deps: readonly string[];
  /** It shows page sets (queries): any page's change can move into them. */
  readonly pageSets: boolean;
}

/**
 * Read keys the planner reaches through what a changed key's row is now
 * (a list's slug and type, a page's address and language group, …): the
 * kinds of the dependency each changed kind can reach, whatever its id.
 */
const DERIVED: Readonly<Record<string, readonly string[]>> = {
  page: ["path", "group", "pages", "targets", "placements"],
  list: ["listSlug", "listsOfType", "lists"],
  listType: ["listTypeSlug", "listTypes"],
  pageType: ["pageTypeSlug", "pageTypes"],
  media: ["mediaSlug", "media"],
  instance: ["instances"],
  module: ["modules"],
  template: ["templates"],
  layout: ["layouts"],
};

function kindOf(key: string): string {
  const i = key.indexOf(":");
  return i < 0 ? key : key.slice(0, i);
}

/**
 * The pages among `pages` that a change noted since the mark (`changed`)
 * may reach. Errs toward reached: a page reached here gets no bug filed,
 * and its Stage builds every page all the same.
 */
export function pagesReachedBy(
  changed: readonly string[],
  pages: readonly RecordedReads[],
): Set<string> {
  if (changed.length === 0) return new Set();
  if (changed.some((k) => k.startsWith("full:"))) return new Set(pages.map((p) => p.pageId));
  const exact = new Set(changed);
  const derived = new Set<string>();
  let anyPage = false;
  for (const key of changed) {
    const kind = kindOf(key);
    for (const d of DERIVED[kind] ?? []) derived.add(d);
    if (kind === "page") {
      anyPage = true;
      // A page's face: what other pages show of it and how they link it.
      const id = key.slice("page:".length);
      exact.add(`entry:${id}`);
      exact.add(`target:${id}`);
    }
  }
  const reached = new Set<string>();
  for (const p of pages) {
    const hit =
      (anyPage && p.pageSets) || p.deps.some((d) => exact.has(d) || derived.has(kindOf(d)));
    if (hit) reached.add(p.pageId);
  }
  return reached;
}

async function recordedReads(
  tx: TransactionRunner,
  targetId: string,
  pageIds: readonly string[],
): Promise<RecordedReads[]> {
  const rows = (await tx.execute(sql`
    SELECT r.page_id::text AS page_id, coalesce(d.deps, '{}') AS deps,
           r.page_sets IS NOT NULL AS page_sets
      FROM stage_page_records r
      LEFT JOIN stage_page_deps d ON d.target_id = r.target_id AND d.page_id = r.page_id
     WHERE r.target_id = ${targetId}::uuid AND r.page_id = ANY(${uuidArray(pageIds)})
  `)) as unknown as { page_id: string; deps: string[]; page_sets: boolean }[];
  return rows.map((r) => ({ pageId: r.page_id, deps: r.deps, pageSets: r.page_sets }));
}

/** `stage_build.later_changes_reach` — the sampled pages a change since the Stage's drain may explain. */
export const laterChangesReachOp = defineOperation({
  name: "stage_build.later_changes_reach",
  // Why human-only: a Stage asks it after its sample check; nobody decides it.
  actorScope: ["system"],
  // Why site-wide: it drains the Stage's change consumer first, which reads
  // whatever changed on the main line (see stage_build.drain_changes).
  readScope: "site",
  database: "cms_admin",
  input: z
    .object({
      targetId: z.string().uuid(),
      /** The drain mark the Stage planned with. */
      mark: z.string().regex(/^\d+$/),
      pageIds: z.array(z.string().uuid()).min(1).max(1000),
      /**
       * The pages' reads, from a caller that holds them (the Stage pipeline:
       * what each sampled page read when it was built again). Without them
       * they are read from the generator's build record.
       */
      reads: z
        .array(
          z
            .object({
              pageId: z.string().uuid(),
              deps: z.array(z.string()).max(100_000),
              pageSets: z.boolean(),
            })
            .strict(),
        )
        .max(1000)
        .optional(),
    })
    .strict(),
  output: z.object({
    /** False when the changes since could not be drained (another drain held them). */
    known: z.boolean(),
    reached: z.array(z.string()),
  }),
  handler: async (_ctx, input, tx) => {
    const drained = await drainStageChanges(tx, input.targetId);
    if (drained.status !== "drained") return ok({ known: false, reached: [] });
    const changed = (await tx.execute(sql`
      SELECT key FROM stage_changed_keys
       WHERE target_id = ${input.targetId}::uuid AND last_seq > ${input.mark}::bigint
    `)) as unknown as { key: string }[];
    const pages = input.reads ?? (await recordedReads(tx, input.targetId, input.pageIds));
    return ok({
      known: true,
      reached: [
        ...pagesReachedBy(
          changed.map((c) => c.key),
          pages,
        ),
      ].sort(),
    });
  },
});
