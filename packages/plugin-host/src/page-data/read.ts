// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part B — the page data reader (contract §2.5,
 * docs/plugin-page-data.md). One function serves the editor preview, the
 * build and the plugin-data build:
 *
 * - **One data statement per source and call**, whatever the number of
 *   pages, plus one `set_config('caelo.plugin_id')` per plugin (the
 *   plugin tables' row security is per plugin) and one at the end that
 *   restores the setting. A page key reads `page = ANY($pages)`, a group
 *   key finds each page's group and reads the groups' rows, a site key
 *   reads its rows once for every page.
 * - **Per-page cap:** `ROW_NUMBER() OVER (PARTITION BY page ORDER BY …,
 *   id)`; one row beyond `max` is read, so the reader knows the page was
 *   cut (`cut`: a Stage warning, never silently short).
 * - **Which rows:** `declaredSourceRowPredicate` (live rows of a table with
 *   an environment, the main line of a draft table), so the read uses the
 *   source's `caelo_src_*` index; a preview of a chat's draft overlays the
 *   branch's pending rows of a draft table. Imported rows show as the view
 *   allows (`importedRowShownSql`, the rule every read of a format-2 table
 *   that can reach a visitor applies; docs/data-imports.md).
 * - **Values:** every value is checked for its list field
 *   (`checkPluginValue`) and carries the plugin as its origin, so the
 *   template engine escapes it by where the module places it. A page link
 *   to a page the caller does not ship drops its entry.
 *
 * No plugin code runs: the build reads data, never asks the plugin.
 */

import { declaredSourceRowPredicate } from "@caelo-cms/plugin-sandbox/tables-schema";
import type { PluginDeclaredSource, SourceScalar } from "@caelo-cms/plugin-sdk";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  checkPluginValue,
  type PluginSourceEntry,
  pluginValue,
  pluginValueRefusedMarker,
  refusedPluginValue,
} from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import { type ImportView, importedRowShownSql } from "../import-rows.js";
import { loadBranchRowStates, type PluginRowState } from "../row-snapshots.js";
import { storageColumnType } from "../tables/definition.js";
import { sqlTypeOf } from "../tables/sql.js";
import { type DeclaredSourceUse, declaredFieldDef } from "./declarations.js";

/** Which rows a read shows. */
export type PageDataView =
  /** A build: the imported rows the build of `runId` carries. */
  | { readonly kind: "build"; readonly runId: string }
  /** The plugin-data build: what the live release shows. */
  | { readonly kind: "live" }
  /** The editor preview: the main line, overlaid with a chat's pending rows. */
  | { readonly kind: "preview"; readonly branchId: string | null };

/** One page whose rows went past a source's `max`. */
export interface PageDataCut {
  readonly pageId: string;
  readonly pluginSlug: string;
  readonly source: string;
  readonly max: number;
  /** A site source: the same rows on every page, reported once (on the first page asked). */
  readonly siteWide: boolean;
}

/** What {@link readDeclaredSources} returns. */
export interface DeclaredSourcesRead {
  /** page id → source name → entries (every asked page has every asked source). */
  readonly entries: Map<string, Record<string, PluginSourceEntry[]>>;
  /** Pages whose rows went past `max` (the entries stop at `max`). */
  readonly cut: PageDataCut[];
  /**
   * page id → source name → the key value its rows were read by: the page
   * for a page key, the page's group for a group key, null for a site key
   * or a configuration source (stored with a region, so a changed row maps
   * to the regions that show it).
   */
  readonly keys: Map<string, Record<string, string | null>>;
  /**
   * page id → source name → the pages its entries link (`pageLink`
   * fields), shown or dropped because the render does not ship them: what
   * a build's record names for the sources the page shows, so a linked
   * page whose address or status changes reaches the page
   * (docs/dev/build-record.md).
   */
  readonly linked: Map<string, Map<string, Set<string>>>;
}

