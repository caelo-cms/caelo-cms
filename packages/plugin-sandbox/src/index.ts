// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-sandbox — Phase 11 plugin safety surface.
 *
 * Three independent layers per CMS_REQUIREMENTS §14.5:
 *  1. validate.ts  — oxc-parser walk; rejects forbidden patterns.
 *  2. schema.ts, tables-schema.ts — plugin schema DDL (FORCE RLS scoped to caelo.plugin_id).
 *  3. manifest.ts  — Ed25519 manifest signature verifier (Tier 1 only).
 *
 * The Deno subprocess and SDK broker live in @caelo-cms/plugin-host.
 */

export { externalArtifactDigest, releaseManifestDigest } from "./artifact.js";
export {
  validateExternalToolSchema,
  validateInstallationPolicy,
  validateSelectedGrants,
} from "./installation-policy.js";
export {
  bytesToHex,
  CAELO_TIER1_PUBLIC_KEY_HEX,
  canonicalManifestBytes,
  generateManifestKeyPair,
  signManifest,
  verifyManifestSignature,
} from "./manifest.js";
export {
  ADMIN_REF_ALLOWLIST,
  type AdminGrantTarget,
  adminGrantTarget,
  type EmittedSchema,
  type HostTableIndexes,
  type HostTables,
  hostTablesFromSpec,
  PLUGIN_INDEX_PREFIX,
  type PluginSchemaRoles,
  PRIVATE_LIVE_ROW_PREDICATE,
  type PublicGrantTarget,
  pluginIndexName,
  pluginSchemaGrantees,
  privateReadColumns,
  publicGrantTargets,
} from "./schema.js";
export {
  cronPatternProblem,
  EXTERNAL_SOURCE_MIN_GAP_MINUTES,
  externalSourceScheduleProblem,
  fetchInLoopHints,
  nextSourceRun,
  parseWorkerCron,
  type ValidationFailure,
  type ValidationFailureKind,
  type ValidationResult,
  validateManifest,
  validatePlugin,
  validateSource,
  type WorkerCronCheck,
  type WorkerCronParse,
} from "./validate.js";
