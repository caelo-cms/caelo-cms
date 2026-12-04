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
  BULK_KEYS_MAX,
  type ConfigEntityKind,
  type ContentFeedLayoutChrome,
  type ContentFeedList,
  type ContentFeedListEntry,
  type ContentFeedPluginTexts,
  type ContentFeedRoleList,
  type ContentFeedRow,
  type ContentFeedRunInputs,
  type ContentFeedSettings,
  FEED_RUN_INPUT_BYTES,
  type PageOutputFacts,
  type PluginConfigReader,
  runInputFor,
  runInputTables,
} from "@caelo-cms/plugin-sdk";
import { execute } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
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

/** What {@link readOwnRowsWithGroups} read for a chunk's pages. */
export interface ChunkOwnRows {
  /** Per page (the asked ones and their group's), per `ownRows` table, its rows. */
  readonly rows: Map<string, Record<string, ContentFeedRow[]>>;
  /** Pages the group rows name beside the asked ones (lower-case ids), in order. */
  readonly siblings: string[];
  /** Per page with a group, the id of the set of pages that belong together. */
  readonly together: Map<string, string>;
}

const lower = (v: unknown): string => String(v ?? "").toLowerCase();

async function rowsByKeys(
  query: HostAdminQuery,
  table: string,
  column: string,
  values: readonly string[],
): Promise<ContentFeedRow[]> {
  const out: ContentFeedRow[] = [];
  for (let i = 0; i < values.length; i += BULK_KEYS_MAX)
    out.push(
      ...(await query.readByKeys<string, ContentFeedRow>(
        table,
        column,
        values.slice(i, i + BULK_KEYS_MAX),
      )),
    );
  return out;
}

/**
 * Per page, per `ownRows` table, the subscriber's rows keyed to it: one
 * read per table. A table with a `group` takes one read more: the rows
 * that share the group column's value with a row of an asked page. Those
 * rows name the other pages of each group (`siblings`); every page of a
 * group, asked or sibling, carries the group's rows, and the other tables
 * are read for the siblings too.
 */
export async function readOwnRowsWithGroups(
  sub: PageSubscriber,
  query: HostAdminQuery | null,
  pageIds: readonly string[],
): Promise<ChunkOwnRows> {
  const rows = new Map<string, Record<string, ContentFeedRow[]>>();
  const together = new Map<string, string>();
  for (const id of pageIds) rows.set(id, {});
  const tables = sub.subscription.ownRows ?? [];
  if (tables.length === 0 || pageIds.length === 0) return { rows, siblings: [], together };
  if (!query)
    throw new Error(
      `plugin "${sub.plugin.slug}" subscribes to its own rows, but its private storage grant (cms_admin_schema) is missing — the Owner approves it in Settings → Plugins`,
    );
  const asked = new Set(pageIds.map(lower));
  const siblings: string[] = [];
  const grouped = tables.find((t) => t.group !== undefined);
  if (grouped?.group) {
    const { table, key, group } = grouped;
    const own = await rowsByKeys(query, table, key, [...pageIds]);
    // A row without a group value ties its page to nothing.
    const groups = [
      ...new Set(own.map((r) => r[group]).filter((g) => g !== null && g !== undefined)),
    ].map(String);
    const all = groups.length > 0 ? await rowsByKeys(query, table, group, groups) : own;
    // The pages of each group, and the sets of pages tied by any group.
    const byGroup = new Map<string, ContentFeedRow[]>();
    const groupsOfPage = new Map<string, Set<string>>();
    for (const r of all) {
      if (r[group] === null || r[group] === undefined) continue;
      const g = String(r[group]);
      byGroup.set(g, [...(byGroup.get(g) ?? []), r]);
      const page = lower(r[key]);
      groupsOfPage.set(page, (groupsOfPage.get(page) ?? new Set()).add(g));
      if (!asked.has(page) && !siblings.includes(page)) siblings.push(page);
    }
    const root = new Map<string, string>();
    const find = (g: string): string => {
      let at = g;
      while (root.get(at) !== undefined && root.get(at) !== at) at = root.get(at) as string;
      return at;
    };
    for (const gs of groupsOfPage.values()) {
      const [first, ...rest] = [...gs].sort();
      if (first === undefined) continue;
      if (!root.has(first)) root.set(first, first);
      for (const g of rest) root.set(find(g), find(first));
    }
    for (const id of siblings) rows.set(id, {});
    // Each page: the rows keyed to it (also one that names no group), then
    // the other rows of its groups, each row once.
    const ownOf = new Map<string, ContentFeedRow[]>();
    for (const r of [...own, ...all]) {
      const page = lower(r[key]);
      const list = ownOf.get(page) ?? [];
      if (!list.some((x) => x.id === r.id)) list.push(r);
      ownOf.set(page, list);
    }
    for (const [page, mine] of rows) {
      const gs = groupsOfPage.get(page) ?? new Set<string>();
      const list = [...(ownOf.get(page) ?? [])];
      const seen = new Set<unknown>(list.map((r) => r.id));
      for (const g of gs)
        for (const r of byGroup.get(g) ?? []) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          list.push(r);
        }
      mine[table] = list;
      const first = [...gs].sort()[0];
      if (first !== undefined) together.set(page, find(first));
    }
    for (const mine of rows.values()) mine[table] ??= [];
  }
  const every = [...pageIds, ...siblings];
  for (const { table, key, group } of tables) {
    if (group !== undefined) continue;
    for (const id of every) (rows.get(id) as Record<string, ContentFeedRow[]>)[table] = [];
    for (const row of await rowsByKeys(query, table, key, every))
      rows.get(lower(row[key]))?.[table]?.push(row);
  }
  return { rows, siblings, together };
}

