// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a plugin's storage (`tables`, docs/plugin-tables.md),
 * provisioned at every load, the loader's one entry point: the legacy
 * step's preparation, then ONE cms_admin provisioning of the admin twins
 * plus the host's configuration tables (`plugin_schema_provisions` keeps
 * one digest per schema, so two separate provisionings would rewrite each
 * other on every boot), then the legacy step's copy of what format-1
 * visitors wrote into the admin twins (`legacy-history.ts`, after the core
 * blocks' rehash it depends on, `block-legacy.ts`), then each outside twin
 * in cms_public and cms_public_staging, then the legacy rows, then the
 * core blocks' legacy visitor state.
 *
 * Every step is idempotent; a load that stopped part way is finished by
 * the next one.
 */

import {
  adminGrantTarget,
  type EmittedSchema,
  hostTablesFromSpec,
  publicGrantTargets,
} from "@caelo-cms/plugin-sandbox/schema";
import {
  adminTablesFromSpec,
  outsideTablesFromSpec,
} from "@caelo-cms/plugin-sandbox/tables-schema";
import {
  declaredListSources,
  type PluginDeclaredSource,
  type PluginTables,
  type PublicOperationDef,
} from "@caelo-cms/plugin-sdk";
import type { PluginHostInfra } from "../dispatch.js";
import { type ConfigDeclaration, hostConfigTables } from "../plugin-config.js";
import {
  type BlockLegacyReport,
  moveBlockLegacyRows,
  prepareBlockLegacyRows,
} from "./block-legacy.js";
import { type LegacyMoveReport, moveLegacyRows, prepareAdminTwins } from "./legacy.js";
import { keepLegacyHistory, type LegacyHistoryReport } from "./legacy-history.js";

/** What a plugin declares about its storage. */
export interface StorageDeclaration extends ConfigDeclaration {
  readonly tables: PluginTables;
  readonly listSources?: ReadonlyArray<object>;
  readonly publicOperations?: ReadonlyArray<Pick<PublicOperationDef, "run">>;
}

/** What the provisioning did, for the activation's record and the tests. */
export interface StorageProvisioning {
  /** The live public database's DDL. */
  readonly live: EmittedSchema;
  /** What the legacy step moved. */
  readonly legacy: LegacyMoveReport & {
    readonly environmentAdded: readonly string[];
    readonly unbranched: number;
    /** What visitors wrote in format 1, copied into the admin twins (`legacy-history.ts`). */
    readonly history: LegacyHistoryReport;
    /** What the core blocks' legacy step moved (`block-legacy.ts`). */
    readonly blocks: BlockLegacyReport;
  };
}

/** Provision the plugin's storage in every database this process reaches. */
export async function provisionPluginStorage(
  infra: Pick<PluginHostInfra, "adapter" | "stagingAdapter" | "registry">,
  opts: {
    readonly pluginId: string;
    readonly slug: string;
    readonly declaration: StorageDeclaration;
  },
): Promise<StorageProvisioning> {
  const def = opts.declaration;
  const tables = def.tables;
  const roles = infra.adapter.installNames.roles;
  const host = hostConfigTables(def);
  const configSql =
    Object.keys(host.tables).length > 0
      ? hostTablesFromSpec({
          pluginId: opts.pluginId,
          slug: opts.slug,
          tables: host.tables,
          indexes: host.indexes,
          target: adminGrantTarget(roles),
        }).sql
      : null;

  const plugin = { pluginId: opts.pluginId, slug: opts.slug };
  const prepared = await prepareAdminTwins(infra, plugin, tables);
  const admin = adminTablesFromSpec({
    pluginId: opts.pluginId,
    slug: opts.slug,
    tables,
    sources: declaredListSources(def.listSources) as unknown as PluginDeclaredSource[],
    target: adminGrantTarget(roles),
  });
  await infra.adapter.provisionPluginAdminSchema({
    pluginId: opts.pluginId,
    sql: configSql === null ? admin.sql : `${configSql}\n\n${admin.sql}`,
  });
  // Before the outside DDL, which drops what visitors never wrote and
  // dates every row anew; the opt-in rehash first, so the copy takes the
  // hash the gateway reads.
  const rehashed = await prepareBlockLegacyRows(infra, plugin, def.publicOperations ?? []);
  const history = await keepLegacyHistory(infra, plugin, tables);
  const targets = publicGrantTargets(roles);
  const live = outsideTablesFromSpec({ ...plugin, tables, target: targets.live });
  const stagingAdapter = infra.stagingAdapter;
  await Promise.all([
    infra.adapter.provisionPluginPublicSchema({ pluginId: opts.pluginId, sql: live.sql }),
    stagingAdapter
      ? (async () => {
          const staged = outsideTablesFromSpec({ ...plugin, tables, target: targets.staging });
          const outcome = await stagingAdapter.provisionPluginPublicSchema({
            pluginId: opts.pluginId,
            sql: staged.sql,
          });
          // The staging adapter has no cms_admin side; the drop is recorded here.
          await infra.adapter.auditPluginSchemaDrop(opts.pluginId, outcome);
        })()
      : undefined,
  ]);
  const moved = await moveLegacyRows(infra, plugin, tables);
  const blocks = await moveBlockLegacyRows(infra, plugin, def.publicOperations ?? [], tables);
  return { live, legacy: { ...moved, ...prepared, history, blocks: { ...blocks, rehashed } } };
}

/**
 * Drop a plugin's schema in every public database this process reaches
 * (uninstall): its outside twins in cms_public and cms_public_staging.
 */
export async function dropPluginOutsideSchemas(
  infra: Pick<PluginHostInfra, "adapter" | "stagingAdapter">,
  schemaName: string,
): Promise<void> {
  await infra.adapter.dropPluginPublicSchema({ schemaName });
  if (infra.stagingAdapter) await infra.stagingAdapter.dropPluginPublicSchema({ schemaName });
}
