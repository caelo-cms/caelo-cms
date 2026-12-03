// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-sandbox/tables-schema — the DDL of a format-2 plugin's
 * `tables` (epic #1893, docs/plugin-tables.md).
 *
 * Pure: it builds SQL and runs nothing. Two emitters, one per side:
 *
 * - {@link adminTablesFromSpec}: every table's **admin twin** in cms_admin
 *   `plugin_<slug>`. Declared columns plus the host's (`id`, `created_at`,
 *   `caelo_import_id`, the branch-aware storage columns; `environment` on
 *   collect, both and publish-now tables; `caelo_collected_at` on collect
 *   and both). A table without a draft can never hold a branch row
 *   (`caelo_never_branched`). Grants go to the admin role only.
 * - {@link outsideTablesFromSpec}: the **outside twin** of each collect,
 *   both and publish-now table, in one public database (cms_public or
 *   cms_public_staging). The visitor role gets column grants per
 *   direction and nothing else; Postgres enforces them, because the
 *   boundary assumes the gateway is compromised
 *   (docs/dev/public-admin-boundary.md).
 *
 * | direction   | visitor role on the outside twin                             |
 * |-------------|---------------------------------------------------------------|
 * | collect     | `INSERT (visitors.insert)`, `SELECT (id)` for `RETURNING`      |
 * | both        | `SELECT (id, checks)`, `INSERT (visitors.insert)`, `UPDATE (visitors.update)`, `DELETE` if declared |
 * | publish now | `SELECT (id, publish.columns)`                                |
 *
 * Both sides share `schema.ts`'s rules: identifiers are quoted and
 * length-checked, every table has FORCE row security with the per-plugin
 * policy, columns a version stops declaring are dropped, and every
 * host-made index a version stops needing is dropped.
 */

import { createHash } from "node:crypto";
import {
  checkColumns,
  columnKind,
  enumValues,
  type ListColumnSpec,
  normalizeTableIndexes,
  outsideTableColumns,
  type PluginDeclaredSource,
  type PluginTableDecl,
  type PluginTables,
  type TableColumnSpec,
  tableDirectionKind,
  tableHasDraft,
  tableHasEnvironment,
  tableHasOutsideTwin,
} from "@caelo-cms/plugin-sdk";
import {
  EMAIL_COLUMN_MAX,
  EMAIL_COLUMN_SQL_PATTERN,
  FIELDS_VALUE_MAX_BYTES,
  HASH_COLUMN_SQL_PATTERN,
  LIST_COLUMN_DEFAULT_MAX_LENGTH,
  PLUGIN_ROW_PENDING_FUNCTION,
  PLUGIN_TABLE_ENVIRONMENTS,
} from "@caelo-cms/shared/plugin-tables";
import {
  type AdminGrantTarget,
  assertValidPluginId,
  dropUndeclaredColumns,
  type EmittedSchema,
  emitAdminColumnDef,
  emitColumnDef,
  grantStatement,
  PLUGIN_INDEX_PREFIX,
  PRIVATE_HOST_COLUMN_DEFS,
  PRIVATE_LIVE_ROW_PREDICATE,
  type PublicGrantTarget,
  pluginIndexName,
  pluginScopePolicy,
  projectionTriggers,
  quoteIdent,
  revokeFormerGatewayGrants,
  revokeStatement,
} from "./schema.js";

/** Every index the host creates for a declared list source starts with this. */
export const SOURCE_INDEX_PREFIX = "caelo_src_";

/** The CHECK that keeps branch rows out of a table without a draft. */
export const NEVER_BRANCHED_CONSTRAINT = "caelo_never_branched";

/** The trigger on a both table's outside twin that marks a visitor's change for the next collect. */
export const ROW_PENDING_TRIGGER = "caelo_row_pending";

/** The predicate rows a table without a draft must match to count: not soft-deleted. */
const NOT_DELETED = `"caelo_deleted_at" IS NULL`;

/**
 * The predicate every host read of an admin twin carries, and the
 * predicate of the indexes on its declared columns, so the planner can use
 * them: the main line for a table with a draft, rows not soft-deleted for
 * one without.
 */
export function adminTwinRowPredicate(decl: Pick<PluginTableDecl, "direction">): string {
  return tableHasDraft(decl) ? PRIVATE_LIVE_ROW_PREDICATE : NOT_DELETED;
}

/**
 * The rows a declared list source shows, as the predicate of its indexes
 * and of the build's read (contract §2.5): live rows of a table with an
 * environment, the main line of a table with a draft, rows not
 * soft-deleted otherwise. A preview of a chat's draft reads the branch
 * overlay beside it.
 */
