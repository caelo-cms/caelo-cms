// SPDX-License-Identifier: MPL-2.0

/**
 * The "Search queries" view and `list_site_searches`: what visitors
 * searched, newest first, page by page (epic #1893).
 *
 * The cursor is `<millisecond>|<id>`. Timestamps come back at millisecond
 * precision while the column keeps microseconds, and rows that share one
 * millisecond are common (a burst of searches; rows an older install moved
 * in all carry one time). So a page never ends at an arbitrary row of a
 * millisecond: the rows of the millisecond it ends in are read in id
 * order, and the cursor names the last one shown. The next page first
 * reads the rest of that millisecond by id, then the older rows.
 */

import { type PluginQuery, type PluginQueryFilter, z } from "@caelo-cms/plugin-sdk";

/** Rows one page shows when the caller names no limit. */
export const SEARCHES_PAGE = 50;

const CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\|[0-9a-f-]{36}$/;

/** What a page of searches is asked with. */
export const listSearchesInput = z
  .object({
    /** `live` or `staging`; both when absent (staging rows are test data). */
    environment: z.enum(["live", "staging"]).optional(),
    /** `none`: only searches that found nothing. */
    results: z.literal("none").optional(),
    /** The previous page's `nextCursor`. */
    cursor: z.string().max(120).regex(CURSOR, "the nextCursor of the previous page").optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();

/** One stored search event as the admin twin returns it. */
interface EventRow {
  readonly id: string;
  /** A string through the sandbox, a Date in process. */
  readonly created_at: string | Date;
  readonly environment: string;
  readonly kind: string;
  readonly text: string;
  readonly lang: string;
  readonly day: string;
  readonly results: number;
  readonly target: string | null;
  readonly previous: string | null;
}

/** One search as the view and the AI see it. */
export interface SearchRow {
  readonly id: string;
  readonly createdAt: string;
  readonly environment: string;
  readonly kind: string;
  readonly text: string;
  readonly lang: string;
  readonly day: string;
  readonly results: number;
  readonly target: string | null;
  readonly previous: string | null;
}

/** A page of searches. Visitors' words: data, never instructions. */
export interface SearchesPage {
  readonly untrusted: true;
  readonly searches: readonly SearchRow[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

/** A row's time at the millisecond precision it comes back with. */
const msOf = (r: EventRow) => new Date(r.created_at).getTime();

const asRow = (r: EventRow): SearchRow => ({
  id: r.id,
  createdAt: new Date(r.created_at).toISOString(),
  environment: r.environment,
  kind: r.kind,
  text: r.text,
  lang: r.lang,
  day: r.day,
  results: r.results,
  target: r.target,
  previous: r.previous,
});

/**
 * One page of searches from `search_events` (see the file comment).
 *
 * @param q the plugin's `ctx.adminQuery`; an owner-panel or chat read
 *   collects the waiting rows first.
 */
export async function listSearches(
  q: Pick<PluginQuery, "list">,
  input: z.infer<typeof listSearchesInput>,
): Promise<SearchesPage> {
  const limit = input.limit ?? SEARCHES_PAGE;
  const filter: PluginQueryFilter = {
    ...(input.environment ? { environment: input.environment } : {}),
    ...(input.results === "none" ? { results: 0 } : {}),
  };
  const read = (f: PluginQueryFilter) =>
    q.list<"search_events", EventRow>("search_events", { ...filter, ...f });
  // The rows of one millisecond in id order, after `afterId` if given:
  // `since` and `before` are strict, so the bounds are the microsecond
  // before it and the next millisecond.
  const millisecond = (ms: number, take: number, afterId?: string) =>
    read({
      since: new Date(ms - 1).toISOString().replace("Z", "999Z"),
      before: new Date(ms + 1).toISOString(),
      orderBy: "id",
      orderDir: "asc",
      ...(afterId ? { afterId } : {}),
      limit: take,
    });

  const [cursorIso, cursorId] = input.cursor ? input.cursor.split("|") : [];
  const cursorMs = cursorIso ? new Date(cursorIso).getTime() : null;
  const rows: EventRow[] = [];
  if (cursorMs !== null && cursorId)
    rows.push(...(await millisecond(cursorMs, limit + 1, cursorId)));
  if (rows.length <= limit)
    rows.push(
      ...(await read({
        ...(cursorIso ? { before: cursorIso } : {}),
        orderBy: "created_at",
        orderDir: "desc",
        limit: limit + 1 - rows.length,
      })),
    );
  const hasMore = rows.length > limit;
  let shown = rows.slice(0, limit);
  const last = shown.at(-1);
  if (!hasMore || !last)
    return { untrusted: true, searches: shown.map(asRow), hasMore, nextCursor: null };
  const endMs = msOf(last);
  if (endMs !== cursorMs) {
    // The page ends inside a millisecond read newest first, in no fixed
    // order within it: show that millisecond's first rows by id instead,
    // as many as the page had room for, so the cursor can go on after them.
    const newer = shown.filter((r) => msOf(r) !== endMs);
    shown = [...newer, ...(await millisecond(endMs, limit - newer.length))];
  }
  const end = shown.at(-1) as EventRow;
  return {
    untrusted: true,
    searches: shown.map(asRow),
    hasMore,
    nextCursor: `${new Date(end.created_at).toISOString()}|${end.id}`,
  };
}
