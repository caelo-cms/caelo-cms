// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the loader's one-time legacy step for a plugin that moves
 * to manifest format 2 (docs/plugin-tables.md, "Legacy data"). It runs on
 * every load and does nothing once the data has moved:
 *
 * 1. **Before the admin DDL** (`prepareAdminTwins`): an admin table that
 *    already exists and now needs `environment` gets it, filled `live`
 *    (the emitter adds it without a default, which a table with rows
 *    refuses); a table that loses its draft has its branch-created rows
 *    moved to the main line, so the never-branched rule can hold.
 * 2. **Old inbox and visitor-state tables**, after the admin DDL and
 *    before the outside DDL (`legacy-history.ts`): an old table of a
 *    collect or both table that the outside DDL has not altered yet has
 *    its rows copied straight into the admin twin by id, never through
 *    the collect, whose window would date them to the update: with their
 *    time, every declared column the old table has (also those visitors
 *    never wrote: a status, a parent) and `environment` from the database
 *    the row came from, every value validated as untrusted. A collect
 *    table's copied rows are then deleted outside; a both table's stay,
 *    holding the check values the gateway reads, and the collect later
 *    brings in only what visitors change. A declared list column still
 *    stored as jsonb is converted to its array type. Then the outside DDL
 *    alters the table in place. The core blocks' own tables have their
 *    own step around it (`block-legacy.ts`).
 * 3. **After the DDL** (`moveLegacyRows`): an old public table whose
 *    format-2 table has no outside twin (a `private` or `published` table
 *    that now lives in the admin) is copied into the admin twin once,
 *    every row validated as untrusted, then dropped from both public
 *    databases (the staging copy is test data and is not copied).
 *    A table that now publishes with the release (`publish: { when:
 *    "release" }`) was what visitors read: before the old table goes, its
 *    rows are carried into the release state each public database serves
 *    (the frozen state its pointer names), the live database's rows into
 *    the live state, the staging database's into the staging state. The
 *    site behaves as before until the next Publish live replaces that
 *    state; no visitor meets "not published yet" because of the update.
 *    This is the one write to a frozen state after its freeze, and it adds
 *    only rows that were live already (`carryReleaseOp`).
 * 4. Rows core kept for the plugin (`plugin_legacy_rows`, filled by the
 *    contract migration from `comment_archive`) are inserted into the
 *    admin twin by their id, with the data import that wrote them
 *    (`caelo_import_id` in the row's values), and deleted there.
 *
 * Every insert is by id with `ON CONFLICT DO NOTHING`, so a step a crash
 * interrupted is finished by the next load without duplicates.
 */

import { NEVER_BRANCHED_CONSTRAINT } from "@caelo-cms/plugin-sandbox/tables-schema";
import {
  type PluginTableDecl,
  type PluginTables,
  tableDirectionKind,
  tableHasDraft,
  tableHasEnvironment,
  tableHasOutsideTwin,
} from "@caelo-cms/plugin-sdk";
import {
  type DatabaseAdapter,
  defineOperation,
  execute,
  type OperationDefinition,
  type OperationRegistry,
  textArray,
  uuidArray,
} from "@caelo-cms/query-api";
import { ok } from "@caelo-cms/shared";
import { PLUGIN_TABLE_ENVIRONMENTS } from "@caelo-cms/shared/plugin-tables";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { pluginTablesSchema, tablesContext } from "./collect.js";
import { storageColumnType, tableValueProblem } from "./definition.js";
import {
  col,
  columnTypes,
  fqTable,
  pluginSchemaIdent,
  recordsetColumns,
  tableIdent,
} from "./sql.js";

const SYSTEM_ONLY = ["system"] as const;
/** Rows one copy step moves. */
export const LEGACY_BATCH_ROWS = 1000;

const prepareOp = defineOperation({
  name: "plugin_tables.legacy_prepare",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      schema: pluginSchemaIdent,
      tables: z
        .array(
          z.object({ table: tableIdent, environment: z.boolean(), noDraft: z.boolean() }).strict(),
        )
        .max(32),
    })
    .strict(),
  output: z.object({ environmentAdded: z.array(z.string()), unbranched: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    const environmentAdded: string[] = [];
    let unbranched = 0;
    for (const t of input.tables) {
      const found = (await tx.execute(sql`
        SELECT
          to_regclass(${`"${input.schema}"."${t.table}"`}) IS NOT NULL AS exists,
          EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = ${input.schema} AND table_name = ${t.table}
                     AND column_name = 'environment') AS has_environment,
          EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = ${input.schema} AND table_name = ${t.table}
                     AND column_name = 'caelo_chat_branch_id') AS has_branch,
          EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conname = ${NEVER_BRANCHED_CONSTRAINT}
                     AND conrelid = to_regclass(${`"${input.schema}"."${t.table}"`})) AS never_branched
      `)) as unknown as {
        exists: boolean;
        has_environment: boolean;
        has_branch: boolean;
        never_branched: boolean;
      }[];
      const state = found[0];
      if (!state?.exists) continue;
      const fq = fqTable(input.schema, t.table);
      if (t.environment && !state.has_environment) {
        // Rows from before format 2 were all the live site's.
        await tx.execute(sql`
          ALTER TABLE ${fq} ADD COLUMN "environment" text NOT NULL DEFAULT 'live'
            CHECK ("environment" IN ('live', 'staging'))
        `);
        await tx.execute(sql`ALTER TABLE ${fq} ALTER COLUMN "environment" DROP DEFAULT`);
        environmentAdded.push(t.table);
      }
      // A table that carries the never-branched CHECK the loader adds holds
      // no branch row: the scan below runs once, at the first format-2 load
      // of a table from before, never at every boot.
      if (t.noDraft && state.has_branch && !state.never_branched) {
        const moved = (await tx.execute(sql`
          UPDATE ${fq} SET "caelo_chat_branch_id" = NULL WHERE "caelo_chat_branch_id" IS NOT NULL RETURNING id
        `)) as unknown as unknown[];
        unbranched += moved.length;
      }
    }
    return ok({ environmentAdded, unbranched });
  },
});

