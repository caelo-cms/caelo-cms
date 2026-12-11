// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — what a changed row of a plugin table names for the Stage, when a
 * render point declares it reads that table (`renderOwnRows`,
 * render-own-rows.ts). The other half of the mapping a page's build
 * recorded: a page that read the rows of `page_variants` whose `group_id`
 * is G holds `pluginRow:<plugin>/page_variants/group_id=G`, and a changed
 * row of that table names the same key from the value it holds now, so it
 * builds the pages that read it and no other.
 *
 * - **Key known** (an insert, an update of no key column): the row's key
 *   columns as they are now name `pluginRow:` keys — by page, group,
 *   language, fixed key (`=`), key prefix (`^`) or list address (`@`). A
 *   table read by keys the call finds itself (`byKey`) is recorded whole
 *   and followed by its table key.
 * - **Key unknown** (a delete, an update of a key column or of every
 *   column, a truncate, a row gone by the time of the drain): the earlier
 *   key cannot be read, so the change names `pluginReaders:<plugin>/<table>`,
 *   which every page that read the table by any key holds.
 * - **Columns no point sees** (`renderVisibleColumns`: the declaration's
 *   `columns`, the point's key columns, `id` and `created_at`): an update
 *   of only those names no row key, and its table key is not named either
 *   (`renderUnseenChanges`, used by the Stage's drain) when every render
 *   point the plugin answers declares its reads, so no undeclared read
 *   could see the column. A translation's status or fingerprint reaches no
 *   page that way.
 * - **A kind without proof** (`PRECISE_RENDER_READS`): the change builds
 *   every page and names the kind.
 *
 * A whole table read (`tables`, `distinct`) is followed by the table's own
 * key (`pluginTable:`), which every change names (`changeKeys`) but an
 * update of columns no point sees. A row of
 * any environment names its keys: a declared read takes the rows of every
 * environment a collected table holds. No plugin code runs: declarations
 * and rows are core's to read.
 */

import {
  isDeclaredSource,
  type RenderOwnRowsPoint,
  type RenderOwnRowsSpec,
  renderColumnKind,
  renderKeyText,
  renderVisibleColumns,
} from "@caelo-cms/plugin-sdk";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  listAddressUnit,
  PRECISE_RENDER_READS,
  pluginTableKey,
  type ReadKey,
  type RenderReadKind,
  readKey,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { type LoadedPlugin, loadedPlugins } from "./dispatch.js";
import { pluginTableSchema } from "./page-data/read.js";
import type { DeclaredSourceChange } from "./page-data/stage-keys.js";

/** One way a render point reads a key column of a table. */
interface KeyRead {
  readonly column: string;
  readonly kind: RenderReadKind;
  /** `value`: the fixed keys; `prefix`: the key prefix. */
  readonly values?: readonly string[];
  readonly prefix?: string;
}

/** What the running plugins' render points read of one physical table. */
interface TableReads {
  readonly plugin: LoadedPlugin;
  readonly table: string;
  readonly keys: KeyRead[];
  /** Kinds the table is read by (whole tables included), for the proof check. */
  readonly kinds: Set<RenderReadKind>;
  /** The columns some point sees (`renderVisibleColumns`); null when a point sees every column. */
  visible: Set<string> | null;
  /** Where the reads are declared, for a cause. */
  readonly points: Set<string>;
}

/** Every declared read of the running plugins, by physical table `plugin_<slug>.<table>`. */
function declaredTableReads(): Map<string, TableReads> {
  const out = new Map<string, TableReads>();
  for (const plugin of loadedPlugins.all()) {
    for (const [point, s] of Object.entries(plugin.definition.renderOwnRows ?? {})) {
      const spec = s as RenderOwnRowsSpec | undefined;
      if (spec === undefined) continue;
      const of = (table: string): TableReads => {
        const key = `${pluginTableSchema(plugin.slug)}.${table}`;
        let t = out.get(key);
        if (t === undefined) {
          t = {
            plugin,
            table,
            keys: [],
            kinds: new Set(),
            visible: new Set(),
            points: new Set(),
          };
          out.set(key, t);
        }
        if (!t.points.has(point)) {
          t.points.add(point);
          const cols = renderVisibleColumns(spec, table);
          if (cols === null) t.visible = null;
          else if (t.visible !== null) for (const c of cols) t.visible.add(c);
        }
        return t;
      };
      const keyed = (table: string, read: KeyRead) => {
        const t = of(table);
        t.keys.push(read);
        t.kinds.add(read.kind);
      };
      for (const b of spec.byItem ?? []) {
        keyed(b.table, { column: b.key, kind: "page" });
        if (b.group !== undefined) keyed(b.table, { column: b.group, kind: "group" });
      }
      for (const b of spec.byLanguage ?? []) keyed(b.table, { column: b.column, kind: "language" });
      for (const v of spec.byValue ?? []) {
        if (v.prefix !== undefined)
          keyed(v.table, { column: v.column, kind: "prefix", prefix: v.prefix });
        else {
          // A uuid or reference key as PostgreSQL writes it (lowercase), as
          // the render read and recorded it.
          const kind = renderColumnKind(plugin.definition.tables?.[v.table]?.columns, v.column);
          const values = (v.equals ?? []).map((e) => renderKeyText(kind, e));
          keyed(v.table, { column: v.column, kind: "value", values });
        }
      }
      // A table read by keys the call finds itself is recorded whole (its
      // keys depend on which pages shared the call), list addresses by unit.
      for (const b of spec.byKey ?? []) {
        if (b.as === "address") keyed(b.table, { column: b.column, kind: "address" });
        else of(b.table).kinds.add("table");
      }
      for (const t of spec.tables ?? []) of(t).kinds.add("table");
      for (const d of spec.distinct ?? []) of(d.table).kinds.add("table");
    }
  }
  return out;
}

/**
 * Whether update `c` changed only columns no render point of the table
 * sees (`TableReads.visible`). The host's own visibility columns always
 * count: a soft delete or a move between branches is an update of them
 * alone.
 */
function unseenBy(t: TableReads, c: DeclaredSourceChange): boolean {
  const visible = t.visible;
  if (c.op !== "update" || c.changedColumns === null || visible === null) return false;
  return !c.changedColumns.some((col) => visible.has(col) || HOST_VISIBILITY_COLUMNS.has(col));
}

/**
 * Whether every render point `plugin` answers declares what it reads. An
 * undeclared point (and the build data, which has no declaration) reads
 * its tables as a whole, every column (render-reads.ts), so a change of any
 * column of them must reach its pages.
 */
export function rendersOnlyDeclared(plugin: LoadedPlugin): boolean {
  const def = plugin.definition;
  const declared = def.renderOwnRows ?? {};
  const answered: [RenderOwnRowsPoint, boolean][] = [
    ["deferrals", def.deferralsOperation !== undefined],
    [
      "listSources",
      def.listSourcesOperation !== undefined &&
        (def.listSources ?? []).some((s) => !isDeclaredSource(s)),
    ],
    ["contributions", def.contributionsOperation !== undefined],
    ["contentVariants", def.contentVariantsOperation !== undefined],
    ["linkResolve", def.linkResolveOperation !== undefined],
    ["listResolve", def.listResolveOperation !== undefined],
    ["shareImages", def.shareImagesOperation !== undefined],
    ["structuredData", def.structuredDataOperation !== undefined],
    ["sitemapEntries", def.sitemapEntriesOperation !== undefined],
    // Annotated by the plugin's code; declared URL tables core reads itself
    // (mayHoldBackTableKey).
    ["urlAnnotations", def.urlAnnotationsOperation !== undefined],
  ];
  if (def.buildDataOperation !== undefined) return false;
  return answered.every(([point, answers]) => !answers || declared[point] !== undefined);
}

/**
 * Whether the Stage may hold back the table key of `table` for an update
 * of columns no render point sees: every render point of the plugin
 * declares its reads ({@link rendersOnlyDeclared}), and core does not read
 * the table itself outside a render point. Core reads a plugin's declared
 * URL tables (`urlTables`, url-tables.ts) to compose every page's address,
 * every column, noted for the plugin as a whole: a change of their host or
 * path segment must reach every page through the table key.
 */
export function mayHoldBackTableKey(plugin: LoadedPlugin, table: string): boolean {
  const url = plugin.definition.urlTables;
  if (url !== undefined && (url.pages.table === table || url.values.table === table)) return false;
  return rendersOnlyDeclared(plugin);
}

/**
 * #1880 — the plugin table changes whose table key (`pluginTable:`, what
 * `changeKeys` names for every change) reaches no page: updates of columns
 * no render point of the table sees, of a table only declared render
 * points read ({@link mayHoldBackTableKey}). The Stage's drain names
 * nothing for them. (Declared
 * page data follows its own columns, `declaredSourceChangeKeys`.)
 */
export function renderUnseenChanges(
  changes: readonly DeclaredSourceChange[],
): Set<DeclaredSourceChange> {
  const out = new Set<DeclaredSourceChange>();
  if (unseenOffForTest) return out;
  const reads = declaredTableReads();
  const may = new Map<string, boolean>();
  for (const c of changes) {
    const t = reads.get(c.table);
    if (t === undefined || !unseenBy(t, c)) continue;
    let held = may.get(c.table);
    if (held === undefined) {
      held = mayHoldBackTableKey(t.plugin, t.table);
      may.set(c.table, held);
    }
    if (held) out.add(c);
  }
  return out;
}

/**
 * The plugin oracle's negative control for unseen columns: true makes every
 * update reach the pages that read its table (or show it as page data), as
 * before columns were followed. False everywhere but in that test.
 */
let unseenOffForTest = false;

/** Switch the unseen-columns rule off for the oracle's negative control. */
export function setUnseenColumnsOffForTest(off: boolean): void {
  unseenOffForTest = off;
}

/** Whether the oracle's negative control switched the unseen-columns rule off. */
export function unseenColumnsOffForTest(): boolean {
  return unseenOffForTest;
}

/** A plain SQL identifier, quoted (declarations are checked; a bad one is a host bug). */
function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new Error(`render reads: "${name}" is not a plain identifier`);
  }
  return `"${name}"`;
}

