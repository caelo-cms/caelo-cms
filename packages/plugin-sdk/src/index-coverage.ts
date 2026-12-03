// SPDX-License-Identifier: MPL-2.0

/**
 * #1292 — the read rule: may a plugin `list()` run, given the table's
 * indexes? (docs/plugin-indexes.md)
 *
 * A filtered read must be driven by one of its filter columns, an
 * unfiltered ordered or `since`/`before` read by its order column or
 * `created_at`; a read with only a `limit` is free. A column drives a read
 * when it is the first column of an index the table has.
 *
 * The rule lives in the SDK because two places apply it and must agree:
 * the host's storage operations (`plugin-host/src/index-coverage.ts`,
 * which reads the indexes from the database catalog), and a plugin's own
 * unit tests ({@link indexCheckedQuery}, which derives them from the
 * manifest the way the emitters build them). #1536 shipped a read the
 * host refuses because the plugin's tests faked `list()` without the
 * rule; a fake that applies it fails the same way the host does.
 */

import {
  automaticIndexColumns,
  normalizePluginIndexes,
  PLUGIN_INDEX_MAX_COLUMNS,
  type PluginIndexes,
  type PluginStorageZone,
} from "./indexes.js";
import {
  columnKind,
  normalizeTableIndexes,
  type PluginTableDecl,
  type PluginTables,
  tableHasDraft,
  tableHasEnvironment,
  tableHasOutsideTwin,
} from "./tables.js";

/** The columns one `list()` reads by. */
export interface ListIndexAccess {
  readonly equals: ReadonlyArray<string>;
  /**
   * The `equals` columns compared with `null` — an `IS NULL`, which a
   * hash index cannot answer (it only supports `=`). Omitted: none.
   */
  readonly isNull?: ReadonlyArray<string>;
  readonly anyOf: ReadonlyArray<string>;
  readonly orderBy: string | null;
  /** `since` or `before` — both range over `created_at`. */
  readonly createdAtRange: boolean;
}

/** Filter keys that are not column filters (`PluginQueryFilter`). */
const FILTER_OPTIONS = new Set([
  "limit",
  "orderBy",
  "orderDir",
  "anyOf",
  "afterId",
  "since",
  "before",
]);

/**
 * The columns a `list()` filter reads by, from the filter as a plugin
 * passes it. The host derives the same from its parsed filter
 * (`listAccessOf`); a host test pins that both agree.
 */
export function listAccessOfFilter(filter: Readonly<Record<string, unknown>>): ListIndexAccess {
  const equals = Object.keys(filter).filter((k) => !FILTER_OPTIONS.has(k));
  const anyOf = filter.anyOf;
  return {
    equals,
    isNull: equals.filter((k) => filter[k] === null),
    anyOf: anyOf !== null && typeof anyOf === "object" ? Object.keys(anyOf) : [],
    orderBy: typeof filter.orderBy === "string" ? filter.orderBy : null,
    createdAtRange: filter.since !== undefined || filter.before !== undefined,
  };
}

/** Does the read filter, order or range at all? (A `limit`-only read needs no index.) */
export function readsByColumn(access: ListIndexAccess): boolean {
  return (
    access.equals.length > 0 ||
    access.anyOf.length > 0 ||
    access.orderBy !== null ||
    access.createdAtRange
  );
}

/** The first columns of a table's indexes: all of them, and the btree ones (which can also deliver an order). */
export interface IndexLeads {
  readonly any: ReadonlySet<string>;
  readonly ordered: ReadonlySet<string>;
}

/**
 * The first columns of the indexes the host builds for one table from the
 * manifest: the primary key `id`, every declared index, and in private
 * storage each `ref:` column and the branch column — the set the
 * database catalog holds after provisioning (`emitIndexes`,
 * `plugin-sandbox/src/schema.ts`).
 */
export function declaredIndexLeads(args: {
  readonly zone: PluginStorageZone;
  readonly columns: Readonly<Record<string, string>>;
  readonly indexes: PluginIndexes | undefined;
  readonly table: string;
}): IndexLeads {
  const any = new Set<string>(["id"]);
  const ordered = new Set<string>(["id"]);
  for (const index of normalizePluginIndexes(args.indexes?.[args.zone]?.[args.table])) {
    const lead = index.columns[0];
    if (lead === undefined) continue;
    any.add(lead);
    if (index.method === "btree") ordered.add(lead);
  }
  const automatic = [
    ...automaticIndexColumns(args.zone, args.columns),
    ...(args.zone === "adminSchema" ? ["caelo_chat_branch_id"] : []),
  ];
  for (const c of automatic) {
    any.add(c);
    ordered.add(c);
  }
  return { any, ordered };
}