/** Per page, per `ownRows` table, the subscriber's rows keyed to it (and its group's rows). */
export async function readOwnRows(
  sub: PageSubscriber,
  query: HostAdminQuery | null,
  pageIds: readonly string[],
): Promise<Map<string, Record<string, ContentFeedRow[]>>> {
  return (await readOwnRowsWithGroups(sub, query, pageIds)).rows;
}

/**
 * Per `ownRows` table declared `linked`, the subscriber's rows keyed to
 * `targetIds` (the pages a call's pages link to): one read per table and
 * {@link BULK_KEYS_MAX} ids.
 */
export async function readLinkedRows(
  sub: PageSubscriber,
  query: HostAdminQuery | null,
  targetIds: readonly string[],
): Promise<Record<string, ContentFeedRow[]>> {
  const out: Record<string, ContentFeedRow[]> = {};
  const tables = (sub.subscription.ownRows ?? []).filter((t) => t.linked);
  if (tables.length === 0) return out;
  if (!query)
    throw new Error(
      `plugin "${sub.plugin.slug}" subscribes to its own rows, but its private storage grant (cms_admin_schema) is missing — the Owner approves it in Settings → Plugins`,
    );
  for (const { table, key } of tables)
    out[table] = targetIds.length > 0 ? await rowsByKeys(query, table, key, [...targetIds]) : [];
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
  const types: {
    listTypes?: Readonly<Record<string, unknown>>[];
    pageTypes?: Readonly<Record<string, unknown>>[];
  } = {};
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
  // The site's list types and page types, as the plugin's own read gives
  // them: once per run, where a handler's own read is refused.
  const feed = sub.subscription.feed;
  for (const [input, op, key] of [
    ["listTypes", "list_types.list", "listTypes"],
    ["pageTypes", "page_types.list", "pageTypes"],
  ] as const) {
    if (!runInputFor(declared[input], feed)) continue;
    if (!mayRead(op))
      throw new Error(
        `plugin "${sub.plugin.slug}" names ${input} as a run input, but holds no cms_admin grant for ${op} — declare ${op} among its cms_admin operations and ship a version for the Owner to approve`,
      );
    const infra = hostInfra();
    const r = await execute(infra.registry, infra.adapter, asPlugin(), op, {});
    if (!r.ok)
      throw new Error(
        `plugin "${sub.plugin.slug}": its run input ${input} could not be read (${"message" in r.error ? String(r.error.message) : r.error.kind})`,
      );
    types[input] = (r.value as Record<string, Readonly<Record<string, unknown>>[]>)[key] ?? [];
  }
  const site = await readSiteRunInputs(sub, declared, asPlugin, mayRead);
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
    // A table declared for one feed's calls is no input of the other's.
    // Each is read only up to what it may take (#1843 review, X14): a table
    // past its allowance is never read whole first.
    for (const { table, feed, maxBytes } of runInputTables(sub.plugin.definition.contentFeed)) {
      if (feed !== null && feed !== sub.subscription.feed) continue;
      const wire =
        sub.plugin.provenance === "runtime-authored"
          ? RUN_INPUT_WIRE_BYTES
          : Number.POSITIVE_INFINITY;
      const allowance = Math.min(maxBytes ?? FEED_RUN_INPUT_BYTES, wire);
      const read = await readAllWithin(query, table, allowance);
      if (read.over)
        throw new Error(
          maxBytes !== null && maxBytes <= wire
            ? `plugin "${sub.plugin.slug}": its run input table "${table}" takes more than the ${maxBytes} bytes it declares (contentFeed.runInputs.ownTables[].maxBytes) — a release that declares a larger allowance, approved by the Owner, reads it again`
            : allowance === wire
              ? `plugin "${sub.plugin.slug}": its run input table "${table}" takes more than the ${RUN_INPUT_WIRE_BYTES} bytes that travel with a call across the sandbox — read the large table in the handler instead (ctx.adminQuery.readAll, which pages on the wire)`
              : `plugin "${sub.plugin.slug}": its run input table "${table}" takes more than the ${FEED_RUN_INPUT_BYTES} bytes that travel with every call — key the rows to pages (contentFeed ownRows), or give a table that grows with what editors enter its own allowance (runInputs.ownTables: [{ table, maxBytes }])`,
        );
      ownTables[table] = read.rows;
    }
  }
  const run: ContentFeedRunInputs = { lists, listsByRole, ownTables, ...types, ...site };
  // A table with its own allowance is measured against it; everything
  // else shares the run's limit.
  const allowed = runInputTables(sub.plugin.definition.contentFeed).filter(
    (t) => t.maxBytes !== null,
  );
  let own = 0;
  for (const { table, maxBytes } of allowed) {
    const size = Buffer.byteLength(JSON.stringify(ownTables[table] ?? []));
    own += size;
    if (size > (maxBytes as number))
      throw new Error(
        `plugin "${sub.plugin.slug}": its run input table "${table}" takes ${size} bytes, more than the ${maxBytes} it declares (contentFeed.runInputs.ownTables[].maxBytes) — a release that declares a larger allowance, approved by the Owner, reads it again`,
      );
  }
  const shared = Buffer.byteLength(JSON.stringify(run)) - own;
  if (shared > FEED_RUN_INPUT_BYTES)
    throw new Error(
      `plugin "${sub.plugin.slug}": its run inputs take ${shared} bytes, more than the ${FEED_RUN_INPUT_BYTES} that travel with every call — key the rows to pages (contentFeed ownRows), or give a table that grows with what editors enter its own allowance (runInputs.ownTables: [{ table, maxBytes }])`,
    );
  // A runtime-installed plugin's call crosses the sandbox's line with its
  // run inputs in it: they must leave room for the pages.
  if (sub.plugin.provenance === "runtime-authored" && own + shared > RUN_INPUT_WIRE_BYTES)
    throw new Error(
      `plugin "${sub.plugin.slug}": its run inputs take ${own + shared} bytes, and at most ${RUN_INPUT_WIRE_BYTES} travel with a call across the sandbox — read the large table in the handler instead (ctx.adminQuery.readAll, which pages on the wire)`,
    );
  return run;
}

