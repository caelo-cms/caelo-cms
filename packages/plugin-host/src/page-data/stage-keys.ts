// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 with Fast Stage (#1878, #1880) — how an incremental Stage
 * follows declared page data (docs/plugin-page-data.md, docs/dev/build-record.md).
 * Both sides of one mapping live here, so they cannot drift apart:
 *
 * - **What a page read** ({@link pageDataReadKeys}), recorded with the
 *   page's build: per declared source it shows, `pluginSource:<plugin>/<source>`
 *   and the key its rows were read by, `pluginSourceKey:…/page:<page>` (a
 *   page key, and a group key's lookup of the page's own rows) and
 *   `…/group:<group>` (the page's language group); the plugin's
 *   configuration when the source depends on it (`when`, a configuration
 *   source: `pluginTable:<plugin>/caelo_config`); and every page its entries
 *   link (`target:<page>`).
 * - **What a change names** ({@link declaredSourceChangeKeys}), when the
 *   Stage's change consumer drains the journal: it reads the key columns of
 *   the changed rows of a source's table as they are now and names the same
 *   keys, so a changed row reaches only the pages that show it. A change
 *   whose earlier key the row cannot show (a row deleted for good, an update
 *   of a key column, a statement the journal records as whole rows) names
 *   `pluginSource:` instead, which reaches every page that shows the source;
 *   so does every change of a site-keyed source. A row of the staging
 *   environment names nothing: a build reads live rows only. An update of
 *   only columns no source of the table reads (#1880: not its key, filter,
 *   order or fields) names nothing either: a translation's status changes
 *   no language switcher.
 * - **What an import's release names** ({@link stampedImportKeys}): a Stage
 *   that stamps an import, or its undo, or takes the stamp over, shows its
 *   rows from then on, or no longer, though no row of them changed since the
 *   last Stage (docs/data-imports.md). The rows' keys are read the same way;
 *   an undone import whose rows are gone names `pluginSource:` (its delete
 *   did too).
 *
 * No plugin code runs: declarations and rows are core's to read.
 */

import { tableHasEnvironment } from "@caelo-cms/plugin-sdk";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import { pluginTableKey, type ReadKey, readKey } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { loadedPlugins } from "../dispatch.js";
import { unseenColumnsOffForTest } from "../render-read-changes.js";
import { type DeclaredSourceBinding, needsConfig } from "./declarations.js";
import type { DeclaredSourcesRead } from "./read.js";
import { pluginTableSchema } from "./read.js";
import { activePageDataSources } from "./registry.js";

/** The host table every plugin's configuration lives in (config-handle.ts). */
const CONFIG_TABLE = "caelo_config";

/**
 * The read keys of the declared sources one page shows.
 *
 * @param shown - the names of the declared sources the page shows
 * @param read - the batch's read, for the page's key values and linked pages
 */
export function pageDataReadKeys(
  pageId: string,
  shown: Iterable<string>,
  uses: ReadonlyMap<string, DeclaredSourceBinding>,
  read: Pick<DeclaredSourcesRead, "keys" | "linked">,
): ReadKey[] {
  const out = new Set<ReadKey>();
  const keys = read.keys.get(pageId) ?? {};
  for (const name of shown) {
    const use = uses.get(name);
    if (use === undefined) continue;
    out.add(readKey.pluginSource(use.pluginId, name));
    for (const linked of read.linked.get(pageId)?.get(name) ?? []) out.add(readKey.target(linked));
    if (needsConfig(use)) out.add(pluginTableKey(use.pluginId, CONFIG_TABLE));
    const from = use.source.from;
    if (!("table" in from) || from.key === "site") continue;
    out.add(readKey.pluginSourceKey(use.pluginId, name, "page", pageId));
    const group = keys[name];
    if ("group" in from.key && typeof group === "string")
      out.add(readKey.pluginSourceKey(use.pluginId, name, "group", group));
  }
  return [...out].sort();
}

/** One journal row of a plugin table, as far as the mapping reads it. */
export interface DeclaredSourceChange {
  /** The physical table, `plugin_<slug>.<table>`. */
  readonly table: string;
  /** The plugin the table belongs to. */
  readonly pluginId: string | null;
  readonly rowId: string;
  readonly op: "insert" | "update" | "delete" | "truncate";
  /** Columns an update changed; null = every column. */
  readonly changedColumns: readonly string[] | null;
}

/** The running table sources by the physical table they read. */
function tableSources(): Map<string, DeclaredSourceBinding[]> {
  const out = new Map<string, DeclaredSourceBinding[]>();
  for (const b of activePageDataSources()) {
    if (!("table" in b.source.from)) continue;
    const key = `${pluginTableSchema(b.pluginSlug)}.${b.source.from.table}`;
    out.set(key, [...(out.get(key) ?? []), b]);
  }
  return out;
}

/** Host columns that decide whether a row is read at all (private-storage.ts). */
const SOURCE_HOST_COLUMNS = ["caelo_deleted_at", "caelo_chat_branch_id", "caelo_import_id"];

/**
 * The columns a declared source reads of its table: its key, filter, order
 * and field columns, the host's `id` (the last tie-break), `environment`
 * (a build reads live rows) and the host's visibility columns.
 */
function sourceColumns(b: DeclaredSourceBinding): Set<string> {
  const out = new Set<string>(["id", "environment", ...SOURCE_HOST_COLUMNS]);
  const from = b.source.from;
  if (!("table" in from)) return out;
  if (from.key !== "site") {
    out.add(from.key.page);
    if ("group" in from.key) out.add(from.key.group);
  }
  for (const c of Object.keys(from.where ?? {})) out.add(c);
  for (const o of from.order) out.add(o.column);
  for (const f of Object.values(b.source.fields)) {
    if ("column" in f) out.add(f.column);
    else if ("pageLink" in f) out.add(f.pageLink);
    else out.add(f.isCurrentPage);
  }
  return out;
}

/** The key columns of a page- or group-keyed source. */
function keyColumnsOf(b: DeclaredSourceBinding): { page: string; group: string | null } | null {
  const from = b.source.from;
  if (!("table" in from) || from.key === "site") return null;
  return "group" in from.key
    ? { page: from.key.page, group: from.key.group }
    : { page: from.key.page, group: null };
}

/** A plain SQL identifier, quoted (declarations are checked; a bad one is a host bug). */
function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new Error(`page data: "${name}" is not a plain identifier`);
  }
  return `"${name}"`;
}

