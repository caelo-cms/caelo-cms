// SPDX-License-Identifier: MPL-2.0

/**
 * The tables a plugin's stored manifest provisions, per database, for the
 * previews an Owner approves (activation, uninstall). `tables` names them
 * (epic #1893): every table has an admin twin in cms_admin, and a
 * collect, both or publish-now table also an outside twin in each public
 * database.
 *
 * A plugin installed before format 2 may still be stored with a format-1
 * manifest, whose tables `schema` (cms_public) and `adminSchema`
 * (cms_admin) name; its schemas still hold them, so an uninstall preview
 * reads those keys too and shows the data the drop deletes. This reads
 * stored data, like the legacy steps (tables/legacy.ts); nothing declares
 * those fields any more.
 */

import { type PluginTableDecl, tableHasOutsideTwin } from "@caelo-cms/plugin-sdk";

/** What a stored manifest says about its tables (format 2, or a stored format 1). */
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
