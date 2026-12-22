// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 3), #1880 — a render point's declared reads
 * (`renderOwnRows`, docs/content-feed.md "Own rows with a render chunk").
 *
 * A render point asks a plugin about a chunk of items (the pages of a head
 * call, the modules of a deferrals call). A point that declares its reads
 * gets them with the call: Caelo reads them once per chunk, on the render's
 * branch, as the plugin — the rows keyed to the chunk's items and their
 * groups (one read per table and key), the rows of each page's language,
 * rows of fixed keys, small tables whole, distinct values — and passes them
 * as `args.ownRows` with what they cover (`args.ownRowsCover`) and
 * `args.distinct`.
 *
 * It also works out what each item's answer depends on, page by page
 * ({@link DeclaredRenderCall.keysOf}): the build record keeps those keys,
 * and the Stage's drain names the same keys for a changed row
 * (`render-read-changes.ts`), so the row builds only the pages that read
 * it. While the call runs, its invocation carries a gate
 * (`render-gate.ts`): every other storage read and every undeclared core
 * read is refused, for a shipped and a sandboxed plugin alike.
 */

import {
  BULK_KEYS_MAX,
  type ContentFeedRow,
  LIST_UNIT_KINDS,
  type ListUnitKind,
  type PluginInvocation,
  type PluginTableDecl,
  RENDER_OWN_ROWS_BYTES,
  RENDER_OWN_ROWS_POINTS,
  type RenderOwnRows,
  type RenderOwnRowsPoint,
  type RenderOwnRowsSpec,
  type RenderRowsCover,
  renderColumnKind,
  renderCorePages,
  renderDistinctKey,
  renderKeyText,
  renderVisibleColumns,
  renderVisibleRow,
} from "@caelo-cms/plugin-sdk";
import { joinHeldTransaction } from "@caelo-cms/query-api";
import { pluginTableKey, RENDER_CORE_READS, type ReadKey, readKey } from "@caelo-cms/shared";
import { BULK_READ_PAGE } from "./bulk-storage.js";
import {
  DECLARED_ROWS_WIRE_BYTES,
  jsonWireBytes,
  PLUGIN_CALL_ARGS_BYTES,
} from "./call-wire-budget.js";
import { hostAdminQueryFor } from "./capabilities.js";
import { readAllWithin } from "./content-feed/reader.js";
import {
  hostInfra,
  type LoadedPlugin,
  loadedPlugins,
  type RenderScope,
  renderInvocation,
} from "./dispatch.js";
import {
  type RenderGate,
  type RenderGateScope,
  renderGate,
  withRenderGate,
} from "./render-gate.js";
import { type ByValue, deepFrozen, passRows } from "./render-pass.js";
import { storageColumnType } from "./tables/definition.js";

/**
 * The kinds `renderRowsQuery` compares a table's columns by: as the table is
 * stored (`storageColumnType`: a form's answers are jsonb, a list an array),
 * the host's `id` a uuid and `created_at` a timestamp.
 *
 * @param decl the table's declaration (none: only the host's columns).
 */
export function renderColumnKinds(decl: PluginTableDecl | undefined): Record<string, string> {
  const kinds: Record<string, string> = Object.create(null);
  for (const [column, spec] of Object.entries(decl?.columns ?? {}))
    kinds[column] = storageColumnType(spec);
  kinds.id = "uuid";
  kinds.created_at = "timestamp";
  return kinds;
}

/** A declared render call's arguments, what each item read, and its gate. */
export interface DeclaredRenderCall {
  /** What the call carries beside its own arguments. */
  readonly args: RenderOwnRows;
  /** The read keys an item's answer depends on (its own rows and declared core reads). */
  readonly keysOf: (itemId: string) => ReadKey[];
  /**
   * The keys every item of the call takes alike (whole tables, fixed keys,
   * settings, site reads, what the call read itself), once per call: a
   * build keeps one copy of them for all the call's pages.
   */
  readonly sharedKeys: () => readonly ReadKey[];
  /** The keys only `itemId` takes (its rows, its group's, its language's). */
  readonly ownKeys: (itemId: string) => readonly ReadKey[];
  /** The gate the call's invocation carries ({@link renderGate}). */
  readonly gate: RenderGate;
}

/** Bytes one page of a whole-table read takes before it goes on. */
const WHOLE_PAGE_BYTES = 4 * 1024 * 1024;

