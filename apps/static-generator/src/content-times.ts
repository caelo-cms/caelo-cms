// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1972 — when each page's content last changed: the latest
 * `updated_at` of the rows its render read that make up what it shows (its
 * own row, its template and layout, the modules it renders, nested ones
 * included, their content instances and the lists it renders).
 *
 * A page's own row does not move when its text changes inside a content
 * instance or when a module's markup changes, so `pages.updated_at` alone
 * cannot date such a change (docs/dev/search-engine-feed.md). The rows it
 * read can: they move exactly when what the page shows of them changes, and
 * they do not move between two Stages that change nothing, so the date is
 * the same at every Stage. Rows of other kinds a page reads (a linked
 * page's address, an image's alt text, a plugin's data) are not dated: a
 * change that only they made takes the date after the one the page has
 * live (content-states.ts).
 *
 * The dates are read with what they date, never in a statement of their
 * own while a batch is written: the templates, layouts and lists once per
 * build ({@link readSiteContentTimes}), a batch's modules and content
 * instances in the batch's read ({@link readBatchContentTimes}), which may
 * run while the batch before it is written (read-ahead.ts).
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import type { ReadKey } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

/** `updated_at` in milliseconds, by the read key of the row. */
export type ContentTimes = ReadonlyMap<ReadKey, number>;

/** The dates of the site's templates, layouts and lists (read once per build). */
export async function readSiteContentTimes(
  tx: TransactionRunner,
  ids: { readonly templates: readonly string[]; readonly layouts: readonly string[] },
): Promise<ContentTimes> {
  const rows = (await tx.execute(sql`
    SELECT 'template:' || id::text AS key, updated_at FROM templates
     WHERE id = ANY(${uuidArray(ids.templates)})
    UNION ALL
    SELECT 'layout:' || id::text, updated_at FROM layouts
     WHERE id = ANY(${uuidArray(ids.layouts)})
    UNION ALL
    SELECT 'list:' || id::text, updated_at FROM lists
     WHERE chat_branch_id IS NULL AND deleted_at IS NULL
  `)) as unknown as { key: string; updated_at: string | Date }[];
  return timesOf(rows);
}

/** The dates of the modules and content instances one batch's pages may render. */
export async function readBatchContentTimes(
  tx: TransactionRunner,
  ids: { readonly modules: Iterable<string>; readonly instances: Iterable<string> },
): Promise<ContentTimes> {
  const modules = [...new Set(ids.modules)];
  const instances = [...new Set(ids.instances)];
  if (modules.length === 0 && instances.length === 0) return new Map();
  const rows = (await tx.execute(sql`
    SELECT 'module:' || id::text AS key, updated_at FROM modules
     WHERE id = ANY(${uuidArray(modules)})
    UNION ALL
    SELECT 'instance:' || id::text, updated_at FROM content_instances
     WHERE id = ANY(${uuidArray(instances)})
  `)) as unknown as { key: string; updated_at: string | Date }[];
  return timesOf(rows);
}

function timesOf(rows: readonly { key: string; updated_at: string | Date }[]): ContentTimes {
  return new Map(rows.map((r) => [r.key as ReadKey, new Date(r.updated_at).getTime()]));
}

/**
 * A page's content time, in ISO form: the latest of its own `updatedAt`
 * and the dates `times` hold for the keys its render read (a key whose row
 * none of them holds dates nothing).
 */
export function contentTimeOf(
  updatedAt: string,
  reads: Iterable<ReadKey>,
  times: readonly ContentTimes[],
): string {
  let latest = Date.parse(updatedAt);
  if (Number.isNaN(latest)) {
    throw new Error(`content-times: a page has no valid updated_at (${updatedAt})`);
  }
  for (const key of reads) {
    for (const t of times) {
      const at = t.get(key);
      if (at !== undefined && at > latest) latest = at;
    }
  }
  return new Date(latest).toISOString();
}

/** The modules and content instances a batch's placements, chrome and nested modules name. */
export function batchContentIds(args: {
  readonly blocks: Iterable<{
    readonly modules: readonly {
      readonly moduleId: string;
      readonly contentInstanceId?: string | null;
      readonly sourceInstanceId?: string | null;
    }[];
  }>;
  readonly nestedModuleIds: Iterable<string>;
  readonly nestedInstanceIds: Iterable<string>;
}): { readonly modules: string[]; readonly instances: string[] } {
  const modules = new Set<string>(args.nestedModuleIds);
  const instances = new Set<string>(args.nestedInstanceIds);
  for (const b of args.blocks) {
    for (const m of b.modules) {
      modules.add(m.moduleId);
      if (m.contentInstanceId) instances.add(m.contentInstanceId);
      if (m.sourceInstanceId) instances.add(m.sourceInstanceId);
    }
  }
  return { modules: [...modules], instances: [...instances] };
}
