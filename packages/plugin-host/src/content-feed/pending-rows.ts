// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (review of PR #1845, X3) — the own rows a Stage's feed answers
 * write are pending until the Stage commits.
 *
 * A Stage's call stores its answer's `rows` as data (`plugin_feed_rows_pending`,
 * {@link recordStageRows}); the Stage's commit applies them as the plugin,
 * through its own storage operations, inside the commit's transaction
 * ({@link applyStageRows}); a failed or superseded Stage drops them. So a
 * Stage that fails, or one still building, changes nothing an audit, a full
 * pass or another Stage reads (docs/content-feed.md "A Stage counts only
 * what it committed"). A full pass (no Stage) writes at once, and a draft
 * answer on its change's branch, as before.
 */

import {
  adminTablesOf,
  BULK_WRITE_MAX,
  type ContentFeedAnswer,
  type ContentFeedRow,
} from "@caelo-cms/plugin-sdk";
import { execute, joinHeldTransaction } from "@caelo-cms/query-api";
import { hostInfra, hostSystemActorId, type LoadedPlugin, loadedPlugins } from "../dispatch.js";
import { approvedWriteRefusal } from "../tables/approved-writes.js";
import { format2Tables } from "../tables/definition.js";
import { urlTableRole } from "../url-tables.js";
import { feedAdminQuery } from "./reader.js";
import { matching } from "./row-keys.js";

/** One table's writes of one answer: upserts by key, deletes by key. */
export type TableWrites = NonNullable<ContentFeedAnswer["rows"]>[string];

/** Why a table may not take an answer's rows, or null. */
function tableRefusal(plugin: LoadedPlugin, table: string, write: TableWrites): string | null {
  const own = adminTablesOf(plugin.definition);
  if (!Object.hasOwn(own.tables, table))
    return `plugin "${plugin.slug}" answered rows of "${table}", which is not a table of its private storage (${own.field}) — answer rows of a declared table`;
  const urls = plugin.definition.urlTables;
  if (urls && urlTableRole(urls, table) !== null)
    return `plugin "${plugin.slug}" answered rows of "${table}", one of its URL tables, whose every write is checked against the site's addresses — write it from a chat tool, one row at a time`;
  // Epic #1893 — refused when the answer is kept, not only at the commit.
  const decl = format2Tables(plugin.definition)?.[table];
  const approval = decl
    ? approvedWriteRefusal({
        plugin,
        table,
        decl,
        invocation: { origin: "feed" },
        call: "content-feed answer rows",
      })
    : null;
  if (approval) return approval;
  const deletes = write.delete ?? [];
  const columns = Object.keys(deletes[0] ?? {})
    .sort()
    .join();
  if (deletes.some((k) => Object.keys(k).sort().join() !== columns))
    return `plugin "${plugin.slug}": every delete of its table "${table}" names the same key columns`;
  return null;
}

/**
 * Keeps a Stage call's answer rows for the Stage's commit (one statement
 * per answer). Throws the reason when a table may not take them, so the
 * plugin's part of the chunk fails as a write would have.
 */
export async function recordStageRows(
  plugin: LoadedPlugin,
  runId: string,
  rows: NonNullable<ContentFeedAnswer["rows"]>,
): Promise<void> {
  const tables = Object.entries(rows).filter(
    ([, w]) => (w.upsert ?? []).length > 0 || (w.delete ?? []).length > 0,
  );
  if (tables.length === 0) return;
  for (const [table, write] of tables) {
    const refused = tableRefusal(plugin, table, write);
    if (refused) throw new Error(refused);
  }
  const infra = hostInfra();
  const r = await execute(
    infra.registry,
    infra.adapter,
    { actorId: hostSystemActorId(), actorKind: "system", requestId: "content-feed" },
    "content_feed.store_rows_pending",
    {
      runId,
      pluginId: plugin.pluginId,
      tables: tables.map(([table, writes]) => ({ table, writes })),
    },
  );
  if (!r.ok)
    throw new Error(
      `content_feed.store_rows_pending: ${"message" in r.error ? String(r.error.message) : r.error.kind}`,
    );
}

/**
 * Applies a committing Stage's pending rows of one plugin, in answer order,
 * as the plugin through its storage operations: every one in ONE savepoint
 * of the commit's transaction (`joinHeldTransaction`), so the plugin's rows
 * land whole or not at all. Must run inside the transaction that holds the
 * commit (`collections.finish_stage`).
 *
 * A delete names rows the handler was given while the Stage built; one
 * that is gone by the commit (a pass or a tool removed it) is skipped.
 *
 * @returns null when applied, else why not (the plugin then records
 *   nothing of the run).
 */
export async function applyStageRows(
  pluginId: string,
  writes: readonly { readonly table: string; readonly writes: TableWrites }[],
): Promise<string | null> {
  const plugin = loadedPlugins.byId(pluginId);
  if (!plugin)
    return `the plugin is no longer active, so the rows its content-feed handler answered on this Stage were not stored — activate it and Stage again`;
  const query = feedAdminQuery(plugin, null);
  const infra = hostInfra();
  try {
    await joinHeldTransaction(() =>
      infra.adapter.withAdminTransaction(
        {
          actorId: plugin.pluginActorId,
          actorKind: "plugin",
          pluginId: plugin.pluginId,
          requestId: `plugin-${plugin.slug}-feed-commit`,
        },
        async () => {
          for (const { table, writes: write } of writes) {
            const refused = tableRefusal(plugin, table, write);
            if (refused) throw new Error(refused);
            const deletes = write.delete ?? [];
            if (deletes.length > 0) {
              const byId = deletes.every((k) => Object.keys(k).join() === "id");
              const first = byId ? "id" : (Object.keys(deletes[0] ?? {})[0] as string);
              const candidates = await query.readByKeys<string, ContentFeedRow>(table, first, [
                ...new Set(deletes.map((k) => k[first] as string | number | boolean)),
              ]);
              const ids = [
                ...new Set(
                  deletes.flatMap((k) => matching(candidates, k).map((r) => String(r.id))),
                ),
              ];
              for (let i = 0; i < ids.length; i += BULK_WRITE_MAX)
                await query.deleteMany(table, ids.slice(i, i + BULK_WRITE_MAX));
            }
            const upserts = write.upsert ?? [];
            for (let i = 0; i < upserts.length; i += BULK_WRITE_MAX)
              await query.upsertMany(
                table,
                upserts.slice(i, i + BULK_WRITE_MAX).map((u) => ({ key: u.key, values: u.values })),
              );
          }
        },
      ),
    );
    return null;
  } catch (e) {
    return `the rows its content-feed handler answered on this Stage could not be stored at the Stage's end: ${e instanceof Error ? e.message : String(e)} — fix the plugin (get_plugin shows its health), then Stage again`;
  }
}