/** The keys a key column's value names, for one way of reading it. */
function keysOfValue(pid: string, table: string, read: KeyRead, value: string): ReadKey[] {
  switch (read.kind) {
    case "value":
      return read.values?.includes(value)
        ? [readKey.pluginRow(pid, table, read.column, value)]
        : [];
    case "prefix":
      return read.prefix !== undefined && value.startsWith(read.prefix)
        ? [readKey.pluginRowPrefix(pid, table, read.column, read.prefix)]
        : [];
    case "address": {
      const unit = listAddressUnit(value);
      return unit === null
        ? [readKey.pluginReaders(pid, table)]
        : [readKey.pluginRowUnit(pid, table, read.column, unit)];
    }
    default:
      return [readKey.pluginRow(pid, table, read.column, value)];
  }
}

/**
 * The read keys the changes of tables render points declare name (see the
 * file header). Changes of other tables name nothing here; a change of a
 * plugin this process has not loaded is `declaredSourceChangeKeys`'s
 * (it names a full build).
 */
export async function renderReadChangeKeys(
  tx: TransactionRunner,
  changes: readonly DeclaredSourceChange[],
  /** The proven kinds ({@link PRECISE_RENDER_READS}); a test names an unproven one. */
  proofs: Readonly<Record<RenderReadKind, readonly string[]>> = PRECISE_RENDER_READS,
): Promise<ReadKey[]> {
  const reads = declaredTableReads();
  const out = new Set<ReadKey>();
  const byTable = new Map<string, DeclaredSourceChange[]>();
  for (const c of changes) {
    if (!reads.has(c.table)) continue;
    const list = byTable.get(c.table);
    if (list) list.push(c);
    else byTable.set(c.table, [c]);
  }
  for (const [physical, list] of byTable) {
    const t = reads.get(physical) as TableReads;
    const pid = t.plugin.pluginId;
    const unproven = [...t.kinds].filter((k) => (proofs[k] ?? []).length === 0);
    if (unproven.length > 0) {
      out.add(
        `full:the ${t.plugin.slug} plugin's ${[...t.points].sort().join(", ")} reads its ${t.table} rows by ${unproven.sort().join(", ")}, which a Stage does not yet follow page by page`,
      );
      continue;
    }
    if (t.keys.length === 0) continue;
    const keyColumns = new Set(t.keys.map((k) => k.column));
    // The oracle's negative control: one kind's mapping switched off.
    const mapped = t.keys.filter((k) => k.kind !== mappingOffForTest);
    const known: string[] = [];
    for (const c of list) {
      if (c.op === "truncate") {
        out.add(readKey.pluginReaders(pid, t.table));
        continue;
      }
      // Only columns no point sees: no page shows the change.
      if (unseenBy(t, c)) continue;
      const keyKnown =
        c.op === "insert" ||
        (c.op === "update" &&
          c.changedColumns !== null &&
          !c.changedColumns.some((col) => keyColumns.has(col)));
      if (keyKnown) known.push(c.rowId);
      else out.add(readKey.pluginReaders(pid, t.table));
    }
    const ids = [...new Set(known)];
    if (ids.length === 0) continue;
    const columns = [...keyColumns].map((c) => `${ident(c)}::text AS ${ident(c)}`).join(", ");
    const fq = sql.raw(`"${pluginTableSchema(t.plugin.slug)}".${ident(t.table)}`);
    // Every environment's rows: a declared read hands the render the rows
    // of every environment a collected table holds (renderOwnRowsFor reads
    // by key alone), so a change of any of them reaches its readers.
    const rows = await withPluginScope(
      tx,
      pid,
      async () =>
        (await tx.execute(sql`
          SELECT id::text AS id, ${sql.raw(columns)}
          FROM ${fq}
          WHERE id = ANY(${uuidArray(ids)})
        `)) as unknown as Array<Record<string, string | null>>,
    );
    // A row gone since its change (deleted in a later transaction) names
    // the key it held then, which it no longer shows: every reader.
    if (rows.length < ids.length) out.add(readKey.pluginReaders(pid, t.table));
    // Key columns compare as text (the manifest check, RENDER_KEY_KINDS):
    // a changed row's key text is the text a read recorded.
    for (const row of rows) {
      for (const k of mapped) {
        // A null key is the value a read named as null (the gate notes
        // `String(null)`), so its readers follow the row too.
        const value = row[k.column] ?? "null";
        if (typeof value !== "string") continue;
        for (const key of keysOfValue(pid, t.table, k, value)) out.add(key);
      }
    }
  }
  return [...out].sort();
}