const publicTablesOp = defineOperation({
  name: "plugin_tables.legacy_public_tables",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z.object({ schema: pluginSchemaIdent, tables: z.array(tableIdent).max(32) }).strict(),
  output: z.object({ existing: z.array(z.string()) }),
  handler: async (_ctx, input, tx) => {
    if (input.tables.length === 0) return ok({ existing: [] });
    const rows = (await tx.execute(sql`
      SELECT table_name FROM information_schema.tables
       WHERE table_schema = ${input.schema} AND table_name = ANY(${textArray(input.tables)})
    `)) as unknown as { table_name: string }[];
    return ok({ existing: rows.map((r) => r.table_name) });
  },
});

const readPublicOp = defineOperation({
  name: "plugin_tables.legacy_read_public",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      afterId: z.string().uuid().nullable(),
    })
    .strict(),
  output: z.object({ rows: z.array(z.record(z.string(), z.unknown())) }),
  handler: async (_ctx, input, tx) => {
    const t = fqTable(input.schema, input.table);
    const after = input.afterId ? sql`WHERE t.id > ${input.afterId}::uuid` : sql.raw("");
    const rows = (await tx.execute(sql`
      SELECT to_jsonb(t) AS row FROM ${t} AS t ${after} ORDER BY t.id LIMIT ${LEGACY_BATCH_ROWS}
    `)) as unknown as { row: Record<string, unknown> }[];
    return ok({ rows: rows.map((r) => r.row) });
  },
});

const dropPublicOp = defineOperation({
  name: "plugin_tables.legacy_drop_public",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_public",
  input: z.object({ schema: pluginSchemaIdent, table: tableIdent }).strict(),
  output: z.object({}),
  handler: async (_ctx, input, tx) => {
    await tx.execute(sql`DROP TABLE IF EXISTS ${fqTable(input.schema, input.table)}`);
    return ok({});
  },
});

const coreRowsOp = defineOperation({
  name: "plugin_tables.legacy_core_rows",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z.object({ slug: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/), table: tableIdent }).strict(),
  output: z.object({ rows: z.array(z.object({ id: z.string(), values: z.unknown() })) }),
  handler: async (_ctx, input, tx) => {
    const rows = (await tx.execute(sql`
      SELECT r.id::text AS id, r.row_values AS values FROM plugin_legacy_rows r
       WHERE r.plugin_slug = ${input.slug} AND r.table_name = ${input.table}
       ORDER BY r.id LIMIT ${LEGACY_BATCH_ROWS}
    `)) as unknown as { id: string; values: unknown }[];
    return ok({ rows });
  },
});

