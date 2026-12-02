// SPDX-License-Identifier: MPL-2.0

export {
  emitSnapshot,
  type SnapshotEntity,
  type SnapshotOpKind,
} from "./emit.js";
export {
  loadBranchedModuleStates,
  loadContentInstanceBranchStates,
  loadContentInstanceState,
  loadContentInstanceStateWithBranchOverlay,
  loadModuleState,
  loadModuleStateWithBranchOverlay,
  loadPageLayoutState,
  loadPageLayoutStatesWithBranchOverlay,
  loadPageLayoutStateWithBranchOverlay,
  loadPageState,
  loadPageStateWithBranchOverlay,
  loadTemplateState,
} from "./load.js";

export { type ModuleOriginColumns, moduleOriginOf, moduleOriginSet } from "./module-origin.js";
export { classifySeverity, defaultTemplateBlockIsHeader } from "./severity.js";
export {
  parseAndUpgradeListState,
  parseAndUpgradeListTypeState,
  parseAndUpgradeModuleState,
  parseAndUpgradePageLayoutState,
  parseAndUpgradePageState,
  parseAndUpgradePageTypeState,
  parseAndUpgradeStaticFileState,
  parseAndUpgradeTemplateState,
  SnapshotSchemaError,
} from "./state-schemas.js";
