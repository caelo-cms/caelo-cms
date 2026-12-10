// SPDX-License-Identifier: MPL-2.0

/**
 * Review of #1972 — when each page's content last changed: the latest
 * `updated_at` of the rows its render read that make up what it shows (its
 * own row, its template and layout, the modules it renders, nested ones
 * included, their content instances and the lists it renders).
 *
 * A page's own row does not move when its text changes inside a content
 * instance or when a module's markup changes, so `pages.updated_at` alone
 * cannot date such a change (docs/dev/search-engine-feed.md, "Dates of
 * pages that are not live"). The rows it read can: they move exactly when
 * what the page shows of them changes, and they do not move between two
 * Stages that change nothing, so the date is the same at every Stage.
 * Rows of other kinds a page reads (a linked page's address, an image's
 * alt text, a plugin's data) are not dated: a change that only they made
 * takes the date after the one the page has live (content-states.ts).
 */

import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import type { ReadKey } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";

/** The read-key prefixes whose rows date a page's content, and their tables. */
const DATED: Readonly<Record<string, string>> = {
  module: "modules",
  instance: "content_instances",
  list: "lists",
  template: "templates",
  layout: "layouts",
};

/** One page: its own `updated_at` and the keys its render read. */
export interface ContentTimeInput {
  readonly pageId: string;
  readonly updatedAt: string;
  readonly reads: Iterable<ReadKey>;
}

/**
 * Each page's content time: the latest of its own `updated_at` and the
 * `updated_at` of the dated rows its keys name, in ISO form. One statement
 * per dated table for the whole batch.
 */
export async function contentTimesOf(
  tx: TransactionRunner,
  pages: readonly ContentTimeInput[],
): Promise<Map<string, string>> {
  const idsOf = new Map<string, Set<string>>();
  const keysOf = new Map<string, { table: string; id: string }[]>();
  for (const p of pages) {
    const named: { table: string; id: string }[] = [];
    for (const key of p.reads) {
      const at = key.indexOf(":");
      const table = at < 0 ? undefined : DATED[key.slice(0, at)];
      const id = key.slice(at + 1);
      if (table === undefined || !UUID_RE.test(id)) continue;
      named.push({ table, id });
      let ids = idsOf.get(table);
      if (ids === undefined) {
        ids = new Set();
        idsOf.set(table, ids);
      }
      ids.add(id);
    }
    keysOf.set(p.pageId, named);
  }
  const updated = new Map<string, number>();
  for (const [table, ids] of idsOf) {
    const rows = (await tx.execute(sql`
      SELECT id::text AS id, updated_at FROM ${sql.raw(table)}
      WHERE id = ANY(${uuidArray([...ids])})
    `)) as unknown as { id: string; updated_at: string | Date }[];
    for (const r of rows) updated.set(`${table}/${r.id}`, new Date(r.updated_at).getTime());
  }
  const out = new Map<string, string>();
  for (const p of pages) {
    let latest = Date.parse(p.updatedAt);
    if (Number.isNaN(latest)) {
      throw new Error(`content-times: page ${p.pageId} has no valid updated_at (${p.updatedAt})`);
    }
    for (const { table, id } of keysOf.get(p.pageId) ?? []) {
      const at = updated.get(`${table}/${id}`);
      if (at !== undefined && at > latest) latest = at;
    }
    out.set(p.pageId, new Date(latest).toISOString());
  }
  return out;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
