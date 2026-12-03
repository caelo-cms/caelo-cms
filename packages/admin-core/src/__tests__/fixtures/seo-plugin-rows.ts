// SPDX-License-Identifier: MPL-2.0

/**
 * Empty the shipped `seo` plugin's tables for a test file. The tables
 * survive the per-file DB reset and are visible only to the plugin (RLS
 * on `caelo.plugin_id`), so the delete runs as the plugin. Call it after
 * the plugin host loaded the plugin: the reset gives the plugin a new id,
 * and only its load points the tables' policy at it, which makes the rows
 * of earlier runs visible.
 */

import { wipePluginTableRows } from "./plugin-table-rows.js";

export async function wipeSeoPluginRows(adminUrl: string): Promise<void> {
  await wipePluginTableRows([adminUrl], "seo");
}
