// SPDX-License-Identifier: MPL-2.0

/**
 * Which plugin workflows a new Live Edit chat offers as chips (#519). The
 * logic lives in admin-core (`editor/plugin-workflows.ts`) since #1853:
 * the editor's composed first-paint read (`editor.read_open`) runs it
 * inside its one transaction.
 */

export {
  type LoadedAmong,
  MAX_WORKFLOW_CHIPS,
  NEW_WORKFLOW_DAYS,
  newPluginWorkflows,
  offeredPluginWorkflows,
  pluginWorkflowSuggestions,
  type SkillPlugins,
  USAGE_BATCH,
} from "@caelo-cms/admin-core";