const insertOp = defineOperation({
  name: "plugin_tables.legacy_insert",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      schema: pluginSchemaIdent,
      table: tableIdent,
      types: columnTypes,
      /**
       * Validated rows: `id`, optional `created_at` and `caelo_import_id`
       * (a row core kept from a data import, never one a public table
       * held), and `types`' columns.
       */
      rows: z.array(z.record(z.string(), z.unknown())).max(LEGACY_BATCH_ROWS),
      /**
       * The rows' `environment` on a table that has one (the database a
       * public row came from; `live` for the rows core kept), else null.
       */
      environment: z.enum(PLUGIN_TABLE_ENVIRONMENTS).nullable(),
      /** A collect or both table: the rows came from outside, stamped `caelo_collected_at`. */
      collected: z.boolean(),
      /** `plugin_legacy_rows` ids to delete in the same transaction. */
      consumed: z.array(z.string().uuid()).max(LEGACY_BATCH_ROWS),
      slug: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    })
    .strict(),
  output: z.object({ inserted: z.number().int() }),
  handler: async (_ctx, input, tx) => {
    let inserted = 0;
    if (input.rows.length > 0) {
      const names = Object.keys(input.types);
      const defs = recordsetColumns(input.types, [
        ["created_at", "timestamptz"],
        ["caelo_import_id", "uuid"],
      ]);
      const environment =
        input.environment === null
          ? { col: sql.raw(""), value: sql.raw("") }
          : { col: sql.raw(`, "environment"`), value: sql`, ${input.environment}::text` };
      const collected = input.collected
        ? { col: sql.raw(`, "caelo_collected_at"`), value: sql.raw(", now()") }
        : { col: sql.raw(""), value: sql.raw("") };
      const rows = (await tx.execute(sql`
        INSERT INTO ${fqTable(input.schema, input.table)}
          ("id", "created_at", "caelo_import_id"${environment.col}${collected.col}${sql.raw(names.map((n) => `, ${col(n)}`).join(""))})
        SELECT r."id", COALESCE(r."created_at", now()), r."caelo_import_id"${environment.value}${collected.value}${sql.raw(names.map((n) => `, r.${col(n)}`).join(""))}
          FROM jsonb_to_recordset((${JSON.stringify(input.rows)}::text)::jsonb) AS r(${defs})
        ON CONFLICT (id) DO NOTHING
        RETURNING id
      `)) as unknown as unknown[];
      inserted = rows.length;
    }
    if (input.consumed.length > 0)
      await tx.execute(sql`
        DELETE FROM plugin_legacy_rows
         WHERE id = ANY(${uuidArray(input.consumed)}) AND plugin_slug = ${input.slug}
      `);
    return ok({ inserted });
  },
});

/** One published row as a frozen release state holds it (`published_plugin_rows`). */
const releaseRow = z
  .object({
    table_name: tableIdent,
    row_id: z.string().uuid(),
    row: z.record(z.string(), z.unknown()),
  })
  .strict();

