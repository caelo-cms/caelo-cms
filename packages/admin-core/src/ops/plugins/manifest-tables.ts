// SPDX-License-Identifier: MPL-2.0

/**
 * The tables a plugin's stored manifest provisions, per database, for the
 * previews an Owner approves (activation, uninstall). Format 1 names them
 * in `schema` (cms_public) and `adminSchema` (cms_admin). Format 2 (epic
 * #1893) names them in `tables`: every table has an admin twin in
 * cms_admin, and a collect, both or publish-now table also an outside twin
 * in each public database.
 */

import { type PluginTableDecl, tableHasOutsideTwin } from "@caelo-cms/plugin-sdk";

/** What a stored manifest says about its tables (either format). */
export interface ManifestTableFields {
  readonly schema?: Record<string, unknown>;
  readonly adminSchema?: Record<string, unknown>;
  readonly tables?: Record<string, unknown>;
}

/** A plugin's tables by database. */
export interface ManifestTableNames {
  /** In the plugin's cms_admin schema. */
  readonly admin: string[];
  /** In the plugin's schema of each public database. */
  readonly public: string[];
}

/** The tables `manifest` provisions, by database. */
export function manifestTableNames(manifest: ManifestTableFields): ManifestTableNames {
  const tables = Object.entries(manifest.tables ?? {}) as Array<[string, PluginTableDecl]>;
  return {
    admin: [...Object.keys(manifest.adminSchema ?? {}), ...tables.map(([t]) => t)],
    public: [
      ...Object.keys(manifest.schema ?? {}),
      ...tables.filter(([, decl]) => tableHasOutsideTwin(decl)).map(([t]) => t),
    ],
  };
}