/** A core read of a run input, as the plugin. */
async function readAsPlugin<T>(
  sub: PageSubscriber,
  input: string,
  op: string,
  args: unknown,
  asPlugin: () => ExecutionContext,
  mayRead: (op: string) => boolean,
): Promise<T> {
  if (!mayRead(op))
    throw new Error(
      `plugin "${sub.plugin.slug}" names ${input} as a run input, but holds no cms_admin grant for ${op} — declare ${op} among its cms_admin operations and ship a version for the Owner to approve`,
    );
  const infra = hostInfra();
  const r = await execute(infra.registry, infra.adapter, asPlugin(), op, args);
  if (!r.ok)
    throw new Error(
      `plugin "${sub.plugin.slug}": its run input ${input} could not be read (${"message" in r.error ? String(r.error.message) : r.error.kind})`,
    );
  return r.value as T;
}

/** Bytes one bounded page of a whole-table read asks for at most (`plugin_storage.read_all`'s cap). */
const READ_PAGE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * #1843 review (X14) — a whole table read only up to `allowance` bytes:
 * the host pages it with a byte bound and stops one row past the
 * allowance, so a table far larger than it may take is never read whole
 * (and held in memory) before it is refused.
 *
 * @returns the rows read, and whether the table takes more than `allowance`
 *   (then the rows are a prefix).
 */