const carryReleaseOp = defineOperation({
  name: "plugin_tables.legacy_carry_release",
  // Why human-only: the loader's legacy step, run as the host.
  actorScope: SYSTEM_ONLY,
  readScope: "request",
  database: "cms_admin",
  input: z
    .object({
      pluginId: z.string().uuid(),
      environment: z.enum(["live", "staging"]),
      rows: z.array(releaseRow).max(LEGACY_BATCH_ROWS),
    })
    .strict(),
  output: z.object({ carried: z.number().int(), pointed: z.boolean() }),
  handler: async (_ctx, input, tx) => {
    // The state the environment's database serves; without a pointer the
    // environment was never released, so nothing was live there.
    const found = (await tx.execute(sql`
      SELECT r.run_id::text AS run_id, r.state,
             EXISTS (SELECT 1 FROM projection_release_pointers o
                      WHERE o.environment <> p.environment AND o.run_id = p.run_id) AS shared
        FROM projection_release_pointers p
        JOIN projection_releases r ON r.run_id = p.run_id
       WHERE p.environment = ${input.environment}
       FOR UPDATE OF r
    `)) as unknown as { run_id: string; state: unknown; shared: boolean }[];
    const pointed = found[0];
    if (!pointed) return ok({ carried: 0, pointed: false });
    const state = z
      .object({
        version: z.literal(1),
        pluginRows: z.array(z.record(z.string(), z.unknown())),
        projected: z.array(z.string()),
      })
      .passthrough()
      .parse(pointed.state);
    // By row id: a step a crash interrupted carries again without duplicates.
    const key = (r: { plugin_id?: unknown; table_name?: unknown; row_id?: unknown }) =>
      `${String(r.plugin_id)}/${String(r.table_name)}/${String(r.row_id)}`;
    const existing = new Set(state.pluginRows.map(key));
    // One state both databases serve holds the live database's rows: the
    // staging database's copy only adds what live did not have.
    const carried = input.rows
      .map((r) => ({ plugin_id: input.pluginId, ...r }))
      .filter((r) => !(input.environment === "staging" && pointed.shared && existing.has(key(r))));
    const replaced = new Set(carried.map(key));
    const next = {
      ...state,
      pluginRows: [...state.pluginRows.filter((r) => !replaced.has(key(r))), ...carried],
      projected: state.projected.includes(input.pluginId)
        ? state.projected
        : [...state.projected, input.pluginId],
    };
    await tx.execute(sql`
      UPDATE projection_releases SET state = (${JSON.stringify(next)}::text)::jsonb
       WHERE run_id = ${pointed.run_id}::uuid
    `);
    // The publisher writes the pointed state to the environment's database.
    await tx.execute(sql`INSERT INTO public_projection_outbox (section) VALUES ('plugins')`);
    return ok({ carried: carried.length, pointed: true });
  },
});

/** The legacy step's operation names. */
export const LEGACY_OPS = {
  prepare: prepareOp.name,
  publicTables: publicTablesOp.name,
  readPublic: readPublicOp.name,
  dropPublic: dropPublicOp.name,
  coreRows: coreRowsOp.name,
  carryRelease: carryReleaseOp.name,
  insert: insertOp.name,
} as const;

/** Register the legacy step's operations; idempotent. */
export function registerLegacyOps(registry: OperationRegistry): void {
  for (const op of [
    prepareOp,
    publicTablesOp,
    readPublicOp,
    dropPublicOp,
    coreRowsOp,
    insertOp,
    carryReleaseOp,
  ]) {
    if (!registry.has(op.name)) registry.register(op as OperationDefinition<unknown, unknown>);
  }
}

/** What the legacy step needs from the process. */
export interface LegacyInfra {
  readonly adapter: DatabaseAdapter;
  readonly stagingAdapter?: DatabaseAdapter;
  readonly registry: OperationRegistry;
}

/**
 * Run one of the legacy step's operations as the host, in `adapter`'s
 * database; throws with the operation's message when it fails, which
 * fails the plugin's load (the next load runs the step again).
 */
export async function runLegacyOp<T>(
  infra: LegacyInfra,
  adapter: DatabaseAdapter,
  pluginId: string,
  op: string,
  input: unknown,
): Promise<T> {
  registerLegacyOps(infra.registry);
  const r = await execute(
    infra.registry,
    adapter,
    tablesContext(pluginId, "plugin-legacy-step"),
    op,
    input,
  );
  if (!r.ok) throw new Error(`${op}: ${"message" in r.error ? r.error.message : r.error.kind}`);
  return r.value as T;
}

/** Step 1, before the admin DDL. */
export async function prepareAdminTwins(
  infra: LegacyInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  tables: PluginTables,
): Promise<{ environmentAdded: string[]; unbranched: number }> {
  return runLegacyOp(infra, infra.adapter, plugin.pluginId, LEGACY_OPS.prepare, {
    schema: pluginTablesSchema(plugin.slug),
    tables: Object.entries(tables).map(([table, decl]) => ({
      table,
      environment: tableHasEnvironment(decl),
      noDraft: !tableHasDraft(decl),
    })),
  });
}

/** One legacy row as the admin twin takes it, or null when it does not fit (counted). */
function legacyRow(
  table: string,
  decl: PluginTableDecl,
  raw: unknown,
): Record<string, unknown> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = z.string().uuid().safeParse(r.id);
  if (!id.success) return null;
  const row: Record<string, unknown> = { id: id.data };
  const created = z.string().max(64).safeParse(r.created_at);
  if (created.success && !Number.isNaN(Date.parse(created.data))) row.created_at = created.data;
  const values: Record<string, unknown> = {};
  for (const column of Object.keys(decl.columns)) {
    if (column in r) values[column] = r[column] ?? null;
  }
  if (tableValueProblem(table, decl, values) !== null) return null;
  return { ...row, ...values };
}