/** Whether the row as it is now still holds the key it held before the change. */
function keyKnown(change: DeclaredSourceChange, keyColumns: ReadonlySet<string>): boolean {
  if (change.op === "insert") return true;
  if (change.op !== "update" || change.changedColumns === null) return false;
  return !change.changedColumns.some((c) => keyColumns.has(c));
}

/**
 * The read keys the changes of declared sources' tables name (see the file
 * header). Changes of other tables name nothing here. A change of a plugin
 * this process has not loaded names a full build (`full:<cause>`): which
 * sources its tables feed is the loaded declaration's to say, and a page
 * that shows one must not be kept on a guess.
 */
export async function declaredSourceChangeKeys(
  tx: TransactionRunner,
  changes: readonly DeclaredSourceChange[],
): Promise<ReadKey[]> {
  const sources = tableSources();
  const byTable = new Map<string, DeclaredSourceChange[]>();
  const out = new Set<ReadKey>();
  for (const c of changes) {
    if (c.pluginId !== null && loadedPlugins.byId(c.pluginId) === undefined) {
      out.add(
        `full:plugin data changed (${c.table}) while its plugin was not loaded in this admin, so its pages cannot be named`,
      );
      continue;
    }
    if (!sources.has(c.table)) continue;
    byTable.set(c.table, [...(byTable.get(c.table) ?? []), c]);
  }
  for (const [table, all] of byTable) {
    const bindings = sources.get(table) ?? [];
    // #1880 — an update of columns no source of the table reads shows on no page.
    const read = new Set(bindings.flatMap((b) => [...sourceColumns(b)]));
    const list = unseenColumnsOffForTest()
      ? all
      : all.filter(
          (c) =>
            c.op !== "update" ||
            c.changedColumns === null ||
            c.changedColumns.some((col) => read.has(col)),
        );
    if (list.length === 0) continue;
    const keyed = bindings.flatMap((b) => {
      const cols = keyColumnsOf(b);
      return cols === null ? [] : [{ b, cols }];
    });
    // Any change of a site-keyed source reaches every page that shows it.
    for (const b of bindings) {
      if (keyColumnsOf(b) === null) out.add(readKey.pluginSource(b.pluginId, b.source.name));
    }
    if (keyed.length === 0) continue;
    const everyReader = (): void => {
      for (const { b } of keyed) out.add(readKey.pluginSource(b.pluginId, b.source.name));
    };
    const keyColumns = new Set(
      keyed.flatMap(({ cols }) => (cols.group === null ? [cols.page] : [cols.page, cols.group])),
    );
    const known = [...new Set(list.filter((c) => keyKnown(c, keyColumns)).map((c) => c.rowId))];
    if (known.length < new Set(list.map((c) => c.rowId)).size) everyReader();
    if (known.length === 0) continue;
    const first = keyed[0] as (typeof keyed)[number];
    const decl = first.b.table;
    const from = first.b.source.from;
    if (decl === null || !("table" in from))
      throw new Error(`page data: source "${first.b.source.name}" has no table`);
    const hasEnvironment = tableHasEnvironment(decl);
    const columns = [...keyColumns].map((c) => `${ident(c)}::text AS ${ident(c)}`).join(", ");
    const fq = sql.raw(`"${pluginTableSchema(first.b.pluginSlug)}".${ident(from.table)}`);
    const rows = await withPluginRows(
      tx,
      first.b.pluginId,
      async () =>
        (await tx.execute(sql`
        SELECT id::text AS id, ${sql.raw(hasEnvironment ? `"environment"` : `'live'`)} AS caelo_env,
               ${sql.raw(columns)}
        FROM ${fq}
        WHERE id = ANY(${uuidArray(known)})
      `)) as unknown as Array<Record<string, string | null>>,
    );
    if (rows.length < known.length) everyReader();
    for (const row of rows) {
      if (row.caelo_env !== "live") continue;
      for (const { b, cols } of keyed) {
        const page = row[cols.page];
        if (typeof page === "string")
          out.add(readKey.pluginSourceKey(b.pluginId, b.source.name, "page", page));
        const group = cols.group === null ? null : row[cols.group];
        if (typeof group === "string")
          out.add(readKey.pluginSourceKey(b.pluginId, b.source.name, "group", group));
      }
    }
  }
  return [...out].sort();
}