/**
 * Why no index can drive this read, or null when one can. The message
 * names the index to declare and where.
 *
 * @param label error prefix, e.g. `plugin_storage.list`
 * @param leads the first columns of the table's indexes; a filter may be
 *   driven by any index, an order only by a btree one
 */
export function listIndexRefusal(args: {
  readonly label: string;
  readonly zone: PluginStorageZone;
  readonly table: string;
  readonly leads: IndexLeads;
  readonly access: ListIndexAccess;
}): string | null {
  const { access } = args;
  const filtered = [...new Set([...access.equals, ...access.anyOf])];
  const ordered = [
    ...(access.createdAtRange ? ["created_at"] : []),
    ...(access.orderBy !== null ? [access.orderBy] : []),
  ].filter((c, i, all) => !filtered.includes(c) && all.indexOf(c) === i);
  // A filtered read must be driven by a filter column: ordering by an
  // indexed column (say `id`, to page) would still walk the whole index
  // and test every row. Only an unfiltered read is driven by its order.
  const driving = filtered.length > 0 ? filtered : ordered;
  if (driving.length === 0) return null;
  // A btree index serves equality, IS NULL and order; a hash index only `=`.
  const isNull = new Set(access.isNull ?? []);
  const usable = (c: string) =>
    filtered.length > 0 && !isNull.has(c) ? args.leads.any.has(c) : args.leads.ordered.has(c);
  if (driving.some(usable)) return null;
  const suggestion = [...filtered, ...ordered].slice(0, PLUGIN_INDEX_MAX_COLUMNS);
  return (
    `${args.label}: no index covers this read of "${args.table}" (it ${filtered.length > 0 ? "filters" : "orders"} by ${driving.join(", ")}). ` +
    `Declare one in the plugin's manifest — indexes: { ${args.zone}: { ${args.table}: [${JSON.stringify(suggestion)}] } } — ` +
    "and ship it as a new version. A filtered read needs an index whose first column is one of its filter columns; an unfiltered ordered or since/before read one led by its order column (created_at for since/before). id" +
    (args.zone === "adminSchema" ? " and ref: columns are" : " is") +
    " indexed automatically."
  );
}

/**
 * Epic #1893 — the first columns of the indexes the host builds on a
 * format-2 table's admin twin (`adminTablesFromSpec`,
 * `plugin-sandbox/src/tables-schema.ts`): `id`, every declared index that
 * is not `outside`, `(environment, created_at)` on a table with an
 * environment, each `ref:` column, `caelo_import_id`, and the branch
 * column (a table with a draft) or `caelo_deleted_at` (without). The
 * indexes of declared list sources are left out: a test that reads by a
 * source's key alone is stricter than the host, never looser.
 */
export function tableIndexLeads(decl: PluginTableDecl): IndexLeads {
  const any = new Set<string>(["id"]);
  const ordered = new Set<string>(["id"]);
  const add = (column: string, btree: boolean) => {
    any.add(column);
    if (btree) ordered.add(column);
  };
  for (const index of normalizeTableIndexes(decl.indexes)) {
    const lead = index.columns[0];
    if (lead !== undefined && !index.outside) add(lead, index.method === "btree");
  }
  if (tableHasEnvironment(decl)) add("environment", true);
  for (const [column, spec] of Object.entries(decl.columns))
    if (columnKind(spec) === "ref") add(column, true);
  add("caelo_import_id", true);
  add(tableHasDraft(decl) ? "caelo_chat_branch_id" : "caelo_deleted_at", true);
  return { any, ordered };
}

/**
 * Epic #1893 — the first columns of the indexes on a format-2 table's
 * outside twin, which a visitor call reads (`outsideTablesFromSpec`): `id`
 * and every `outside` index. The pending and claim indexes serve the
 * collect, never a visitor's read, and are left out.
 */
export function outsideTableIndexLeads(decl: PluginTableDecl): IndexLeads {
  const any = new Set<string>(["id"]);
  const ordered = new Set<string>(["id"]);
  for (const index of normalizeTableIndexes(decl.indexes)) {
    const lead = index.columns[0];
    if (lead === undefined || !index.outside) continue;
    any.add(lead);
    if (index.method === "btree") ordered.add(lead);
  }
  return { any, ordered };
}

/** The keys of a list filter that name no column. */
const LIST_RESERVED_KEYS: ReadonlySet<string> = new Set([
  "limit",
  "orderBy",
  "orderDir",
  "since",
  "before",
  "anyOf",
  "afterId",
]);

/** The parts of a plugin definition the read rule needs. */
export interface IndexedStorageManifest {
  readonly schema: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly adminSchema?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly indexes?: PluginIndexes;
  /** Manifest format 2: the plugin's tables (zone `"tables"`). */
  readonly tables?: PluginTables;
}