/**
 * The plugin oracle's negative controls (incremental-stage-plugins
 * integration test): one kind's mapping switched off, so the test can show
 * that its proof fails without it, that the proof's change reaches pages
 * by that kind and no other. Null everywhere but in that test.
 */
let mappingOffForTest: RenderReadKind | null = null;

/** Switch one kind's mapping off for the oracle's negative control (null: every kind maps). */
export function setRenderReadMappingOffForTest(kind: RenderReadKind | null): void {
  mappingOffForTest = kind;
}

/**
 * The drain's keys without the whole-table keys of tables a render point
 * reads whole, while the oracle's negative control switches `table` off
 * (the journal names `pluginTable:` for every change, journal-keys.ts).
 * Every other time it changes nothing.
 */
export function withoutRenderReadMappingOff(keys: Set<ReadKey>): void {
  if (mappingOffForTest !== "table") return;
  for (const t of declaredTableReads().values())
    if (t.kinds.has("table")) keys.delete(pluginTableKey(t.plugin.pluginId, t.table));
}

/** The host columns that decide whether a row is seen at all (private-storage.ts). */
const HOST_VISIBILITY_COLUMNS: ReadonlySet<string> = new Set([
  "caelo_deleted_at",
  "caelo_chat_branch_id",
  "caelo_import_id",
]);

