// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 3) — the draft feed: modules, shared content, lists and pages
 * as editors and the AI change them, handed to every subscribing plugin
 * with the plugin's own rows for them (docs/plugin-page-output.md "The
 * draft feed").
 *
 * Built on the entity change journal, no outbox of its own (CLAUDE.md §2):
 * each subscriber is a journal consumer (`feed:<plugin id>`) with its own
 * cursor and single-instance claim, run by the change-consumer drain. A
 * drain round polls every subscriber's next batch, then per branch reads
 * the changed items ONCE for all of them (after the polls, so the content
 * is at least as new as every change it answers), reads each plugin's own
 * rows for its items (one read per table), calls each handler and stores
 * its answer's rows on the change's branch. A plugin whose handler fails
 * keeps its batch uncommitted (at least once) and waits out its backoff;
 * the others commit.
 *
 * The full pass ("every draft item again", on activation, a new version or
 * settings, the plugin's request, or a cursor behind the journal's
 * horizon) is the consumer's resumable rebuild: it walks main's items in
 * kind and id order, a chunk at a time, its cursor on the consumer, its
 * progress in `plugin_draft_feed_states`. Changes made while it runs come
 * after it (the rebuild moved the cursor first). At its end, own rows keyed
 * to an item that no longer exists go, then the final call.
 */

import {
  BULK_KEYS_MAX,
  BULK_WRITE_MAX,
  type ContentFeedDraftArgs,
  type ContentFeedDraftItem,
  type ContentFeedDraftItems,
  type ContentFeedDraftList,
  type ContentFeedDraftPage,
  type ContentFeedLayoutPlacement,
  type ContentFeedListEntry,
  type ContentFeedModule,
  type ContentFeedOwnRowChange,
  type ContentFeedPassProgress,
  type ContentFeedRow,
  type ContentFeedRunInputs,
  type ContentFeedSharedContent,
  type ContentFeedSubscription,
  contentFeedAnswer,
  type DraftFeedDetail,
  type DraftFeedLines,
  FEED_CALL_BYTES,
  FEED_DRAFT_CALL_ITEMS,
  FEED_NEEDS_KEYS_MAX,
  type PluginInvocation,
} from "@caelo-cms/plugin-sdk";
import {
  type ChangeBatch,
  type DatabaseAdapter,
  execute,
  type JournalChange,
  type JournalFilter,
  type OperationRegistry,
} from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { z } from "zod";
import { hostAdminQueryFor } from "../capabilities.js";
import {
  BATCH,
  CLAIM_MS,
  type DrainLimits,
  type DrainReport,
  MAX_BATCHES,
  MAX_REBUILD_CHUNKS,
  recordHostStepError,
  runChangeOp,
} from "../change-consumers.js";
import {
  hostInfra,
  hostSystemActorId,
  isPluginDisabled,
  type LoadedPlugin,
  loadedPlugins,
  runPluginOperation,
} from "../dispatch.js";
import type { HostAdminQuery } from "../host-admin-query.js";
import { hostInstanceId } from "../runtime-health.js";
import { storeAnswer } from "./answers.js";
import { readRunInputs } from "./reader.js";
import {
  feedConfigReader,
  feedDigestOf,
  hasGrantedCapability,
  type PageSubscriber,
  versionOf,
} from "./subscribers.js";

/** The draft item kinds, in the order a full pass walks them. */
const DRAFT_KINDS = ["modules", "sharedContent", "lists", "pages"] as const;
type DraftKind = (typeof DRAFT_KINDS)[number];

/** The journal kinds that change an item of each kind. */
const JOURNAL_KINDS: Readonly<Record<DraftKind, readonly string[]>> = {
  modules: ["module"],
  sharedContent: ["content_instance"],
  lists: ["list"],
  // A page's row, its SEO fields, its terms, its placements and its own content.
  pages: ["page", "page_seo", "page_terms", "page_layout", "page_module_content"],
};

/** The core read of each kind: a runtime-installed plugin's receipt must name it. */
const READ_OP: Readonly<Record<DraftKind, string>> = {
  modules: "modules.list",
  sharedContent: "content_instances.list",
  lists: "lists.list",
  pages: "pages.list",
};

/** The journal kinds of a plugin's own storage rows. */
const OWN_ROW_KINDS = ["plugin_storage", "plugin_row"] as const;

/** An active plugin's draft-feed subscriptions. */
export interface DraftSubscriber {
  readonly plugin: LoadedPlugin;
  /** Per kind it subscribes to, its subscription. */
  readonly kinds: ReadonlyMap<DraftKind, ContentFeedSubscription>;
  /** Its subscription to its own rows (`items: "ownRows"`), if it has one. */
  readonly own: ContentFeedSubscription | null;
}

/** The lines a subscription follows (the manifest requires them of a draft subscription). */
function linesOf(s: ContentFeedSubscription): DraftFeedLines {
  if (s.lines === undefined)
    throw new Error(`draft subscription "${s.name}" names no lines — this is a fault in Caelo`);
  return s.lines;
}

/** Whether a subscription following `lines` takes a change on `branchId`. */
function follows(lines: DraftFeedLines, branchId: string | null): boolean {
  return lines === "all" || (lines === "main") === (branchId === null);
}

/** Whether the subscription to `kind` asked for `detail`. */
function wants(sub: DraftSubscriber, kind: DraftKind, detail: DraftFeedDetail): boolean {
  return (sub.kinds.get(kind)?.details ?? []).includes(detail);
}

/** The draft feed's journal consumer of a plugin. */
export function draftConsumerName(pluginId: string): string {
  return `feed:${pluginId}`;
}

/**
 * Active plugins with a granted draft subscription, in slug order. The
 * draft feed hands core content from the change journal: the grants a
 * change consumer of those kinds needs (`change_journal`, `cms_admin`),
 * beside the feed's own (`page_output`).
 */
export function draftSubscribers(): DraftSubscriber[] {
  const out: DraftSubscriber[] = [];
  for (const plugin of loadedPlugins.all()) {
    const feed = plugin.definition.contentFeed;
    if (!feed || isPluginDisabled(plugin.slug)) continue;
    if (!hasGrantedCapability(plugin, "page_output")) continue;
    if (!hasGrantedCapability(plugin, "change_journal")) continue;
    if (!hasGrantedCapability(plugin, "cms_admin")) continue;
    const kinds = new Map<DraftKind, ContentFeedSubscription>();
    let own: ContentFeedSubscription | null = null;
    for (const s of feed.subscriptions) {
      if (s.feed !== "draft") continue;
      if (s.items === "ownRows") own = s;
      else kinds.set(s.items as DraftKind, s);
    }
    if (kinds.size > 0 || own) out.push({ plugin, kinds, own });
  }
  return out.sort((a, b) => (a.plugin.slug < b.plugin.slug ? -1 : 1));
}

