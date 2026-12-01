// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — what the content feed reads for a chunk, beside the pages' facts
 * (which the Stage's build or the staged page store supply): each
 * subscriber's settings for the chunk's pages and modules, its own rows by
 * key, and once per run its run inputs.
 *
 * Every plugin's tables sit in its own schema behind its own row-level
 * policy, so these reads are one per plugin and table: never one per page,
 * per batch or per retry. The core reads of a chunk (the store, the
 * delivery state) are shared by every plugin and live in the ops
 * (`content_feed.*`).
 */

import {
  type ConfigEntityKind,
  type ContentFeedList,
  type ContentFeedListEntry,
  type ContentFeedRoleList,
  type ContentFeedRow,
  type ContentFeedRunInputs,
  type ContentFeedSettings,
  FEED_RUN_INPUT_BYTES,
  type PageOutputFacts,
  type PluginConfigReader,
} from "@caelo-cms/plugin-sdk";
import { execute } from "@caelo-cms/query-api";
import { hostAdminQueryFor } from "../capabilities.js";
import { hostInfra, type LoadedPlugin } from "../dispatch.js";
import type { HostAdminQuery } from "../host-admin-query.js";
import { feedReadInvocation, hasGrantedCapability, type PageSubscriber } from "./subscribers.js";

/** The plugin's private-storage handle for the host's reads and writes on its behalf. */
export function feedAdminQuery(plugin: LoadedPlugin, runId: string | null): HostAdminQuery {
  return hostAdminQueryFor(plugin, hostInfra(), feedReadInvocation(runId));
}

/** A page as its settings are read: its id and its placements (none for page settings alone). */
export type SettingsOf = Pick<PageOutputFacts, "pageId"> & {
  readonly modules: readonly Pick<
    PageOutputFacts["modules"][number],
    "moduleId" | "contentInstanceId"
  >[];
};

function declaresEntities(plugin: LoadedPlugin, kind: ConfigEntityKind): boolean {
  return Boolean((plugin.definition.entityConfig as Record<string, unknown> | undefined)?.[kind]);
}

/**
 * Per page, the subscriber's settings for it and its modules and content
 * instances: one read per kind of settings for the whole chunk.
 */
export async function readSettings(
  plugin: LoadedPlugin,
  reader: PluginConfigReader | null,
  pages: readonly SettingsOf[],
): Promise<Map<string, ContentFeedSettings>> {
  const out = new Map<string, ContentFeedSettings>();
  const read = async (kind: ConfigEntityKind, ids: readonly string[]) =>
    reader && declaresEntities(plugin, kind) && ids.length > 0
      ? await reader.entities(kind, [...new Set(ids)])
      : new Map<string, Readonly<Record<string, unknown>>>();
  const page = await read(
    "page",
    pages.map((p) => p.pageId),
  );
  const modules = await read(
    "module",
    pages.flatMap((p) => p.modules.map((m) => m.moduleId)),
  );
  const instances = await read(
    "contentInstance",
    pages.flatMap((p) =>
      p.modules.map((m) => m.contentInstanceId).filter((x): x is string => x !== null),
    ),
  );
  const pick = (
    values: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
    ids: readonly (string | null)[],
  ) => {
    const o: Record<string, Readonly<Record<string, unknown>>> = {};
    for (const id of ids) {
      const v = id === null ? undefined : values.get(id);
      if (id !== null && v) o[id] = v;
    }
    return o;
  };
  for (const p of pages) {
    out.set(p.pageId, {
      page: declaresEntities(plugin, "page") ? (page.get(p.pageId) ?? {}) : null,
      modules: pick(
        modules,
        p.modules.map((m) => m.moduleId),
      ),
      contentInstances: pick(
        instances,
        p.modules.map((m) => m.contentInstanceId),
      ),
    });
  }
  return out;
}

/** Per page, per `ownRows` table, the subscriber's rows keyed to it: one read per table. */
export async function readOwnRows(
  sub: PageSubscriber,
  query: HostAdminQuery | null,
  pageIds: readonly string[],
): Promise<Map<string, Record<string, ContentFeedRow[]>>> {
  const out = new Map<string, Record<string, ContentFeedRow[]>>();
  for (const id of pageIds) out.set(id, {});
  const tables = sub.subscription.ownRows ?? [];
  if (tables.length === 0 || pageIds.length === 0) return out;
  if (!query)
    throw new Error(
      `plugin "${sub.plugin.slug}" subscribes to its own rows, but its private storage grant (cms_admin_schema) is missing — the Owner approves it in Settings → Plugins`,
    );
  for (const { table, key } of tables) {
    for (const id of pageIds) (out.get(id) as Record<string, ContentFeedRow[]>)[table] = [];
    const rows = await query.readByKeys<string, ContentFeedRow>(table, key, [...pageIds]);
    for (const row of rows) {
      const k = String(row[key] ?? "").toLowerCase();
      out.get(k)?.[table]?.push(row);
    }
  }
  return out;
}

/** Rows of own tables by a column's values, for a handler's `needs`. */
export async function readOwnRowsByValues(
  query: HostAdminQuery | null,
  slug: string,
  wanted: Readonly<
    Record<
      string,
      { readonly column: string; readonly values: readonly (string | number | boolean)[] }
    >
  >,
): Promise<Record<string, ContentFeedRow[]>> {
  const out: Record<string, ContentFeedRow[]> = {};
  const entries = Object.entries(wanted);
  if (entries.length === 0) return out;
  if (!query)
    throw new Error(
      `plugin "${slug}" asked for its own rows, but its private storage grant (cms_admin_schema) is missing`,
    );
  for (const [table, { column, values }] of entries)
    out[table] = await query.readByKeys<string, ContentFeedRow>(table, column, values);
  return out;
}

interface ListItem {
  readonly id?: string;
  readonly node: string;
  readonly values?: Readonly<Record<string, unknown>>;
  readonly children?: readonly ListItem[];
}

function listEntries(items: readonly ListItem[]): ContentFeedListEntry[] {
  return items.map((i) => ({
    id: i.id ?? null,
    node: i.node,
    values: i.values ?? {},
    children: listEntries(i.children ?? []),
  }));
}

/**
 * The subscriber's run inputs, read once per run: the lists its
 * configuration names and its whole own tables. Refused past
 * {@link FEED_RUN_INPUT_BYTES}: they travel with every call.
 */
export async function readRunInputs(
  sub: PageSubscriber,
  reader: PluginConfigReader | null,
  query: HostAdminQuery | null,
): Promise<ContentFeedRunInputs> {
  const declared = sub.plugin.definition.contentFeed?.runInputs;
  const lists: Record<string, ContentFeedList | null> = {};
  const listsByRole: Record<string, ContentFeedRoleList[]> = {};
  const ownTables: Record<string, ContentFeedRow[]> = {};
  if (!declared) return { lists, listsByRole, ownTables };
  const asPlugin = () => {
    const { plugin } = sub;
    return {
      actorId: plugin.pluginActorId,
      actorKind: "plugin" as const,
      pluginId: plugin.pluginId,
      requestId: `plugin-${plugin.slug}-feed`,
    };
  };
  const mayRead = (op: string): boolean => {
    const { plugin } = sub;
    const cmsOps =
      plugin.provenance === "runtime-authored"
        ? (plugin.externalApproval?.cmsOperations ?? [])
        : null;
    return hasGrantedCapability(plugin, "cms_admin") && (!cmsOps || cmsOps.includes(op));
  };
  if ((declared.listRoles ?? []).length > 0) {
    // As the plugin, like its own ctx.cms read: links come as page references.
    if (!mayRead("lists.list"))
      throw new Error(
        `plugin "${sub.plugin.slug}" names list roles as run inputs, but holds no cms_admin grant for lists.list — declare lists.list among its cms_admin operations and ship a version for the Owner to approve`,
      );
    const infra = hostInfra();
    for (const role of declared.listRoles ?? []) {
      const r = await execute(infra.registry, infra.adapter, asPlugin(), "lists.list", {
        role,
        includeItems: true,
      });
      if (!r.ok)
        throw new Error(
          `plugin "${sub.plugin.slug}": its run input lists of role "${role}" could not be read (${"message" in r.error ? String(r.error.message) : r.error.kind})`,
        );
      listsByRole[role] = (
        r.value as { lists: { id: string; slug: string; name: string; items?: ListItem[] }[] }
      ).lists.map((l) => ({
        id: l.id,
        slug: l.slug,
        name: l.name,
        items: listEntries(l.items ?? []),
      }));
    }
  }
  if ((declared.lists ?? []).length > 0) {
    if (!reader)
      throw new Error(
        `plugin "${sub.plugin.slug}" names lists by configuration path, but declares no configuration`,
      );
    // The plugin reads the lists as itself: links come as `caelo:page/<id>`
    // references, as its own `ctx.cms` read would have them, and only with
    // the grant that read would need.
    const { plugin } = sub;
    const cmsOps =
      plugin.provenance === "runtime-authored"
        ? (plugin.externalApproval?.cmsOperations ?? [])
        : null;
    if (!hasGrantedCapability(plugin, "cms_admin") || (cmsOps && !cmsOps.includes("lists.get")))
      throw new Error(
        `plugin "${plugin.slug}" names lists as run inputs, but holds no cms_admin grant for lists.get — declare lists.get among its cms_admin operations and ship a version for the Owner to approve`,
      );
    const values = await reader.get();
    const infra = hostInfra();
    for (const path of declared.lists ?? []) {
      let at: unknown = values;
      for (const part of path.split(".")) at = (at as Record<string, unknown> | undefined)?.[part];
      if (at === null || at === undefined || at === "") {
        lists[path] = null;
        continue;
      }
      if (typeof at !== "string")
        throw new Error(
          `plugin "${sub.plugin.slug}" names run input list "${path}", whose configuration value is not a list id`,
        );
      const r = await execute(
        infra.registry,
        infra.adapter,
        {
          actorId: plugin.pluginActorId,
          actorKind: "plugin",
          pluginId: plugin.pluginId,
          requestId: `plugin-${plugin.slug}-feed`,
        },
        "lists.get",
        { id: at },
      );
      if (!r.ok)
        throw new Error(
          `plugin "${sub.plugin.slug}": its configuration (${path}) names list ${at}, which could not be read (${"message" in r.error ? String(r.error.message) : r.error.kind}) — pick another list in Settings → Plugin settings, and Stage again`,
        );
      const list = (r.value as { list: { id: string; items: ListItem[] } }).list;
      lists[path] = { id: list.id, items: listEntries(list.items) };
    }
  }
  if ((declared.ownTables ?? []).length > 0) {
    if (!query)
      throw new Error(
        `plugin "${sub.plugin.slug}" reads its own tables as run inputs, but its private storage grant (cms_admin_schema) is missing`,
      );
    for (const table of declared.ownTables ?? [])
      ownTables[table] = await query.readAll<string, ContentFeedRow>(table);
  }
  const run = { lists, listsByRole, ownTables };
  const bytes = Buffer.byteLength(JSON.stringify(run));
  if (bytes > FEED_RUN_INPUT_BYTES)
    throw new Error(
      `plugin "${sub.plugin.slug}": its run inputs take ${bytes} bytes, more than the ${FEED_RUN_INPUT_BYTES} that travel with every call — key the rows to pages (contentFeed ownRows) instead of reading whole tables`,
    );
  return run;
}
