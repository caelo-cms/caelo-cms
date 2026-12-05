// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — data imports into a format-2 plugin's tables
 * (docs/data-imports.md, docs/plugin-tables.md "Imports").
 *
 * Core calls a kind's `apply` operation with the import's id on the
 * invocation (`PluginInvocation.importId`). In that call the storage
 * handle sends the id with every insert, and the storage operations write
 * the import's rows here instead of through their own handlers:
 *
 * - on the main line, without a branch, lock or snapshot, also from a
 *   chat: the import framework holds the rows back itself (its release
 *   stamps, `import-rows.ts`), and its undo removes them by the stamp;
 * - each row stamped with `caelo_import_id`;
 * - a row may name its id (the import's `rowId`): inserting it again
 *   replaces the import's own row, so a retried call or `mode: "update"`
 *   writes the same rows instead of new ones; a row of that id that is
 *   not the import's refuses the call.
 *
 * Only inserts: an import call changes no row it did not write. A table
 * whose rows reach visitors without a release (`publish.when: "now"` and
 * `both`) takes no imported row; the storage handle refuses that before
 * anything is sent. The database proves the rest: the import is open
 * (not shipped, not undone, release `stage`) and the calling plugin's.
 */

import {
  defineOperation,
  OperationAbortError,
  type OperationDefinition,
  type OperationRegistry,
  type TransactionRunner,
} from "@caelo-cms/query-api";
import { type ExecutionContext, ok } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { privateStorageRefusal } from "../private-storage.js";
import { checkColumn, fail, UUID_RE, undefinedValueProblem, valueSql } from "../storage-columns.js";
import { pluginTablesSchema } from "./collect.js";
import { col, columnList, fqTable } from "./sql.js";

/** The operations of this file. */
export const TABLE_IMPORT_OPS = {
  removeRows: "plugin_tables.remove_import_rows",
} as const;

/** The storage operations an import call writes through, and how many rows each takes. */
const IMPORT_INSERTS: Readonly<Record<string, "one" | "many">> = {
  "plugin_storage.insert": "one",
  "plugin_storage.insert_many": "many",
};

interface ImportTarget {
  readonly schema: string;
  readonly table: string;
  readonly columns: Readonly<Record<string, string>>;
}

/**
 * Why `ctx`'s plugin cannot write import `importId` into `t`, or null:
 * the table is a provisioned admin twin, and the import is the plugin's,
 * of release `stage`, neither shipped nor undone. One statement.
 */
async function importWriteRefusal(
  tx: TransactionRunner,
  ctx: ExecutionContext,
  t: ImportTarget,
  importId: string,
  operation: string,
): Promise<string | null> {
  const [row] = (await tx.execute(sql`
    SELECT
      EXISTS (SELECT 1 FROM pg_attribute
               WHERE attrelid = to_regclass(${`"${t.schema}"."${t.table}"`})
                 AND attname = 'caelo_import_id' AND NOT attisdropped) AS stamped_table,
      (SELECT CASE WHEN di.undone_at IS NOT NULL THEN 'undone'
                   WHEN di.release <> 'stage' THEN 'target'
                   WHEN di.staged_since IS NOT NULL THEN 'shipped'
                   ELSE 'open' END
         FROM data_imports di JOIN plugins p ON p.slug = di.owner
        WHERE di.id = ${importId}::uuid AND p.id = ${ctx.pluginId ?? null}::uuid) AS state
  `)) as unknown as { stamped_table: boolean; state: string | null }[];
  if (!row?.stamped_table)
    return `${operation}: "${t.table}" is not a provisioned table of the plugin — an import writes its rows into a table declared in its \`tables\``;
  switch (row.state) {
    case "open":
      return null;
    case null:
      return `${operation}: import ${importId} is not an import of this plugin`;
    case "target":
      return `${operation}: import ${importId} is of a kind with release "target", which keeps its own drafts; a format-2 table's imported rows follow the import's release — declare the kind with release "stage"`;
    case "shipped":
      return `${operation}: import ${importId} is shipped by a Stage and takes no more rows — run a new import`;
    default:
      return `${operation}: import ${importId} is undone and takes no more rows — run a new import`;
  }
}

/** One row's columns and values, checked; `id` is the row's id, chosen here when absent. */
function importRow(
  op: string,
  columns: Readonly<Record<string, string>>,
  data: Readonly<Record<string, unknown>>,
): { readonly id: string; readonly values: ReadonlyMap<string, unknown> } | string {
  const values = new Map<string, unknown>();
  let id: string | null = null;
  for (const [k, v] of Object.entries(data)) {
    if (k === "id") {
      if (typeof v !== "string" || !UUID_RE.test(v))
        return `${op}: id must be a UUID (the import's rowId)`;
      id = v.toLowerCase();
      continue;
    }
    const problem = checkColumn(op, columns, k) ?? undefinedValueProblem(op, "data", k, v);
    if (problem) return problem;
    values.set(k, v);
  }
  if (values.size === 0) return `${op}: a row must hold at least one declared column`;
  return { id: id ?? crypto.randomUUID(), values };
}

/**
 * Inserts the import's rows on the main line, stamped, replacing the
 * import's own rows of the same ids. Refuses, writing nothing, when a row's
 * id names a row the import did not write.
 */
async function insertImportRows(
  tx: TransactionRunner,
  t: ImportTarget,
  importId: string,
  rows: readonly Readonly<Record<string, unknown>>[],
  op: string,
): Promise<{ ok: true; ids: string[] } | { ok: false; message: string }> {
  const checked: { id: string; values: ReadonlyMap<string, unknown> }[] = [];
  for (const data of rows) {
    const row = importRow(op, t.columns, data);
    if (typeof row === "string") return { ok: false, message: row };
    checked.push(row);
  }
  const ids = checked.map((r) => r.id);
  if (new Set(ids).size !== ids.length)
    return { ok: false, message: `${op}: two rows name the same id — each row of an import once` };
  const names = [...new Set(checked.flatMap((r) => [...r.values.keys()]))].sort();
  const tuples = checked.map(
    (r) =>
      sql`(${sql.join(
        [
          sql`${r.id}::uuid`,
          sql`${importId}::uuid`,
          ...names.map((n) =>
            r.values.has(n) ? valueSql(t.columns, n, r.values.get(n)) : sql.raw("DEFAULT"),
          ),
        ],
        sql`, `,
      )})`,
  );
  const sets: SQL[] = [
    ...names.map((n) => sql.raw(`${col(n)} = EXCLUDED.${col(n)}`)),
    sql`"caelo_version" = t."caelo_version" + 1`,
    sql`"caelo_updated_at" = now()`,
  ];
  const written = (await tx.execute(sql`
    INSERT INTO ${fqTable(t.schema, t.table)} AS t
      ("id", "caelo_import_id", ${columnList(names)})
    VALUES ${sql.join(tuples, sql`, `)}
    ON CONFLICT ("id") DO UPDATE SET ${sql.join(sets, sql`, `)}
      WHERE t."caelo_import_id" = ${importId}::uuid
    RETURNING t.id::text AS id
  `)) as unknown as { id: string }[];
  if (written.length !== ids.length) {
    const got = new Set(written.map((r) => r.id));
    const foreign = ids.find((id) => !got.has(id));
    // Thrown, not returned: the transaction rolls back the rows already
    // written, so nothing of the call stays.
    throw new OperationAbortError({
      kind: "HandlerError",
      operation: op,
      message: `${op}: row ${foreign} of "${t.table}" exists and is not a row of import ${importId} — an import writes only its own rows`,
    });
  }
  return { ok: true, ids };
}

/**
 * Wraps a private storage operation: a call that names an import
 * (`importId`, sent by the storage handle in an import's apply call) is an
 * insert of the import's rows ({@link insertImportRows}); every other write
 * naming one is refused. Calls without one run the operation unchanged.
 */
export function withImportRule<I, O>(op: OperationDefinition<I, O>): OperationDefinition<I, O> {
  const handler = op.handler;
  return {
    ...op,
    handler: async (ctx, input, tx) => {
      const importId = (input as { importId?: string }).importId;
      if (importId === undefined) return handler(ctx, input, tx);
      const shape = IMPORT_INSERTS[op.name];
      if (!shape)
        return fail(
          op.name,
          `${op.name}: an import's apply call writes its rows with insert or insertMany only — it changes no row it did not write`,
        ) as Awaited<ReturnType<typeof handler>>;
      if (ctx.actorKind !== "plugin" || !ctx.pluginId)
        return fail(op.name, `${op.name}: only a plugin can use its own storage`) as Awaited<
          ReturnType<typeof handler>
        >;
      const target = input as unknown as ImportTarget & {
        readonly data?: Readonly<Record<string, unknown>>;
        readonly rows?: readonly Readonly<Record<string, unknown>>[];
      };
      const denied =
        (await privateStorageRefusal(tx, ctx)) ??
        (await importWriteRefusal(tx, ctx, target, importId, op.name));
      if (denied)
        return fail(
          op.name,
          denied.startsWith(op.name) ? denied : `${op.name}: ${denied}`,
        ) as Awaited<ReturnType<typeof handler>>;
      const rows = shape === "one" ? [target.data ?? {}] : (target.rows ?? []);
      if (rows.length === 0) return ok({ ids: [] }) as Awaited<ReturnType<typeof handler>>;
      const r = await insertImportRows(tx, target, importId, rows, op.name);
      if (!r.ok) return fail(op.name, r.message) as Awaited<ReturnType<typeof handler>>;
      return ok(shape === "one" ? { id: r.ids[0] as string } : { ids: r.ids }) as Awaited<
        ReturnType<typeof handler>
      >;
    },
  };
}

/**
 * `plugin_tables.remove_import_rows` — an undone import's rows leave every
 * format-2 table of its plugin (the undo of an import no build carried,
 * `undoDataImport`). Rows of an import a build carried stay until the undo
 * ships; the reads hide them by its stamps.
 */
export const removeImportRowsOp = defineOperation({
  name: TABLE_IMPORT_OPS.removeRows,
  readScope: "request",
  // Default scope: whoever may undo an import (the Owner's panel, a chat's
  // AI, the system) removes its rows through `undoDataImport`. The handler
  // takes only an undone import of the named plugin.
  actorScope: ["human", "ai", "system"],
  database: "cms_admin",
  input: z
    .object({
      pluginSlug: z.string().regex(/^[a-z][a-z0-9-]{0,55}$/),
      importId: z.string().uuid(),
    })
    .strict(),
  output: z.object({ removed: z.number().int().nonnegative() }),
  handler: async (_ctx, input, tx) => {
    const op = TABLE_IMPORT_OPS.removeRows;
    const [found] = (await tx.execute(sql`
      SELECT p.id::text AS plugin_id, di.undone_at IS NOT NULL AS undone
        FROM data_imports di JOIN plugins p ON p.slug = di.owner
       WHERE di.id = ${input.importId}::uuid AND di.owner = ${input.pluginSlug}
    `)) as unknown as { plugin_id: string; undone: boolean }[];
    if (!found)
      return fail(op, `${op}: import ${input.importId} is not an import of ${input.pluginSlug}`);
    if (!found.undone)
      return fail(
        op,
        `${op}: import ${input.importId} is not undone — undo it first (undo_data_import)`,
      );
    const schema = pluginTablesSchema(input.pluginSlug);
    const tables = (await tx.execute(sql`
      SELECT c.relname::text AS name
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = ${schema} AND c.relkind = 'r'
         AND a.attname = 'caelo_import_id' AND NOT a.attisdropped
       ORDER BY c.relname
    `)) as unknown as { name: string }[];
    // The plugin's tables are row-secured by its id.
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${found.plugin_id}, true)`);
    let removed = 0;
    for (const t of tables) {
      const gone = (await tx.execute(sql`
        DELETE FROM ${fqTable(schema, t.name)} WHERE "caelo_import_id" = ${input.importId}::uuid
        RETURNING 1
      `)) as unknown as unknown[];
      removed += gone.length;
    }
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', '', true)`);
    return ok({ removed });
  },
});

/** Registers {@link removeImportRowsOp} (idempotent). */
export function registerTableImportOps(registry: OperationRegistry): void {
  if (!registry.has(removeImportRowsOp.name)) registry.register(removeImportRowsOp);
}