/** What one read needs. */
export interface ReadDeclaredSourcesInput {
  readonly pageIds: readonly string[];
  readonly uses: readonly DeclaredSourceUse[];
  readonly view: PageDataView;
  /**
   * The URLs of the pages this render ships, for page links: a page the
   * map lacks is not shipped, and an entry linking it is dropped.
   */
  readonly pageUrls: (pageIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /**
   * Each page's own absolute public URL, from core's one builder (the URL
   * composition's host slot included), for a site that serves more than
   * one host (a language on its own subdomain or domain). A page link to
   * a page on another host than the rendered page's is then that absolute
   * URL: a relative path would stay on the visitor's host. Absent (the
   * preview, a re-render): every page link is the page's path.
   */
  readonly publicUrls?: (pageIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
}

/** A plain SQL identifier, quoted. Declarations are checked, so a bad one is a host bug. */
function ident(name: string): SQL {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new Error(`page data: "${name}" is not a plain identifier`);
  }
  return sql.raw(`"${name}"`);
}

/** The cms_admin schema of a plugin's tables (`plugin_<slug>`). */
export function pluginTableSchema(slug: string): string {
  return `plugin_${slug.replace(/-/g, "_")}`;
}

function importView(view: PageDataView): ImportView {
  if (view.kind === "build") return { buildRunId: view.runId };
  return view.kind === "live" ? "live" : "draft";
}

/** One row as the reader sees it: its JSON (as `to_jsonb` makes it) and where it belongs. */
interface ReadRow {
  readonly page_id: string | null;
  readonly key_value: string | null;
  readonly row: Readonly<Record<string, unknown>>;
}

/** `where` as SQL: constants bound as parameters. */
function whereSql(
  where: NonNullable<Extract<PluginDeclaredSource["from"], { table: string }>["where"]>,
): SQL[] {
  return Object.entries(where).map(([column, v]) => {
    const values = (Array.isArray(v) ? v : [v]) as readonly SourceScalar[];
    const nonNull = values.filter((x): x is string | number | boolean => x !== null);
    const parts: SQL[] = [];
    if (nonNull.length > 0) {
      parts.push(
        // caelo:bounded-list the declared source's schema caps one where column at 32 constants (plugin-sdk page-data.ts), bound as scalars
        sql`${ident(column)} IN (${sql.join(
          nonNull.map((x) => sql`${x}`),
          sql`, `,
        )})`,
      );
    }
    if (nonNull.length < values.length) parts.push(sql`${ident(column)} IS NULL`);
    return parts.length === 1 ? (parts[0] as SQL) : sql`(${sql.join(parts, sql` OR `)})`;
  });
}

function orderSql(
  order: Extract<PluginDeclaredSource["from"], { table: string }>["order"],
  alias?: string,
): SQL {
  const col = (c: string) => (alias ? sql.raw(`${alias}."${c}"`) : ident(c));
  return sql.join(
    [
      ...order.map((o) => sql`${col(o.column)} ${sql.raw(o.dir === "desc" ? "DESC" : "ASC")}`),
      sql`${col("id")} ASC`,
    ],
    sql`, `,
  );
}

/**
 * Read the declared sources `uses` for `pageIds` (see the file comment).
 *
 * @example
 * ```ts
 * const read = await readDeclaredSources(tx, {
 *   pageIds, uses, view: { kind: "build", runId },
 *   pageUrls: async (ids) => new Map(ids.flatMap((id) => (shipped.has(id) ? [[id, urlOf(id)]] : []))),
 * });
 * read.entries.get(pageId)?.approved_comments; // the page's comments, checked
 * ```
 */
export async function readDeclaredSources(
  tx: TransactionRunner,
  input: ReadDeclaredSourcesInput,
): Promise<DeclaredSourcesRead> {
  const entries = new Map<string, Record<string, PluginSourceEntry[]>>();
  const keys = new Map<string, Record<string, string | null>>();
  const linkedBy = new Map<string, Map<string, Set<string>>>();
  const cut: PageDataCut[] = [];
  for (const pageId of input.pageIds) {
    entries.set(pageId, {});
    keys.set(pageId, {});
  }
  if (input.pageIds.length === 0 || input.uses.length === 0)
    return { entries, cut, keys, linked: linkedBy };
  /** Note the page links `row` holds for `pageId`. */
  const noteLinks = (
    use: DeclaredSourceUse,
    pageId: string,
    row: Readonly<Record<string, unknown>>,
  ): void => {
    for (const f of Object.values(use.source.fields)) {
      if (!("pageLink" in f)) continue;
      const bySource = linkedBy.get(pageId) ?? new Map<string, Set<string>>();
      const into = bySource.get(use.source.name) ?? new Set<string>();
      pushUuid(into, row[f.pageLink]);
      if (into.size === 0) continue;
      bySource.set(use.source.name, into);
      linkedBy.set(pageId, bySource);
    }
  };

  const rowsBySource = new Map<string, ReadRow[]>();
  const tableUses = input.uses.filter((u) => u.enabled && "table" in u.source.from);
  if (tableUses.length > 0) {
    const previous = (await tx.execute(
      sql`SELECT coalesce(current_setting('caelo.plugin_id', true), '') AS v`,
    )) as unknown as { v: string }[];
    let pluginSet: string | null = null;
    try {
      for (const use of [...tableUses].sort((a, b) => a.pluginId.localeCompare(b.pluginId))) {
        if (pluginSet !== use.pluginId) {
          await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${use.pluginId}, true)`);
          pluginSet = use.pluginId;
        }
        rowsBySource.set(use.source.name, await readTableSource(tx, use, input));
      }
    } finally {
      await tx.execute(sql`SELECT set_config('caelo.plugin_id', ${previous[0]?.v ?? ""}, true)`);
    }
  }

  // Page links: one lookup for every page any entry links.
  const linked = new Set<string>();
  for (const use of input.uses) {
    const rows = rowsBySource.get(use.source.name) ?? [];
    const configRow = use.configRow;
    for (const [, f] of Object.entries(use.source.fields)) {
      if (!("pageLink" in f)) continue;
      for (const r of rows) pushUuid(linked, r.row[f.pageLink]);
      if (configRow) pushUuid(linked, configRow[f.pageLink]);
    }
  }
  const urls = linked.size > 0 ? await input.pageUrls([...linked]) : new Map<string, string>();
  const absolute =
    linked.size > 0 && input.publicUrls
      ? await input.publicUrls([...new Set([...linked, ...input.pageIds])])
      : null;
  const links: PageLinks = { urls, absolute };

  for (const use of input.uses) {
    const name = use.source.name;
    const from = use.source.from;
    if (!use.enabled) {
      for (const pageId of input.pageIds) {
        (entries.get(pageId) as Record<string, PluginSourceEntry[]>)[name] = [];
        (keys.get(pageId) as Record<string, string | null>)[name] = null;
      }
      continue;
    }
    if (!("table" in from)) {
      const row = use.configRow ?? {};
      for (const pageId of input.pageIds) {
        noteLinks(use, pageId, row);
        const entry = entryOf(use, "config", row, pageId, links);
        (entries.get(pageId) as Record<string, PluginSourceEntry[]>)[name] =
          entry === null ? [] : [entry];
        (keys.get(pageId) as Record<string, string | null>)[name] = null;
      }
      continue;
    }
    const rows = rowsBySource.get(name) ?? [];
    const key = from.key;
    const linksItsGroup =
      key !== "site" &&
      "group" in key &&
      Object.values(use.source.fields).some((f) => "pageLink" in f && f.pageLink === key.page);
    const byPage = new Map<string, ReadRow[]>();
    if (from.key === "site") {
      for (const pageId of input.pageIds) byPage.set(pageId, rows);
    } else {
      for (const r of rows) {
        if (r.page_id === null) continue;
        const list = byPage.get(r.page_id);
        if (list) list.push(r);
        else byPage.set(r.page_id, [r]);
      }
    }
    for (const pageId of input.pageIds) {
      const pageRows = byPage.get(pageId) ?? [];
      // A site source's rows are the same on every page: one cut, on the first page.
      if (pageRows.length > from.max && (from.key !== "site" || pageId === input.pageIds[0])) {
        cut.push({
          pageId,
          pluginSlug: use.pluginSlug,
          source: name,
          max: from.max,
          siteWide: from.key === "site",
        });
      }
      const out: PluginSourceEntry[] = [];
      // A page the render ships at no address of its own (the site's 404
      // page, served as /404.html) is no member of its group's links: it
      // shows none, as no other member links it.
      const unlisted = linksItsGroup && !links.urls.has(pageId);
      for (const r of unlisted ? [] : pageRows.slice(0, from.max)) {
        noteLinks(use, pageId, r.row);
        const entry = entryOf(use, String(r.row.id), r.row, pageId, links);
        if (entry !== null) out.push(entry);
      }
      (entries.get(pageId) as Record<string, PluginSourceEntry[]>)[name] = out;
      (keys.get(pageId) as Record<string, string | null>)[name] =
        from.key === "site"
          ? null
          : "group" in from.key
            ? (pageRows[0]?.key_value ?? null)
            : pageId;
    }
  }
  return { entries, cut, keys, linked: linkedBy };
}

function pushUuid(into: Set<string>, value: unknown): void {
  if (typeof value === "string" && /^[0-9a-f-]{36}$/.test(value)) into.add(value);
}

/** The rows of one table source for the read's pages, at most `max + 1` per page. */
async function readTableSource(
  tx: TransactionRunner,
  use: DeclaredSourceUse,
  input: ReadDeclaredSourcesInput,
): Promise<ReadRow[]> {
  const from = use.source.from as Extract<PluginDeclaredSource["from"], { table: string }>;
  const table = use.table;
  if (table === null) throw new Error(`page data: source "${use.source.name}" has no table`);
  const fq = sql.raw(`"${pluginTableSchema(use.pluginSlug)}"."${from.table}"`);
  const live = sql.raw(declaredSourceRowPredicate(table));
  const overlay = await branchOverlay(tx, use, input.view);
  const notOverlaid =
    overlay === null || overlay.size === 0
      ? sql``
      : sql`AND NOT (src.id = ANY(${uuidArray([...overlay.keys()])}))`;
  const imports = importedRowShownSql("src", importView(input.view));
  const where = whereSql(from.where ?? {});
  const filters = sql.join([live, ...where, imports], sql` AND `);
  const limit = from.max + 1;
  const pages = uuidArray(input.pageIds);
  let rows: ReadRow[];
  if (from.key === "site") {
    rows = (await tx.execute(sql`
      SELECT NULL::text AS page_id, NULL::text AS key_value, to_jsonb(src) AS row
      FROM ${fq} src
      WHERE ${filters} ${notOverlaid}
      ORDER BY ${orderSql(from.order, "src")}
      LIMIT ${limit}
    `)) as unknown as ReadRow[];
  } else if ("group" in from.key && overlay !== null && overlay.size > 0) {
    // Review of #1944 — a chat's preview: each page's group as the chat
    // sees it (its own pending rows first), then the groups' rows.
    const groups = await branchGroups(
      tx,
      fq,
      from.key,
      input.pageIds,
      overlay,
      sql`${live} AND ${imports}`,
    );
    const groupCol = ident(from.key.group);
    const groupSpec = table.columns[from.key.group];
    if (groupSpec === undefined)
      throw new Error(`page data: source "${use.source.name}" groups by an undeclared column`);
    // The group column's own type, so the join reads by its index.
    const grpType = sql.raw(sqlTypeOf(storageColumnType(groupSpec)));
    const me = JSON.stringify([...groups].map(([page_id, grp]) => ({ page_id, grp })));
    rows =
      groups.size === 0
        ? []
        : ((await tx.execute(sql`
      WITH me AS (
        SELECT m.page_id, m.grp FROM jsonb_to_recordset((${me}::text)::jsonb) AS m(page_id text, grp ${grpType})
      ), ranked AS (
        SELECT me.page_id, me.grp::text AS key_value, to_jsonb(src) AS row,
               ROW_NUMBER() OVER (PARTITION BY me.page_id ORDER BY ${orderSql(from.order, "src")}) AS caelo_rn
        FROM me JOIN ${fq} src ON src.${groupCol} = me.grp
        WHERE ${filters} ${notOverlaid}
      )
      SELECT page_id, key_value, row FROM ranked WHERE caelo_rn <= ${limit}
    `)) as unknown as ReadRow[]);
    return withOverlay(rows, overlay, use, input.pageIds, limit, groups);
  } else if ("group" in from.key) {
    const pageCol = ident(from.key.page);
    const groupCol = ident(from.key.group);
    // Each page's group: its own row (the lowest id when it has several).
    // Then every row of those groups, per page, by the source's order.
    rows = (await tx.execute(sql`
      WITH me AS (
        SELECT DISTINCT ON (src.${pageCol}) src.${pageCol}::text AS page_id, src.${groupCol} AS grp
        FROM ${fq} src
        WHERE src.${pageCol} = ANY(${pages}) AND ${live} AND ${imports}
        ORDER BY src.${pageCol}, src.id
      ), ranked AS (
        SELECT me.page_id, me.grp::text AS key_value, to_jsonb(src) AS row,
               ROW_NUMBER() OVER (PARTITION BY me.page_id ORDER BY ${orderSql(from.order, "src")}) AS caelo_rn
        FROM me JOIN ${fq} src ON src.${groupCol} = me.grp
        WHERE ${filters} ${notOverlaid}
      )
      SELECT page_id, key_value, row FROM ranked WHERE caelo_rn <= ${limit}
    `)) as unknown as ReadRow[];
  } else {
    const pageCol = ident(from.key.page);
    rows = (await tx.execute(sql`
      SELECT page_id, page_id AS key_value, row FROM (
        SELECT src.${pageCol}::text AS page_id, to_jsonb(src) AS row,
               ROW_NUMBER() OVER (PARTITION BY src.${pageCol} ORDER BY ${orderSql(from.order, "src")}) AS caelo_rn
        FROM ${fq} src
        WHERE src.${pageCol} = ANY(${pages}) AND ${filters} ${notOverlaid}
      ) ranked
      WHERE caelo_rn <= ${limit}
    `)) as unknown as ReadRow[];
  }
  return overlay === null || overlay.size === 0
    ? rows
    : withOverlay(rows, overlay, use, input.pageIds, limit);
}

/**
 * Review of #1944 — each page's language group as a chat's preview sees
 * it: its own row (the lowest id when it has several) among the main
 * line's rows the branch left alone and the branch's own pending rows, so
 * a version the chat just linked shows its group, and one it unlinked
 * shows none.
 */
async function branchGroups(
  tx: TransactionRunner,
  fq: SQL,
  key: { readonly page: string; readonly group: string },
  pageIds: readonly string[],
  overlay: ReadonlyMap<string, PluginRowState>,
  shown: SQL,
): Promise<Map<string, string>> {
  const pageCol = ident(key.page);
  const groupCol = ident(key.group);
  const main = (await tx.execute(sql`
    SELECT DISTINCT ON (src.${pageCol}) src.${pageCol}::text AS page_id, src.id::text AS id,
           src.${groupCol}::text AS grp
    FROM ${fq} src
    WHERE src.${pageCol} = ANY(${uuidArray(pageIds)}) AND ${shown}
      AND NOT (src.id = ANY(${uuidArray([...overlay.keys()])}))
    ORDER BY src.${pageCol}, src.id
  `)) as unknown as { page_id: string; id: string; grp: string | null }[];
  const own = new Map<string, { id: string; grp: string }>();
  const take = (pageId: string, id: string, grp: unknown) => {
    if (typeof grp !== "string" || grp === "") return;
    const held = own.get(pageId);
    if (held === undefined || id < held.id) own.set(pageId, { id, grp });
  };
  for (const r of main) take(r.page_id, r.id, r.grp);
  for (const [id, state] of overlay) {
    if (state.deletedAt !== null) continue;
    const page = state.values[key.page];
    if (typeof page === "string" && pageIds.includes(page)) take(page, id, state.values[key.group]);
  }
  return new Map([...own].map(([pageId, g]) => [pageId, g.grp]));
}

/**
 * A preview of a chat's draft over a draft table: the branch's pending
 * rows (inserts, edits, deletes). Null for any other read.
 */
async function branchOverlay(
  tx: TransactionRunner,
  use: DeclaredSourceUse,
  view: PageDataView,
): Promise<ReadonlyMap<string, PluginRowState> | null> {
  if (view.kind !== "preview" || view.branchId === null || use.regions || use.table === null)
    return null;
  const from = use.source.from as Extract<PluginDeclaredSource["from"], { table: string }>;
  return loadBranchRowStates(tx, {
    pluginId: use.pluginId,
    table: from.table,
    chatBranchId: view.branchId,
  });
}

/** Whether an overlay row matches the source's constant filters. */
function matchesWhere(
  row: Readonly<Record<string, unknown>>,
  where: Readonly<Record<string, SourceScalar | readonly SourceScalar[]>>,
): boolean {
  return Object.entries(where).every(([column, v]) => {
    const values = (Array.isArray(v) ? v : [v]) as readonly SourceScalar[];
    const actual = row[column] ?? null;
    return values.some((x) => x === actual);
  });
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a) < String(b) ? -1 : 1;
}

/**
 * The main-line rows with the branch's pending rows laid over them, per
 * page in the source's order, `limit` per page. Preview only (one page at
 * a time), so the in-memory order is fine.
 */
function withOverlay(
  rows: readonly ReadRow[],
  overlay: ReadonlyMap<string, PluginRowState>,
  use: DeclaredSourceUse,
  pageIds: readonly string[],
  limit: number,
  /** A group key: each page's group as the branch sees it ({@link branchGroups}). */
  pageGroups?: ReadonlyMap<string, string>,
): ReadRow[] {
  const from = use.source.from as Extract<PluginDeclaredSource["from"], { table: string }>;
  const added: ReadRow[] = [];
  for (const [id, state] of overlay) {
    if (state.deletedAt !== null) continue;
    const row: Readonly<Record<string, unknown>> = { ...state.values, id };
    if (!matchesWhere(row, from.where ?? {})) continue;
    if (from.key === "site") {
      added.push({ page_id: null, key_value: null, row });
    } else if ("group" in from.key) {
      const grp = row[from.key.group];
      for (const [pageId, group] of pageGroups ?? []) {
        if (String(grp) === group) added.push({ page_id: pageId, key_value: group, row });
      }
    } else {
      const page = row[from.key.page];
      if (typeof page === "string" && pageIds.includes(page)) {
        added.push({ page_id: page, key_value: page, row });
      }
    }
  }
  const all = [...rows, ...added];
  const groups = new Map<string, ReadRow[]>();
  for (const r of all) {
    const k = r.page_id ?? "";
    const list = groups.get(k);
    if (list) list.push(r);
    else groups.set(k, [r]);
  }
  const order = [...from.order, { column: "id", dir: "asc" as const }];
  const out: ReadRow[] = [];
  for (const list of groups.values()) {
    const seen = new Set<string>();
    const sorted = list
      .filter((r) => {
        const id = String(r.row.id);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .sort((a, b) => {
        for (const o of order) {
          const c = compareValues(a.row[o.column], b.row[o.column]);
          if (c !== 0) return o.dir === "desc" ? -c : c;
        }
        return 0;
      });
    out.push(...sorted.slice(0, limit));
  }
  return out;
}

/** A date column's value as ISO 8601 (UTC), or null. */
function isoDate(value: unknown): string | null {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** The page links of one read: each shipped page's path, and its absolute URL when hosts may differ. */
interface PageLinks {
  readonly urls: ReadonlyMap<string, string>;
  readonly absolute: ReadonlyMap<string, string> | null;
}

/** The origin of an absolute URL, or null for anything else. */
function originOf(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * The link from `pageId` to `target`: its path on the same host, its
 * absolute URL when the two pages are served from different hosts.
 */
function pageHref(links: PageLinks, target: string, pageId: string, path: string): string {
  if (links.absolute === null) return path;
  const to = links.absolute.get(target);
  const toOrigin = originOf(to);
  const fromOrigin = originOf(links.absolute.get(pageId));
  return to !== undefined && toOrigin !== null && fromOrigin !== null && toOrigin !== fromOrigin
    ? to
    : path;
}

/**
 * One entry of a source on `pageId`: every field's value checked and
 * owned by the plugin. Null when a page link names a page the render
 * does not ship.
 */
function entryOf(
  use: DeclaredSourceUse,
  id: string,
  row: Readonly<Record<string, unknown>>,
  pageId: string,
  links: PageLinks,
): PluginSourceEntry | null {
  const values: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(use.source.fields)) {
    let value: unknown;
    if ("pageLink" in f) {
      const target = row[f.pageLink];
      if (target === null || target === undefined) {
        value = null;
      } else {
        const url = links.urls.get(String(target));
        if (url === undefined) return null;
        value = { href: pageHref(links, String(target), pageId, url) };
      }
    } else if ("isCurrentPage" in f) {
      value = row[f.isCurrentPage] === pageId;
    } else {
      const raw = row[f.column];
      value =
        raw === null || raw === undefined
          ? null
          : f.type === "number"
            ? Number(raw)
            : f.type === "boolean"
              ? raw === true
              : f.type === "date"
                ? isoDate(raw)
                : String(raw);
    }
    const field = declaredFieldDef(name, f);
    const checked = checkPluginValue(field, value);
    values[name] = checked.ok
      ? pluginValue(
          { plugin: use.pluginSlug, point: use.source.name, address: name, type: field.type },
          checked.value,
        )
      : refusedPluginValue(
          pluginValueRefusedMarker(use.pluginSlug, use.source.name, name, checked.rule),
        );
  }
  return { id, plugin: use.pluginSlug, values };
}