/** The journal rows a subscriber's consumer reads. */
export function draftFilter(sub: DraftSubscriber): JournalFilter {
  const all = [...sub.kinds.values(), ...(sub.own ? [sub.own] : [])];
  return {
    kinds: [
      ...new Set([...sub.kinds.keys()].flatMap((k) => JOURNAL_KINDS[k])),
      ...(sub.own ? OWN_ROW_KINDS : []),
    ],
    // Every subscription follows main alone: the branches' rows are not read.
    ...(all.every((s) => linesOf(s) === "main") ? { branchId: null } : {}),
    pluginIds: [sub.plugin.pluginId],
    ...(sub.own ? { pluginTables: sub.own.tables ?? [] } : {}),
  };
}

/**
 * The own row a journal row changes: its table (bare) and id; null for
 * another kind of row. A live row names its table as
 * `plugin_<slug>.<table>`; a branch's row snapshot carries the bare table
 * as its parent.
 */
export function ownRowOfChange(c: JournalChange): { table: string; id: string } | null {
  if (!(OWN_ROW_KINDS as readonly string[]).includes(c.kind)) return null;
  const table = c.kind === "plugin_row" ? c.parentId : (c.table.split(".")[1] ?? null);
  return table ? { table, id: c.rowId } : null;
}

/** The item a journal row changes, or null for a row the feed does not hand out. */
export function itemOfChange(c: JournalChange): { kind: DraftKind; id: string } | null {
  for (const kind of DRAFT_KINDS) {
    if (!JOURNAL_KINDS[kind].includes(c.kind)) continue;
    // A page's own content is a row of its own; the page is its parent.
    const id = c.kind === "page_module_content" ? c.parentId : c.rowId;
    return id ? { kind, id } : null;
  }
  return null;
}

/** Ids per kind. */
type Wanted = Record<DraftKind, Set<string>>;
const emptyWanted = (): Wanted => ({
  modules: new Set(),
  sharedContent: new Set(),
  lists: new Set(),
  pages: new Set(),
});

/** The items' content as a branch shows them; an id missing from its map is gone there. */
interface Contents {
  readonly modules: Map<string, ContentFeedModule>;
  readonly sharedContent: Map<string, ContentFeedSharedContent>;
  readonly lists: Map<string, ContentFeedDraftList>;
  readonly pages: Map<string, ContentFeedDraftPage>;
}

const READ_CHUNK = 1000;

function readCtx(branchId: string | null): ExecutionContext {
  return {
    actorId: hostSystemActorId(),
    actorKind: "system",
    requestId: "content-feed-draft",
    ...(branchId ? { chatBranchId: branchId } : {}),
  };
}