export function declaredSourceRowPredicate(decl: Pick<PluginTableDecl, "direction">): string {
  if (tableHasEnvironment(decl)) return `"environment" = 'live' AND ${NOT_DELETED}`;
  return adminTwinRowPredicate(decl);
}

/**
 * The indexes a declared list source reads by, in the order the build's
 * read uses them: a page key's index leads with the page column, then the
 * `where` columns, then the order; a group key adds the group's index and
 * one by page (to find a page's group); a site key has only `where` and
 * order. `created_at` may be an order column.
 */
export function declaredSourceIndexColumns(
  source: Pick<PluginDeclaredSource, "from">,
): ReadonlyArray<readonly string[]> {
  const from = source.from;
  if (!("table" in from)) return [];
  const rest = [...Object.keys(from.where ?? {}), ...from.order.map((o) => o.column)];
  const dedupe = (cols: readonly string[]) => [...new Set(cols)];
  if (from.key === "site") return rest.length > 0 ? [dedupe(rest)] : [];
  if ("group" in from.key) return [dedupe([from.key.group, ...rest]), [from.key.page]];
  return [dedupe([from.key.page, ...rest])];
}

/**
 * A deterministic, length-safe name for a source index: the source's name
 * first, then 8 hex of a hash over the whole definition, so a changed
 * definition gets a new name and the old index is dropped.
 */
export function sourceIndexName(
  source: string,
  table: string,
  columns: readonly string[],
  predicate: string,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify({ source, table, columns, predicate }))
    .digest("hex")
    .slice(0, 8);
  const room = 63 - SOURCE_INDEX_PREFIX.length - digest.length - 1;
  return `${SOURCE_INDEX_PREFIX}${source.slice(0, room).replace(/_+$/, "")}_${digest}`;
}

// ---------------------------------------------------------------------------
// Column definitions.
// ---------------------------------------------------------------------------

const LIST_SQL_TYPES = { string: "text", email: "text", int: "integer", uuid: "uuid" } as const;

