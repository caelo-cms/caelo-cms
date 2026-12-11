// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — the gate of a render call whose point declares its reads
 * (`renderOwnRows.<point>`, render-own-rows.ts).
 *
 * The declaration is the Owner-approved statement of what the point's
 * answers depend on; the Stage keeps a page on the strength of it. So it is
 * enforced, not trusted: while the call runs, its invocation carries this
 * gate, and the plugin's storage and core handles (capabilities.ts) ask it
 * before every read. A read outside the declaration is refused with the
 * next step, so the render point fails loudly (a render failure, which
 * Publish live refuses) instead of answering from data no page records.
 * The handles are the same for a shipped plugin in process and a sandboxed
 * one behind the broker, so the gate holds for both (one plugin model,
 * CLAUDE.md §2).
 *
 * - **Storage:** the declared rows came with the call (`args.ownRows`); the
 *   handle answers only reads of a `byKey` table that name values of a
 *   declared column, and notes each value for the call's pages. A visitor
 *   table (`ctx.query`) is never read in a declared render: visitors write it
 *   where the change journal does not see it.
 * - **Core:** only the operations `core` declares, with page inputs inside
 *   the relation they declare (the call's pages, their groups, list
 *   resolve's scope).
 */

import {
  type PluginInvocation,
  type RenderCorePages,
  type RenderOwnRowsPoint,
  type RenderOwnRowsSpec,
  type RenderRowsCover,
  renderColumnKind,
  renderCorePages,
  renderDistinctKey,
  renderFilterColumns,
  renderKeySpellingError,
  renderKeyText,
  renderVisibleColumns,
  renderVisibleRow,
} from "@caelo-cms/plugin-sdk";
import { listAddressUnit, RENDER_CORE_READS, type ReadKey, readKey } from "@caelo-cms/shared";
import type { LoadedPlugin } from "./dispatch.js";

/** What one declared render call may read, and what it noted. */
export interface RenderGate {
  readonly pluginSlug: string;
  readonly pluginId: string;
  readonly point: RenderOwnRowsPoint;
  /**
   * #1970 — the part of the declaration the call is held to, as refusals
   * name it: the point, or `listResolve.units.<kind>` for a call about one
   * kind of list unit.
   */
  readonly declaration: string;
  /**
   * What the call read by keys it found itself (`byKey`) and through its
   * scope. No page's record takes these: which keys a call reads depends
   * on every item it is asked about, so a page records a `byKey` table
   * whole instead (render-own-rows.ts), and list resolve by unit.
   */
  readonly noted: Set<ReadKey>;
  /**
   * What the gate refused during the call. A refusal fails the call even
   * when the plugin catches it (`runRenderCall`): an answer given past a
   * refused read is one the page's keys do not cover.
   */
  readonly refusals: readonly string[];
  /** Record a refusal of the call (a handle a declared render may not use) and return it to throw. */
  refuse(message: string): Error;
  /** Refuse a storage read outside the declaration, or note what it reads. */
  storageRead(opName: string, input: unknown): void;
  /**
   * A storage read's answer as the call may see it: the rows of a table
   * the point declares `columns` for carry only the columns it sees
   * (`renderVisibleColumns`), as the rows that came with the call do.
   */
  storageAnswer<T>(opName: string, input: unknown, output: T): T;
  /** Refuse a core read outside the declaration, or note what it reads. */
  coreRead(opName: string, input: unknown): void;
  /**
   * A core read's answer as the call may see it: what it names of the
   * scope is learnt (its contents' modules), a `pages.list` answer is cut
   * to the pages' link faces (id, path, status), all the call's pages
   * record of the pages it names, and a `lists.list` answer loses the
   * lists' usage (other pages and modules).
   */
  coreAnswer<T>(opName: string, output: T): T;
}

const gates = new WeakMap<PluginInvocation, RenderGate>();

/** `invocation` under `gate`: the handles built for it ask the gate before every read. */
export function withRenderGate(invocation: PluginInvocation, gate: RenderGate): PluginInvocation {
  gates.set(invocation, gate);
  return invocation;
}

/** The gate of a declared render call's invocation, if it has one. */
export function renderGateOf(invocation: PluginInvocation): RenderGate | undefined {
  return gates.get(invocation);
}

/** The values a storage call's input restricts `column` to, or null. */
function restricted(opName: string, input: unknown, column: string): readonly unknown[] | null {
  const i = (input ?? {}) as {
    column?: unknown;
    values?: unknown;
    filter?: Record<string, unknown>;
  };
  if (opName.endsWith(".read_by_keys") && i.column === column && Array.isArray(i.values))
    return i.values;
  const filter = i.filter ?? {};
  const anyOf = filter.anyOf as Record<string, unknown> | undefined;
  if (anyOf && Array.isArray(anyOf[column])) return anyOf[column] as unknown[];
  if (Object.hasOwn(filter, column)) return [filter[column]];
  return null;
}

/** What a scoped list-resolve call is about: its reads name nothing else. */
export interface RenderGateScope {
  readonly listIds: readonly string[];
  readonly contentInstanceIds: readonly string[];
  readonly pageIds: readonly string[];
  /** The plugin sources the scope carries (`scope.sources[].name`). */
  readonly sourceNames?: readonly string[];
}

/** Scoped core reads whose `ids` name what the scope lists. */
const SCOPE_IDS: Readonly<Record<string, "lists" | "contents">> = {
  "lists.list": "lists",
  "content_instances.list": "contents",
};

const DECLARE =
  'declare it in renderOwnRows (byItem, byLanguage, byValue, tables or byKey; docs/content-feed.md "Own rows with a render chunk")';

/**
 * The gate of one declared call of `point` (see the file header).
 *
 * @param itemPages - the call's pages (a page point's items)
 * @param groupPages - the call's pages and every page of their groups
 */
export function renderGate(args: {
  readonly plugin: LoadedPlugin;
  readonly point: RenderOwnRowsPoint;
  /**
   * #1970 — where `spec` is declared, when it is not the point's whole
   * declaration (a list-resolve call about one kind of unit:
   * `listResolve.units.source`): the refusals name it.
   */
  readonly declaration?: string;
  readonly spec: RenderOwnRowsSpec;
  readonly itemPages: ReadonlySet<string>;
  readonly groupPages: ReadonlySet<string>;
  /**
   * Tables whose rows keyed to the items did not travel with the call (too
   * large for one message): the plugin reads them itself, by these keys only.
   */
  readonly brokered?: ReadonlyMap<string, readonly RenderRowsCover[]>;
  /** Declared distinct reads whose values did not travel with the call (`renderDistinctKey`). */
  readonly brokeredDistinct?: readonly string[];
  readonly scope?: RenderGateScope;
}): RenderGate {
  const { plugin, spec } = args;
  // In what it says: the point, or the part of its declaration the call is held to.
  const point = args.declaration ?? args.point;
  const pid = plugin.pluginId;
  const where = `render point ${point} of plugin "${plugin.slug}"`;
  const noted = new Set<ReadKey>();
  const refusals: string[] = [];
  const refuse = (message: string): Error => {
    refusals.push(message);
    return new Error(message);
  };
  const byKey = new Map<string, { column: string; address: boolean }[]>();
  for (const b of spec.byKey ?? [])
    byKey.set(b.table, [
      ...(byKey.get(b.table) ?? []),
      { column: b.column, address: b.as === "address" },
    ]);
  const core = new Map<string, RenderCorePages>();
  for (const c of spec.core ?? []) {
    const pages = renderCorePages(c);
    if (pages !== undefined) core.set(c.operation, pages);
  }
  const scopeLists = new Set(args.scope?.listIds ?? []);
  const scopeInstances = new Set(args.scope?.contentInstanceIds ?? []);
  const scopePages = new Set(args.scope?.pageIds ?? []);
  const scopeSources = new Set(args.scope?.sourceNames ?? []);
  /** The modules of the scope's contents, as the call's content_instances.list answered them. */
  const scopeModules = new Set<string>();
  const kindOf = (table: string, column: string) =>
    renderColumnKind(plugin.definition.tables?.[table]?.columns, column);
  /**
   * The withheld rows' covers, per table and column, as their text: the
   * call's keys and fixed keys, and the key prefixes (the table's rows of a
   * declared prefix stayed behind with its item rows).
   */
  const brokeredKeys = new Map<string, Map<string, { keys: Set<string>; prefixes: string[] }>>();
  /** Withheld tables the call read whole: any read of them is one the call may make. */
  const brokeredWhole = new Set<string>();
  for (const [table, covers] of args.brokered ?? []) {
    const columns = new Map<string, { keys: Set<string>; prefixes: string[] }>();
    for (const c of covers) {
      if ("all" in c) {
        brokeredWhole.add(table);
        continue;
      }
      const of = columns.get(c.column) ?? { keys: new Set<string>(), prefixes: [] };
      if ("prefix" in c) of.prefixes.push(c.prefix);
      else for (const v of c.values) of.keys.add(renderKeyText(kindOf(table, c.column), v));
      columns.set(c.column, of);
    }
    brokeredKeys.set(table, columns);
  }
  /** Refuse a key spelled other than the column's text writes it (renderKeySpellingError). */
  const spelled = (table: string, column: string, values: readonly unknown[]): void => {
    for (const v of values) {
      const wrong = renderKeySpellingError(kindOf(table, column), v);
      if (wrong !== null)
        throw refuse(
          `${where}: reads "${table}" by ${column} = ${wrong} — name the key as the column holds it, so the key the page records is the one a change of the row names`,
        );
    }
  };
  /** Per table, the columns the point sees (null: every column). */
  const visibleOf = new Map<string, ReadonlySet<string> | null>();
  const visible = (table: string): ReadonlySet<string> | null => {
    if (!visibleOf.has(table)) visibleOf.set(table, renderVisibleColumns(spec, table));
    return visibleOf.get(table) ?? null;
  };
  /** Refuse a read that filters or orders by a column the point does not see. */
  const seen = (opName: string, table: string, input: unknown): void => {
    const cols = visible(table);
    if (cols === null) return;
    const i = (input ?? {}) as { column?: unknown; filter?: unknown; where?: unknown };
    const named = [
      ...(typeof i.column === "string" ? [i.column] : []),
      ...(i.filter !== null && typeof i.filter === "object"
        ? renderFilterColumns(i.filter as Record<string, unknown>)
        : []),
      ...(i.where !== null && typeof i.where === "object" ? Object.keys(i.where) : []),
    ];
    const hidden = named.find((c) => !cols.has(c));
    if (hidden !== undefined)
      throw refuse(
        `${where}: ${opName} of "${table}" names "${hidden}", a column renderOwnRows.${point}.columns leaves out — the point sees ${[...cols].sort().join(", ")}; add it to columns.${table}`,
      );
  };
  /** Refuse a list address outside the call's scope (a scoped list-resolve call). */
  const inScope = (table: string, column: string, unit: string): void => {
    if (args.scope === undefined) return;
    const slash = unit.indexOf("/");
    const kind = unit.slice(0, slash);
    const id = unit.slice(slash + 1);
    const allowed =
      kind === "list"
        ? scopeLists.has(id)
        : kind === "instance"
          ? scopeInstances.has(id)
          : kind === "page"
            ? scopePages.has(id)
            : scopeSources.has(id);
    if (!allowed)
      throw refuse(
        `${where}: reads ${table}.${column} of "${unit}", which the call's scope does not name — read the addresses of the scope's lists, contents, pages and sources only`,
      );
  };

  return {
    pluginSlug: plugin.slug,
    pluginId: pid,
    point: args.point,
    declaration: point,
    noted,
    refusals,
    refuse,
    storageRead(opName, input) {
      const table = String((input as { table?: unknown } | null)?.table ?? "");
      if (opName.startsWith("plugin_public_storage."))
        throw refuse(
          `${where}: reads no visitor table ("${table}"): visitors write it where the Stage cannot follow it — show visitor data through a declared source over a collected table (docs/plugin-page-data.md)`,
        );
      seen(opName, table, input);
      // A table the call read whole, whose rows stayed behind: every page
      // of the call records it whole.
      if (brokeredWhole.has(table)) return;
      // A declared distinct read whose values stayed behind, made as declared.
      if (opName.endsWith(".distinct") && (args.brokeredDistinct ?? []).length > 0) {
        const i = (input ?? {}) as { column?: unknown; filter?: unknown };
        const key = renderDistinctKey({
          table,
          column: String(i.column ?? ""),
          where: (i.filter ?? {}) as Record<string, unknown>,
        });
        if (args.brokeredDistinct?.includes(key)) return;
      }
      const sent = brokeredKeys.get(table);
      if (sent !== undefined) {
        // A read of the item rows that stayed behind: by values of a key
        // column, each one of the call's keys, spelled as the column's text.
        const keyed = [...sent].some(([column, { keys, prefixes }]) => {
          const kind = kindOf(table, column);
          return (
            restricted(opName, input, column)?.every(
              (v) =>
                renderKeySpellingError(kind, v) === null &&
                (keys.has(renderKeyText(kind, v)) ||
                  (typeof v === "string" && prefixes.some((p) => v.startsWith(p)))),
            ) ?? false
          );
        });
        if (keyed) return;
        // Not by the call's keys: a read its byKey declaration allows still is.
        if (!byKey.has(table))
          throw refuse(
            `${where}: reads its ${table} rows by the call's keys only (${[...sent.keys()].join(", ")}) — the rows renderOwnRows.${point}.byItem declares`,
          );
      }
      const declared = byKey.get(table);
      if (declared === undefined)
        throw refuse(
          `${where}: "${table}" is not read during the call — the rows renderOwnRows.${point} declares came with it (args.ownRows: read them through renderRowsQuery(ctx.adminQuery, args)); for other rows, ${DECLARE}`,
        );
      for (const d of declared) {
        const values = restricted(opName, input, d.column);
        if (values === null) continue;
        spelled(table, d.column, values);
        noted.add(readKey.pluginReaders(pid, table));
        // A uuid compares as PostgreSQL writes it (lowercase), whatever case
        // the read named it in: the key a changed row names is its text.
        const kind = kindOf(table, d.column);
        for (const v of values) {
          const value = renderKeyText(kind, v);
          const unit = d.address ? listAddressUnit(value) : null;
          if (d.address && unit === null)
            throw refuse(
              `${where}: "${value}" in ${table}.${d.column} is no list address (list/…, instance/…, page/…, source/…), which its byKey declaration says the column holds`,
            );
          if (unit !== null) inScope(table, d.column, unit);
          noted.add(
            unit !== null
              ? readKey.pluginRowUnit(pid, table, d.column, unit)
              : readKey.pluginRow(pid, table, d.column, value),
          );
        }
        return;
      }
      throw refuse(
        `${where}: a read of "${table}" names no value of ${declared.map((d) => d.column).join(" or ")}, the columns renderOwnRows.${point}.byKey declares it is read by — filter by one of them (an equality, anyOf or readByKeys)`,
      );
    },
    storageAnswer(_opName, input, output) {
      const table = String((input as { table?: unknown } | null)?.table ?? "");
      const cols = visible(table);
      if (cols === null) return output;
      const project = (rows: unknown[]) =>
        rows.map((r) =>
          r !== null && typeof r === "object"
            ? renderVisibleRow(r as Record<string, unknown>, cols)
            : r,
        );
      if (Array.isArray(output)) return project(output) as typeof output;
      const paged = output as { rows?: unknown } | null;
      if (paged !== null && typeof paged === "object" && Array.isArray(paged.rows))
        return { ...paged, rows: project(paged.rows) } as typeof output;
      return output;
    },
    coreRead(opName, input) {
      const pages = core.get(opName);
      if (pages === undefined)
        throw refuse(
          `ctx.cms.call("${opName}"): ${where} asks core only what renderOwnRows.${point}.core declares — add { operation: "${opName}" } there, with the pages its input names`,
        );
      const i = (input ?? {}) as Record<string, unknown>;
      // Counts of pages or lists per type, and where content is used (its
      // reach over other modules and pages), are no part of what the read's
      // keys follow (a page created elsewhere changes them): not in a render.
      for (const flag of ["counts", "usage"] as const)
        if (i[flag] === true)
          throw refuse(
            `ctx.cms.call("${opName}"): ${where} reads it without ${flag} ({ ${flag}: false }) — a render's answer may not depend on how many pages or lists a type has or where content is used elsewhere`,
          );
      const outside = (ids: unknown, allowed: ReadonlySet<string>, what: string): void => {
        if (!Array.isArray(ids)) return;
        const bad = ids.filter((id) => !allowed.has(String(id)));
        if (bad.length > 0)
          throw refuse(
            `ctx.cms.call("${opName}"): ${where} declares it for ${what}, and ${bad.length} of the ids it names are not (${String(bad[0])}) — ask about those only, or declare the relation its input has`,
          );
      };
      const reach = RENDER_CORE_READS[opName];
      if (pages === "item") outside(i.pageIds, args.itemPages, "the call's own pages");
      else if (pages === "group")
        outside(i.pageIds, args.groupPages, "the call's pages and their groups");
      else if (pages === "scope") {
        // A call without a scope (a list's source preview) is about the
        // whole site: nothing to stay inside.
        if (args.scope !== undefined) {
          // `ids` names lists in `lists.list` and contents in
          // `content_instances.list`, and a scoped call names them: without
          // ids either reads the whole site, whose other lists and contents
          // the call's pages record nothing of. `modules.list` names modules,
          // which a scope does not list (a module's change reaches its pages
          // anyway).
          const named = SCOPE_IDS[opName];
          if (named !== undefined) {
            if (!Array.isArray(i.ids))
              throw refuse(
                `ctx.cms.call("${opName}"): ${where} reads ${named} of its scope only — pass ids (the scope's ${named === "lists" ? "listIds" : "contentInstanceIds"})`,
              );
            outside(
              i.ids,
              named === "lists" ? scopeLists : scopeInstances,
              `the ${named} of the call's scope`,
            );
          }
          outside(i.listInstanceIds, scopeInstances, "the contents of the call's scope");
          outside(i.pageIds, scopePages, "the pages of the call's scope");
          // A single page filter (content_instances.list's `pageId`: the
          // contents placed on that page) names a page of the scope too.
          if (i.pageId !== undefined)
            outside([i.pageId], scopePages, "the pages of the call's scope");
          outside(i.listPageIds, scopePages, "the pages of the call's scope");
          // pages.list_shared_content reads the scope's contents by their
          // ids or pages (`listInstanceIds`, `listPageIds`); without them, or
          // with `onPageIds` / `layoutOnly`, it answers with every layout's
          // placements and their modules: the whole site, no scope's read.
          if (
            opName === "pages.list_shared_content" &&
            ((!Array.isArray(i.listInstanceIds) && !Array.isArray(i.listPageIds)) ||
              i.onPageIds !== undefined ||
              i.layoutOnly !== undefined)
          )
            throw refuse(
              `ctx.cms.call("pages.list_shared_content"): ${where} reads the shared content of its scope only — pass listInstanceIds (the scope's contentInstanceIds) or listPageIds (its pageIds)`,
            );
          // A content's local list is shaped by its own module, which every
          // page showing the content renders: a scoped call reads those
          // modules only, named after its content_instances.list answered.
          if (opName === "modules.list") {
            if (!Array.isArray(i.moduleIds))
              throw refuse(
                `ctx.cms.call("modules.list"): ${where} reads the modules of its scope's contents only — read the contents first (content_instances.list) and pass their moduleIds`,
              );
            outside(i.moduleIds, scopeModules, "the modules of the scope's contents");
          }
        }
        for (const k of reach?.scope ?? []) noted.add(k);
        if (Array.isArray(i.paths)) for (const p of i.paths) noted.add(readKey.path(String(p)));
      }
    },
    coreAnswer(opName, output) {
      if (opName === "content_instances.list") {
        const instances = (output as { instances?: { moduleId?: unknown }[] } | null)?.instances;
        for (const ci of instances ?? [])
          if (typeof ci.moduleId === "string") scopeModules.add(ci.moduleId);
      }
      if (opName === "lists.list" && args.scope !== undefined) {
        // The lists themselves: their usage (modules, placement counts,
        // sample pages) is other pages' data no key of the scope follows.
        const answer = output as { lists?: Record<string, unknown>[] };
        return {
          ...answer,
          lists: (answer.lists ?? []).map(({ usage: _usage, ...list }) => list),
        } as typeof output;
      }
      if (opName === "pages.list" && args.scope !== undefined) {
        const answer = output as { pages?: Record<string, unknown>[] };
        return {
          ...answer,
          pages: (answer.pages ?? []).map((p) => ({
            id: p.id,
            currentPath: p.currentPath,
            status: p.status,
          })),
        } as typeof output;
      }
      return output;
    },
  };
}