/** What {@link renderOwnRowsFor} needs beyond the declaration. */
export interface DeclaredRenderOptions {
  /** Each page's language (its link-resolve variant), when the point reads `byLanguage`. */
  readonly languagesOf?: (pageIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /** List resolve: what the call's scope names (its reads may name nothing else). */
  readonly scope?: RenderGateScope;
  /**
   * The call's own arguments, beside the declared rows: a sandboxed plugin
   * receives both in one message, so the item rows stay behind when they
   * would not fit beside these (a page with large placement values).
   */
  readonly callArgs?: unknown;
  /**
   * #1970 — a list-resolve call about one kind of list unit only: held to
   * what `renderOwnRows.listResolve.units.<kind>` says that kind's overlay
   * reads ({@link unitRenderSpec}), not to the whole declaration.
   */
  readonly unit?: ListUnitKind;
}

/**
 * #1970 — the list-resolve declaration held to what one kind of list unit's
 * overlay reads (`units.<kind>`): its list addresses (`byKey` with `as:
 * "address"`), and of its other reads only the tables and core operations
 * the kind names. A call about units of that kind reads nothing else: the
 * gate refuses it, so what a page records for the unit is what its overlay
 * could read.
 */
export function unitRenderSpec(
  spec: RenderOwnRowsSpec,
  unit: { readonly tables?: readonly string[]; readonly core?: readonly string[] },
): RenderOwnRowsSpec {
  const tables = new Set(unit.tables ?? []);
  const core = new Set(unit.core ?? []);
  const kept = <T extends { readonly table: string }>(reads: readonly T[] | undefined) =>
    reads?.filter((r) => tables.has(r.table));
  return {
    byItem: kept(spec.byItem),
    byLanguage: kept(spec.byLanguage),
    byValue: kept(spec.byValue),
    tables: spec.tables?.filter((t) => tables.has(t)),
    distinct: kept(spec.distinct),
    byKey: spec.byKey?.filter((b) => b.as === "address" || tables.has(b.table)),
    columns: spec.columns,
    core: spec.core?.filter((c) => core.has(c.operation)),
  };
}

/** `rows` frozen, nested values too ({@link deepFrozen}: the pass shares them). */
function frozen(rows: ContentFeedRow[]): ContentFeedRow[] {
  for (const r of rows) deepFrozen(r);
  return rows;
}

/** Rows by the string value of `column`. */
function byColumn(rows: readonly ContentFeedRow[], column: string): ByValue {
  const out: ByValue = new Map();
  for (const r of rows) {
    const v = r[column];
    if (v === null || v === undefined) continue;
    const k = String(v);
    const group = out.get(k);
    if (group) group.push(r);
    else out.set(k, [r]);
  }
  return out;
}

/**
 * The declared reads of `point` for one chunk, or null when the point
 * declares none (the call carries nothing extra, the plugin stays opaque).
 *
 * @param itemIds - the chunk's module ids (deferrals) or page ids (page points); none for list resolve
 */
export async function renderOwnRowsFor(
  plugin: LoadedPlugin,
  point: RenderOwnRowsPoint,
  itemIds: readonly string[],
  invocation: PluginInvocation,
  opts: DeclaredRenderOptions = {},
): Promise<DeclaredRenderCall | null> {
  const declaredSpec = plugin.definition.renderOwnRows?.[point];
  if (!declaredSpec) return null;
  const unitReads = opts.unit === undefined ? undefined : declaredSpec.units?.[opts.unit];
  if (opts.unit !== undefined && unitReads === undefined)
    throw new Error(
      `plugin "${plugin.slug}": a ${point} call about ${opts.unit} units, which renderOwnRows.${point}.units does not declare`,
    );
  const spec = unitReads === undefined ? declaredSpec : unitRenderSpec(declaredSpec, unitReads);
  // The host's own reads: no read note of the plugin's (a copy of the
  // invocation is tracked by nothing) and no gate.
  const q = hostAdminQueryFor(plugin, hostInfra(), { ...invocation });
  const pass = passRows(invocation, plugin.pluginId);
  const pid = plugin.pluginId;
  // Without a prototype: a table may be called `constructor` or `__proto__`.
  const ownRows: Record<string, ContentFeedRow[]> = Object.create(null);
  const cover: Record<string, RenderRowsCover[]> = Object.create(null);
  const distinct: Record<string, (string | number | boolean | null)[]> = Object.create(null);
  const itemKeys = new Map<string, Set<ReadKey>>(itemIds.map((id) => [id, new Set<ReadKey>()]));
  /** Keys every item takes: kept once, not once per item (a build holds them per page). */
  const common = new Set<ReadKey>();
  const forEvery = (key: ReadKey) => {
    common.add(key);
  };
  const forItem = (id: string, key: ReadKey) => itemKeys.get(id)?.add(key);
  /** A row as the point sees it ({@link renderVisibleColumns}), and the cache name of that view. */
  const seen = (table: string) => {
    const visible = renderVisibleColumns(spec, table);
    return {
      row: (r: ContentFeedRow): ContentFeedRow => (visible ? renderVisibleRow(r, visible) : r),
      // Points that see different columns of a table keep different views.
      key: visible ? `${table}|${[...visible].sort().join(",")}` : table,
    };
  };
  const add = (table: string, rows: readonly ContentFeedRow[], c: RenderRowsCover) => {
    const have = ownRows[table] ?? [];
    const seen = new Set(have.map((r) => String(r.id)));
    // The columns the point declares it reads, its key columns, id and
    // created_at only: a change of another column reaches no page, so the
    // point must not see one (render-read-changes.ts).
    const visible = renderVisibleColumns(spec, table);
    for (const r of rows)
      if (!seen.has(String(r.id))) have.push(visible ? renderVisibleRow(r, visible) : r);
    ownRows[table] = have;
    cover[table] = [...(cover[table] ?? []), c];
  };

  /** Tables this call read whole: a later read of one by key reads nothing. */
  const readWhole = new Map<string, ContentFeedRow[]>();
  /**
   * Every row of `table` as the point sees it, or null as soon as it holds
   * more than `cap` rows.
   */
  const readWholeUpTo = async (table: string, cap: number): Promise<ContentFeedRow[] | null> => {
    const view = seen(table);
    const rows: ContentFeedRow[] = [];
    let after: string | null = null;
    for (;;) {
      const page: { rows: ContentFeedRow[]; next: string | null } =
        await q.readAllPage<ContentFeedRow>(table, undefined, after, WHOLE_PAGE_BYTES);
      for (const r of page.rows) rows.push(view.row(r));
      if (rows.length > cap) return null;
      if (page.next === null) return frozen(rows);
      after = page.next;
    }
  };
  /** The rows of `table` whose `column` holds one of `values`, through the pass's cache. */
  const keyed = async (
    table: string,
    column: string,
    values: readonly string[],
  ): Promise<ContentFeedRow[]> => {
    // A key as PostgreSQL writes it (a uuid lowercase): the rows come back so.
    const kind = renderColumnKind(plugin.definition.tables?.[table]?.columns, column);
    const wanted = [...new Set(values.map((v) => renderKeyText(kind, v)))];
    // A table this call or its pass read whole answers by key without a
    // read. Past one read's worth of keys (a preview composes the URL of
    // every page of the site), the table read whole costs a read per 1000
    // of its rows, not one per 1000 asked items that mostly have none:
    // variant rows exist for the translated pages only (#1212 cost test).
    // That is how international-site read them before it declared its reads.
    // Every cache holds the rows as this point sees them (its view): what a
    // point does not see is neither handed to it nor kept for it.
    const view = seen(table);
    let all = readWhole.get(view.key) ?? pass?.whole.get(view.key) ?? pass?.complete.get(view.key);
    if (all === undefined && wanted.length > BULK_READ_PAGE) {
      // Whole only while the table is not much larger than the keys asked:
      // past that, reading by key costs less (and a table past the bulk
      // read ceiling could not be read whole at all).
      const whole = await readWholeUpTo(table, Math.max(2 * wanted.length, BULK_READ_PAGE));
      if (whole !== null) {
        all = whole;
        readWhole.set(view.key, whole);
        if (pass) {
          pass.complete.set(view.key, whole);
          pass.size += whole.length;
        }
      }
    }
    if (all !== undefined) {
      const asked = new Set(wanted);
      return all.filter((r) => {
        const v = r[column];
        return v !== null && v !== undefined && asked.has(String(v));
      });
    }
    const cacheKey = `${view.key}|${column}`;
    const cached = pass?.keyed.get(cacheKey) ?? new Map<string, ContentFeedRow[]>();
    const missing = wanted.filter((v) => !cached.has(v));
    for (let i = 0; i < missing.length; i += BULK_KEYS_MAX) {
      const slice = missing.slice(i, i + BULK_KEYS_MAX);
      const read = byColumn(
        frozen((await q.readByKeys<string, ContentFeedRow>(table, column, slice)).map(view.row)),
        column,
      );
      for (const v of slice) cached.set(v, read.get(v) ?? []);
    }
    if (pass) {
      pass.keyed.set(cacheKey, cached);
      pass.size += missing.length;
    }
    return wanted.flatMap((v) => cached.get(v) ?? []);
  };
  let wholeBytes = 0;
  const tooLarge = () =>
    new Error(
      `plugin "${plugin.slug}": its renderOwnRows.${point} whole tables, value reads and distinct values take more than the ${RENDER_OWN_ROWS_BYTES} bytes that travel with every render call — key the rows to the chunk's items (renderOwnRows.${point}.byItem) instead of reading whole tables`,
    );
  // What travels counts as the point sees it: a change of a column it does
  // not see must not move a read across the limit (it reaches no page).
  const weigh = (value: unknown) => {
    wholeBytes += Buffer.byteLength(JSON.stringify(value));
    if (wholeBytes > RENDER_OWN_ROWS_BYTES) throw tooLarge();
  };
  const weighRows = (table: string, rows: readonly ContentFeedRow[]) =>
    weigh(rows.map(seen(table).row));
  /**
   * A table read whole as the point sees it (only up to what the call may
   * take), through the pass's cache.
   */
  const whole = async (table: string): Promise<ContentFeedRow[]> => {
    const view = seen(table);
    const cached = readWhole.get(view.key) ?? pass?.whole.get(view.key);
    if (cached) return cached;
    const read = await readAllWithin(q, table, RENDER_OWN_ROWS_BYTES - wholeBytes, view.row);
    if (read.over) throw tooLarge();
    const rows = frozen(read.rows);
    readWhole.set(view.key, rows);
    pass?.whole.set(view.key, rows);
    return rows;
  };
  // The small tables read whole first: a fixed key of one of them is then
  // answered from it, not read again.
  for (const table of new Set(spec.tables ?? [])) await whole(table);
  // A table read by a key prefix is scanned once for every value the
  // declaration names of it (its prefixes and its fixed keys), page by
  // page: only the matching rows are kept, and only they count against
  // what the call may take, however large the rest of the table is.
  const scanned = new Map<string, ContentFeedRow[]>();
  for (const table of new Set(
    (spec.byValue ?? []).flatMap((v) => (v.prefix !== undefined ? [v.table] : [])),
  )) {
    const decls = (spec.byValue ?? []).filter((v) => v.table === table);
    const matches = (r: ContentFeedRow) =>
      decls.some((v) => {
        const x = r[v.column];
        if (typeof x !== "string" && typeof x !== "number" && typeof x !== "boolean") return false;
        const kind = renderColumnKind(plugin.definition.tables?.[table]?.columns, v.column);
        return v.prefix !== undefined
          ? String(x).startsWith(v.prefix)
          : (v.equals ?? []).some((e) => renderKeyText(kind, e) === renderKeyText(kind, x));
      });
    const view = seen(table);
    const cacheKey = `scan:${view.key}:${JSON.stringify(decls)}`;
    let rows = pass?.whole.get(cacheKey);
    if (rows === undefined) {
      rows = [];
      let kept = 0;
      let after: string | null = null;
      for (;;) {
        const page: { rows: ContentFeedRow[]; next: string | null } =
          await q.readAllPage<ContentFeedRow>(table, undefined, after, WHOLE_PAGE_BYTES);
        for (const r of page.rows) {
          if (!matches(r)) continue;
          const row = view.row(r);
          rows.push(row);
          kept += Buffer.byteLength(JSON.stringify(row));
          if (kept > RENDER_OWN_ROWS_BYTES - wholeBytes) throw tooLarge();
        }
        if (page.next === null) break;
        after = page.next;
      }
      pass?.whole.set(cacheKey, frozen(rows));
    }
    scanned.set(table, rows);
  }

  // The plugin's settings reach every answer (`ctx.config`).
  forEvery(pluginTableKey(pid, "caelo_config"));
  forEvery(pluginTableKey(pid, "caelo_entity_config"));

  // Rows keyed to the items, and the rows of their groups.
  const groupsOf = new Map<string, Set<string>>();
  const membersOf = new Map<string, Set<string>>();
  for (const { table, key, group } of spec.byItem ?? []) {
    const mine = await keyed(table, key, itemIds);
    add(table, mine, { column: key, values: [...itemIds] });
    forEvery(readKey.pluginReaders(pid, table));
    for (const id of itemIds) forItem(id, readKey.pluginRow(pid, table, key, id));
    if (group === undefined) continue;
    const groups = new Set<string>();
    for (const r of mine) {
      const g = r[group];
      if (g === null || g === undefined) continue;
      groups.add(String(g));
      const item = String(r[key]);
      const set = groupsOf.get(item) ?? new Set<string>();
      set.add(String(g));
      groupsOf.set(item, set);
    }
    const members = await keyed(table, group, [...groups]);
    add(table, members, { column: group, values: [...groups] });
    for (const r of members) {
      const g = String(r[group]);
      const set = membersOf.get(g) ?? new Set<string>();
      set.add(String(r[key]));
      membersOf.set(g, set);
    }
    for (const id of itemIds)
      for (const g of groupsOf.get(id) ?? []) forItem(id, readKey.pluginRow(pid, table, group, g));
  }

  // Rows of each page's language.
  if ((spec.byLanguage ?? []).length > 0) {
    if (!opts.languagesOf)
      throw new Error(
        `renderOwnRows.${point}: byLanguage needs the pages' languages, which this render point does not have`,
      );
    const languages = await opts.languagesOf(itemIds);
    const codes = [...new Set(languages.values())];
    for (const { table, column } of spec.byLanguage ?? []) {
      add(table, await keyed(table, column, codes), { column, values: codes });
      forEvery(readKey.pluginReaders(pid, table));
      for (const id of itemIds) {
        const code = languages.get(id);
        // A page without a language reads no row of it.
        if (code !== undefined) forItem(id, readKey.pluginRow(pid, table, column, code));
      }
    }
  }

  // Rows of fixed keys.
  for (const v of spec.byValue ?? []) {
    if (v.equals !== undefined) {
      const kind = renderColumnKind(plugin.definition.tables?.[v.table]?.columns, v.column);
      const values = v.equals.map((e) => renderKeyText(kind, e));
      const fromScan = scanned.get(v.table);
      const rows =
        fromScan !== undefined
          ? fromScan.filter((r) => values.includes(String(r[v.column])))
          : await keyed(v.table, v.column, values);
      weighRows(v.table, rows);
      add(v.table, rows, { column: v.column, values });
      for (const value of values) forEvery(readKey.pluginRow(pid, v.table, v.column, value));
    } else if (v.prefix !== undefined) {
      const prefix = v.prefix;
      const rows = (scanned.get(v.table) ?? []).filter(
        (r) => typeof r[v.column] === "string" && (r[v.column] as string).startsWith(prefix),
      );
      weighRows(v.table, rows);
      add(v.table, rows, { column: v.column, prefix });
      forEvery(readKey.pluginRowPrefix(pid, v.table, v.column, prefix));
    }
    forEvery(readKey.pluginReaders(pid, v.table));
  }

  // Tables the call reads by keys it finds itself: a page records them whole.
  // Which keys a call reads depends on every page it is asked about, so a
  // page's record would depend on which pages shared its call (a build of
  // one page and a build of every page would record different keys).
  if (RENDER_OWN_ROWS_POINTS[point] === "pages")
    for (const table of new Set((spec.byKey ?? []).map((b) => b.table))) {
      forEvery(pluginTableKey(pid, table));
      forEvery(readKey.pluginReaders(pid, table));
    }

  // Small tables whole.
  for (const table of spec.tables ?? []) {
    const rows = await whole(table);
    weighRows(table, rows);
    add(table, rows, { all: true });
    forEvery(pluginTableKey(pid, table));
    forEvery(readKey.pluginReaders(pid, table));
  }
  for (const d of spec.distinct ?? []) {
    distinct[renderDistinctKey(d)] = await q.distinct(d.table, d.column, d.where ?? {});
    weigh(distinct[renderDistinctKey(d)]);
    forEvery(pluginTableKey(pid, d.table));
    forEvery(readKey.pluginReaders(pid, d.table));
  }

  // Declared core reads: what a group read reaches, page by page; what a
  // site read reaches, for every page.
  const groupPages = new Set<string>(itemIds);
  for (const set of membersOf.values()) for (const p of set) groupPages.add(p);
  for (const c of spec.core ?? []) {
    const reach = RENDER_CORE_READS[c.operation];
    const pages = renderCorePages(c);
    if (reach === undefined || pages === undefined) continue;
    if (pages === "site") for (const k of reach.site ?? []) forEvery(k);
    // A page another page's URL is read of: its face, and for public URLs
    // what composing its address reads of the URL plugins' own rows (its host
    // is no part of its face).
    const pageKeys = (m: string) => [
      ...(reach.pages?.(m) ?? []),
      ...(c.operation === "pages.resolve_public_urls" ? addressKeysOf(m) : []),
    ];
    if (pages === "item") for (const id of itemIds) for (const k of pageKeys(id)) forItem(id, k);
    if (pages === "group")
      for (const id of itemIds)
        for (const g of groupsOf.get(id) ?? [])
          for (const m of membersOf.get(g) ?? []) for (const k of pageKeys(m)) forItem(id, k);
  }

  // The declared rows travel with the call while they fit beside its own
  // arguments in one message (a sandboxed plugin receives a call as one
  // message, call-wire-budget.ts): past that, a sandboxed plugin reads them
  // itself, through its handle (renderRowsQuery does), and the gate holds
  // those reads to what the rows covered (the call's keys, the fixed keys
  // and prefixes, a whole table). The rows keyed to the items or their
  // languages stay behind first; then, if the call still would not fit (a
  // page whose own arguments fill the message), every other table. A plugin
  // in process has no message to fit.
  const brokered = new Map<string, RenderRowsCover[]>();
  /** Declared distinct reads whose values stayed behind (`renderDistinctKey`). */
  const brokeredDistinct: string[] = [];
  const room =
    opts.callArgs === undefined
      ? DECLARED_ROWS_WIRE_BYTES
      : PLUGIN_CALL_ARGS_BYTES - jsonWireBytes(opts.callArgs);
  const fits = () => jsonWireBytes({ ownRows, ownRowsCover: cover, distinct }) <= room;
  const withhold = (table: string) => {
    const covers = cover[table];
    if (covers === undefined) return;
    brokered.set(table, covers);
    delete ownRows[table];
    delete cover[table];
  };
  if (plugin.tier === 2 && !fits()) {
    for (const table of new Set([
      ...(spec.byItem ?? []).map((b) => b.table),
      ...(spec.byLanguage ?? []).map((b) => b.table),
    ])) {
      // A table the call also reads whole stays while the call fits: its
      // rows are bounded by what whole reads may take.
      if (!cover[table]?.some((c) => "all" in c)) withhold(table);
    }
    if (!fits()) for (const table of Object.keys(ownRows)) withhold(table);
    // Then the distinct values: the call reads them itself, as declared.
    if (!fits())
      for (const d of spec.distinct ?? []) {
        const key = renderDistinctKey(d);
        if (!(key in distinct)) continue;
        delete distinct[key];
        brokeredDistinct.push(key);
      }
  }
  const gate = renderGate({
    plugin,
    point,
    ...(opts.unit ? { declaration: `${point}.units.${opts.unit}` } : {}),
    spec,
    itemPages: new Set(itemIds),
    groupPages,
    brokered,
    brokeredDistinct,
    ...(opts.scope ? { scope: opts.scope } : {}),
  });
  // The columns' kinds of the tables that travel: renderRowsQuery compares a
  // filter as the storage query does by the column's kind.
  const ownRowsKinds: Record<string, Record<string, string>> = Object.create(null);
  for (const table of Object.keys(ownRows))
    ownRowsKinds[table] = renderColumnKinds(plugin.definition.tables?.[table]);
  return {
    args: {
      ownRows,
      distinct,
      ownRowsCover: cover,
      ownRowsKinds,
    },
    keysOf: (id) =>
      itemKeys.has(id) ? [...new Set([...common, ...(itemKeys.get(id) ?? [])])].sort() : [],
    sharedKeys: () => [...common].sort(),
    ownKeys: (id) => [...(itemKeys.get(id) ?? [])],
    gate,
  };
}

/**
 * #1880 — what composing any page's address reads of the URL-annotating
 * plugins' own rows, the page left out: the rows their
 * `renderOwnRows.urlAnnotations.byItem` keys to it, and any of them deleted
 * or moved (a page that shows another page's public URL depends on them;
 * its host is no part of that page's face). The same for every page, so a
 * build asks for it once (a build plugin call is a transaction).
 */
export interface AddressKeyTemplate {
  /** The page's own rows: `pluginRow:<plugin>/<table>/<column>=<page id>`. */
  readonly rows: readonly {
    readonly pluginId: string;
    readonly table: string;
    readonly column: string;
  }[];
  /** What every page's address reads alike: readers, whole tables. */
  readonly keys: readonly ReadKey[];
}

/** The address keys of every page (see {@link AddressKeyTemplate}). */
export function addressKeyTemplate(): AddressKeyTemplate {
  const rows: { pluginId: string; table: string; column: string }[] = [];
  const keys = new Set<ReadKey>();
  for (const lp of loadedPlugins.all()) {
    const spec = lp.definition.renderOwnRows?.urlAnnotations;
    for (const b of spec?.byItem ?? []) {
      rows.push({ pluginId: lp.pluginId, table: b.table, column: b.key });
      keys.add(readKey.pluginReaders(lp.pluginId, b.table));
      // Read with the page's group: another row of it could hold its host,
      // and which group it is is not known here: the whole table.
      if (b.group !== undefined) keys.add(pluginTableKey(lp.pluginId, b.table));
    }
    // What it finds itself or reads by language could hold any page's host:
    // the whole table. (Whole tables and fixed keys every page records as it
    // composes its own address.)
    for (const b of [...(spec?.byKey ?? []), ...(spec?.byLanguage ?? [])])
      keys.add(pluginTableKey(lp.pluginId, b.table));
  }
  return { rows, keys: [...keys] };
}

/** What composing page `id`'s address reads, from the template. */
export function addressKeysFrom(template: AddressKeyTemplate, id: string): ReadKey[] {
  return [
    ...template.rows.map((r) => readKey.pluginRow(r.pluginId, r.table, r.column, id)),
    ...template.keys,
  ];
}

/** What composing page `id`'s address reads (see {@link AddressKeyTemplate}). */
export function addressKeysOf(id: string): ReadKey[] {
  return addressKeysFrom(addressKeyTemplate(), id);
}

/** One render call, prepared: its invocation, what it carries, and how its reads are kept. */
export interface PreparedRenderCall {
  /** The call's invocation: gated when the point declares its reads, else tracked as before. */
  readonly invocation: PluginInvocation;
  /** What to add to the call's arguments (the declared rows), or nothing. */
  readonly args: Partial<RenderOwnRows>;
  /** The declared call, or null for a point without declaration (its plugin is opaque). */
  readonly declared: DeclaredRenderCall | null;
  /**
   * The call's outcome as the point takes it: a refusal of the gate fails
   * the call even when the plugin caught it (kind `RenderReadRefused`); an
   * answered call keeps its pages' reads in a build's record.
   */
  outcome<R extends CallResult>(r: R): R | RenderReadRefused;
}

/** A declared call whose gate refused a read, whatever the plugin answered. */
interface RenderReadRefused {
  readonly ok: false;
  readonly error: { readonly kind: "RenderReadRefused"; readonly message: string };
}

/**
 * #1880 — one render call of `point` about `itemIds`, as every point makes
 * it: a point that declares its reads gets them with the call, under a
 * gate, and its pages' keys go to the build's record (`scope.reads`); a
 * point without declaration runs as before, its reads noted for the plugin
 * as a whole (render-reads.ts), which makes the plugin opaque to the Stage.
 *
 * @param itemIds - the pages (or modules) the call is about; none for list resolve
 */
export async function prepareRenderCall(
  plugin: LoadedPlugin | undefined,
  point: RenderOwnRowsPoint,
  itemIds: readonly string[],
  scope: RenderScope,
  opts: DeclaredRenderOptions = {},
): Promise<PreparedRenderCall> {
  const undeclared = (): PreparedRenderCall => ({
    invocation: renderInvocation(scope),
    args: {},
    declared: null,
    outcome: (r) => r,
  });
  if (plugin?.definition.renderOwnRows?.[point] === undefined) return undeclared();
  const untracked: RenderScope = { ...scope, reads: undefined };
  // A render runs inside whatever transaction its caller holds (a page
  // write composing an address): the declared rows are read in it, as the
  // plugin's own reads would be (dispatch.ts `runPluginOperation`).
  const declared = await joinHeldTransaction(() =>
    renderOwnRowsFor(plugin, point, itemIds, renderInvocation(untracked), opts),
  );
  if (declared === null) return undeclared();
  const invocation = withRenderGate(renderInvocation(untracked), declared.gate);
  const done = () => {
    if (!scope.reads || RENDER_OWN_ROWS_POINTS[point] !== "pages") return;
    // Each item records what its answer read: a page asked about as
    // another page's target records what it records as itself (its own
    // address, its host among it, is composed from the same rows). The
    // pages that show another page's address take its reads where they
    // show it (head-composition.ts: alternates).
    const shows =
      point === "listSources"
        ? (plugin.definition.listSources ?? []).flatMap((s) => ("from" in s ? [] : [s.name]))
        : undefined;
    // The keys all the call's pages share are one array, held once.
    const shared = declared.sharedKeys();
    for (const id of itemIds)
      scope.reads.page(plugin.pluginId, point, id, declared.ownKeys(id), shows, shared);
  };
  return {
    invocation,
    args: declared.args,
    declared,
    outcome: (r) => {
      const refused = declared.gate.refusals;
      if (refused.length > 0)
        return {
          ok: false,
          error: {
            kind: "RenderReadRefused",
            message: `${refused[0]}${refused.length > 1 ? ` (and ${refused.length - 1} more refused read${refused.length > 2 ? "s" : ""})` : ""}`,
          },
        };
      if (r.ok) done();
      return r;
    },
  };
}

/** What a plugin call answers (`runPluginOperation`). */
type CallResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly kind: string; readonly message: string } };