/**
 * The imports whose stamp, or undo stamp, names run `runId` (it stamped them
 * or took their stamp over, admin-core `data-imports/release.ts`), with
 * their owning plugin's slug.
 */
export async function stampedImportsOf(
  tx: TransactionRunner,
  runId: string,
): Promise<{ id: string; owner: string }[]> {
  return (await tx.execute(sql`
    SELECT id::text AS id, owner FROM data_imports
    WHERE staged_run_id = ${runId}::uuid OR undo_staged_run_id = ${runId}::uuid
  `)) as unknown as { id: string; owner: string }[];
}

/**
 * The read keys of the imports run `runId` stamped or stamped undone, or
 * whose stamp it took over (at the run's start, admin-core
 * `data-imports/release.ts`): the keys their rows in the owning plugin's
 * declared sources hold (see the file header). `uses` are the build's
 * declared sources.
 */
export async function stampedImportKeys(
  tx: TransactionRunner,
  runId: string,
  uses: readonly DeclaredSourceBinding[],
  /** The run's stamped imports, when the caller read them ({@link stampedImportsOf}). */
  known?: readonly { id: string; owner: string }[],
): Promise<ReadKey[]> {
  if (uses.length === 0) return [];
  const stamped = known ?? (await stampedImportsOf(tx, runId));
  if (stamped.length === 0) return [];
  const out = new Set<ReadKey>();
  for (const b of uses) {
    const imports = stamped.filter((i) => i.owner === b.pluginSlug).map((i) => i.id);
    if (imports.length === 0) continue;
    const cols = keyColumnsOf(b);
    const from = b.source.from;
    if (cols === null || !("table" in from)) {
      if ("table" in from) out.add(readKey.pluginSource(b.pluginId, b.source.name));
      continue;
    }
    const select = [cols.page, ...(cols.group === null ? [] : [cols.group])]
      .map((c) => `${ident(c)}::text AS ${ident(c)}`)
      .join(", ");
    const fq = sql.raw(`"${pluginTableSchema(b.pluginSlug)}".${ident(from.table)}`);
    const rows = await withPluginRows(
      tx,
      b.pluginId,
      async () =>
        (await tx.execute(sql`
        SELECT DISTINCT ${sql.raw(select)} FROM ${fq}
        WHERE "caelo_import_id" = ANY(${uuidArray(imports)})
      `)) as unknown as Array<Record<string, string | null>>,
    );
    // An undone import whose rows are removed already: its delete named
    // every reader, and so does this release.
    if (rows.length === 0) out.add(readKey.pluginSource(b.pluginId, b.source.name));
    for (const row of rows) {
      const page = row[cols.page];
      if (typeof page === "string")
        out.add(readKey.pluginSourceKey(b.pluginId, b.source.name, "page", page));
      const group = cols.group === null ? null : row[cols.group];
      if (typeof group === "string")
        out.add(readKey.pluginSourceKey(b.pluginId, b.source.name, "group", group));
    }
  }
  return [...out].sort();
}

/**
 * Run `read` with the plugin's row security scope set (the plugin tables'
 * policy reads `caelo.plugin_id`), restoring the caller's afterwards.
 */
async function withPluginRows<T>(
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