async function coreRead<T>(branchId: string | null, op: string, input: unknown): Promise<T> {
  const infra = hostInfra();
  const r = await execute(infra.registry, infra.adapter, readCtx(branchId), op, input);
  if (!r.ok)
    throw new Error(
      `the draft feed could not read ${op} (${"message" in r.error ? String(r.error.message) : r.error.kind})`,
    );
  return r.value as T;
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
 * The content of every wanted item as `branchId` shows it: one read per
 * kind and 1,000 ids (every list in one read: there are few), whatever the
 * number of subscribers. Read as the system, on the branch.
 */
export async function readDraftContents(
  branchId: string | null,
  wanted: Wanted,
  details: ReadonlySet<DraftFeedDetail> = new Set(),
): Promise<Contents> {
  const out: Contents = {
    modules: new Map(),
    sharedContent: new Map(),
    lists: new Map(),
    pages: new Map(),
  };
  const chunks = (ids: Set<string>) => {
    const all = [...ids];
    const c: string[][] = [];
    for (let i = 0; i < all.length; i += READ_CHUNK) c.push(all.slice(i, i + READ_CHUNK));
    return c;
  };
  for (const ids of chunks(wanted.modules)) {
    const r = await coreRead<{ modules: (ContentFeedModule & Record<string, unknown>)[] }>(
      branchId,
      "modules.list",
      { moduleIds: ids },
    );
    for (const m of r.modules)
      out.modules.set(m.id, {
        id: m.id,
        slug: m.slug,
        ...(typeof m.displayName === "string" ? { displayName: m.displayName } : {}),
        kind: m.kind,
        html: m.html,
        css: m.css,
        js: m.js,
        fields: m.fields,
      });
  }
  for (const ids of chunks(wanted.sharedContent)) {
    const r = await coreRead<{
      instances: {
        id: string;
        moduleId: string;
        slug: string | null;
        displayName: string | null;
        values: unknown;
      }[];
    }>(branchId, "content_instances.list", { ids });
    for (const i of r.instances)
      out.sharedContent.set(i.id, {
        id: i.id,
        moduleId: i.moduleId,
        ...(i.slug ? { slug: i.slug } : {}),
        ...(i.displayName ? { displayName: i.displayName } : {}),
        values: i.values,
      });
  }
  if (wanted.lists.size > 0) {
    const r = await coreRead<{
      lists: {
        id: string;
        slug: string;
        name: string;
        type: string;
        role: string;
        items?: ListItem[];
      }[];
    }>(branchId, "lists.list", { includeItems: true });
    for (const l of r.lists)
      if (wanted.lists.has(l.id))
        out.lists.set(l.id, {
          id: l.id,
          slug: l.slug,
          name: l.name,
          type: l.type,
          role: l.role,
          items: listEntries(l.items ?? []),
        });
  }
  for (const ids of chunks(wanted.pages)) {
    const r = await coreRead<{ pages: ContentFeedDraftPage[] }>(branchId, "pages.list", {
      pageIds: ids,
    });
    for (const p of r.pages) out.pages.set(p.id, p);
  }
  await readDraftDetails(branchId, out, details);
  return out;
}

/** Pages one `page_module_content.list_for_pages` call reads. */
const PAGE_CONTENT_CHUNK = 200;

/**
 * The details of the items read, each once for the whole batch: the pages'
 * placements and SEO texts, the pages each content instance shows on, the
 * modules' layout placements. As stored: links are page references.
 */
async function readDraftDetails(
  branchId: string | null,
  out: Contents,
  details: ReadonlySet<DraftFeedDetail>,
): Promise<void> {
  if (details.has("content")) {
    const ids = [...out.pages.keys()];
    for (let i = 0; i < ids.length; i += PAGE_CONTENT_CHUNK) {
      const r = await coreRead<{
        pages: {
          pageId: string;
          seo: ContentFeedDraftPage["seo"];
          placements: ContentFeedDraftPage["placements"];
        }[];
      }>(branchId, "page_module_content.list_for_pages", {
        pageIds: ids.slice(i, i + PAGE_CONTENT_CHUNK),
      });
      for (const c of r.pages) {
        const page = out.pages.get(c.pageId);
        if (page) out.pages.set(c.pageId, { ...page, placements: c.placements, seo: c.seo });
      }
    }
  }
  if (details.has("shownOn")) {
    const ids = [...out.sharedContent.keys()];
    for (let i = 0; i < ids.length; i += READ_CHUNK) {
      const r = await coreRead<{ instances: { id: string; pageIds: string[] }[] }>(
        branchId,
        "content_instances.rendered_on_many",
        { ids: ids.slice(i, i + READ_CHUNK) },
      );
      for (const inst of r.instances) {
        const content = out.sharedContent.get(inst.id);
        if (content) out.sharedContent.set(inst.id, { ...content, shownOn: inst.pageIds });
      }
    }
  }
  if (details.has("layoutPlacements") && out.modules.size > 0) {
    const r = await coreRead<{
      placements: (ContentFeedLayoutPlacement & { moduleId: string })[];
    }>(branchId, "content_feed.draft_layout_placements", { moduleIds: [...out.modules.keys()] });
    const byModule = new Map<string, ContentFeedLayoutPlacement[]>();
    for (const { moduleId, ...placement } of r.placements)
      byModule.set(moduleId, [...(byModule.get(moduleId) ?? []), placement]);
    for (const [id, m] of out.modules)
      out.modules.set(id, { ...m, layoutPlacements: byModule.get(id) ?? [] });
  }
}

/** The details any of `subs` asked for. */
function detailsOf(subs: Iterable<DraftSubscriber>): Set<DraftFeedDetail> {
  const out = new Set<DraftFeedDetail>();
  for (const sub of subs)
    for (const s of sub.kinds.values())
      for (const d of s.details ?? []) out.add(d as DraftFeedDetail);
  return out;
}

/** What one subscriber is called about in one branch: ids per kind, and its own written rows per table. */
type Items = Record<DraftKind, string[]> & { own?: Record<string, string[]> };

/** The invocation of a draft call: a feed call on the change's branch. */
function draftInvocation(branchId: string | null): PluginInvocation {
  return {
    origin: "feed",
    actorId: hostSystemActorId(),
    ...(branchId ? { chatBranchId: branchId } : {}),
  };
}

/** The plugin's private-storage handle on a branch, as journal work (its snapshots are derived state's). */
function draftQuery(
  plugin: LoadedPlugin,
  branchId: string | null,
  kind: "journal" | "rebuild",
): HostAdminQuery | null {
  return hasGrantedCapability(plugin, "cms_admin_schema")
    ? hostAdminQueryFor(plugin, hostInfra(), draftInvocation(branchId), kind)
    : null;
}

/** A refused grant of a runtime-installed plugin, or null. */
function readRefusal(sub: DraftSubscriber): string | null {
  const ops =
    sub.plugin.provenance === "runtime-authored"
      ? (sub.plugin.externalApproval?.cmsOperations ?? [])
      : null;
  if (!ops) return null;
  const missing = [...sub.kinds.keys()].map((k) => READ_OP[k]).filter((op) => !ops.includes(op));
  return missing.length > 0
    ? `plugin "${sub.plugin.slug}" subscribes to draft items its approved cms_admin operations do not read (${missing.join(", ")}) — declare them among its cms_admin operations and ship a version for the Owner to approve`
    : null;
}

/** Per item, the subscriber's own rows keyed to it: one read per table. */
async function ownRowsOf(
  sub: DraftSubscriber,
  query: HostAdminQuery | null,
  kind: DraftKind,
  ids: readonly string[],
): Promise<Map<string, Record<string, ContentFeedRow[]>>> {
  const out = new Map<string, Record<string, ContentFeedRow[]>>();
  for (const id of ids) out.set(id, {});
  const tables = sub.kinds.get(kind)?.ownRows ?? [];
  if (tables.length === 0 || ids.length === 0) return out;
  if (!query)
    throw new Error(
      `plugin "${sub.plugin.slug}" subscribes to its own rows, but its private storage grant (cms_admin_schema) is missing — the Owner approves it in Settings → Plugins`,
    );
  for (const { table, key } of tables) {
    for (const id of ids) (out.get(id) as Record<string, ContentFeedRow[]>)[table] = [];
    for (let i = 0; i < ids.length; i += BULK_KEYS_MAX) {
      const rows = await query.readByKeys<string, ContentFeedRow>(
        table,
        key,
        ids.slice(i, i + BULK_KEYS_MAX),
      );
      for (const row of rows) out.get(String(row[key] ?? "").toLowerCase())?.[table]?.push(row);
    }
  }
  // The rows that share a group value with an item's own row come with it.
  for (const { table, group } of tables) {
    if (group === undefined) continue;
    const values = new Set<string>();
    for (const rows of out.values())
      for (const row of rows[table] ?? []) if (row[group] != null) values.add(String(row[group]));
    const byGroup = new Map<string, ContentFeedRow[]>();
    const all = [...values];
    for (let i = 0; i < all.length; i += BULK_KEYS_MAX) {
      const rows = await query.readByKeys<string, ContentFeedRow>(
        table,
        group,
        all.slice(i, i + BULK_KEYS_MAX),
      );
      for (const row of rows)
        byGroup.set(String(row[group]), [...(byGroup.get(String(row[group])) ?? []), row]);
    }
    for (const rows of out.values()) {
      const own = rows[table] ?? [];
      const have = new Set(own.map((r) => String(r.id)));
      for (const g of new Set(own.map((r) => (r[group] == null ? null : String(r[group]))))) {
        if (g === null) continue;
        for (const row of byGroup.get(g) ?? []) {
          if (have.has(String(row.id))) continue;
          have.add(String(row.id));
          own.push(row);
        }
      }
    }
  }
  return out;
}

/** The subscriber's own written rows of a call, as the branch shows them now. */
async function ownRowChangesOf(
  sub: DraftSubscriber,
  query: HostAdminQuery | null,
  own: Readonly<Record<string, readonly string[]>> | undefined,
): Promise<ContentFeedOwnRowChange[]> {
  const out: ContentFeedOwnRowChange[] = [];
  for (const [table, ids] of Object.entries(own ?? {})) {
    if (ids.length === 0) continue;
    if (!query)
      throw new Error(
        `plugin "${sub.plugin.slug}" subscribes to its own rows, but its private storage grant (cms_admin_schema) is missing — the Owner approves it in Settings → Plugins`,
      );
    const found = new Map<string, ContentFeedRow>();
    for (let i = 0; i < ids.length; i += BULK_KEYS_MAX) {
      const rows = await query.readByKeys<string, ContentFeedRow>(
        table,
        "id",
        ids.slice(i, i + BULK_KEYS_MAX),
      );
      for (const row of rows) found.set(String(row.id), row);
    }
    for (const id of ids) out.push({ table, id, row: found.get(id) ?? null });
  }
  return out;
}

/** The items of one call, with their content and own rows. */
async function itemsOf(
  sub: DraftSubscriber,
  query: HostAdminQuery | null,
  items: Items,
  contents: Contents,
): Promise<ContentFeedDraftItems> {
  const build = async <T>(kind: DraftKind, map: Map<string, T>, strip: (content: T) => T) => {
    const ids = items[kind];
    const own = await ownRowsOf(sub, query, kind, ids);
    return ids.map((id): ContentFeedDraftItem<T> => {
      const content = map.get(id);
      return {
        id,
        content: content === undefined ? null : strip(content),
        ownRows: own.get(id) ?? {},
      };
    });
  };
  // The batch's contents carry every detail some subscriber asked for; a
  // subscriber gets the ones it asked for itself.
  return {
    modules: await build("modules", contents.modules, (m) => {
      if (wants(sub, "modules", "layoutPlacements")) return m;
      const { layoutPlacements: _placements, ...rest } = m;
      return rest;
    }),
    sharedContent: await build("sharedContent", contents.sharedContent, (c) => {
      if (wants(sub, "sharedContent", "shownOn")) return c;
      const { shownOn: _pages, ...rest } = c;
      return rest;
    }),
    lists: await build("lists", contents.lists, (l) => l),
    pages: await build("pages", contents.pages, (p) => {
      if (wants(sub, "pages", "content")) return p;
      const { placements: _placements, seo: _seo, ...rest } = p;
      return rest as ContentFeedDraftPage;
    }),
    ownRowChanges: await ownRowChangesOf(sub, query, items.own),
  };
}

/** Splits items into calls of at most {@link FEED_DRAFT_CALL_ITEMS} and {@link FEED_CALL_BYTES}. */
export function draftCalls(items: ContentFeedDraftItems): ContentFeedDraftItems[] {
  const out: ContentFeedDraftItems[] = [];
  type Call = { [K in DraftKind]: ContentFeedDraftItem<unknown>[] } & {
    ownRowChanges: ContentFeedOwnRowChange[];
  };
  const empty = (): Call => ({
    modules: [],
    sharedContent: [],
    lists: [],
    pages: [],
    ownRowChanges: [],
  });
  let cur = empty();
  let n = 0;
  let bytes = 0;
  const flush = () => {
    if (n > 0) out.push(cur as unknown as ContentFeedDraftItems);
    cur = empty();
    n = 0;
    bytes = 0;
  };
  for (const kind of DRAFT_KINDS) {
    for (const item of items[kind] as readonly ContentFeedDraftItem<unknown>[]) {
      const size = Buffer.byteLength(JSON.stringify(item));
      if (n > 0 && (n === FEED_DRAFT_CALL_ITEMS || bytes + size > FEED_CALL_BYTES)) flush();
      cur[kind].push(item);
      n++;
      bytes += size;
    }
  }
  // A plugin's own written rows are few (a tool's writes): with the first call.
  for (const change of items.ownRowChanges) {
    const size = Buffer.byteLength(JSON.stringify(change));
    if (n > 0 && (n === FEED_DRAFT_CALL_ITEMS || bytes + size > FEED_CALL_BYTES)) flush();
    (cur as unknown as { ownRowChanges: ContentFeedOwnRowChange[] }).ownRowChanges.push(change);
    n++;
    bytes += size;
  }
  flush();
  return out;
}

/** A checked draft answer: rows, and what it needs. */
interface DraftAnswer {
  readonly rows: z.output<typeof contentFeedAnswer>["rows"];
  readonly needs: { readonly items: Items; readonly ownRows: Record<string, OwnNeed> } | null;
}
interface OwnNeed {
  readonly column: string;
  readonly values: readonly (string | number | boolean)[];
}

/** The handler's answer for the draft feed, or the reason it is refused. */
export function parseDraftAnswer(slug: string, value: unknown): DraftAnswer | string {
  if (value === undefined || value === null) return { rows: undefined, needs: null };
  const parsed = contentFeedAnswer.safeParse(value);
  if (!parsed.success)
    return `plugin "${slug}": its content-feed handler answered a draft call with something that is not a ContentFeedAnswer (rows, needs):\n${z.prettifyError(parsed.error)}`;
  const a = parsed.data;
  if ((a.findings ?? []).length > 0)
    return `plugin "${slug}": its content-feed handler answered findings on a draft call — the Stage audit reads findings of the stage feed only (answer them on a call with feed "stage"); a draft call answers rows`;
  if (a.collections && Object.keys(a.collections).length > 0)
    return `plugin "${slug}": its content-feed handler answered collection entries on a draft call — a search index belongs to a Stage (answer them on a call with feed "stage")`;
  if (a.requestFullPass)
    return `plugin "${slug}": its content-feed handler asked for a full pass on a draft call — ask with ctx.feed.requestFullPass() from a tool or a worker`;
  const n = a.needs;
  if (!n) return { rows: a.rows, needs: null };
  const items: Items = {
    modules: [...new Set(n.modules ?? [])],
    sharedContent: [...new Set(n.sharedContent ?? [])],
    lists: [...new Set(n.lists ?? [])],
    pages: [...new Set(n.pages ?? [])],
  };
  const count = DRAFT_KINDS.reduce((s, k) => s + items[k].length, 0);
  if (count > FEED_DRAFT_CALL_ITEMS)
    return `plugin "${slug}": its content-feed handler asked for ${count} other items; at most ${FEED_DRAFT_CALL_ITEMS} come per batch — subscribe to the kind instead (its changes come on their own), or keep what crosses items in your own rows`;
  for (const [table, want] of Object.entries(n.ownRows ?? {}))
    if (want.values.length > FEED_NEEDS_KEYS_MAX)
      return `plugin "${slug}": its content-feed handler asked for ${want.values.length} values of its table "${table}"; at most ${FEED_NEEDS_KEYS_MAX} come per batch — key the rows to items (contentFeed ownRows)`;
  if (count === 0 && Object.keys(n.ownRows ?? {}).length === 0)
    return { rows: a.rows, needs: null };
  return { rows: a.rows, needs: { items, ownRows: n.ownRows ?? {} } };
}

/** The handler's own failure: the dispatcher recorded it under the plugin already (#1008). */
class HandlerFailed extends Error {
  override readonly name = "HandlerFailed";
}

/** The handler call of one draft call; the checked answer, or the reason it failed. */
async function callDraft(
  sub: DraftSubscriber,
  args: ContentFeedDraftArgs,
  kind: "journal" | "rebuild",
): Promise<DraftAnswer | Error> {
  const { plugin } = sub;
  const r = await runPluginOperation({
    pluginSlug: plugin.slug,
    operationName: plugin.definition.contentFeed?.operation as string,
    args,
    invocation: draftInvocation(args.branchId),
    sandboxKind: kind,
  });
  if (!r.ok) return new HandlerFailed(r.error.message);
  const answer = parseDraftAnswer(plugin.slug, r.value);
  return typeof answer === "string" ? new Error(answer) : answer;
}

/** Why a plugin's delivery failed, and whether the dispatcher recorded it. */
interface DraftFailure {
  readonly message: string;
  readonly recorded: boolean;
}

/** One subscriber's part of a delivery: its items, its handle, its run inputs. */
interface DraftTarget {
  readonly sub: DraftSubscriber;
  readonly items: Items;
  readonly query: HostAdminQuery | null;
  readonly run: ContentFeedRunInputs;
}

/** Reads a subscriber's run inputs (once per delivery), as the stage feed does. */
async function runInputsOf(sub: DraftSubscriber, query: HostAdminQuery | null) {
  const declared = sub.plugin.definition.contentFeed?.runInputs;
  if (!declared) return { lists: {}, listsByRole: {}, ownTables: {} };
  const asPage: PageSubscriber = {
    plugin: sub.plugin,
    subscription: [...sub.kinds.values()][0] as ContentFeedSubscription,
  };
  return readRunInputs(asPage, feedConfigReader(sub.plugin, null), query);
}

/**
 * Delivers one branch's items to every target: a call per batch of items,
 * the answers' rows stored on the branch, then once more with `more` for
 * those that named needs (every plugin's needs read together).
 *
 * @returns per plugin id, the error its delivery failed with (absent: it succeeded)
 */
export async function deliverDraft(input: {
  readonly branchId: string | null;
  readonly contents: Contents;
  readonly targets: readonly DraftTarget[];
  readonly pass: ReadonlyMap<string, ContentFeedPassProgress> | null;
  readonly kind: "journal" | "rebuild";
  readonly final?: boolean;
}): Promise<{ failed: Map<string, DraftFailure>; calls: number }> {
  const failed = new Map<string, DraftFailure>();
  const failWith = (pluginId: string, e: unknown) => {
    if (!failed.has(pluginId))
      failed.set(pluginId, {
        message: e instanceof Error ? e.message : String(e),
        recorded: e instanceof HandlerFailed,
      });
  };
  let calls = 0;
  const asked = new Map<
    string,
    { target: DraftTarget; needs: NonNullable<DraftAnswer["needs"]> }
  >();
  const argsOf = (
    t: DraftTarget,
    part: Partial<Pick<ContentFeedDraftArgs, "more" | "final">> & { items?: ContentFeedDraftItems },
  ): ContentFeedDraftArgs => ({
    feed: "draft",
    branchId: input.branchId,
    pass: input.pass?.get(t.sub.plugin.pluginId) ?? null,
    final: part.final ?? false,
    run: t.run,
    more: part.more ?? null,
    modules: part.items?.modules ?? [],
    sharedContent: part.items?.sharedContent ?? [],
    lists: part.items?.lists ?? [],
    pages: part.items?.pages ?? [],
    ownRowChanges: part.items?.ownRowChanges ?? [],
  });
  const settle = async (t: DraftTarget, answer: DraftAnswer | Error, round: 1 | 2) => {
    if (answer instanceof Error) {
      failWith(t.sub.plugin.pluginId, answer);
      return false;
    }
    if (answer.needs && round === 2) {
      failWith(
        t.sub.plugin.pluginId,
        `plugin "${t.sub.plugin.slug}": its content-feed handler asked for more twice in one batch — name everything it needs in its first answer`,
      );
      return false;
    }
    if (answer.rows && Object.keys(answer.rows).length > 0)
      await storeAnswer(t.sub.plugin, t.query, null, { rows: answer.rows });
    if (answer.needs) {
      const prior = asked.get(t.sub.plugin.pluginId);
      const items = emptyItems();
      for (const k of DRAFT_KINDS)
        items[k] = [...new Set([...(prior?.needs.items[k] ?? []), ...answer.needs.items[k]])];
      asked.set(t.sub.plugin.pluginId, {
        target: t,
        needs: { items, ownRows: { ...prior?.needs.ownRows, ...answer.needs.ownRows } },
      });
    }
    return true;
  };
  for (const t of input.targets) {
    try {
      if (input.final) {
        calls++;
        await settle(t, await callDraft(t.sub, argsOf(t, { final: true }), input.kind), 2);
        continue;
      }
      const items = await itemsOf(t.sub, t.query, t.items, input.contents);
      for (const part of draftCalls(items)) {
        calls++;
        if (!(await settle(t, await callDraft(t.sub, argsOf(t, { items: part }), input.kind), 1)))
          break;
      }
    } catch (e) {
      failWith(t.sub.plugin.pluginId, e);
    }
  }
  if (asked.size === 0) return { failed, calls };
  // "Needs more": every plugin's needs of the branch, read together.
  const wanted = emptyWanted();
  for (const { needs } of asked.values())
    for (const k of DRAFT_KINDS) for (const id of needs.items[k]) wanted[k].add(id);
  let more: Contents;
  try {
    more = await readDraftContents(
      input.branchId,
      wanted,
      detailsOf([...asked.values()].map((a) => a.target.sub)),
    );
  } catch (e) {
    for (const id of asked.keys()) failWith(id, e);
    return { failed, calls };
  }
  for (const [pluginId, { target: t, needs }] of asked) {
    if (failed.has(pluginId)) continue;
    try {
      const items = await itemsOf(t.sub, t.query, needs.items, more);
      const own: Record<string, ContentFeedRow[]> = {};
      for (const [table, want] of Object.entries(needs.ownRows)) {
        if (!t.query)
          throw new Error(
            `plugin "${t.sub.plugin.slug}" asked for its own rows, but its private storage grant (cms_admin_schema) is missing`,
          );
        own[table] = await t.query.readByKeys<string, ContentFeedRow>(
          table,
          want.column,
          want.values,
        );
      }
      calls++;
      await settle(
        t,
        await callDraft(t.sub, argsOf(t, { more: { ...items, ownRows: own } }), input.kind),
        2,
      );
    } catch (e) {
      failWith(pluginId, e);
    }
  }
  return { failed, calls };
}

const emptyItems = (): Items => ({ modules: [], sharedContent: [], lists: [], pages: [] });

/** A subscriber's state for the draft feed, as `content_feed.draft_states` reports it. */
interface DraftState {
  readonly pluginId: string;
  readonly digest: string | null;
  readonly version: string | null;
  readonly passDigest: string | null;
  readonly passReason: "new" | "version" | "settings" | "request" | null;
  readonly passDone: number;
  readonly passTotal: number;
  readonly passError: string | null;
  readonly passRequestedAt: string | null;
}

/** A subscriber as one drain serves it. */
interface Drained {
  readonly sub: DraftSubscriber;
  readonly name: string;
  readonly digest: string;
  readonly state: DraftState | undefined;
  claimed: boolean;
  /** The drain stopped for this plugin (taken over, inactive, failed, a pass left to resume). */
  done: boolean;
  changes: number;
  rebuilt: boolean;
  rebuilding: boolean;
  more: boolean;
  error?: string;
  retryInMs?: number;
  skipped: boolean;
}

/** Items a pass reads per chunk. */
const PASS_CHUNK_ITEMS = 200;

/**
 * Drains the draft feed for every subscriber (see the header): its full
 * pass where one is due, then its batches, a round at a time, every
 * subscriber's batch of a round read together.
 */
export async function drainDraftFeed(
  infra: { readonly adapter: DatabaseAdapter; readonly registry: OperationRegistry },
  limits: DrainLimits,
  only?: string,
  waiting?: (plugin: LoadedPlugin) => boolean,
): Promise<DrainReport[]> {
  const subs = draftSubscribers().filter(
    (s) => (only === undefined || s.plugin.slug === only) && !waiting?.(s.plugin),
  );
  if (subs.length === 0) return [];
  const { adapter, registry } = infra;
  const op = <T>(name: string, input: unknown) => runChangeOp<T>(adapter, registry, name, input);
  const batchSize = limits.batchSize ?? BATCH;
  const maxBatches = limits.maxBatches ?? MAX_BATCHES;
  const claimMs = limits.claimMs ?? CLAIM_MS;
  const claimRenewMs = limits.claimRenewMs ?? Math.max(250, Math.floor(claimMs / 3));
  const maxRebuildChunks = limits.maxRebuildChunks ?? MAX_REBUILD_CHUNKS;
  const holder = hostInstanceId();
  const states = new Map(
    (
      await op<{ states: DraftState[] }>("content_feed.draft_states", {
        pluginIds: subs.map((s) => s.plugin.pluginId),
      })
    ).states.map((s) => [s.pluginId, s] as const),
  );
  const drained: Drained[] = [];
  for (const sub of subs) {
    const reader = feedConfigReader(sub.plugin, null);
    drained.push({
      sub,
      name: draftConsumerName(sub.plugin.pluginId),
      digest: await feedDigestOf(sub.plugin, reader),
      state: states.get(sub.plugin.pluginId),
      claimed: false,
      done: false,
      changes: 0,
      rebuilt: false,
      rebuilding: false,
      more: false,
      skipped: false,
    });
  }
  const claimInput = (d: Drained) => ({
    name: d.name,
    pluginId: d.sub.plugin.pluginId,
    holder,
    leaseMs: claimMs,
    // A plugin that moved its own consumer onto the draft feed: its old
    // cursor goes with the new consumer's creation.
    ...(d.sub.plugin.definition.changeConsumer
      ? {}
      : { retire: `plugin:${d.sub.plugin.pluginId}` }),
  });
  /** Stops a subscriber's drain; records the failure unless the dispatcher did. */
  const fail = async (d: Drained, message: string, recorded: boolean) => {
    d.error = message;
    d.done = true;
    console.error(`[plugin-host] draft feed of "${d.sub.plugin.slug}" stopped: ${message}`);
    if (!recorded)
      await recordHostStepError(adapter, registry, d.sub.plugin, `draft feed: ${message}`, null);
  };
  // Every claimed subscriber's claim, renewed while the drain runs.
  const timer = setInterval(() => {
    for (const d of drained)
      if (d.claimed && !d.done)
        op("plugin_changes.claim", claimInput(d)).catch((e: unknown) =>
          console.warn(
            `[plugin-host] could not renew the draft feed claim of "${d.sub.plugin.slug}" (its commit takes it back): ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
  }, claimRenewMs);
  try {
    for (const d of drained) {
      try {
        const refused = readRefusal(d.sub);
        if (refused) {
          await fail(d, refused, false);
          continue;
        }
        const c = await op<{
          claimed: boolean;
          rebuildPending: boolean;
          rebuildCursor: string | null;
          retryInMs: number | null;
          inactive: boolean;
        }>("plugin_changes.claim", claimInput(d));
        if (c.inactive || !c.claimed) {
          d.skipped = true;
          d.done = true;
          if (c.retryInMs !== null) d.retryInMs = c.retryInMs;
          continue;
        }
        d.claimed = true;
        // A moved digest or a request starts the pass now: the cursor moves
        // first, so what changes while it runs comes after it.
        const s = d.state;
        const due =
          s === undefined || s.passRequestedAt !== null || (s.passDigest ?? s.digest) !== d.digest;
        let pending = c.rebuildPending;
        let cursor = c.rebuildCursor;
        if (due && !(c.rebuildPending && s?.passDigest === d.digest)) {
          if (!c.rebuildPending) await op("plugin_changes.begin_rebuild", { name: d.name });
          await beginPass(d, op);
          pending = true;
          cursor = null;
        } else if (c.rebuildPending && s?.passDigest !== d.digest) {
          // First sight, or a cursor behind the journal's horizon.
          await beginPass(d, op);
          cursor = null;
        }
        if (pending) {
          const outcome = await runPass(d, cursor, maxRebuildChunks, op, holder, claimMs);
          if (outcome !== "finished") {
            d.done = true;
            if (outcome === "resume") d.rebuilding = true;
            else d.skipped = true;
          }
        }
      } catch (e) {
        await fail(
          d,
          e instanceof Error ? e.message : String(e),
          e instanceof DeliveryError && e.recorded,
        );
      }
    }
    // Batches, a round at a time: every live subscriber's next batch.
    for (let round = 0; round < maxBatches; round++) {
      const live = drained.filter((d) => d.claimed && !d.done);
      if (live.length === 0) break;
      const batches = new Map<Drained, ChangeBatch>();
      for (const d of live) {
        try {
          const batch = await op<ChangeBatch>("plugin_changes.poll", {
            name: d.name,
            filter: draftFilter(d.sub),
            limit: batchSize,
          });
          if (batch.needsRebuild) {
            // Behind the journal's horizon: its pass runs at the next drain.
            await op("plugin_changes.begin_rebuild", { name: d.name });
            await beginPass(d, op);
            d.done = true;
            d.rebuilding = true;
            continue;
          }
          batches.set(d, batch);
        } catch (e) {
          await fail(d, e instanceof Error ? e.message : String(e), false);
        }
      }
      // Per branch: the items every subscriber's batch touched, read once.
      const byBranch = new Map<string | null, Map<Drained, Items>>();
      for (const [d, batch] of batches) {
        for (const c of batch.changes) {
          const item = itemOfChange(c);
          const ownRow = item ? null : ownRowOfChange(c);
          const subscription = item ? d.sub.kinds.get(item.kind) : ownRow ? d.sub.own : null;
          // Not subscribed, or a line the subscription does not follow.
          if (!subscription || !follows(linesOf(subscription), c.chatBranchId)) continue;
          let per = byBranch.get(c.chatBranchId);
          if (!per) {
            per = new Map();
            byBranch.set(c.chatBranchId, per);
          }
          let items = per.get(d);
          if (!items) {
            items = emptyItems();
            per.set(d, items);
          }
          if (item) {
            if (!items[item.kind].includes(item.id)) items[item.kind].push(item.id);
          } else if (ownRow) {
            items.own ??= {};
            const ids = items.own[ownRow.table] ?? [];
            if (!ids.includes(ownRow.id)) ids.push(ownRow.id);
            items.own[ownRow.table] = ids;
          }
        }
        d.changes += batch.changes.length;
      }
      for (const [branchId, per] of byBranch) {
        const wanted = emptyWanted();
        for (const items of per.values())
          for (const k of DRAFT_KINDS) for (const id of items[k]) wanted[k].add(id);
        let contents: Contents;
        try {
          contents = await readDraftContents(
            branchId,
            wanted,
            detailsOf([...per.keys()].map((d) => d.sub)),
          );
        } catch (e) {
          for (const d of per.keys())
            await fail(d, e instanceof Error ? e.message : String(e), false);
          continue;
        }
        const targets: DraftTarget[] = [];
        for (const [d, items] of per) {
          if (d.done) continue;
          const query = draftQuery(d.sub.plugin, branchId, "journal");
          try {
            targets.push({ sub: d.sub, items, query, run: await runInputsOf(d.sub, query) });
          } catch (e) {
            await fail(d, e instanceof Error ? e.message : String(e), false);
          }
        }
        const r = await deliverDraft({ branchId, contents, targets, pass: null, kind: "journal" });
        for (const [pluginId, f] of r.failed) {
          const d = drained.find((x) => x.sub.plugin.pluginId === pluginId) as Drained;
          await fail(d, f.message, f.recorded);
        }
      }
      // Commit every subscriber whose whole batch was delivered.
      for (const [d, batch] of batches) {
        if (d.done) continue;
        const last = !batch.more || round === maxBatches - 1;
        try {
          const { committed } = await op<{ committed: boolean }>("plugin_changes.commit", {
            name: d.name,
            token: batch.token,
            holder,
            leaseMs: claimMs,
            ...(last ? { release: holder } : {}),
          });
          if (!committed) {
            d.skipped = true;
            d.done = true;
            continue;
          }
          if (last) {
            d.more = batch.more;
            d.done = true;
            d.claimed = false;
          }
        } catch (e) {
          await fail(d, e instanceof Error ? e.message : String(e), false);
        }
      }
    }
  } finally {
    clearInterval(timer);
    for (const d of drained)
      if (d.claimed)
        await op("plugin_changes.release", { name: d.name, holder }).catch((e: unknown) =>
          console.error(
            `[plugin-host] could not release the draft feed of "${d.sub.plugin.slug}"`,
            e,
          ),
        );
  }
  return drained.map((d) => ({
    slug: d.sub.plugin.slug,
    changes: d.changes,
    rebuilt: d.rebuilt,
    ...(d.rebuilding ? { rebuilding: true } : {}),
    skipped: d.skipped,
    ...(d.error !== undefined ? { error: d.error } : {}),
    more: d.more,
    ...(d.retryInMs !== undefined ? { retryInMs: d.retryInMs } : {}),
  }));
}

/** A pass's delivery failed (its handler or its answer); `recorded`: the dispatcher recorded it. */
class DeliveryError extends Error {
  override readonly name = "DeliveryError";
  constructor(
    message: string,
    readonly recorded: boolean,
  ) {
    super(message);
  }
}

/** Records the start of a subscriber's draft pass: its reason and how many items it walks. */
async function beginPass(
  d: Drained,
  op: <T>(name: string, input: unknown) => Promise<T>,
): Promise<void> {
  const s = d.state;
  const version = versionOf(d.sub.plugin);
  const reason =
    s?.passRequestedAt != null
      ? "request"
      : s === undefined || s.digest === null
        ? "new"
        : s.version !== version
          ? "version"
          : s.digest !== d.digest
            ? "settings"
            : "request";
  const { total } = await op<{ total: number }>("content_feed.draft_count", {
    kinds: passKinds(d.sub),
  });
  await op("content_feed.draft_step", {
    kind: "begin",
    pluginId: d.sub.plugin.pluginId,
    digest: d.digest,
    version,
    reason,
    total,
  });
  (d as { state: DraftState | undefined }).state = {
    pluginId: d.sub.plugin.pluginId,
    digest: s?.digest ?? null,
    version: s?.version ?? null,
    passDigest: d.digest,
    passReason: reason,
    passDone: 0,
    passTotal: total,
    passError: null,
    passRequestedAt: null,
  };
}

/**
 * Runs a subscriber's draft pass from `from` for at most `maxChunks`
 * chunks: each chunk of main's items delivered, its progress and the
 * consumer's rebuild cursor stored. At the end the own rows of items that
 * are gone go, then the final call, then the digest and the consumer's
 * rebuild are committed.
 */
async function runPass(
  d: Drained,
  from: string | null,
  maxChunks: number,
  op: <T>(name: string, input: unknown) => Promise<T>,
  holder: string,
  claimMs: number,
): Promise<"finished" | "resume" | "taken-over"> {
  const kinds = passKinds(d.sub);
  const query = draftQuery(d.sub.plugin, null, "rebuild");
  const run = await runInputsOf(d.sub, query);
  const progress = (): ContentFeedPassProgress => ({
    id: `draft-pass:${d.digest.slice(0, 16)}`,
    reason: d.state?.passReason ?? "new",
    done: d.state?.passDone ?? 0,
    total: d.state?.passTotal ?? 0,
  });
  const deliver = async (items: Items | null) => {
    const r = await deliverDraft({
      branchId: null,
      contents: items
        ? await readDraftContents(
            null,
            {
              modules: new Set(items.modules),
              sharedContent: new Set(items.sharedContent),
              lists: new Set(items.lists),
              pages: new Set(items.pages),
            },
            detailsOf([d.sub]),
          )
        : { modules: new Map(), sharedContent: new Map(), lists: new Map(), pages: new Map() },
      targets: [{ sub: d.sub, items: items ?? emptyItems(), query, run }],
      pass: new Map([[d.sub.plugin.pluginId, progress()]]),
      kind: "rebuild",
      final: items === null,
    });
    const failure = r.failed.get(d.sub.plugin.pluginId);
    if (failure !== undefined) {
      await op("content_feed.draft_step", {
        kind: "failed",
        pluginId: d.sub.plugin.pluginId,
        digest: d.digest,
        error: failure.message.slice(0, 2000),
      });
      throw new DeliveryError(failure.message, failure.recorded);
    }
  };
  // The cursor: `<kind>:<last id>`, or `<kind>:` at a kind's start.
  let [kind, after] = parseCursor(from, kinds);
  for (let chunk = 0; chunk < maxChunks; chunk++) {
    if (kind === null) {
      await sweepOrphans(d.sub, query);
      await deliver(null);
      // The digest first: a finish that another instance took over leaves
      // the rebuild pending, and the next drain passes once more.
      await op("content_feed.draft_step", {
        kind: "finish",
        pluginId: d.sub.plugin.pluginId,
        digest: d.digest,
      });
      const { finished } = await op<{ finished: boolean }>("plugin_changes.finish_rebuild", {
        name: d.name,
        holder,
        leaseMs: claimMs,
      });
      if (!finished) return "taken-over";
      d.rebuilt = true;
      return "finished";
    }
    const { ids } = await op<{ ids: string[] }>("content_feed.draft_ids", {
      kind,
      after,
      limit: PASS_CHUNK_ITEMS,
    });
    if (ids.length > 0) {
      const items = emptyItems();
      items[kind] = ids;
      await deliver(items);
      await op("content_feed.draft_step", {
        kind: "progress",
        pluginId: d.sub.plugin.pluginId,
        digest: d.digest,
        delivered: ids.length,
      });
      const st = d.state as DraftState;
      (d as { state: DraftState }).state = { ...st, passDone: st.passDone + ids.length };
    }
    const next =
      ids.length < PASS_CHUNK_ITEMS
        ? (kinds[kinds.indexOf(kind) + 1] ?? null)
        : (kind as DraftKind | null);
    after = ids.length < PASS_CHUNK_ITEMS ? null : (ids[ids.length - 1] ?? null);
    kind = next;
    const { saved } = await op<{ saved: boolean }>("plugin_changes.save_rebuild_cursor", {
      name: d.name,
      holder,
      cursor: kind === null ? "end:" : `${kind}:${after ?? ""}`,
      leaseMs: claimMs,
    });
    if (!saved) return "taken-over";
  }
  return "resume";
}

/**
 * The kinds a subscriber's full pass walks, in order: main's items of the
 * kinds whose subscription follows main. A subscription to the branches
 * alone has nothing on main to be given.
 */
function passKinds(sub: DraftSubscriber): DraftKind[] {
  return DRAFT_KINDS.filter((k) => {
    const s = sub.kinds.get(k);
    return s !== undefined && linesOf(s) !== "branches";
  });
}

/** The pass's position from its stored cursor. */
function parseCursor(
  cursor: string | null,
  kinds: readonly DraftKind[],
): [DraftKind | null, string | null] {
  if (cursor === null) return [kinds[0] ?? null, null];
  const [k, id] = cursor.split(":") as [string, string | undefined];
  if (k === "end") return [null, null];
  if (!(kinds as readonly string[]).includes(k)) return [kinds[0] ?? null, null];
  return [k as DraftKind, id ? id : null];
}

/**
 * A pass's end: rows of the plugin's `ownRows` tables keyed to an item
 * that no longer exists on main go, as rows of a deleted item. One read of
 * each table's keys and one existence read per 10,000 of them.
 */
async function sweepOrphans(sub: DraftSubscriber, query: HostAdminQuery | null): Promise<void> {
  if (!query) return;
  const infra = hostInfra();
  for (const [kind, s] of sub.kinds) {
    for (const { table, key, keepWhenGone } of s.ownRows ?? []) {
      // The plugin keeps these rows past their item (a restored page).
      if (keepWhenGone) continue;
      const keys = (await query.distinct(table, key))
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.toLowerCase());
      for (let i = 0; i < keys.length; i += BULK_KEYS_MAX) {
        const part = keys.slice(i, i + BULK_KEYS_MAX);
        const ids = part.filter((k) => z.string().uuid().safeParse(k).success);
        if (ids.length === 0) continue;
        const r = await execute(
          infra.registry,
          infra.adapter,
          readCtx(null),
          "content_feed.draft_exists",
          { kind, ids },
        );
        if (!r.ok)
          throw new Error(
            `content_feed.draft_exists: ${"message" in r.error ? String(r.error.message) : r.error.kind}`,
          );
        const exist = new Set((r.value as { ids: string[] }).ids);
        const gone = ids.filter((k) => !exist.has(k));
        if (gone.length === 0) continue;
        const rows = await query.readByKeys<string, ContentFeedRow>(table, key, gone);
        const rowIds = rows.map((row) => String(row.id));
        for (let j = 0; j < rowIds.length; j += BULK_WRITE_MAX)
          await query.deleteMany(table, rowIds.slice(j, j + BULK_WRITE_MAX));
      }
    }
  }
}
