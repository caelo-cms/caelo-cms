// SPDX-License-Identifier: MPL-2.0

import type { PluginContextTier1, PluginQuery } from "@caelo-cms/plugin-sdk";

/**
 * Epic #1893 — the context of a declared public run on the API gateway:
 * the plugin's context plus `query`, core's handle on the outside twins of
 * the plugin's tables (the checks of a both table, the columns of a
 * publish-now table, inserts into collect and both tables). No plugin code
 * runs on the gateway (#1340), so plugin code never holds this handle; on
 * the admin side a plugin reaches its tables through `ctx.adminQuery`.
 * Built by `makePluginContext` on the public side only.
 */
export interface PublicRunContext extends PluginContextTier1 {
  readonly query: PluginQuery;
}
