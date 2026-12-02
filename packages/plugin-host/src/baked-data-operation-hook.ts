// SPDX-License-Identifier: MPL-2.0

/**
 * #1155 — the operation hook of the baked-data triggers.
 *
 * After a declared baked-data trigger succeeded in the admin, the next
 * plugin-data build must re-bake the pages it names. The item is live
 * through the delta feed either way; only its bake waits. Registered by
 * the loader's `bootstrap()` (`operation-hooks.ts`).
 */

import { execute } from "@caelo-cms/query-api";
import { bakedDataPageIds } from "./baked-data-pages.js";
import type { OperationHook } from "./operation-hooks.js";

/** The hook's name in the operation-hook registry. */
export const BAKED_DATA_OPERATION_HOOK = "baked-data-pages";

/** The admin op that records stale bakes (admin-core `ops/plugin-data.ts`). */
const MARK_BAKED_PAGES_OP = "plugin_data.mark_pages";

/**
 * Queue the pages a baked-data trigger names for the next plugin-data
 * build. Throws (and so is recorded under the plugin) when they could not
 * be queued; they then get the new data with the next Stage and Publish
 * live.
 */
export const markBakedPagesStale: OperationHook = async (event) => {
  const { plugin, operation, infra } = event;
  const pageIds = bakedDataPageIds(plugin.definition.bakedData, operation, {
    args: event.args,
    result: event.result,
  });
  if (pageIds.length === 0) return;
  const notQueued = (why: string): Error =>
    new Error(
      `"${operation}" succeeded, but its pages were not queued for a plugin-data build: ${why}. They get the new data with the next Stage and Publish live.`,
    );
  if (!infra.registry.has(MARK_BAKED_PAGES_OP)) {
    throw notQueued(`the admin registers no ${MARK_BAKED_PAGES_OP} operation`);
  }
  const r = await execute(
    infra.registry,
    infra.adapter,
    {
      actorId: event.systemActorId,
      actorKind: "system",
      requestId: `baked-data-${plugin.slug}`,
    },
    MARK_BAKED_PAGES_OP,
    { pluginId: plugin.pluginId, pageIds, source: "operation" },
  );
  if (!r.ok) throw notQueued(JSON.stringify(r.error));
};