/**
 * #1880 — {@link prepareRenderCall}, then `run` the call with it: a
 * declaration whose rows cannot be read fails the call (kind
 * `OwnRowsFailed`, the point reports it as it reports any failed call), and
 * an answered call keeps its pages' reads.
 */
export async function runRenderCall<R extends CallResult>(
  plugin: LoadedPlugin | undefined,
  point: RenderOwnRowsPoint,
  itemIds: readonly string[],
  scope: RenderScope,
  run: (call: PreparedRenderCall) => Promise<R>,
  opts: DeclaredRenderOptions = {},
): Promise<
  R | RenderReadRefused | { ok: false; error: { kind: "OwnRowsFailed"; message: string } }
> {
  let call: PreparedRenderCall;
  try {
    call = await prepareRenderCall(plugin, point, itemIds, scope, opts);
  } catch (e) {
    return {
      ok: false,
      error: { kind: "OwnRowsFailed", message: e instanceof Error ? e.message : String(e) },
    };
  }
  return call.outcome(await run(call));
}

/**
 * #1880 — what a list-resolve plugin's overlay of one content's local list
 * or one plugin source (a unit, `instance/<id>`, `source/<name>`) depends
 * on, from its declaration alone, so a page records the same keys
 * whichever pages were built with it:
 *
 * - its rows by list address (`byKey` with `as: "address"`), by the unit;
 * - every other table it reads (its other `byKey` tables whole: the pages
 *   a content is placed on and their languages, the versions of the pages
 *   its entries link to), its fixed keys and small tables, its settings;
 * - what its core reads reach beyond the unit itself (`scope`, `site`).
 *
 * The overlays of shared lists are compared instead (the generator's list
 * overlays keep a digest per list); a point without a declaration has none
 * (its plugin is opaque).
 */
