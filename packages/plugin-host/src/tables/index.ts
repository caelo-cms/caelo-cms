// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a format-2 plugin's `tables` (docs/plugin-tables.md):
 * provisioning, the collect protocol, publish now, retention, data
 * imports and the legacy step. The broker's rules live in `broker.ts` (used by
 * `capabilities.ts`).
 */

export type { TableRules } from "./broker.js";
export { collectBeforeRead, collectNow, publishAfterWrite, tableRulesOf } from "./broker.js";
export type { CollectPlugin, CollectReport, CollectSource } from "./collect.js";
export {
  collectBatch,
  collectDueAfterMinutes,
  collectSources,
  drainTable,
  pluginTablesSchema,
  TABLES_SYSTEM_ACTOR_ID,
  tablesContext,
} from "./collect.js";
export {
  COLLECT_OPS,
  type CollectStateRow,
  collectStateRow,
  PRUNE_BATCH_ROWS,
  registerCollectOps,
} from "./collect-ops.js";
export {
  adminSchemaMapOf,
  format2Tables,
  outsideReadableColumns,
  outsideSchemaMapOf,
  releaseProjectionOf,
  tableValueProblem,
  visitorProjectionOf,
} from "./definition.js";
export { isTooManyTodayError, TOO_MANY_TODAY_MESSAGE, TooManyTodayError } from "./door.js";
export { registerTableImportOps, removeImportRowsOp, TABLE_IMPORT_OPS } from "./imports.js";
export { LEGACY_OPS, registerLegacyOps } from "./legacy.js";
export type { StorageDeclaration, StorageProvisioning } from "./provision.js";
export { provisionPluginStorage } from "./provision.js";
export type { PublishedTable, PublishNowReport } from "./publish-now.js";
export {
  drainPublishNow,
  PUBLISH_NOW_OPS,
  publishedTablesOf,
  publishNowConsumerName,
  registerPublishNowOps,
} from "./publish-now.js";
export type { CollectTickReport, RunningTable, TablesInfra } from "./tick.js";
export {
  retentionMinutes,
  runningTables,
  runPluginCollect,
  runPluginRetention,
  timedChecks,
} from "./tick.js";