/**
 * For a plugin's unit tests: `inner` (a fake `ctx.query` or
 * `ctx.adminQuery`) with the host's read rule in front of `list()` and
 * of `upsert()`, whose key the host reads the same way (#1659). A read no
 * index of the manifest can drive throws the message the host's storage
 * operation fails with, so a test that reaches the read fails before the
 * plugin ships (#1536). Other methods pass through.
 *
 * A plugin of manifest format 2 passes the zone `"tables"` for its
 * `ctx.adminQuery`, which reads every one of its `tables`
 * ({@link tableIndexLeads}), and `"outside"` for a visitor call's
 * `ctx.query`, which reads the outside twins ({@link outsideTableIndexLeads}).
 *
 * @example
 * ```ts
 * import plugin from "./index.js";
 * const q = indexCheckedQuery(plugin, "adminSchema", { list: async () => rows });
 * const t = indexCheckedQuery(plugin, "tables", { list: async () => rows }); // format 2
 * ```
 */
export function indexCheckedQuery<Q extends { list: (...args: never[]) => Promise<unknown> }>(
  manifest: IndexedStorageManifest,
  zone: PluginStorageZone | "tables" | "outside",
  inner: Q,
): Q {
  const family =
    zone === "schema" || zone === "outside" ? "plugin_public_storage" : "plugin_storage";
  /**
   * The host's column rule for `ctx.adminQuery.list` on a format-2 table:
   * a filter names declared columns, `created_at` and (on a table with
   * live and staging rows) `environment`; `id` only inside `anyOf` and as
   * `orderBy` (one row by id: `readByKeys(table, "id", [id])`).
   */
  const checkAdminColumns = (
    label: string,
    table: string,
    filter: Readonly<Record<string, unknown>>,
  ) => {
    const decl = manifest.tables?.[table];
    if (!decl) return;
    const columns = new Set([
      ...Object.keys(decl.columns),
      "created_at",
      ...(tableHasEnvironment(decl) ? ["environment"] : []),
    ]);
    const refuse = (column: string) => {
      throw new Error(
        `${label}: column "${column}" not declared in tables.${table}${column === "id" ? ' (one row by id: readByKeys(table, "id", [id]))' : ""}`,
      );
    };
    for (const [key, value] of Object.entries(filter)) {
      if (key === "anyOf" && value !== null && typeof value === "object") {
        for (const c of Object.keys(value)) if (c !== "id" && !columns.has(c)) refuse(c);
      } else if (key === "orderBy") {
        if (value !== "id" && !columns.has(String(value))) refuse(String(value));
      } else if (!LIST_RESERVED_KEYS.has(key) && !columns.has(key)) refuse(key);
    }
  };
  const leadsOf = (label: string, table: string): IndexLeads => {
    if (zone === "tables" || zone === "outside") {
      const decl = manifest.tables?.[table];
      if (!decl || (zone === "outside" && !tableHasOutsideTwin(decl)))
        throw new Error(
          `${label}: table "${table}" is not declared in tables${zone === "outside" ? " with an outside twin" : ""}`,
        );
      return zone === "tables" ? tableIndexLeads(decl) : outsideTableIndexLeads(decl);
    }
    const columns = (zone === "schema" ? manifest.schema : (manifest.adminSchema ?? {}))[table];
    if (!columns) throw new Error(`${label}: table "${table}" is not declared in ${zone}`);
    return declaredIndexLeads({ zone, columns, indexes: manifest.indexes, table });
  };
  const check = (label: string, table: string, filter: Readonly<Record<string, unknown>>) => {
    if (zone === "tables") checkAdminColumns(label, table, filter);
    const leads = leadsOf(label, table);
    const access = listAccessOfFilter(filter);
    if (readsByColumn(access)) {
      const refusal = listIndexRefusal({
        label,
        // The host words a format-2 refusal as the zone its handle reaches.
        zone: zone === "tables" ? "adminSchema" : zone === "outside" ? "schema" : zone,
        table,
        leads,
        access,
      });
      if (refusal) throw new Error(refusal);
    }
  };
  const list = async (table: string, filter: Readonly<Record<string, unknown>> = {}) => {
    check(`${family}.list`, table, filter);
    return (inner.list as unknown as (t: string, f: unknown) => Promise<unknown>)(table, filter);
  };
  const innerUpsert = (inner as { upsert?: unknown }).upsert;
  if (typeof innerUpsert !== "function") return { ...inner, list } as unknown as Q;
  const upsert = async (
    table: string,
    key: Readonly<Record<string, unknown>>,
    ...rest: unknown[]
  ) => {
    check(`${family}.upsert`, table, key);
    return (innerUpsert as (t: string, k: unknown, ...r: unknown[]) => Promise<unknown>)(
      table,
      key,
      ...rest,
    );
  };
  return { ...inner, list, upsert } as unknown as Q;
}