/** A table's declared columns with their storage types, as the insert takes them. */
export function legacyColumnTypes(decl: PluginTableDecl): Record<string, string> {
  return Object.fromEntries(
    Object.entries(decl.columns).map(([c, spec]) => [c, storageColumnType(spec)]),
  );
}

/** A collect or both table: its admin twin stamps the rows that came from outside (`caelo_collected_at`). */
export function isCollectedTable(decl: PluginTableDecl): boolean {
  const kind = tableDirectionKind(decl);
  return kind === "collect" || kind === "both";
}

/** The columns a `publish release` table hands visitors, or null for any other table. */
function releaseColumnsOf(decl: PluginTableDecl): readonly string[] | null {
  const d = decl.direction;
  return "publish" in d && d.publish.when === "release" ? d.publish.columns : null;
}

/**
 * Step 3's carry: the rows of each old public table that now publishes
 * with the release, from each public database that held it, into the
 * release state that database serves (`carryReleaseOp`).
 */
async function carryReleasedRows(
  infra: LegacyInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  tables: PluginTables,
  liveExisting: readonly string[],
): Promise<void> {
  const schema = pluginTablesSchema(plugin.slug);
  const released = Object.entries(tables).filter(([, d]) => releaseColumnsOf(d) !== null);
  if (released.length === 0) return;
  const targets: Array<{ adapter: DatabaseAdapter; environment: "live" | "staging" }> = [
    { adapter: infra.adapter, environment: "live" },
    ...(infra.stagingAdapter
      ? [{ adapter: infra.stagingAdapter, environment: "staging" as const }]
      : []),
  ];
  for (const { adapter, environment } of targets) {
    const existing =
      environment === "live"
        ? liveExisting
        : (
            await runLegacyOp<{ existing: string[] }>(
              infra,
              adapter,
              plugin.pluginId,
              LEGACY_OPS.publicTables,
              {
                schema,
                tables: released.map(([t]) => t),
              },
            )
          ).existing;
    for (const [table, decl] of released) {
      if (!existing.includes(table)) continue;
      const columns = releaseColumnsOf(decl) ?? [];
      let afterId: string | null = null;
      for (;;) {
        const page: { rows: Record<string, unknown>[] } = await runLegacyOp(
          infra,
          adapter,
          plugin.pluginId,
          LEGACY_OPS.readPublic,
          { schema, table, afterId },
        );
        if (page.rows.length === 0) break;
        // The same check as the copy into the admin twin: a row that does
        // not fit was never served as this table's row.
        const rows = page.rows
          .map((r) => legacyRow(table, decl, r))
          .filter((r) => r !== null)
          .map((r) => ({
            table_name: table,
            row_id: String(r.id),
            row: Object.fromEntries(["id", ...columns].filter((c) => c in r).map((c) => [c, r[c]])),
          }));
        await runLegacyOp(infra, infra.adapter, plugin.pluginId, LEGACY_OPS.carryRelease, {
          pluginId: plugin.pluginId,
          environment,
          rows,
        });
        const last = page.rows.at(-1)?.id;
        afterId = typeof last === "string" ? last : null;
        if (afterId === null || page.rows.length < LEGACY_BATCH_ROWS) break;
      }
    }
  }
}

/** What steps 3 and 4 moved. */
export interface LegacyMoveReport {
  readonly copied: Readonly<Record<string, number>>;
  readonly dropped: Readonly<Record<string, number>>;
  readonly droppedTables: readonly string[];
}

