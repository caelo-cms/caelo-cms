// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a module's origin (the plugin module template it is a copy
 * of) between its row and its snapshots. A snapshot captures it, and every
 * path that writes a snapshot's state back (`snapshots.revert_module`,
 * `snapshots.revert_site`, the Stage's merge) restores it with the rest of
 * the module, so a reverted or merged copy keeps its update offer and its
 * Stage contract check.
 */

import { type SQL, sql } from "drizzle-orm";
import type { ModuleOrigin } from "./state.js";

/** The `modules.source_*` columns as a row read returns them. */
export interface ModuleOriginColumns {
  readonly source_plugin_id: string | null;
  readonly source_template: string | null;
  readonly source_version: string | null;
  readonly source_digest: string | null;
}

/**
 * The origin a module row records; null for a module the site wrote.
 *
 * @throws when only some of the four columns are set, which the
 *   `modules_source_complete` constraint (migration 1178) rules out.
 */
export function moduleOriginOf(row: ModuleOriginColumns): ModuleOrigin | null {
  const { source_plugin_id, source_template, source_version, source_digest } = row;
  if (
    source_plugin_id === null &&
    source_template === null &&
    source_version === null &&
    source_digest === null
  ) {
    return null;
  }
  if (
    source_plugin_id === null ||
    source_template === null ||
    source_version === null ||
    source_digest === null
  ) {
    throw new Error(
      "module row has a partial origin (some modules.source_* columns are empty), which the modules_source_complete constraint forbids",
    );
  }
  return {
    pluginId: source_plugin_id,
    template: source_template,
    version: source_version,
    digest: source_digest,
  };
}

/**
 * The `SET` assignments that write a snapshot's origin back, each followed
 * by a comma, for use before the statement's last assignment. Empty for a
 * snapshot written before origins were captured (`undefined`): it leaves
 * the live columns as they are.
 */
export function moduleOriginSet(origin: ModuleOrigin | null | undefined): SQL {
  if (origin === undefined) return sql``;
  return sql`
    source_plugin_id = ${origin?.pluginId ?? null}::uuid,
    source_template = ${origin?.template ?? null}::text,
    source_version = ${origin?.version ?? null}::text,
    source_digest = ${origin?.digest ?? null}::text,`;
}
