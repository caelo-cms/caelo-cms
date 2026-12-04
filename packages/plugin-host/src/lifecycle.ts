// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-host/lifecycle — admin-core's plugin ops (activate,
 * disable, revoke a grant, uninstall) call this once their transaction has
 * committed (post-commit effects, `admin-core/ops/plugins/host-sync.ts`,
 * #585) to keep the live host's registries in sync. Without it, disable
 * just flips a status row and leaves tools + workers running until process
 * restart; called before the commit, a rollback would leave the host out of
 * step with the database.
 */

import { loadedPlugins, setPluginDisabled } from "./dispatch.js";
import { pluginListSourcesRegistry } from "./list-sources.js";
import { pluginPromptContextRegistry } from "./prompt-context-registry.js";
import { noteRunsWithout } from "./removed-declarations.js";
import { pluginWorkerScheduler } from "./scheduler.js";
import { pluginToolsRegistry } from "./tools-registry.js";
import { urlContributionsRegistry } from "./url-composition.js";

export type PluginLifecycleAction = "disable" | "enable";

export function applyPluginLifecycle(slug: string, action: PluginLifecycleAction): void {
  switch (action) {
    case "disable":
      setPluginDisabled(slug, true);
      pluginWorkerScheduler.pausePlugin(slug);
      return;
    case "enable":
      setPluginDisabled(slug, false);
      pluginWorkerScheduler.resumePlugin(slug);
      return;
  }
}

/**
 * #393 — full runtime removal for uninstall: the plugin disappears from
 * every registry (tools, prompt context, workers, URL contributions,
 * the loaded-plugins map). Unlike disable, this is not reversible
 * without a fresh bootstrap — it runs once the uninstall op's deletion of
 * the DB rows has committed, and the schemas are dropped right after.
 */
export function deregisterPlugin(slug: string): void {
  setPluginDisabled(slug, false);
  pluginWorkerScheduler.unschedulePlugin(slug);
  pluginToolsRegistry.unregisterPlugin(slug);
  // Live sources only — the DECLARED names stay, so a module still
  // holding `{{#its_list}}` renders "plugin switched off" instead of
  // "unknown field".
  pluginListSourcesRegistry.unregisterPlugin(slug);
  pluginPromptContextRegistry.unregisterPlugin(slug);
  urlContributionsRegistry.unregisterPlugin(slug);
  noteRunsWithout(slug, []);
  loadedPlugins.unload(slug);
}
