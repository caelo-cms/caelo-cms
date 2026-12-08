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
  renderKeyText,
} from "@caelo-cms/plugin-sdk";
import { listAddressUnit, RENDER_CORE_READS, type ReadKey, readKey } from "@caelo-cms/shared";
import type { LoadedPlugin } from "./dispatch.js";

/** What one declared render call may read, and what it noted. */
export interface RenderGate {
  readonly pluginSlug: string;
  readonly pluginId: string;
  readonly point: RenderOwnRowsPoint;
  /** Keys every page of the call takes from what the call read itself (`byKey`, scope reads). */
  readonly noted: Set<ReadKey>;
  /** Refuse a storage read outside the declaration, or note what it reads. */
  storageRead(opName: string, input: unknown): void;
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
  readonly spec: RenderOwnRowsSpec;
  readonly itemPages: ReadonlySet<string>;
  readonly groupPages: ReadonlySet<string>;
  /**
   * Tables whose rows keyed to the items did not travel with the call (too
   * large for one message): the plugin reads them itself, by these keys only.
   */
  readonly brokered?: ReadonlyMap<string, readonly RenderRowsCover[]>;
  readonly scope?: {
    readonly listIds: readonly string[];
    readonly contentInstanceIds: readonly string[];
    readonly pageIds: readonly string[];
  };
}): RenderGate {
  const { plugin, point, spec } = args;
  const pid = plugin.pluginId;
  const where = `render point ${point} of plugin "${plugin.slug}"`;
  const noted = new Set<ReadKey>();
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
  /** The modules of the scope's contents, as the call's content_instances.list answered them. */
  const scopeModules = new Set<string>();

  return {
    pluginSlug: plugin.slug,
    pluginId: pid,
    point,
    noted,
    storageRead(opName, input) {
      const table = String((input as { table?: unknown } | null)?.table ?? "");
      if (opName.startsWith("plugin_public_storage."))
        throw new Error(
          `${where}: reads no visitor table ("${table}"): visitors write it where the Stage cannot follow it — show visitor data through a declared source over a collected table (docs/plugin-page-data.md)`,
        );
      const sent = args.brokered?.get(table);
      if (sent !== undefined) {
        // A read of the item rows that stayed behind: by values of a key
        // column, each one of the call's keys.
        const keyed = [...new Set(sent.flatMap((c) => ("column" in c ? [c.column] : [])))].some(
          (column) => {
            const values = restricted(opName, input, column);
            const kind = renderColumnKind(plugin.definition.tables?.[table]?.columns, column);
            return (
              values !== null &&
              values.every((v) =>
                sent.some(
                  (c) =>
                    "values" in c &&
                    c.column === column &&
                    c.values.some((x) => renderKeyText(kind, x) === renderKeyText(kind, v)),
                ),
              )
            );
          },
        );
        // Not by the call's keys: a read its byKey declaration allows still is.
        if (!keyed && !byKey.has(table))
          throw new Error(
            `${where}: reads its ${table} rows by the call's keys only (${sent
              .map((c) => ("column" in c ? c.column : "all"))
              .join(", ")}) — the rows renderOwnRows.${point}.byItem declares`,
          );
        if (keyed) return;
      }
      const declared = byKey.get(table);
      if (declared === undefined)
        throw new Error(
          `${where}: "${table}" is not read during the call — the rows renderOwnRows.${point} declares came with it (args.ownRows: read them through renderRowsQuery(ctx.adminQuery, args)); for other rows, ${DECLARE}`,
        );
      for (const d of declared) {
        const values = restricted(opName, input, d.column);
        if (values === null) continue;
        noted.add(readKey.pluginReaders(pid, table));
        // A uuid compares as PostgreSQL writes it (lowercase), whatever case
        // the read named it in: the key a changed row names is its text.
        const kind = renderColumnKind(plugin.definition.tables?.[table]?.columns, d.column);
        for (const v of values) {
          const value = renderKeyText(kind, v);
          const unit = d.address ? listAddressUnit(value) : null;
          if (d.address && unit === null)
            throw new Error(
              `${where}: "${value}" in ${table}.${d.column} is no list address (list/…, instance/…, page/…, source/…), which its byKey declaration says the column holds`,
            );
          noted.add(
            unit !== null
              ? readKey.pluginRowUnit(pid, table, d.column, unit)
              : readKey.pluginRow(pid, table, d.column, value),
          );
        }
        return;
      }
      throw new Error(
        `${where}: a read of "${table}" names no value of ${declared.map((d) => d.column).join(" or ")}, the columns renderOwnRows.${point}.byKey declares it is read by — filter by one of them (an equality, anyOf or readByKeys)`,
      );
    },
    coreRead(opName, input) {
      const pages = core.get(opName);
      if (pages === undefined)
        throw new Error(
          `ctx.cms.call("${opName}"): ${where} asks core only what renderOwnRows.${point}.core declares — add { operation: "${opName}" } there, with the pages its input names`,
        );
      const i = (input ?? {}) as Record<string, unknown>;
      // Counts of pages or lists per type, and where content is used (its
      // reach over other modules and pages), are no part of what the read's
      // keys follow (a page created elsewhere changes them): not in a render.
      for (const flag of ["counts", "usage"] as const)
        if (i[flag] === true)
          throw new Error(
            `ctx.cms.call("${opName}"): ${where} reads it without ${flag} ({ ${flag}: false }) — a render's answer may not depend on how many pages or lists a type has or where content is used elsewhere`,
          );
      const outside = (ids: unknown, allowed: ReadonlySet<string>, what: string): void => {
        if (!Array.isArray(ids)) return;
        const bad = ids.filter((id) => !allowed.has(String(id)));
        if (bad.length > 0)
          throw new Error(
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
              throw new Error(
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
            throw new Error(
              `ctx.cms.call("pages.list_shared_content"): ${where} reads the shared content of its scope only — pass listInstanceIds (the scope's contentInstanceIds) or listPageIds (its pageIds)`,
            );
          // A content's local list is shaped by its own module, which every
          // page showing the content renders: a scoped call reads those
          // modules only, named after its content_instances.list answered.
          if (opName === "modules.list") {
            if (!Array.isArray(i.moduleIds))
              throw new Error(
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
