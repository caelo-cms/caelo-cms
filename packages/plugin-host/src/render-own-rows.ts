// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 3) — a plugin's own rows that come with each render chunk
 * (`renderOwnRows`, docs/plugin-page-output.md "Own rows with a render").
 *
 * A render point asks a plugin about a chunk of items (the modules of a
 * deferrals call, the pages of a list-sources call). A plugin that judged
 * them from its own tables read them itself, often once per category or
 * per page. Declared instead, Caelo reads them once per chunk, on the
 * render's branch, as the plugin: the rows keyed to the chunk's items (one
 * read per table), the small tables whole, the distinct values of a column
 * (one read each), and passes them as `args.ownRows` and `args.distinct`.
 */

import {
  BULK_KEYS_MAX,
  type ContentFeedRow,
  type PluginInvocation,
  RENDER_OWN_ROWS_BYTES,
  type RenderOwnRows,
  type RenderOwnRowsManifest,
  renderDistinctKey,
} from "@caelo-cms/plugin-sdk";
import { hostAdminQueryFor } from "./capabilities.js";
import { hostInfra, type LoadedPlugin } from "./dispatch.js";

/**
 * The own rows a plugin declared for `point`, read for one chunk; null
 * when it declares none (the call carries nothing extra).
 *
 * @param itemIds - the chunk's module ids (deferrals) or page ids (list sources).
 */
export async function renderOwnRowsFor(
  plugin: LoadedPlugin,
  point: keyof RenderOwnRowsManifest,
  itemIds: readonly string[],
  invocation: PluginInvocation,
): Promise<RenderOwnRows | null> {
  const spec = plugin.definition.renderOwnRows?.[point];
  if (!spec) return null;
  const q = hostAdminQueryFor(plugin, hostInfra(), invocation);
  const ownRows: Record<string, ContentFeedRow[]> = {};
  const distinct: Record<string, (string | number | boolean | null)[]> = {};
  const wanted = new Set(itemIds.map((id) => id.toLowerCase()));
  for (const { table, key } of spec.byItem ?? []) {
    const rows: ContentFeedRow[] = [];
    for (let i = 0; i < itemIds.length; i += BULK_KEYS_MAX)
      rows.push(
        ...(await q.readByKeys<string, ContentFeedRow>(
          table,
          key,
          itemIds.slice(i, i + BULK_KEYS_MAX),
        )),
      );
    ownRows[table] = rows.filter((r) => wanted.has(String(r[key] ?? "").toLowerCase()));
  }
  let wholeBytes = 0;
  for (const table of spec.tables ?? []) {
    ownRows[table] = await q.readAll<string, ContentFeedRow>(table);
    wholeBytes += Buffer.byteLength(JSON.stringify(ownRows[table]));
  }
  for (const d of spec.distinct ?? []) {
    distinct[renderDistinctKey(d)] = await q.distinct(d.table, d.column, d.where ?? {});
    wholeBytes += Buffer.byteLength(JSON.stringify(distinct[renderDistinctKey(d)]));
  }
  if (wholeBytes > RENDER_OWN_ROWS_BYTES)
    throw new Error(
      `plugin "${plugin.slug}": its renderOwnRows.${point} tables and distinct values take ${wholeBytes} bytes, more than the ${RENDER_OWN_ROWS_BYTES} that travel with every render call — key the rows to the chunk's items (renderOwnRows.${point}.byItem) instead of reading whole tables`,
    );
  return { ownRows, distinct };
}