/** Steps 3 and 4, after the DDL. */
export async function moveLegacyRows(
  infra: LegacyInfra,
  plugin: { readonly pluginId: string; readonly slug: string },
  tables: PluginTables,
): Promise<LegacyMoveReport> {
  const schema = pluginTablesSchema(plugin.slug);
  const copied: Record<string, number> = {};
  const dropped: Record<string, number> = {};
  const count = (into: Record<string, number>, table: string, n: number) => {
    if (n > 0) into[table] = (into[table] ?? 0) + n;
  };
  const adminOnly = Object.entries(tables).filter(([, d]) => !tableHasOutsideTwin(d));
  const droppedTables: string[] = [];
  const live = await runLegacyOp<{ existing: string[] }>(
    infra,
    infra.adapter,
    plugin.pluginId,
    LEGACY_OPS.publicTables,
    { schema, tables: adminOnly.map(([t]) => t) },
  );
  for (const table of live.existing) {
    const decl = tables[table] as PluginTableDecl;
    let afterId: string | null = null;
    for (;;) {
      const page: { rows: Record<string, unknown>[] } = await runLegacyOp(
        infra,
        infra.adapter,
        plugin.pluginId,
        LEGACY_OPS.readPublic,
        { schema, table, afterId },
      );
      if (page.rows.length === 0) break;
      const good = page.rows.map((r) => legacyRow(table, decl, r)).filter((r) => r !== null);
      count(dropped, table, page.rows.length - good.length);
      const r = await runLegacyOp<{ inserted: number }>(
        infra,
        infra.adapter,
        plugin.pluginId,
        LEGACY_OPS.insert,
        {
          schema,
          table,
          types: legacyColumnTypes(decl),
          rows: good,
          // Tables without an outside twin have no environment.
          environment: null,
          collected: false,
          consumed: [],
          slug: plugin.slug,
        },
      );
      count(copied, table, r.inserted);
      const last = page.rows.at(-1)?.id;
      afterId = typeof last === "string" ? last : null;
      if (afterId === null || page.rows.length < LEGACY_BATCH_ROWS) break;
    }
  }
  // Carried before the drop, for the same reason.
  await carryReleasedRows(infra, plugin, tables, live.existing);
  // Dropped only after the copy finished: a crash before leaves the table
  // to copy again (by id, nothing twice).
  for (const adapter of [infra.adapter, ...(infra.stagingAdapter ? [infra.stagingAdapter] : [])]) {
    const here =
      adapter === infra.adapter
        ? live.existing
        : (
            await runLegacyOp<{ existing: string[] }>(
              infra,
              adapter,
              plugin.pluginId,
              LEGACY_OPS.publicTables,
              {
                schema,
                tables: adminOnly.map(([t]) => t),
              },
            )
          ).existing;
    for (const table of here) {
      await runLegacyOp(infra, adapter, plugin.pluginId, LEGACY_OPS.dropPublic, { schema, table });
      if (!droppedTables.includes(table)) droppedTables.push(table);
    }
  }
  for (const [table, decl] of Object.entries(tables)) {
    for (;;) {
      const page = await runLegacyOp<{ rows: { id: string; values: unknown }[] }>(
        infra,
        infra.adapter,
        plugin.pluginId,
        LEGACY_OPS.coreRows,
        { slug: plugin.slug, table },
      );
      if (page.rows.length === 0) break;
      const good: Record<string, unknown>[] = [];
      for (const row of page.rows) {
        const values =
          row.values !== null && typeof row.values === "object" && !Array.isArray(row.values)
            ? row.values
            : {};
        const parsed = legacyRow(table, decl, { ...values, id: row.id });
        if (!parsed) continue;
        // Core wrote these rows (comment_archive's), so its import stamp
        // carries over: the import's release keeps deciding who sees them
        // (docs/data-imports.md). A public table's row never brings one.
        const imported = z
          .string()
          .uuid()
          .safeParse((values as Record<string, unknown>).caelo_import_id);
        good.push(imported.success ? { ...parsed, caelo_import_id: imported.data } : parsed);
      }
      count(dropped, table, page.rows.length - good.length);
      const r = await runLegacyOp<{ inserted: number }>(
        infra,
        infra.adapter,
        plugin.pluginId,
        LEGACY_OPS.insert,
        {
          schema,
          table,
          types: legacyColumnTypes(decl),
          rows: good,
          // Core kept the live site's rows.
          environment: tableHasEnvironment(decl) ? "live" : null,
          collected: isCollectedTable(decl),
          consumed: page.rows.map((p) => p.id),
          slug: plugin.slug,
        },
      );
      count(copied, table, r.inserted);
      if (page.rows.length < LEGACY_BATCH_ROWS) break;
    }
  }
  return { copied, dropped, droppedTables };
}
