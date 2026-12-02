// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — a feed handler's answer, checked and stored in bulk: own rows
 * by key (`plugin_storage.upsert_many` / `delete_many`), collection
 * entries (one change per collection and kind), and what it lacks
 * (`needs`, which deliver.ts fetches for the whole chunk).
 *
 * Wave 2 of #1843 adds `findings` here (entry point: {@link storeAnswer}).
 */

import {
  BULK_WRITE_MAX,
  type ContentFeedRow,
  contentFeedAnswer,
  FEED_NEEDS_KEYS_MAX,
  FEED_NEEDS_PAGES_MAX,
} from "@caelo-cms/plugin-sdk";
import { z } from "zod";
import { makePluginCollections } from "../collections-host.js";
import { hostInfra, type LoadedPlugin } from "../dispatch.js";
import type { HostAdminQuery } from "../host-admin-query.js";
import { recordStageRows } from "./pending-rows.js";
import { feedReadInvocation, hasGrantedCapability } from "./subscribers.js";

/** A checked answer. */
export type FeedAnswer = z.output<typeof contentFeedAnswer>;

/** What a handler asked for, checked against the caps. */
export interface FeedNeeds {
  readonly pages: readonly string[];
  readonly ownRows: Readonly<
    Record<
      string,
      { readonly column: string; readonly values: readonly (string | number | boolean)[] }
    >
  >;
}

/**
 * The handler's answer, or the reason it is refused. `undefined` and
 * `null` answer nothing.
 */
export function parseAnswer(slug: string, value: unknown): FeedAnswer | string {
  if (value === undefined || value === null) return {};
  const parsed = contentFeedAnswer.safeParse(value);
  if (!parsed.success)
    return `plugin "${slug}": its content-feed handler answered something that is not a ContentFeedAnswer (rows, collections, needs):\n${z.prettifyError(parsed.error)}`;
  return parsed.data;
}

/** The answer's `needs`, or the reason it asks for too much. */
export function needsOf(slug: string, answer: FeedAnswer): FeedNeeds | null | string {
  const needs = answer.needs;
  if (!needs) return null;
  const pages = [...new Set(needs.pages ?? [])];
  if (pages.length > FEED_NEEDS_PAGES_MAX)
    return `plugin "${slug}": its content-feed handler asked for ${pages.length} other pages; at most ${FEED_NEEDS_PAGES_MAX} come per chunk — subscribe to the items instead (every page comes in its own chunk), or keep what crosses pages in your own rows`;
  for (const [table, want] of Object.entries(needs.ownRows ?? {}))
    if (want.values.length > FEED_NEEDS_KEYS_MAX)
      return `plugin "${slug}": its content-feed handler asked for ${want.values.length} values of its table "${table}"; at most ${FEED_NEEDS_KEYS_MAX} come per chunk — key the rows to pages (contentFeed ownRows) or read the table once per run (runInputs.ownTables)`;
  if (pages.length === 0 && Object.keys(needs.ownRows ?? {}).length === 0) return null;
  return { pages, ownRows: needs.ownRows ?? {} };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A key value as storage compares it: exactly, a uuid in any case alike. */
function keyValue(v: unknown): string {
  const text = String(v ?? "");
  return UUID.test(text) ? text.toLowerCase() : text;
}

/**
 * Rows of `rows` whose columns equal every value of `key`, as SQL equality
 * does: `/Author` and `/author` are different keys (a lowercased compare
 * deleted both, Codex on #1845). Exported for its unit test.
 */
export function matching(
  rows: readonly ContentFeedRow[],
  key: Readonly<Record<string, unknown>>,
): ContentFeedRow[] {
  return rows.filter((r) => Object.entries(key).every(([c, v]) => keyValue(r[c]) === keyValue(v)));
}

/**
 * Stores an answer's rows and collection entries in bulk, as the plugin.
 * `runId`: the Stage whose call answered (null in a full pass or a draft
 * call). A Stage's rows are pending until it commits (#1843 review, X3:
 * pending-rows.ts) and its collection writes belong to its index; a full
 * pass writes at once, on main, and its collection writes go to the next
 * Stage's index.
 */
export async function storeAnswer(
  plugin: LoadedPlugin,
  query: HostAdminQuery | null,
  runId: string | null,
  answer: FeedAnswer,
): Promise<void> {
  const rows = Object.entries(answer.rows ?? {});
  if (rows.length > 0 && !query)
    throw new Error(
      `plugin "${plugin.slug}" answered own rows, but its private storage grant (cms_admin_schema) is missing — the Owner approves it in Settings → Plugins`,
    );
  if (runId !== null && rows.length > 0) await recordStageRows(plugin, runId, answer.rows ?? {});
  for (const [table, write] of runId === null ? rows : []) {
    const q = query as HostAdminQuery;
    const deletes = write.delete ?? [];
    const byId = deletes.length > 0 && deletes.every((k) => Object.keys(k).join() === "id");
    if (byId) {
      // Rows the handler was given name themselves by id: no read.
      const ids = [...new Set(deletes.map((k) => String(k.id)))];
      for (let i = 0; i < ids.length; i += BULK_WRITE_MAX)
        await q.deleteMany(table, ids.slice(i, i + BULK_WRITE_MAX));
    } else if (deletes.length > 0) {
      // A key names its rows: read them by the key's first column, once.
      const columns = Object.keys(deletes[0] ?? {});
      const first = columns[0];
      if (
        !first ||
        deletes.some((k) => Object.keys(k).sort().join() !== [...columns].sort().join())
      )
        throw new Error(
          `plugin "${plugin.slug}": every delete of its table "${table}" names the same key columns`,
        );
      const candidates = await q.readByKeys<string, ContentFeedRow>(table, first, [
        ...new Set(deletes.map((k) => k[first] as string | number | boolean)),
      ]);
      const ids = [
        ...new Set(deletes.flatMap((k) => matching(candidates, k).map((r) => String(r.id)))),
      ];
      for (let i = 0; i < ids.length; i += BULK_WRITE_MAX)
        await q.deleteMany(table, ids.slice(i, i + BULK_WRITE_MAX));
    }
    const upserts = write.upsert ?? [];
    for (let i = 0; i < upserts.length; i += BULK_WRITE_MAX)
      await q.upsertMany(
        table,
        upserts.slice(i, i + BULK_WRITE_MAX).map((u) => ({ key: u.key, values: u.values })),
      );
  }
  const collections = Object.entries(answer.collections ?? {});
  if (collections.length === 0) return;
  if (!hasGrantedCapability(plugin, "collections"))
    throw new Error(
      `plugin "${plugin.slug}" answered collection entries, but holds no collections grant — the Owner approves it in Settings → Plugins`,
    );
  const handles = makePluginCollections(plugin, hostInfra(), feedReadInvocation(runId));
  for (const [name, write] of collections) {
    const handle = Object.hasOwn(handles, name) ? handles[name] : undefined;
    if (!handle)
      throw new Error(
        `plugin "${plugin.slug}" answered entries of the collection "${name}", which it does not declare`,
      );
    for (const r of write.replace ?? []) await handle.replace(r.field, r.values, r.docs as never);
    if ((write.delete ?? []).length > 0) await handle.delete(write.delete ?? []);
    if ((write.upsert ?? []).length > 0) await handle.upsert((write.upsert ?? []) as never);
    if (write.profile) await handle.setProfile(write.profile as never);
  }
}