/** A string literal for DDL. Only ever fed constants of this file and the shared patterns. */
function literal(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** The SQL array type a list column is stored as (`text[]`, `integer[]`, `uuid[]`). */
export function listColumnSqlType(spec: ListColumnSpec): string {
  return `${LIST_SQL_TYPES[spec.list]}[]`;
}

/**
 * The bound the database holds a list column's value to, over `expr` (the
 * column, or an expression of the column's type): the element count, one
 * dimension and, for text elements, the total size. Postgres has no
 * per-element CHECK without a function; the host checks each element.
 * The column's CHECK and the legacy step's conversion of an old jsonb
 * column (plugin-host tables/legacy-history.ts) both use it, so a
 * converted column holds exactly what a new one may.
 */
export function listColumnCheck(expr: string, spec: ListColumnSpec): string {
  const textual = spec.list === "string" || spec.list === "email";
  const longest =
    spec.list === "email" ? EMAIL_COLUMN_MAX : (spec.maxLength ?? LIST_COLUMN_DEFAULT_MAX_LENGTH);
  const size = textual
    ? ` AND octet_length(array_to_string(${expr}, '')) <= ${spec.max * longest * 4}`
    : "";
  return `cardinality(${expr}) <= ${spec.max} AND array_ndims(${expr}) <= 1${size}`;
}

/**
 * The definition of a declared column on an outside twin, as
 * {@link outsideTablesFromSpec} emits it. The legacy step adds a column
 * it converts with it, so an upgraded install's column carries the same
 * CHECK as a new install's.
 */
export function outsideColumnDef(name: string, spec: TableColumnSpec): string {
  return columnDef(name, spec, "outside");
}

/**
 * The definition of a declared column. `side` decides what differs: the
 * admin twin has foreign keys and a not-null `timestamp`; on the outside
 * twin every column is nullable (a both table's release sets the
 * collected columns to NULL) and a `ref:` column is a plain uuid.
 */
function columnDef(name: string, spec: TableColumnSpec, side: "admin" | "outside"): string {
  const ident = quoteIdent(name);
  const kind = columnKind(spec);
  switch (kind) {
    case "email":
      return `${ident} text CHECK (char_length(${ident}) <= ${EMAIL_COLUMN_MAX} AND ${ident} = lower(${ident}) AND ${ident} ~ ${literal(EMAIL_COLUMN_SQL_PATTERN)})`;
    case "hash":
      return `${ident} text CHECK (${ident} ~ ${literal(HASH_COLUMN_SQL_PATTERN)})`;
    case "fields":
      return `${ident} jsonb CHECK (jsonb_typeof(${ident}) = 'object' AND octet_length(${ident}::text) <= ${FIELDS_VALUE_MAX_BYTES})`;
    case "list": {
      const list = spec as ListColumnSpec;
      return `${ident} ${listColumnSqlType(list)} CHECK (${listColumnCheck(ident, list)})`;
    }
    case "ref":
      return side === "admin" ? emitAdminColumnDef(name, spec as string) : `${ident} uuid`;
    case "timestamp":
      return side === "admin"
        ? emitColumnDef(name, "timestamp")
        : `${ident} timestamptz DEFAULT now()`;
    case "enum": {
      const values = enumValues(spec as `enum:${string}`).map(literal);
      return `${ident} text CHECK (${ident} IN (${values.join(", ")}))`;
    }
    default:
      return emitColumnDef(name, kind);
  }
}

// ---------------------------------------------------------------------------
// Admin twin (cms_admin).
// ---------------------------------------------------------------------------

/** The admin-twin host columns beyond `PRIVATE_HOST_COLUMN_DEFS`, per table. */
function adminHostColumnDefs(decl: PluginTableDecl): string[] {
  const kind = tableDirectionKind(decl);
  return [
    `created_at timestamptz NOT NULL DEFAULT now()`,
    ...(tableHasEnvironment(decl)
      ? [
          `environment text NOT NULL CHECK (environment IN (${PLUGIN_TABLE_ENVIRONMENTS.map(literal).join(", ")}))`,
        ]
      : []),
    ...(kind === "collect" || kind === "both" ? ["caelo_collected_at timestamptz NULL"] : []),
    "caelo_import_id uuid NULL",
    ...PRIVATE_HOST_COLUMN_DEFS,
  ];
}

interface IndexDef {
  readonly name: string;
  readonly sql: string;
}

function indexSql(
  fqTable: string,
  name: string,
  columns: readonly string[],
  opts: {
    readonly unique?: boolean;
    readonly method?: "btree" | "hash";
    readonly predicate?: string;
  },
): IndexDef {
  const using = opts.method === "hash" ? " USING hash" : "";
  const where = opts.predicate ? ` WHERE ${opts.predicate}` : "";
  return {
    name,
    sql: `CREATE ${opts.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${fqTable}${using} (${columns.map(quoteIdent).join(", ")})${where};`,
  };
}

/** Drop every host-made index (`caelo_ix_`, `caelo_src_`) of a table that `keep` does not name. */
function dropStaleIndexes(
  schemaName: string,
  tableName: string,
  keep: readonly IndexDef[],
): string {
  const names = keep.map((ix) => literal(ix.name));
  return [
    "DO $caelo_indexes$",
    "DECLARE",
    "  ix text;",
    "BEGIN",
    "  FOR ix IN",
    "    SELECT indexname FROM pg_indexes",
    `     WHERE schemaname = ${literal(schemaName)} AND tablename = ${literal(tableName)}`,
    // starts_with, not LIKE: "_" is a LIKE wildcard in the prefixes.
    `       AND (starts_with(indexname, ${literal(PLUGIN_INDEX_PREFIX)}) OR starts_with(indexname, ${literal(SOURCE_INDEX_PREFIX)}))`,
    `       AND indexname <> ALL (ARRAY[${names.join(", ")}]::text[])`,
    "  LOOP",
    `    EXECUTE format('DROP INDEX %I.%I', ${literal(schemaName)}, ix);`,
    "  END LOOP;",
    "END",
    "$caelo_indexes$;",
  ].join("\n");
}

/** The admin twin's indexes: declared, automatic and per declared source. */
function adminIndexes(
  schemaName: string,
  tableName: string,
  decl: PluginTableDecl,
  sources: readonly PluginDeclaredSource[],
): IndexDef[] {
  const fqTable = `${quoteIdent(schemaName)}.${quoteIdent(tableName)}`;
  const rows = adminTwinRowPredicate(decl);
  const out: IndexDef[] = [];
  const add = (cols: readonly string[], predicate: string, method: "btree" | "hash" = "btree") =>
    out.push(
      indexSql(fqTable, pluginIndexName(tableName, cols, false, predicate, method), cols, {
        method,
        predicate,
      }),
    );
  for (const index of normalizeTableIndexes(decl.indexes)) {
    if (!index.outside) add(index.columns, rows, index.method);
  }
  if (tableHasEnvironment(decl)) add(["environment", "created_at"], rows);
  for (const [column, spec] of Object.entries(decl.columns)) {
    // A core delete cascades by every ref: column.
    if (columnKind(spec) === "ref") add([column], "");
  }
  add(["caelo_import_id"], `"caelo_import_id" IS NOT NULL`);
  if (tableHasDraft(decl)) add(["caelo_chat_branch_id"], `"caelo_chat_branch_id" IS NOT NULL`);
  // The daily prune hard-deletes rows soft-deleted more than a day ago.
  else add(["caelo_deleted_at"], `"caelo_deleted_at" IS NOT NULL`);
  const predicate = declaredSourceRowPredicate(decl);
  for (const source of sources) {
    if (!("table" in source.from) || source.from.table !== tableName) continue;
    for (const cols of declaredSourceIndexColumns(source)) {
      out.push(
        indexSql(fqTable, sourceIndexName(source.name, tableName, cols, predicate), cols, {
          predicate,
        }),
      );
    }
  }
  return out;
}

/**
 * The cms_admin DDL of a format-2 plugin's tables: one admin twin per
 * table, with its row security, the admin role's grant, its indexes, the
 * no-branch constraint of a table without a draft and the projection
 * trigger of a `publish release` table (its rows are frozen into the
 * release like today's `visitorProjection`).
 *
 * @param opts.sources the plugin's declared list sources (`declaredListSources`), whose indexes this table carries
 * @throws on an identifier, ref target or plugin id the DDL may not splice
 */
export function adminTablesFromSpec(opts: {
  readonly pluginId: string;
  readonly slug: string;
  readonly tables: PluginTables;
  readonly sources: readonly PluginDeclaredSource[];
  readonly target: AdminGrantTarget;
}): EmittedSchema {
  assertValidPluginId(opts.pluginId, "adminTablesFromSpec");
  const target = opts.target;
  const schemaName = `plugin_${opts.slug.replace(/-/g, "_")}`;
  const schema = quoteIdent(schemaName);
  const stmts: string[] = [
    `CREATE SCHEMA IF NOT EXISTS ${schema};`,
    grantStatement(target, "USAGE", `SCHEMA ${schema}`, target.adminRole),
  ];
  for (const [tableName, decl] of Object.entries(opts.tables)) {
    const fqTable = `${schema}.${quoteIdent(tableName)}`;
    const declared = Object.entries(decl.columns).map(([name, spec]) =>
      columnDef(name, spec, "admin"),
    );
    const host = adminHostColumnDefs(decl);
    const indexes = adminIndexes(schemaName, tableName, decl, opts.sources);
    stmts.push(
      [
        `CREATE TABLE IF NOT EXISTS ${fqTable} (`,
        `  ${["id uuid PRIMARY KEY DEFAULT gen_random_uuid()", ...declared, ...host].join(",\n  ")}`,
        ");",
        ...[...declared, ...host].map(
          (def) => `ALTER TABLE ${fqTable} ADD COLUMN IF NOT EXISTS ${def};`,
        ),
        dropUndeclaredColumns(schemaName, tableName, [
          ...Object.keys(decl.columns),
          "created_at",
          ...(tableHasEnvironment(decl) ? ["environment"] : []),
        ]),
        neverBranched(schemaName, tableName, !tableHasDraft(decl)),
        `ALTER TABLE ${fqTable} ENABLE ROW LEVEL SECURITY;`,
        `ALTER TABLE ${fqTable} FORCE  ROW LEVEL SECURITY;`,
        pluginScopePolicy(fqTable, `${schemaName}_${tableName}_plugin_scope`, opts.pluginId),
        grantStatement(target, "SELECT, INSERT, UPDATE, DELETE", fqTable, target.adminRole),
        ...indexes.map((ix) => ix.sql),
        dropStaleIndexes(schemaName, tableName, indexes),
      ].join("\n"),
    );
  }
  stmts.push(revokeFormerGatewayGrants(schemaName, target.formerGatewayRole));
  const released = Object.entries(opts.tables)
    .filter(([, decl]) => tableDirectionKind(decl) === "publish-release")
    .map(([name]) => name);
  stmts.push(projectionTriggers(schemaName, opts.pluginId, opts.tables, released));
  return { schemaName, sql: stmts.join("\n\n") };
}

/**
 * Add (once) or drop the CHECK that keeps branch rows out of a table.
 * Added only when missing, so a large collect table is validated once,
 * not at every boot; a table that still holds branch rows refuses it
 * loudly, which is the legacy step's to fix.
 */
function neverBranched(schemaName: string, tableName: string, wanted: boolean): string {
  const fqTable = `${quoteIdent(schemaName)}.${quoteIdent(tableName)}`;
  const name = quoteIdent(NEVER_BRANCHED_CONSTRAINT);
  if (!wanted) return `ALTER TABLE ${fqTable} DROP CONSTRAINT IF EXISTS ${name};`;
  return [
    "DO $caelo_never_branched$",
    "BEGIN",
    "  IF NOT EXISTS (SELECT 1 FROM pg_constraint",
    `                  WHERE conname = ${literal(NEVER_BRANCHED_CONSTRAINT)} AND conrelid = ${literal(`${schemaName}.${tableName}`)}::regclass) THEN`,
    `    ALTER TABLE ${fqTable} ADD CONSTRAINT ${name} CHECK (caelo_chat_branch_id IS NULL);`,
    "  END IF;",
    "END",
    "$caelo_never_branched$;",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Outside twin (cms_public, cms_public_staging).
// ---------------------------------------------------------------------------

/** The outside twin's host columns, per direction. */
function outsideHostColumnDefs(decl: PluginTableDecl): string[] {
  const kind = tableDirectionKind(decl);
  if (kind === "publish-now") return [];
  return [
    "created_at timestamptz NOT NULL DEFAULT now()",
    ...(kind === "both"
      ? ["caelo_rev bigint NOT NULL DEFAULT 0", "caelo_pending boolean NOT NULL DEFAULT true"]
      : []),
    "caelo_claim uuid NULL",
    "caelo_claimed_until timestamptz NULL",
  ];
}

/** The visitor role's grants on an outside twin (see the table in the file comment). */
function visitorGrants(
  target: PublicGrantTarget,
  fqTable: string,
  decl: PluginTableDecl,
): string[] {
  const role = target.visitorRole;
  const cols = (names: readonly string[]) => names.map(quoteIdent).join(", ");
  const kind = tableDirectionKind(decl);
  const out = [revokeStatement(target, fqTable, role)];
  if (kind === "collect") {
    out.push(
      grantStatement(target, `INSERT (${cols(decl.visitors?.insert ?? [])})`, fqTable, role),
    );
    out.push(grantStatement(target, `SELECT (${cols(["id"])})`, fqTable, role));
  } else if (kind === "both") {
    out.push(
      grantStatement(target, `SELECT (${cols(["id", ...checkColumns(decl)])})`, fqTable, role),
    );
    out.push(
      grantStatement(target, `INSERT (${cols(decl.visitors?.insert ?? [])})`, fqTable, role),
    );
    const update = decl.visitors?.update ?? [];
    if (update.length > 0)
      out.push(grantStatement(target, `UPDATE (${cols(update)})`, fqTable, role));
    if (decl.visitors?.delete === true) out.push(grantStatement(target, "DELETE", fqTable, role));
  } else if (kind === "publish-now") {
    out.push(
      grantStatement(
        target,
        `SELECT (${cols(["id", ...outsideTableColumns(decl)])})`,
        fqTable,
        role,
      ),
    );
  }
  out.push(grantStatement(target, "SELECT, INSERT, UPDATE, DELETE", fqTable, target.adminRole));
  return out;
}

/** The outside twin's indexes: the claim order and the declared `outside` ones. */
function outsideIndexes(schemaName: string, tableName: string, decl: PluginTableDecl): IndexDef[] {
  const fqTable = `${quoteIdent(schemaName)}.${quoteIdent(tableName)}`;
  const kind = tableDirectionKind(decl);
  const out: IndexDef[] = [];
  // The collect claim takes the oldest rows not claimed (both: pending ones).
  if (kind === "collect")
    out.push(
      indexSql(fqTable, pluginIndexName(tableName, ["created_at"], false, ""), ["created_at"], {}),
    );
  if (kind === "both") {
    const predicate = `"caelo_pending"`;
    out.push(
      indexSql(
        fqTable,
        pluginIndexName(tableName, ["created_at"], false, predicate),
        ["created_at"],
        {
          predicate,
        },
      ),
    );
    // The tick's check expiry finds run-out values by these: a duration
    // counts from created_at, `{ until }` reads its column.
    const lifetimes = "both" in decl.direction ? Object.values(decl.direction.both.checks) : [];
    if (lifetimes.some((l) => typeof l === "string" && l !== "row"))
      out.push(
        indexSql(
          fqTable,
          pluginIndexName(tableName, ["created_at"], false, ""),
          ["created_at"],
          {},
        ),
      );
    const untils = new Set(
      lifetimes.flatMap((l) => (typeof l === "object" && "until" in l ? [l.until] : [])),
    );
    for (const until of untils)
      out.push(indexSql(fqTable, pluginIndexName(tableName, [until], false, ""), [until], {}));
  }
  for (const index of normalizeTableIndexes(decl.indexes)) {
    if (!index.outside) continue;
    out.push(
      indexSql(
        fqTable,
        pluginIndexName(tableName, index.columns, index.unique, "", index.method),
        index.columns,
        {
          unique: index.unique,
          method: index.method,
        },
      ),
    );
  }
  return out;
}

/**
 * The DDL of a format-2 plugin's outside twins in one public database:
 * one per collect, both and publish-now table, with its row security, its
 * column grants, its indexes and, on a both table, the trigger that marks
 * a visitor's change pending. Tables without an outside twin emit
 * nothing; the emitter never drops a table (the loader's legacy step
 * moves old public tables first).
 *
 * The trigger calls `public.caelo_plugin_row_pending()` (cms_public
 * migrations 1062–1065) without a guard: a database without it fails the
 * provisioning loudly instead of collecting nothing.
 *
 * @throws on an identifier or plugin id the DDL may not splice
 */
export function outsideTablesFromSpec(opts: {
  readonly pluginId: string;
  readonly slug: string;
  readonly tables: PluginTables;
  readonly target: PublicGrantTarget;
}): EmittedSchema {
  assertValidPluginId(opts.pluginId, "outsideTablesFromSpec");
  const target = opts.target;
  const schemaName = `plugin_${opts.slug.replace(/-/g, "_")}`;
  const schema = quoteIdent(schemaName);
  const stmts: string[] = [`CREATE SCHEMA IF NOT EXISTS ${schema};`];
  for (const role of [target.visitorRole, target.adminRole]) {
    stmts.push(grantStatement(target, "USAGE", `SCHEMA ${schema}`, role));
  }
  for (const [tableName, decl] of Object.entries(opts.tables)) {
    if (!tableHasOutsideTwin(decl)) continue;
    const fqTable = `${schema}.${quoteIdent(tableName)}`;
    const kind = tableDirectionKind(decl);
    const columns = outsideTableColumns(decl);
    const declared = columns.map((c) =>
      columnDef(c, decl.columns[c] as TableColumnSpec, "outside"),
    );
    const host = outsideHostColumnDefs(decl);
    // The admin writes a publish-now row with its own id; visitors' rows get one here.
    const id =
      kind === "publish-now"
        ? "id uuid PRIMARY KEY"
        : "id uuid PRIMARY KEY DEFAULT gen_random_uuid()";
    const indexes = outsideIndexes(schemaName, tableName, decl);
    const trigger = quoteIdent(ROW_PENDING_TRIGGER);
    stmts.push(
      [
        `CREATE TABLE IF NOT EXISTS ${fqTable} (`,
        `  ${[id, ...declared, ...host].join(",\n  ")}`,
        ");",
        ...[...declared, ...host].map(
          (def) => `ALTER TABLE ${fqTable} ADD COLUMN IF NOT EXISTS ${def};`,
        ),
        dropUndeclaredColumns(schemaName, tableName, [
          ...columns,
          ...(kind === "publish-now" ? [] : ["created_at"]),
        ]),
        kind === "both"
          ? `CREATE OR REPLACE TRIGGER ${trigger} BEFORE UPDATE ON ${fqTable} FOR EACH ROW EXECUTE FUNCTION public.${quoteIdent(PLUGIN_ROW_PENDING_FUNCTION)}();`
          : `DROP TRIGGER IF EXISTS ${trigger} ON ${fqTable};`,
        `ALTER TABLE ${fqTable} ENABLE ROW LEVEL SECURITY;`,
        `ALTER TABLE ${fqTable} FORCE  ROW LEVEL SECURITY;`,
        pluginScopePolicy(fqTable, `${schemaName}_${tableName}_plugin_scope`, opts.pluginId),
        ...visitorGrants(target, fqTable, decl),
        ...indexes.map((ix) => ix.sql),
        dropStaleIndexes(schemaName, tableName, indexes),
      ].join("\n"),
    );
  }
  return { schemaName, sql: stmts.join("\n\n") };
}
