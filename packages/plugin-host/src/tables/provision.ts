// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — a plugin's storage, provisioned at every load: the loader's
 * one entry point for both manifest formats.
 *
 * - **Format 1** (until package D moved every plugin): the declared
 *   `schema` in both public databases and the `adminSchema` (plus the
 *   host's configuration tables) in cms_admin, as before.
 * - **Format 2** (`tables`, docs/plugin-tables.md): the legacy step's
 *   preparation, then ONE cms_admin provisioning of the admin twins plus
 *   the host's configuration tables (`plugin_schema_provisions` keeps one
 *   digest per schema, so two separate provisionings would rewrite each
 *   other on every boot), then the legacy step's copy of what format-1
 *   visitors wrote into the admin twins (`legacy-history.ts`, after the
 *   core blocks' rehash it depends on, `block-legacy.ts`), then each
 *   outside twin in cms_public and cms_public_staging, then the legacy
 *   rows, then the core blocks' legacy visitor state.
 *
 * Every step is idempotent; a load that stopped part way is finished by
 * the next one.
 */

import {
  adminGrantTarget,
  adminSchemaFromSpec,
  type EmittedSchema,
  publicGrantTargets,
} from "@caelo-cms/plugin-sandbox/schema";
import {
  adminTablesFromSpec,
  outsideTablesFromSpec,
} from "@caelo-cms/plugin-sandbox/tables-schema";
import {
  declaredListSources,
  type PluginDeclaredSource,
  type PluginIndexMap,
  type PluginSchemaMap,
  type PluginTableKinds,
  type PluginTables,
  type PublicOperationDef,
} from "@caelo-cms/plugin-sdk";
import type { PluginHostInfra } from "../dispatch.js";
import { type ConfigDeclaration, withHostConfigTables } from "../plugin-config.js";
import { provisionPluginPublicSchemas } from "../public-schemas.js";
import {
  type BlockLegacyReport,
  moveBlockLegacyRows,
  prepareBlockLegacyRows,
} from "./block-legacy.js";
import { format2Tables } from "./definition.js";
import { type LegacyMoveReport, moveLegacyRows, prepareAdminTwins } from "./legacy.js";
import { keepLegacyHistory, type LegacyHistoryReport } from "./legacy-history.js";

/** What a plugin declares about its storage, in either format. */
export interface StorageDeclaration extends ConfigDeclaration {
  readonly manifestFormat?: number;
  readonly tables?: PluginTables;
  readonly listSources?: ReadonlyArray<object>;
  readonly schema: PluginSchemaMap;
  readonly adminSchema?: PluginSchemaMap;
  readonly indexes?: { readonly schema?: PluginIndexMap; readonly adminSchema?: PluginIndexMap };
  readonly tableKinds?: PluginTableKinds;
  readonly visitorProjection?: Readonly<Record<string, readonly string[]>>;
  readonly publicOperations?: ReadonlyArray<Pick<PublicOperationDef, "run">>;
}

/** What the provisioning did, for the activation's record and the tests. */
export interface StorageProvisioning {
  /** The live public database's DDL; null when there was none to run. */
  readonly live: EmittedSchema | null;
  /** Format 2: what the legacy step moved. */
  readonly legacy?: LegacyMoveReport & {
    readonly environmentAdded: readonly string[];
    readonly unbranched: number;
    /** What visitors wrote in format 1, copied into the admin twins (`legacy-history.ts`). */
    readonly history: LegacyHistoryReport;
    /** What the core blocks' legacy step moved (`block-legacy.ts`). */
    readonly blocks: BlockLegacyReport;
  };
}

/**
 * Provision the plugin's storage in every database this process reaches.
 *
 * @param opts.publicAlways format 1 only: provision the public schema even
 *   when `schema` is empty (an installed plugin's load records the DDL)
 */
export async function provisionPluginStorage(
  infra: Pick<PluginHostInfra, "adapter" | "stagingAdapter" | "registry">,
  opts: {
    readonly pluginId: string;
    readonly slug: string;
    readonly declaration: StorageDeclaration;
    readonly publicAlways?: boolean;
  },
): Promise<StorageProvisioning> {
  const def = opts.declaration;
  const tables = format2Tables(def);
  const roles = infra.adapter.installNames.roles;
  const config = withHostConfigTables(
    def,
    tables ? undefined : def.adminSchema,
    tables ? undefined : def.indexes?.adminSchema,
  );
  const configSql =
    Object.keys(config.adminSchema).length > 0
      ? adminSchemaFromSpec({
          pluginId: opts.pluginId,
          slug: opts.slug,
          adminSchema: config.adminSchema,
          indexes: config.indexes,
          // #635 — the declared projection's tables republish on every write.
          projectedTables: tables ? [] : Object.keys(def.visitorProjection ?? {}),
          target: adminGrantTarget(roles),
        }).sql
      : null;

  if (!tables) {
    const live =
      opts.publicAlways || Object.keys(def.schema).length > 0
        ? await provisionPluginPublicSchemas(infra, {
            pluginId: opts.pluginId,
            slug: opts.slug,
            schema: def.schema,
            indexes: def.indexes?.schema,
            tableKinds: def.tableKinds,
          })
        : null;
    if (configSql !== null)
      await infra.adapter.provisionPluginAdminSchema({ pluginId: opts.pluginId, sql: configSql });
    return { live };
  }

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
