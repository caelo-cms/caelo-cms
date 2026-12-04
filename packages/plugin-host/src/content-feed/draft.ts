// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (wave 3) — the draft feed: modules, shared content, lists and pages
 * as editors and the AI change them, handed to every subscribing plugin
 * with the plugin's own rows for them (docs/content-feed.md "The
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
 * An item comes again when what it carries changes (wave 4c,
 * {@link DraftItemReason}): Caelo resolves, once per branch for every
 * subscriber, the pages a changed content instance shows on (pages with
 * `content`), the instances of a module whose fields changed (instances
 * with `module`) and the instances on a page whose placements or own rows
 * changed (instances with `shownOn`). A draft page brings the other pages
 * of its group (`ownRows` `group`), and a call never splits a group.
 *
 * The full pass ("every draft item again", on activation, a new version or
 * settings, the plugin's request, a change of a list or page type it reads
 * as a run input, or a cursor behind the journal's horizon) is the
 * consumer's resumable rebuild: it walks main's items in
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
  type ContentFeedInstanceModule,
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
  DRAFT_ITEM_REASONS,
  type DraftFeedDetail,
  type DraftFeedLines,
  type DraftItemReason,
  FEED_CALL_BYTES,
  FEED_DRAFT_CALL_ITEMS,
  FEED_NEEDS_KEYS_MAX,
  type PluginInvocation,
  runInputFor,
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
  changeConsumerName,
  type DrainLimits,
  type DrainReport,
  draftConsumerName,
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
import { ownRowParts } from "./own-row-parts.js";
import { readRunInputs, runInputCallBytes } from "./reader.js";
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

/**
 * #1843 review (X5) — the plugin-callable read that gives what each detail
 * carries: the plugin may receive a detail only where its own call of this
 * operation would be allowed (the layouts' placements are what
 * `pages.list_shared_content { layoutOnly }` reads, as the run input
 * `layoutPlacements` does).
 */
const DETAIL_READ_OP: Readonly<Record<DraftFeedDetail, string>> = {
  content: "page_module_content.list_for_pages",
  shownOn: "content_instances.rendered_on_many",
  layoutPlacements: "pages.list_shared_content",
  module: "modules.list",
};

/** The journal kinds of a plugin's own storage rows. */
const OWN_ROW_KINDS = ["plugin_storage", "plugin_row"] as const;

/** The journal kinds that change which content instances a page shows. */
const PLACEMENT_KINDS = ["page", "page_layout", "page_module_content"] as const;

/** The module columns an instance with the `module` detail carries. */
const CARRIED_MODULE_COLUMNS = ["fields", "display_name", "slug", "deleted_at"];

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

/** The `ownRows` tables of a subscriber's pages subscription, with their key columns. */
function pageRowKeys(sub: DraftSubscriber): Map<string, string> {
  return new Map((sub.kinds.get("pages")?.ownRows ?? []).map((o) => [o.table, o.key]));
}

/**
 * What makes items of other kinds come to a subscriber (an item comes again
 * when what it carries changes): `shows` pages for changed instances,
 * `module` instances for changed modules, `placed` instances for pages
 * whose placements or own rows changed. Each follows its subscription's
 * lines.
 */
function fanOuts(sub: DraftSubscriber): {
  readonly shows: DraftFeedLines | null;
  readonly module: DraftFeedLines | null;
  readonly placed: DraftFeedLines | null;
} {
  const pages = sub.kinds.get("pages");
  const shared = sub.kinds.get("sharedContent");
  return {
    shows: pages && wants(sub, "pages", "content") ? linesOf(pages) : null,
    module: shared && wants(sub, "sharedContent", "module") ? linesOf(shared) : null,
    placed: shared && wants(sub, "sharedContent", "shownOn") ? linesOf(shared) : null,
  };
}

/** The run inputs whose change asks for a full pass: the journal kind of each. */
function runInputKinds(sub: DraftSubscriber): string[] {
  const inputs = sub.plugin.definition.contentFeed?.runInputs;
  return [
    ...(runInputFor(inputs?.listTypes, "draft") ? ["list_type"] : []),
    ...(runInputFor(inputs?.pageTypes, "draft") ? ["page_type"] : []),
  ];
}

export { draftConsumerName };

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
  const fan = fanOuts(sub);
  const kinds = new Set([...sub.kinds.keys()].flatMap((k) => JOURNAL_KINDS[k]));
  if (fan.shows) kinds.add("content_instance");
  if (fan.module) kinds.add("module");
  if (fan.placed) for (const k of PLACEMENT_KINDS) kinds.add(k);
  for (const k of runInputKinds(sub)) kinds.add(k);
  // Own rows: the subscribed tables, and the pages' own-row tables whose
  // change brings the instances on the page.
  const tables = new Set([
    ...(sub.own?.tables ?? []),
    ...(fan.placed ? pageRowKeys(sub).keys() : []),
  ]);
  if (tables.size > 0) for (const k of OWN_ROW_KINDS) kinds.add(k);
  return {
    kinds: [...kinds],
    // Every subscription follows main alone: the branches' rows are not read.
    ...(all.every((s) => linesOf(s) === "main") ? { branchId: null } : {}),
    pluginIds: [sub.plugin.pluginId],
    ...(tables.size > 0 ? { pluginTables: [...tables] } : {}),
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
  if (details.has("module") && out.sharedContent.size > 0) {
    // The instances' modules, one read for the batch.
    const moduleIds = [...new Set([...out.sharedContent.values()].map((c) => c.moduleId))];
    const modules = new Map<string, ContentFeedInstanceModule>();
    for (let i = 0; i < moduleIds.length; i += READ_CHUNK) {
      const r = await coreRead<{
        modules: { id: string; slug: string; displayName?: string; fields?: unknown }[];
      }>(branchId, "modules.list", { moduleIds: moduleIds.slice(i, i + READ_CHUNK) });
      for (const m of r.modules)
        modules.set(m.id, {
          id: m.id,
          slug: m.slug,
          displayName: m.displayName ?? m.slug,
          fields: Array.isArray(m.fields) ? (m.fields as ContentFeedInstanceModule["fields"]) : [],
        });
    }
    for (const [id, c] of out.sharedContent)
      out.sharedContent.set(id, { ...c, module: modules.get(c.moduleId) ?? null });
  }
  // Only the lists the batch names, 1,000 a read (Codex on #1845: every
  // list of the site with its entries, per chunk of a pass, was quadratic).
  for (const ids of chunks(wanted.lists)) {
    const r = await coreRead<{
      lists: {
        id: string;
        slug: string;
        name: string;
        type: string;
        role: string;
        items?: ListItem[];
      }[];
    }>(branchId, "lists.list", { includeItems: true, ids });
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

/**
 * What one subscriber is called about in one branch: ids per kind, its own
 * written rows per table, and why each item came (by `<kind>:<id>`, for the
 * items {@link addItem} added; the others have `base`, or `changed`).
 */
type Items = Record<DraftKind, string[]> & {
  own?: Record<string, string[]>;
  reasons?: Map<string, DraftItemReason>;
  base?: DraftItemReason;
};

/** Why `id` of `kind` is in `items`. */
function reasonOf(items: Items, kind: DraftKind, id: string): DraftItemReason {
  return items.reasons?.get(`${kind}:${id}`) ?? items.base ?? "changed";
}

/** Adds an item for `reason`, keeping the first reason of DRAFT_ITEM_REASONS' order. */
function addItem(items: Items, kind: DraftKind, id: string, reason: DraftItemReason): void {
  const key = `${kind}:${id}`;
  if (!items.reasons) items.reasons = new Map();
  const had = items.reasons.get(key);
  if (had === undefined) {
    items[kind].push(id);
    items.reasons.set(key, reason);
  } else if (DRAFT_ITEM_REASONS.indexOf(reason) < DRAFT_ITEM_REASONS.indexOf(had)) {
    items.reasons.set(key, reason);
  }
}

/** The invocation of a draft call: a feed call on the change's branch. */
function draftInvocation(branchId: string | null): PluginInvocation {
  return {
    origin: "feed",
    // Writes no collection (collections-host.ts): an index is a Stage's.
    feed: "draft",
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

/**
 * Why the host may not read what a subscriber's draft calls carry, or
 * null (#1843 review, X5; CLAUDE.md §2, plugin data zones). Every read the
 * host makes for the plugin, of each subscribed kind (also a kind it names
 * in `needs`, which must be one it subscribes to) and of each detail, is
 * checked as the plugin's own `ctx.cms` call of the same operation would
 * be: the `cms_admin` grant, and for an artifact whose receipt names its
 * operations, the operation among them. One rule for shipped and
 * runtime-installed plugins.
 */
export function draftReadRefusal(sub: DraftSubscriber): string | null {
  const { plugin } = sub;
  const reads = new Set([...sub.kinds.keys()].map((k) => READ_OP[k]));
  for (const subscription of sub.kinds.values())
    for (const d of subscription.details ?? []) reads.add(DETAIL_READ_OP[d as DraftFeedDetail]);
  if (!hasGrantedCapability(plugin, "cms_admin"))
    return `plugin "${plugin.slug}" subscribes to draft items, which Caelo reads for it with the plugin's own cms_admin grant (${[...reads].join(", ")}), but it holds no cms_admin grant — request cms_admin with those operations and ship a version for the Owner to approve`;
  const ops =
    plugin.provenance === "runtime-authored"
      ? (plugin.externalApproval?.cmsOperations ?? [])
      : null;
  if (!ops) return null;
  const missing = [...reads].filter((op) => !ops.includes(op));
  return missing.length > 0
    ? `plugin "${plugin.slug}" subscribes to draft items or details its approved cms_admin operations do not read (${missing.join(", ")}) — declare them among its cms_admin operations and ship a version for the Owner to approve, or drop the subscription or detail`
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

/**
 * The pages of `items` with the other pages of their groups (an `ownRows`
 * table with a `group`): a page's group rows name them by the table's key.
 * The companions are read on the branch with the subscriber's details,
 * once for the call batch. Each page's unit (its group value) keeps a group
 * in one call.
 */
async function withGroups(
  sub: DraftSubscriber,
  query: HostAdminQuery | null,
  branchId: string | null,
  items: Items,
  contents: Contents,
): Promise<{
  items: Items;
  contents: Contents;
  own: Map<string, Record<string, ContentFeedRow[]>>;
  unitOf: Map<string, string>;
}> {
  const own = await ownRowsOf(sub, query, "pages", items.pages);
  const unitOf = new Map<string, string>();
  const grouped = (sub.kinds.get("pages")?.ownRows ?? []).find((o) => o.group !== undefined);
  if (!grouped?.group || items.pages.length === 0) return { items, contents, own, unitOf };
  const { table, key, group } = grouped;
  const companions = new Set<string>();
  const given = new Set(items.pages);
  for (const id of items.pages) {
    const rows = own.get(id)?.[table] ?? [];
    const mine = rows.find((r) => String(r[key] ?? "").toLowerCase() === id);
    if (mine?.[group] != null) unitOf.set(id, String(mine[group]));
    for (const r of rows) {
      const other = String(r[key] ?? "").toLowerCase();
      if (other && other !== id && !given.has(other) && UUID.test(other)) companions.add(other);
    }
  }
  if (companions.size === 0) return { items, contents, own, unitOf };
  const extra = await readDraftContents(
    branchId,
    { ...emptyWanted(), pages: companions },
    detailsOf([sub]),
  );
  const ownExtra = await ownRowsOf(sub, query, "pages", [...companions]);
  const next: Items = { ...items, pages: [...items.pages], reasons: new Map(items.reasons ?? []) };
  for (const id of companions) {
    // A companion gone on the branch (a deleted version) is no page of the group.
    if (!extra.pages.has(id)) continue;
    addItem(next, "pages", id, "group");
    own.set(id, ownExtra.get(id) ?? {});
    const mine = (ownExtra.get(id)?.[table] ?? []).find(
      (r) => String(r[key] ?? "").toLowerCase() === id,
    );
    if (mine?.[group] != null) unitOf.set(id, String(mine[group]));
  }
  const pages = new Map(contents.pages);
  for (const [id, p] of extra.pages) pages.set(id, p);
  return { items: next, contents: { ...contents, pages }, own, unitOf };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The items of one call, with their content and own rows, and the pages' group units. */
async function itemsOf(
  sub: DraftSubscriber,
  query: HostAdminQuery | null,
  given: Items,
  given_contents: Contents,
  branchId: string | null,
): Promise<{ items: ContentFeedDraftItems; unitOf: Map<string, string> }> {
  const grouped = await withGroups(sub, query, branchId, given, given_contents);
  const { items, contents } = grouped;
  const build = async <T>(kind: DraftKind, map: Map<string, T>, strip: (content: T) => T) => {
    const ids = items[kind];
    const own = kind === "pages" ? grouped.own : await ownRowsOf(sub, query, kind, ids);
    // A group's pages next to each other, so a call keeps them together.
    const ordered =
      kind === "pages" && grouped.unitOf.size > 0
        ? [...ids].sort((a, b) =>
            (grouped.unitOf.get(a) ?? a).localeCompare(grouped.unitOf.get(b) ?? b),
          )
        : ids;
    return ordered.map((id): ContentFeedDraftItem<T> => {
      const content = map.get(id);
      return {
        id,
        reason: reasonOf(items, kind, id),
        content: content === undefined ? null : strip(content),
        ownRows: own.get(id) ?? {},
      };
    });
  };
  // The batch's contents carry every detail some subscriber asked for; a
  // subscriber gets the ones it asked for itself.
  return {
    unitOf: grouped.unitOf,
    items: {
      modules: await build("modules", contents.modules, (m) => {
        if (wants(sub, "modules", "layoutPlacements")) return m;
        const { layoutPlacements: _placements, ...rest } = m;
        return rest;
      }),
      sharedContent: await build("sharedContent", contents.sharedContent, (c) => {
        const { shownOn, module, ...rest } = c;
        return {
          ...rest,
          ...(wants(sub, "sharedContent", "shownOn") && shownOn !== undefined ? { shownOn } : {}),
          ...(wants(sub, "sharedContent", "module") && module !== undefined ? { module } : {}),
        };
      }),
      lists: await build("lists", contents.lists, (l) => l),
      pages: await build("pages", contents.pages, (p) => {
        if (wants(sub, "pages", "content")) return p;
        const { placements: _placements, seo: _seo, ...rest } = p;
        return rest as ContentFeedDraftPage;
      }),
      ownRowChanges: await ownRowChangesOf(sub, query, items.own),
    },
  };
}

/**
 * Splits items into calls of at most {@link FEED_DRAFT_CALL_ITEMS} and
 * {@link FEED_CALL_BYTES}. Pages of one unit (a group, `unitOf`) stay in one
 * call: a call that cannot take a whole unit ends before it.
 */
export function draftCalls(
  items: ContentFeedDraftItems,
  unitOf: ReadonlyMap<string, string> = new Map(),
  runBytes = 0,
): ContentFeedDraftItems[] {
  // The run inputs travel with every call (`runInputCallBytes`): the items
  // get what is left, as the stage feed's batches do (Codex on #1845: a
  // sandboxed subscriber's call passed the sandbox's message limit).
  const room = Math.max(64 * 1024, FEED_CALL_BYTES - runBytes);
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
    const list = items[kind] as readonly ContentFeedDraftItem<unknown>[];
    for (let i = 0; i < list.length; ) {
      // A unit: the item and the next ones of its group.
      const unit = kind === "pages" ? unitOf.get((list[i] as { id: string }).id) : undefined;
      let end = i + 1;
      while (
        unit !== undefined &&
        end < list.length &&
        unitOf.get((list[end] as { id: string }).id) === unit
      )
        end++;
      const part = list.slice(i, end);
      const size = part.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0);
      if (n > 0 && (n + part.length > FEED_DRAFT_CALL_ITEMS || bytes + size > room)) flush();
      for (const item of part) {
        // A unit larger than a call is split after all.
        if (n > 0 && n === FEED_DRAFT_CALL_ITEMS) flush();
        cur[kind].push(item);
        n++;
      }
      bytes += size;
      i = end;
    }
  }
  // A plugin's own written rows are few (a tool's writes): with the first call.
  for (const change of items.ownRowChanges) {
    const size = Buffer.byteLength(JSON.stringify(change));
    if (n > 0 && (n === FEED_DRAFT_CALL_ITEMS || bytes + size > room)) flush();
    (cur as unknown as { ownRowChanges: ContentFeedOwnRowChange[] }).ownRowChanges.push(change);
    n++;
    bytes += size;
  }
  flush();
  return out;
}

/**
 * The answer to a draft call's `needs`, in as many `more` calls as its
 * bytes need beside the run inputs (`runBytes`): the own rows asked for by
 * value first, in parts of the bytes a call has ({@link ownRowParts}), then
 * the items split as a batch's are. Always at least one call (Codex on
 * #1845: one `more` call with every needed item passed a sandboxed
 * plugin's message limit, and the consumer could not get past the batch;
 * #1845 review: so did every own row named by value in the first call).
 */
export function draftMoreCalls(
  items: ContentFeedDraftItems,
  unitOf: ReadonlyMap<string, string>,
  ownRows: Readonly<Record<string, readonly ContentFeedRow[]>>,
  runBytes: number,
): NonNullable<ContentFeedDraftArgs["more"]>[] {
  const room = Math.max(64 * 1024, FEED_CALL_BYTES - runBytes);
  const calls = [
    ...ownRowParts(ownRows, room).map((part) => ({ ...emptyDraftItems(), ownRows: part })),
    ...draftCalls(items, unitOf, runBytes).map((part) => ({ ...part, ownRows: {} })),
  ];
  return calls.length > 0 ? calls : [{ ...emptyDraftItems(), ownRows: {} }];
}

const emptyDraftItems = (): ContentFeedDraftItems => ({
  modules: [],
  sharedContent: [],
  lists: [],
  pages: [],
  ownRowChanges: [],
});

/** A checked draft answer: rows, what it needs, and whether it asks for a full pass. */
interface DraftAnswer {
  readonly rows: z.output<typeof contentFeedAnswer>["rows"];
  readonly needs: { readonly items: Items; readonly ownRows: Record<string, OwnNeed> } | null;
  readonly requestFullPass?: boolean;
}
interface OwnNeed {
  readonly column: string;
  readonly values: readonly (string | number | boolean)[];
}

/** The handler's answer for the draft feed, or the reason it is refused. */
export function parseDraftAnswer(
  slug: string,
  value: unknown,
  /** The kinds the plugin subscribes to: `needs` may name only these (#1843 review, X5). */
  subscribed: ReadonlySet<string> = new Set(DRAFT_KINDS),
): DraftAnswer | string {
  if (value === undefined || value === null) return { rows: undefined, needs: null };
  const parsed = contentFeedAnswer.safeParse(value);
  if (!parsed.success)
    return `plugin "${slug}": its content-feed handler answered a draft call with something that is not a ContentFeedAnswer (rows, needs):\n${z.prettifyError(parsed.error)}`;
  const a = parsed.data;
  if ((a.findings ?? []).length > 0)
    return `plugin "${slug}": its content-feed handler answered findings on a draft call — the Stage audit reads findings of the stage feed only (answer them on a call with feed "stage"); a draft call answers rows`;
  if (a.collections && Object.keys(a.collections).length > 0)
    return `plugin "${slug}": its content-feed handler answered collection entries on a draft call — a search index belongs to a Stage (answer them on a call with feed "stage")`;
  const pass = a.requestFullPass === true ? { requestFullPass: true } : {};
  const n = a.needs;
  if (!n) return { rows: a.rows, needs: null, ...pass };
  const items: Items = {
    modules: [...new Set(n.modules ?? [])],
    sharedContent: [...new Set(n.sharedContent ?? [])],
    lists: [...new Set(n.lists ?? [])],
    pages: [...new Set(n.pages ?? [])],
  };
  const foreign = DRAFT_KINDS.filter((k) => items[k].length > 0 && !subscribed.has(k));
  if (foreign.length > 0)
    return `plugin "${slug}": its content-feed handler named ${foreign.join(", ")} in needs, which it does not subscribe to — Caelo reads for a plugin only what it subscribed to, with its approved operations. Subscribe to ${foreign.join(", ")} (a draft subscription with those items), or keep what crosses items in your own rows`;
  const count = DRAFT_KINDS.reduce((s, k) => s + items[k].length, 0);
  if (count > FEED_DRAFT_CALL_ITEMS)
    return `plugin "${slug}": its content-feed handler asked for ${count} other items; at most ${FEED_DRAFT_CALL_ITEMS} come per batch — subscribe to the kind instead (its changes come on their own), or keep what crosses items in your own rows`;
  for (const [table, want] of Object.entries(n.ownRows ?? {}))
    if (want.values.length > FEED_NEEDS_KEYS_MAX)
      return `plugin "${slug}": its content-feed handler asked for ${want.values.length} values of its table "${table}"; at most ${FEED_NEEDS_KEYS_MAX} come per batch — key the rows to items (contentFeed ownRows)`;
  if (count === 0 && Object.keys(n.ownRows ?? {}).length === 0)
    return { rows: a.rows, needs: null, ...pass };
  return { rows: a.rows, needs: { items, ownRows: n.ownRows ?? {} }, ...pass };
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
  const answer = parseDraftAnswer(plugin.slug, r.value, new Set(sub.kinds.keys()));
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
  // Any of its draft subscriptions names the feed whose run inputs these
  // are; a plugin that subscribes only to its own rows has no kind (Codex
  // on #1845).
  const subscription = [...sub.kinds.values()][0] ?? sub.own;
  if (!subscription)
    throw new Error(
      `plugin "${sub.plugin.slug}" has no draft subscription — this is a fault in Caelo; report it with bug_report`,
    );
  const asPage: PageSubscriber = { plugin: sub.plugin, subscription };
  return readRunInputs(asPage, feedConfigReader(sub.plugin, null), query);
}

/**
 * Delivers one branch's items to every target: a call per batch of items,
 * the answers' rows stored on the branch, then once more with `more` for
 * those that named needs (every plugin's needs read together).
 *
 * @returns per plugin id, the error its delivery failed with (absent: it
 *   succeeded); the plugins whose answer asked for a full pass (never in a pass)
 */
export async function deliverDraft(input: {
  readonly branchId: string | null;
  readonly contents: Contents;
  readonly targets: readonly DraftTarget[];
  readonly pass: ReadonlyMap<string, ContentFeedPassProgress> | null;
  readonly kind: "journal" | "rebuild";
  readonly final?: boolean;
}): Promise<{ failed: Map<string, DraftFailure>; calls: number; passAsked: Set<string> }> {
  const failed = new Map<string, DraftFailure>();
  const passAsked = new Set<string>();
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
    // A full pass delivers every item anyway.
    if (answer.requestFullPass && input.pass === null) passAsked.add(t.sub.plugin.pluginId);
    if (answer.needs) {
      const prior = asked.get(t.sub.plugin.pluginId);
      const items: Items = { ...emptyItems(), base: "needed" };
      for (const k of DRAFT_KINDS)
        items[k] = [...new Set([...(prior?.needs.items[k] ?? []), ...answer.needs.items[k]])];
      // The answers of a batch's calls name own rows together: one read per
      // table and column, every value any of them named.
      const ownRows: Record<string, OwnNeed> = { ...prior?.needs.ownRows };
      for (const [table, want] of Object.entries(answer.needs.ownRows)) {
        const had = ownRows[table];
        if (had && had.column !== want.column) {
          failWith(
            t.sub.plugin.pluginId,
            `plugin "${t.sub.plugin.slug}": its content-feed handler asked for rows of its table "${table}" by two columns (${had.column}, ${want.column}) in one batch — name one column per table`,
          );
          return false;
        }
        ownRows[table] = {
          column: want.column,
          values: [...new Set([...(had?.values ?? []), ...want.values])],
        };
        if (ownRows[table].values.length > FEED_NEEDS_KEYS_MAX) {
          failWith(
            t.sub.plugin.pluginId,
            `plugin "${t.sub.plugin.slug}": its content-feed handler asked for ${ownRows[table].values.length} values of its table "${table}" in one batch; at most ${FEED_NEEDS_KEYS_MAX} come per batch — key the rows to items (contentFeed ownRows)`,
          );
          return false;
        }
      }
      asked.set(t.sub.plugin.pluginId, { target: t, needs: { items, ownRows } });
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
      const { items, unitOf } = await itemsOf(
        t.sub,
        t.query,
        t.items,
        input.contents,
        input.branchId,
      );
      for (const part of draftCalls(items, unitOf, runInputCallBytes(t.sub, t.run))) {
        calls++;
        if (!(await settle(t, await callDraft(t.sub, argsOf(t, { items: part }), input.kind), 1)))
          break;
      }
    } catch (e) {
      failWith(t.sub.plugin.pluginId, e);
    }
  }
  if (asked.size === 0) return { failed, calls, passAsked };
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
    return { failed, calls, passAsked };
  }
  for (const [pluginId, { target: t, needs }] of asked) {
    if (failed.has(pluginId)) continue;
    try {
      const { items, unitOf } = await itemsOf(t.sub, t.query, needs.items, more, input.branchId);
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
      for (const part of draftMoreCalls(items, unitOf, own, runInputCallBytes(t.sub, t.run))) {
        calls++;
        if (!(await settle(t, await callDraft(t.sub, argsOf(t, { more: part }), input.kind), 2)))
          break;
      }
    } catch (e) {
      failWith(pluginId, e);
    }
  }
  return { failed, calls, passAsked };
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
  readonly deliveryError: string | null;
}

/**
 * #1845's flow budget — where this instance's last drain left a subscriber
 * with nothing to do (per loaded plugin: a reload starts afresh): the
 * journal position taken before that drain computed the digest, and the
 * digest. While nothing has been journaled since, its settings and items
 * are as they were and its cursor has seen the whole journal, so a drain
 * (each scheduler tick runs one) skips it before claiming or reading
 * anything of it. Every change a write makes is journaled, so the next
 * write ends the skip, and so does garbage collection that reached the
 * position (the cursor may need its rebuild); what is not journaled (a
 * pass asked for, a recorded failure, a rebuild) is read with the states
 * every drain reads (`content_feed.draft_states`).
 */
const idleSince = new WeakMap<LoadedPlugin, { readonly at: string; readonly digest: string }>();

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
  /** Its answer or a changed run input asked for a full pass. */
  passAsked?: boolean;
  /** A pass it asked for is recorded: drain again, and the pass begins. */
  passRecorded?: boolean;
  /** It delivered in this drain (a batch committed, or its pass ended). */
  delivered?: boolean;
  /** Its pass is due once its branch changes are delivered (X9). */
  passAfterBatches?: boolean;
  /** Its last batch is committed and nothing is left to do: the next drain may skip it. */
  finished?: boolean;
}

/** One subscriber's part of a branch in a round: its items, and what brings more. */
interface Pending {
  readonly items: Items;
  /** Changed instances (their pages come), modules (their instances), pages and own rows (their instances). */
  readonly seeds: {
    readonly instances: Set<string>;
    readonly modules: Set<string>;
    readonly pages: Set<string>;
    readonly ownRows: Map<string, Set<string>>;
  };
}

/**
 * Whether a journal row may change one of `columns` of its entity. A row's
 * own change says which columns it changed. A write on main journals its
 * snapshot as well, which says nothing new; on a branch the snapshot is all
 * there is, and may change any column.
 */
function touches(c: JournalChange, columns: readonly string[]): boolean {
  if (c.table.endsWith("_snapshots")) return c.chatBranchId !== null;
  return c.changedColumns == null || c.changedColumns.some((col) => columns.includes(col));
}

/** The page whose shown instances a placement change touches, or null. */
function placementPage(c: JournalChange): string | null {
  if (c.kind === "page_layout") return c.rowId;
  if (c.kind === "page_module_content") return c.parentId;
  // A page's row: only its appearing, going or coming back moves what it shows.
  if (c.kind === "page" && touches(c, ["deleted_at"])) return c.rowId;
  return null;
}

/** Sorts one subscriber's batch into its items and seeds per branch (see {@link Pending}). */
function collectBatch(
  d: Drained,
  changes: readonly JournalChange[],
  byBranch: Map<string | null, Map<Drained, Pending>>,
): void {
  const fan = fanOuts(d.sub);
  const passKinds = new Set(runInputKinds(d.sub));
  const rowKeys = pageRowKeys(d.sub);
  const at = (branchId: string | null): Pending => {
    let per = byBranch.get(branchId);
    if (!per) {
      per = new Map();
      byBranch.set(branchId, per);
    }
    let p = per.get(d);
    if (!p) {
      p = {
        items: emptyItems(),
        seeds: { instances: new Set(), modules: new Set(), pages: new Set(), ownRows: new Map() },
      };
      per.set(d, p);
    }
    return p;
  };
  for (const c of changes) {
    const branch = c.chatBranchId;
    // Run inputs are main's: a list or page type changes the run when main does.
    if (passKinds.has(c.kind) && branch === null) d.passAsked = true;
    const item = itemOfChange(c);
    const ownRow = item ? null : ownRowOfChange(c);
    if (item) {
      const s = d.sub.kinds.get(item.kind);
      if (s && follows(linesOf(s), branch))
        addItem(at(branch).items, item.kind, item.id, "changed");
    } else if (
      ownRow &&
      d.sub.own &&
      (d.sub.own.tables ?? []).includes(ownRow.table) &&
      follows(linesOf(d.sub.own), branch)
    ) {
      const items = at(branch).items;
      items.own ??= {};
      const ids = items.own[ownRow.table] ?? [];
      if (!ids.includes(ownRow.id)) ids.push(ownRow.id);
      items.own[ownRow.table] = ids;
    }
    if (c.op === "truncate") continue;
    if (fan.shows && c.kind === "content_instance" && follows(fan.shows, branch))
      at(branch).seeds.instances.add(c.rowId);
    if (
      fan.module &&
      c.kind === "module" &&
      follows(fan.module, branch) &&
      touches(c, CARRIED_MODULE_COLUMNS)
    )
      at(branch).seeds.modules.add(c.rowId);
    if (fan.placed && follows(fan.placed, branch)) {
      const page = placementPage(c);
      if (page) at(branch).seeds.pages.add(page.toLowerCase());
      if (ownRow && rowKeys.has(ownRow.table)) {
        const seeds = at(branch).seeds.ownRows;
        seeds.set(ownRow.table, new Set([...(seeds.get(ownRow.table) ?? []), ownRow.id]));
      }
    }
  }
}

/**
 * Resolves what the seeds bring, once for every subscriber of the branch:
 * the pages each changed instance shows on (`content_instances.rendered_on_many`,
 * one read per 1,000), the instances of each changed module
 * (`content_feed.draft_instances_of`), the pages the changed own rows are
 * keyed to (one read per table, as the plugin), and the instances on each
 * changed page (`page_module_content.list_for_pages`, one read per 200).
 */
async function resolveFanOuts(
  branchId: string | null,
  per: ReadonlyMap<Drained, Pending>,
): Promise<void> {
  const union = (pick: (p: Pending) => Iterable<string>) => {
    const all = new Set<string>();
    for (const p of per.values()) for (const id of pick(p)) all.add(id);
    return [...all];
  };
  const pagesOf = new Map<string, readonly string[]>();
  const instances = union((p) => p.seeds.instances);
  for (let i = 0; i < instances.length; i += READ_CHUNK) {
    const r = await coreRead<{ instances: { id: string; pageIds: string[] }[] }>(
      branchId,
      "content_instances.rendered_on_many",
      { ids: instances.slice(i, i + READ_CHUNK) },
    );
    for (const inst of r.instances) pagesOf.set(inst.id, inst.pageIds);
  }
  const instancesOf = new Map<string, string[]>();
  const modules = union((p) => p.seeds.modules);
  for (let i = 0; i < modules.length; i += READ_CHUNK) {
    const r = await coreRead<{ instances: { moduleId: string; id: string }[] }>(
      branchId,
      "content_feed.draft_instances_of",
      { moduleIds: modules.slice(i, i + READ_CHUNK) },
    );
    for (const inst of r.instances)
      instancesOf.set(inst.moduleId, [...(instancesOf.get(inst.moduleId) ?? []), inst.id]);
  }
  // Own rows keyed to a page: the page they are keyed to now.
  for (const [d, p] of per) {
    if (p.seeds.ownRows.size === 0) continue;
    const query = draftQuery(d.sub.plugin, branchId, "journal");
    if (!query) continue;
    const keys = pageRowKeys(d.sub);
    for (const [table, ids] of p.seeds.ownRows) {
      const key = keys.get(table) as string;
      const all = [...ids];
      for (let i = 0; i < all.length; i += BULK_KEYS_MAX) {
        const rows = await query.readByKeys<string, ContentFeedRow>(
          table,
          "id",
          all.slice(i, i + BULK_KEYS_MAX),
        );
        for (const row of rows) {
          const page = String(row[key] ?? "").toLowerCase();
          if (UUID.test(page)) p.seeds.pages.add(page);
        }
      }
    }
  }
  const onPage = new Map<string, string[]>();
  const pages = union((p) => p.seeds.pages);
  for (let i = 0; i < pages.length; i += PAGE_CONTENT_CHUNK) {
    const r = await coreRead<{
      pages: {
        pageId: string;
        placements: { contentInstanceId: string; nested: { contentInstanceId: string }[] }[];
      }[];
    }>(branchId, "page_module_content.list_for_pages", {
      pageIds: pages.slice(i, i + PAGE_CONTENT_CHUNK),
    });
    for (const page of r.pages)
      onPage.set(
        page.pageId,
        page.placements.flatMap((pl) => [
          pl.contentInstanceId,
          ...pl.nested.map((n) => n.contentInstanceId),
        ]),
      );
  }
  for (const { items, seeds } of per.values()) {
    for (const inst of seeds.instances)
      for (const page of pagesOf.get(inst) ?? []) addItem(items, "pages", page, "shows");
    for (const module of seeds.modules)
      for (const inst of instancesOf.get(module) ?? [])
        addItem(items, "sharedContent", inst, "module");
    for (const page of seeds.pages)
      for (const inst of onPage.get(page) ?? []) addItem(items, "sharedContent", inst, "placed");
  }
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
  const read = await op<{ at: string; states: DraftState[]; idle: string[] }>(
    "content_feed.draft_states",
    {
      pluginIds: subs.map((s) => s.plugin.pluginId),
      idleSince: subs.flatMap((s) => {
        const idle = idleSince.get(s.plugin);
        return idle ? [{ pluginId: s.plugin.pluginId, ...idle }] : [];
      }),
    },
  );
  const states = new Map(read.states.map((s) => [s.pluginId, s] as const));
  const idle = new Set(read.idle);
  const drained: Drained[] = [];
  const reports: DrainReport[] = [];
  for (const sub of subs) {
    if (idleSince.has(sub.plugin) && idle.has(sub.plugin.pluginId)) {
      // Nothing journaled since its position: it stays where it was.
      reports.push({
        slug: sub.plugin.slug,
        changes: 0,
        rebuilt: false,
        skipped: false,
        more: false,
      });
      continue;
    }
    idleSince.delete(sub.plugin);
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
    // The consumer of a plugin's `changeConsumer` before #1843: its cursor
    // goes with the new consumer's creation.
    retire: changeConsumerName(d.sub.plugin.pluginId),
  });
  /** Stops a subscriber's drain; records the failure unless the dispatcher did. */
  const fail = async (d: Drained, message: string, recorded: boolean) => {
    d.error = message;
    d.done = true;
    console.error(`[plugin-host] draft feed of "${d.sub.plugin.slug}" stopped: ${message}`);
    if (!recorded)
      await recordHostStepError(adapter, registry, d.sub.plugin, `draft feed: ${message}`, null);
    // #1843 review (X4) — a Stage audit fails the plugin's check while its
    // draft feed fails, instead of reading state it never brought up to date.
    await op("content_feed.draft_step", {
      kind: "delivery",
      pluginId: d.sub.plugin.pluginId,
      error: message.slice(0, 2000),
    }).catch((e: unknown) =>
      console.error(
        `[plugin-host] could not record the draft feed failure of "${d.sub.plugin.slug}": ${e instanceof Error ? e.message : String(e)}`,
      ),
    );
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
        const refused = draftReadRefusal(d.sub);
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
        // #1843 review (X9) — a pass moves the cursor to now and walks main
        // only: a subscriber that follows chats' branches first takes in the
        // branch changes it has not received, each on its branch (this
        // drain's batches), and its pass begins once it is caught up.
        const followsBranches = [...d.sub.kinds.values()].some((k) => linesOf(k) !== "main");
        const undelivered =
          due && !c.rebuildPending && followsBranches
            ? (
                await op<ChangeBatch>("plugin_changes.poll", {
                  name: d.name,
                  filter: draftFilter(d.sub),
                  limit: 1,
                })
              ).changes.length > 0
            : false;
        if (undelivered) {
          d.passAfterBatches = true;
        } else if (due && !(c.rebuildPending && s?.passDigest === d.digest)) {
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
          if (outcome === "finished") d.delivered = true;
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
      // Per branch: the items every subscriber's batch touched, and what
      // brings items of other kinds (an item comes when what it carries
      // changes), resolved once for every subscriber.
      const byBranch = new Map<string | null, Map<Drained, Pending>>();
      for (const [d, batch] of batches) {
        collectBatch(d, batch.changes, byBranch);
        d.changes += batch.changes.length;
      }
      for (const [branchId, per] of byBranch) {
        try {
          await resolveFanOuts(branchId, per);
        } catch (e) {
          for (const d of per.keys())
            await fail(d, e instanceof Error ? e.message : String(e), false);
          continue;
        }
        const wanted = emptyWanted();
        for (const { items } of per.values())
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
        for (const [d, { items }] of per) {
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
        for (const pluginId of r.passAsked) {
          const d = drained.find((x) => x.sub.plugin.pluginId === pluginId) as Drained;
          d.passAsked = true;
        }
      }
      // A pass asked for by an answer or by a changed run input: every
      // draft item again at the next drain, after this batch's commit.
      for (const d of batches.keys()) {
        if (d.done || !d.passAsked) continue;
        try {
          await op("content_feed.draft_step", { kind: "request", pluginId: d.sub.plugin.pluginId });
          d.passAsked = false;
          d.passRecorded = true;
        } catch (e) {
          await fail(d, e instanceof Error ? e.message : String(e), false);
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
          d.delivered = true;
          if (last) {
            d.more = batch.more;
            d.done = true;
            d.claimed = false;
            d.finished = !batch.more && !d.passAfterBatches && !d.passRecorded;
            // Caught up with every change before it: its pass begins now
            // and runs at the next drain (X9).
            if (d.passAfterBatches && !batch.more) {
              const again = await op<{ claimed: boolean }>("plugin_changes.claim", claimInput(d));
              if (again.claimed) {
                await op("plugin_changes.begin_rebuild", { name: d.name });
                await beginPass(d, op);
                await op("plugin_changes.release", { name: d.name, holder });
              }
              d.more = true;
            }
          }
        } catch (e) {
          await fail(d, e instanceof Error ? e.message : String(e), false);
        }
      }
    }
    // A subscriber that delivers again clears the failure it had recorded.
    for (const d of drained)
      if (d.delivered && d.error === undefined && d.state?.deliveryError)
        await op("content_feed.draft_step", {
          kind: "delivery",
          pluginId: d.sub.plugin.pluginId,
          error: null,
        });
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
  // Left with nothing to do: the next drain may skip it while nothing is
  // journaled (the digest was computed after `read.at`).
  for (const d of drained)
    if (d.finished && d.error === undefined)
      idleSince.set(d.sub.plugin, { at: read.at, digest: d.digest });
  return [
    ...reports,
    ...drained.map((d) => ({
      slug: d.sub.plugin.slug,
      changes: d.changes,
      rebuilt: d.rebuilt,
      ...(d.rebuilding ? { rebuilding: true } : {}),
      skipped: d.skipped,
      ...(d.error !== undefined ? { error: d.error } : {}),
      more: d.more || d.passRecorded === true,
      ...(d.retryInMs !== undefined ? { retryInMs: d.retryInMs } : {}),
    })),
  ];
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
  // A plugin subscribed to its own written rows only walks no core item:
  // its pass is its final call (wave 5 found the count refusing no kinds).
  const kinds = passKinds(d.sub);
  const total =
    kinds.length === 0
      ? 0
      : (await op<{ total: number }>("content_feed.draft_count", { kinds })).total;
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
    deliveryError: s?.deliveryError ?? null,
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
      // Items deleted while the plugin did not follow: handed over first,
      // as their deletion would have come (an interrupted end hands them
      // over again, which judges the same).
      for (const [goneKind, ids] of await goneItemsOf(d.sub, query))
        for (let i = 0; i < ids.length; i += PASS_CHUNK_ITEMS) {
          const items: Items = { ...emptyItems(), base: "pass" };
          items[goneKind] = ids.slice(i, i + PASS_CHUNK_ITEMS);
          await deliver(items);
        }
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
      const items: Items = { ...emptyItems(), base: "pass" };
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
  for (const [kind, s] of sub.kinds) {
    for (const { table, key, keepWhenGone } of s.ownRows ?? []) {
      // The plugin keeps these rows past their item (a restored page).
      if (keepWhenGone) continue;
      const gone = await goneIds(query, kind, table, key, "");
      for (let i = 0; i < gone.length; i += BULK_KEYS_MAX) {
        const rows = await query.readByKeys<string, ContentFeedRow>(
          table,
          key,
          gone.slice(i, i + BULK_KEYS_MAX),
        );
        const rowIds = rows.map((row) => String(row.id));
        for (let j = 0; j < rowIds.length; j += BULK_WRITE_MAX)
          await query.deleteMany(table, rowIds.slice(j, j + BULK_WRITE_MAX));
      }
    }
  }
}

/** Bytes of one page of the cleanup's whole-table read. */
const CLEANUP_PAGE_BYTES = 1024 * 1024;

/**
 * The distinct values of `column` in `table`, read in byte-bounded pages
 * (Codex on #1845): a table may name more items than one `distinct` call
 * answers (10,000), and a pass's end must not fail on a large site.
 */
async function distinctValues(
  query: HostAdminQuery,
  table: string,
  column: string,
): Promise<unknown[]> {
  const seen = new Set<unknown>();
  let afterId: string | null = null;
  for (;;) {
    const page: { rows: ContentFeedRow[]; next: string | null } =
      await query.readAllPage<ContentFeedRow>(table, undefined, afterId, CLEANUP_PAGE_BYTES);
    for (const row of page.rows) seen.add(row[column]);
    if (page.next === null) return [...seen];
    afterId = page.next;
  }
}

/**
 * The ids of `kind` that the distinct values of the plugin's own column
 * name (behind `prefix`) and that no longer exist on main: one distinct
 * read of the column, one existence read per 1,000 values.
 */
async function goneIds(
  query: HostAdminQuery,
  kind: DraftKind,
  table: string,
  column: string,
  prefix: string,
): Promise<string[]> {
  const infra = hostInfra();
  const named = (await distinctValues(query, table, column))
    .filter((v): v is string => typeof v === "string" && v.startsWith(prefix))
    .map((v) => v.slice(prefix.length).toLowerCase())
    .filter((k) => z.string().uuid().safeParse(k).success);
  const gone: string[] = [];
  for (let i = 0; i < named.length; i += BULK_KEYS_MAX) {
    const ids = named.slice(i, i + BULK_KEYS_MAX);
    const r = await execute(
      infra.registry,
      infra.adapter,
      readCtx(null),
      "content_feed.draft_exists",
      {
        kind,
        ids,
      },
    );
    if (!r.ok)
      throw new Error(
        `content_feed.draft_exists: ${"message" in r.error ? String(r.error.message) : r.error.kind}`,
      );
    const exist = new Set((r.value as { ids: string[] }).ids);
    gone.push(...ids.filter((k) => !exist.has(k)));
  }
  return gone;
}

/**
 * #1843 (wave 5) — the items a pass hands over at its end as gone: per
 * kind, those its `goneFrom` columns and its `keepWhenGone` own rows name
 * that no longer exist on main. A deletion the plugin did not follow (it
 * was not active, its cursor fell behind the journal) reaches its handler
 * as the deletion would have in normal delivery, so the pass ends where
 * normal delivery ends.
 */
async function goneItemsOf(
  sub: DraftSubscriber,
  query: HostAdminQuery | null,
): Promise<Map<DraftKind, string[]>> {
  const out = new Map<DraftKind, string[]>();
  for (const [kind, s] of sub.kinds) {
    const columns = [
      ...(s.goneFrom ?? []).map((g) => ({ table: g.table, column: g.column, prefix: g.prefix })),
      ...(s.ownRows ?? [])
        .filter((o) => o.keepWhenGone)
        .map((o) => ({ table: o.table, column: o.key, prefix: undefined })),
    ];
    if (columns.length === 0) continue;
    if (!query)
      throw new Error(
        `plugin "${sub.plugin.slug}" names its own rows in goneFrom, but its private storage grant (cms_admin_schema) is missing — the Owner approves it in Settings → Plugins`,
      );
    const ids = new Set<string>();
    for (const c of columns)
      for (const id of await goneIds(query, kind, c.table, c.column, c.prefix ?? "")) ids.add(id);
    if (ids.size > 0) out.set(kind, [...ids].sort());
  }
  return out;
}