export async function readAllWithin(
  query: HostAdminQuery,
  table: string,
  allowance: number,
): Promise<{ readonly rows: ContentFeedRow[]; readonly over: boolean }> {
  const rows: ContentFeedRow[] = [];
  let bytes = 0;
  let afterId: string | null = null;
  for (;;) {
    const want = Math.min(READ_PAGE_MAX_BYTES, Math.max(1024, allowance + 1 - bytes));
    const page: { rows: ContentFeedRow[]; next: string | null } =
      await query.readAllPage<ContentFeedRow>(table, undefined, afterId, want);
    for (const row of page.rows) {
      rows.push(row);
      bytes += Buffer.byteLength(JSON.stringify(row));
    }
    if (bytes > Math.max(allowance, 0)) return { rows, over: true };
    if (page.next === null) return { rows, over: false };
    afterId = page.next;
  }
}

/**
 * The site-level run inputs (wave 4c): the layouts' placements, the texts
 * other plugins offer for translation, and the newest production build.
 * Each is one or two reads per run, whatever the number of pages.
 */
async function readSiteRunInputs(
  sub: PageSubscriber,
  declared: NonNullable<NonNullable<LoadedPlugin["definition"]["contentFeed"]>["runInputs"]>,
  asPlugin: () => ExecutionContext,
  mayRead: (op: string) => boolean,
): Promise<Pick<ContentFeedRunInputs, "layoutPlacements" | "pluginTexts" | "liveBuild">> {
  const out: {
    layoutPlacements?: ContentFeedLayoutChrome[];
    pluginTexts?: ContentFeedPluginTexts;
    liveBuild?: { startedAt: string } | null;
  } = {};
  const feed = sub.subscription.feed;
  if (runInputFor(declared.layoutPlacements, feed)) {
    const r = await readAsPlugin<{ layoutPlacements: ContentFeedLayoutChrome[] }>(
      sub,
      "layoutPlacements",
      "pages.list_shared_content",
      { layoutOnly: true },
      asPlugin,
      mayRead,
    );
    out.layoutPlacements = r.layoutPlacements;
  }
  if (runInputFor(declared.pluginTexts, feed)) {
    // Texts are offered for the site, asked by one of its pages (a marked
    // field has the same entries on every page).
    const pages = await readAsPlugin<{ pages: { id: string }[] }>(
      sub,
      "pluginTexts",
      "pages.list",
      { limit: 1 },
      asPlugin,
      mayRead,
    );
    const pageId = pages.pages[0]?.id;
    out.pluginTexts =
      pageId === undefined
        ? { sources: [], failed: [] }
        : await readAsPlugin<ContentFeedPluginTexts>(
            sub,
            "pluginTexts",
            "lists.plugin_source_texts",
            { pluginSlug: sub.plugin.slug, pageId },
            asPlugin,
            mayRead,
          );
  }
  if (runInputFor(declared.liveBuild, feed)) {
    // Site builds only: a plugin-data build (#1155) republishes the live
    // build with fresher plugin data, so it never makes a removal live.
    const r = await readAsPlugin<{ runs: { env: string; status: string; startedAt: string }[] }>(
      sub,
      "liveBuild",
      "deploy.list_runs",
      { limit: 50, buildKind: "site" },
      asPlugin,
      mayRead,
    );
    const newest = r.runs
      .filter((x) => x.env === "production" && x.status === "succeeded")
      .map((x) => x.startedAt)
      .sort()
      .at(-1);
    out.liveBuild = newest === undefined ? null : { startedAt: newest };
  }
  return out;
}

/** What a sandboxed call's run inputs may take: half of a feed call, the rest is its pages. */
export const RUN_INPUT_WIRE_BYTES = 384 * 1024;

/**
 * The bytes of a run's inputs that count against a call's size: all of
 * them for a runtime-installed plugin (its call crosses the sandbox's
 * line), and for a plugin running in this process only the inputs under
 * the shared limit (a table with its own allowance is handed over by
 * reference, not copied per call).
 */
export function runInputCallBytes(
  sub: Pick<PageSubscriber, "plugin">,
  run: ContentFeedRunInputs,
): number {
  const all = Buffer.byteLength(JSON.stringify(run));
  if (sub.plugin.provenance === "runtime-authored") return all;
  let own = 0;
  for (const { table, maxBytes } of runInputTables(sub.plugin.definition.contentFeed))
    if (maxBytes !== null) own += Buffer.byteLength(JSON.stringify(run.ownTables[table] ?? []));
  return all - own;
}