export interface ListOverlayUnitReads {
  readonly pluginId: string;
  /** The rows read by list address: key `pluginRowUnit(pluginId, table, column, unit)`. */
  readonly address: readonly { readonly table: string; readonly column: string }[];
  /** The keys every unit of the plugin takes. */
  readonly keys: readonly ReadKey[];
  /**
   * #1970 — the keys a unit of one kind takes, for the kinds the
   * declaration says what their overlay reads (`units`); any other kind
   * takes {@link keys}.
   */
  readonly units: Readonly<Partial<Record<ListUnitKind, readonly ReadKey[]>>>;
}

/** {@link ListOverlayUnitReads} of a list-resolve plugin, or null when its point declares nothing. */
export function listOverlayUnitReads(plugin: LoadedPlugin): ListOverlayUnitReads | null {
  const spec = plugin.definition.renderOwnRows?.listResolve;
  if (!spec) return null;
  const pid = plugin.pluginId;
  const address: { table: string; column: string }[] = [];
  for (const b of spec.byKey ?? [])
    if (b.as === "address") address.push({ table: b.table, column: b.column });
  /**
   * The keys of the reads `tables` and `core` allow (null: every read of
   * the declaration). A unit reads its own address rows by key: their
   * readers' key always counts, the rows themselves are the unit's own.
   */
  const keysOf = (allowed: {
    readonly tables: ReadonlySet<string> | null;
    readonly core: ReadonlySet<string> | null;
  }): ReadKey[] => {
    const keys = new Set<ReadKey>([
      pluginTableKey(pid, "caelo_config"),
      pluginTableKey(pid, "caelo_entity_config"),
    ]);
    const reads = (table: string) => allowed.tables === null || allowed.tables.has(table);
    const whole = (table: string) => {
      if (!reads(table)) return;
      keys.add(pluginTableKey(pid, table));
      keys.add(readKey.pluginReaders(pid, table));
    };
    for (const b of spec.byKey ?? []) {
      if (b.as === "address") keys.add(readKey.pluginReaders(pid, b.table));
      else whole(b.table);
    }
    for (const b of spec.byItem ?? []) whole(b.table);
    for (const b of spec.byLanguage ?? []) whole(b.table);
    for (const t of spec.tables ?? []) whole(t);
    for (const d of spec.distinct ?? []) whole(d.table);
    for (const v of spec.byValue ?? []) {
      if (!reads(v.table)) continue;
      keys.add(readKey.pluginReaders(pid, v.table));
      if (v.prefix !== undefined)
        keys.add(readKey.pluginRowPrefix(pid, v.table, v.column, v.prefix));
      const kind = renderColumnKind(plugin.definition.tables?.[v.table]?.columns, v.column);
      for (const value of v.equals ?? [])
        keys.add(readKey.pluginRow(pid, v.table, v.column, renderKeyText(kind, value)));
    }
    for (const c of spec.core ?? []) {
      if (allowed.core !== null && !allowed.core.has(c.operation)) continue;
      const reach = RENDER_CORE_READS[c.operation];
      const pages = renderCorePages(c);
      if (pages === "site") for (const k of reach?.site ?? []) keys.add(k);
      if (pages === "scope") for (const k of reach?.scope ?? []) keys.add(k);
    }
    return [...keys].sort();
  };
  const units: Partial<Record<ListUnitKind, readonly ReadKey[]>> = {};
  if (!unitsOffForTest)
    for (const kind of LIST_UNIT_KINDS) {
      const u = spec.units?.[kind];
      if (u !== undefined)
        units[kind] = keysOf({ tables: new Set(u.tables ?? []), core: new Set(u.core ?? []) });
    }
  return { pluginId: pid, address, keys: keysOf({ tables: null, core: null }), units };
}

/**
 * The plugin oracle's negative control for #1970: true makes every list
 * unit take everything its plugin's list resolve declares, as before units
 * said what their overlay reads. False everywhere but in that test.
 */
let unitsOffForTest = false;

/** Switch the per-unit reads off for the oracle's negative control. */
export function setListUnitReadsOffForTest(off: boolean): void {
  unitsOffForTest = off;
}