/**
 * Run `read` with the plugin's row security scope set (the plugin tables'
 * policy reads `caelo.plugin_id`), restoring the caller's afterwards.
 */
async function withPluginScope<T>(
  tx: TransactionRunner,
  pluginId: string,
  read: () => Promise<T>,
): Promise<T> {
  const prev = (await tx.execute(
    sql`SELECT coalesce(current_setting('caelo.plugin_id', true), '') AS v`,
  )) as unknown as { v: string }[];
  await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${pluginId}, true)`);
  try {
    return await read();
  } finally {
    await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${prev[0]?.v ?? ""}, true)`);
  }
}

/** An import a Stage's run stamped (or stamped undone), by its owning plugin's slug. */
export interface StampedImport {
  readonly id: string;
  readonly owner: string;
}

/**
 * #1880 — the read keys the imports a Stage's run stamped (or stamped
 * undone) name in the tables render points declare: an import is released
 * by its stamp, not by a row change since the last Stage, so the drain
 * named nothing for it (stage-keys.ts `stampedImportKeys` does the same for
 * declared sources). Its rows name their keys as inserted rows do; an
 * import whose rows are gone (undone) names every reader of the table. A
 * whole-table read follows the table's own key.
 */
export async function stampedImportRenderKeys(
  tx: TransactionRunner,
  imports: readonly StampedImport[],
): Promise<ReadKey[]> {
  if (imports.length === 0) return [];
  const out = new Set<ReadKey>();
  for (const [physical, t] of declaredTableReads()) {
    const ids = imports.filter((i) => i.owner === t.plugin.slug).map((i) => i.id);
    if (ids.length === 0) continue;
    const pid = t.plugin.pluginId;
    const fq = sql.raw(`"${pluginTableSchema(t.plugin.slug)}".${ident(t.table)}`);
    const rows = await withPluginScope(
      tx,
      pid,
      async () =>
        (await tx.execute(sql`
          SELECT id::text AS id FROM ${fq} WHERE "caelo_import_id" = ANY(${uuidArray(ids)})
        `)) as unknown as { id: string }[],
    );
    out.add(pluginTableKey(pid, t.table));
    if (rows.length === 0) {
      out.add(readKey.pluginReaders(pid, t.table));
      continue;
    }
    const inserted = rows.map((r) => ({
      table: physical,
      pluginId: pid,
      rowId: r.id,
      op: "insert" as const,
      changedColumns: null,
    }));
    for (const k of await renderReadChangeKeys(tx, inserted)) out.add(k);
  }
  return [...out].sort();
}

/**
 * #1880 — how the running plugins' render points read each table, by
 * physical table (`plugin_<slug>.<table>`): the kinds a change of it is
 * followed by. The plugin oracle checks with it that a precise kind's proof
 * changed a table read that way (`PRECISE_RENDER_READS`).
 */
export function renderReadKindsByTable(): Map<string, RenderReadKind[]> {
  return new Map([...declaredTableReads()].map(([t, r]) => [t, [...r.kinds].sort()]));
}
