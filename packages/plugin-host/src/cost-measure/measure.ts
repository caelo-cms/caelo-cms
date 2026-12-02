// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 (decision 5) — measurement before activation. Every content-feed
 * handler of a plugin runs against two generated sites (./site-model.ts,
 * 50 and 5,000 pages) as the feed would call it: a full pass of every
 * subscription in chunks, with the own rows and run inputs Caelo hands
 * over, and the "needs" round. Its own storage is held in memory
 * (./memory-store.ts), so no database is touched. A first pass fills the
 * plugin's own rows; the second is measured: what the handler asked of its
 * storage (calls, and rows handed back), per page.
 *
 * The verdict is the decision's: a cost per page that GROWS with the site
 * blocks activation, nothing else does. A handler that reads its own rows
 * by key per chunk costs less per page on a large site (the chunk's reads
 * are shared by more pages); one that reads every row of a table on every
 * call costs more per page the larger the site is, and is refused with the
 * handler, what grew and the next step.
 *
 * The same measurement for every plugin (CLAUDE.md §2 one plugin model):
 * a shipped plugin's handler is called in-process, a runtime-installed
 * plugin's in the sandbox, with the same context (`run`).
 */

import {
  type ContentFeedAnswer,
  type ContentFeedArgs,
  type ContentFeedDraftArgs,
  type ContentFeedDraftItem,
  type ContentFeedPage,
  type ContentFeedRow,
  type ContentFeedRunInputs,
  type ContentFeedSubscription,
  configDefaults,
  contentFeedAnswer,
  FEED_CALL_PAGES,
  FEED_NEEDS_KEYS_MAX,
  FEED_NEEDS_PAGES_MAX,
  type PluginManifest,
  runInputTables,
} from "@caelo-cms/plugin-sdk";
import { MemoryStore, newMeter, type StorageMeter } from "./memory-store.js";
import { type SiteModel, siteModel } from "./site-model.js";

/** The two site sizes of the decision. */
export const MEASURE_SIZES = [50, 5_000] as const;

/**
 * How much the cost per page may rise from the small site to the large one
 * before it counts as growing. A handler with a cost per chunk costs less
 * per page on the large site; one with a cost per page costs the same. A
 * factor of two leaves room for a chunk boundary, never for a read of the
 * whole site per call (which rises a hundredfold between the two sizes).
 */
const GROWTH_FACTOR = 2;

/**
 * What a page may cost on the large site however it compares with the
 * small one: the rows keyed to a page's own items (its modules' rows, its
 * language group's) are a few per page. On the small site fewer pages than
 * a chunk share fewer items, so those reads look like a rise per page;
 * they are bounded by what a page has, not by the site, and stay under
 * this. A read of a whole table per call is not: on 5,000 pages it costs
 * every page dozens of rows.
 */
const ALLOWANCE_PER_PAGE = { rows: 1.5, calls: 0.5 } as const;

/** What one subscription's handler asked for on one site. */
export interface CostSample {
  readonly pages: number;
  readonly calls: number;
  readonly rows: number;
  readonly largest: { readonly call: string; readonly rows: number } | null;
}

/** One subscription's handler on both sites, and whether its cost grew. */
export interface HandlerCost {
  /** `<operation> (<subscription>)`. */
  readonly handler: string;
  readonly small: CostSample;
  readonly large: CostSample;
  /** Set when the cost per page grew with the site. */
  readonly grew: {
    readonly what: "storage calls" | "rows read";
    readonly smallPerPage: number;
    readonly largePerPage: number;
    readonly largest: string | null;
  } | null;
}

/** A plugin's measurement; `refusal` is set when it may not be activated. */
export interface CostMeasurement {
  readonly handlers: readonly HandlerCost[];
  /** Why activation is refused, with the next step; null when it may run. */
  readonly refusal: string | null;
}

/** Runs one operation of the plugin with a context (in-process, or in the sandbox). */
export type OperationRunner = (operation: string, ctx: unknown, args: unknown) => Promise<unknown>;

/** A handler's call broke a feed rule: the measurement names it like the host's refusal. */
class FeedRuleBroken extends Error {}

const READ_CORE_REFUSAL =
  "a content-feed handler reads no core content: subscribe to it (contentFeed subscriptions, their details or runInputs), or name it in your answer's `needs`";

/** A context as a feed call gets it: its own storage, its settings, no core reads. */
function feedContext(manifest: PluginManifest, store: MemoryStore, meter: StorageMeter): unknown {
  const defaults = manifest.config ? configDefaults(manifest.config) : {};
  return {
    invocation: { origin: "system", actorId: "00000000-0000-0000-0000-00000000ffff" },
    // What every context carries; a feed call has no visitor and no theme.
    visitor: { id: null, ipHash: null, publicUserId: null },
    theme: { tokens: {} },
    adminQuery: store.query(meter),
    config: {
      get: async () => defaults,
      entity: async () => ({}),
      entities: async () => new Map(),
      configured: async () => [],
    },
    cms: {
      call: async (op: string) => {
        throw new FeedRuleBroken(`ctx.cms.call("${op}"): ${READ_CORE_REFUSAL}`);
      },
    },
    // Its search collections, as the next index holds them: what its own
    // answers put there, read back metered like its tables.
    collections: Object.fromEntries(
      Object.keys(manifest.collections ?? {}).map((name) => [
        name,
        collectionHandle(store, meter, name),
      ]),
    ),
  };
}

/** The table a collection's documents are held in. */
const collectionTable = (name: string) => `$collection:${name}`;

/** One collection of the plugin over the memory store, its reads metered. */
function collectionHandle(store: MemoryStore, meter: StorageMeter, name: string) {
  const docs = () => store.rows(collectionTable(name));
  const count = (call: string, rows: number) => {
    meter.calls += 1;
    meter.rows += rows;
    if (!meter.largest || rows > meter.largest.rows) meter.largest = { call, rows };
  };
  return {
    get: async (id: string) => {
      const doc = docs().find((d) => d.id === id) ?? null;
      count(`collection ${name}.get`, doc ? 1 : 0);
      return doc;
    },
    getMany: async (ids: readonly string[]) => {
      const wanted = new Set(ids);
      const found = docs().filter((d) => wanted.has(d.id));
      count(`collection ${name}.getMany`, found.length);
      return { docs: new Map(found.map((d) => [d.id, d])), pending: false };
    },
    upsert: async () => count(`collection ${name}.upsert`, 0),
    delete: async () => count(`collection ${name}.delete`, 0),
    replace: async () => count(`collection ${name}.replace`, 0),
    setProfile: async () => count(`collection ${name}.setProfile`, 0),
    query: async () => {
      count(`collection ${name}.query`, 0);
      return { state: "none" };
    },
  };
}

/** The run inputs a subscription's calls carry, from the model and the store. */
function runInputs(
  manifest: PluginManifest,
  store: MemoryStore,
  model: SiteModel,
  feed: "stage" | "draft",
): ContentFeedRunInputs {
  const declared = manifest.contentFeed?.runInputs;
  const ownTables: Record<string, ContentFeedRow[]> = {};
  for (const t of runInputTables(manifest.contentFeed)) {
    if (t.feed === null || t.feed === feed) ownTables[t.table] = store.rows(t.table);
  }
  const roles = declared?.listRoles ?? [];
  return {
    lists: Object.fromEntries((declared?.lists ?? []).map((path) => [path, null])),
    listsByRole: Object.fromEntries(
      roles.map((role) => [
        role,
        model.lists
          .filter((l) => l.role === role)
          .map((l) => ({ id: l.id, slug: l.slug, name: l.name, items: l.items })),
      ]),
    ),
    ownTables,
    ...(declared?.listTypes ? { listTypes: [] } : {}),
    ...(declared?.pageTypes ? { pageTypes: [] } : {}),
    ...(declared?.layoutPlacements ? { layoutPlacements: [] } : {}),
    ...(declared?.pluginTexts ? { pluginTexts: { sources: [], failed: [] } } : {}),
    ...(declared?.liveBuild ? { liveBuild: null } : {}),
  } as ContentFeedRunInputs;
}

/** Per own-rows table of `sub`, the rows keyed to `id` (Caelo's read, not metered). */
function ownRowsOf(sub: ContentFeedSubscription, store: MemoryStore, id: string) {
  const out: Record<string, ContentFeedRow[]> = {};
  for (const o of sub.ownRows ?? []) {
    out[o.table] = store.rows(o.table).filter((r) => String(r[o.key]) === id);
  }
  return out;
}

/** Store an answer's rows as Caelo stores them (not metered); the `needs` it named. */
function applyAnswer(store: MemoryStore, raw: unknown, handler: string) {
  if (raw === undefined || raw === null) return null;
  const parsed = contentFeedAnswer.safeParse(raw);
  if (!parsed.success)
    throw new FeedRuleBroken(`${handler} answered something that is no content-feed answer`);
  const answer = parsed.data as ContentFeedAnswer;
  for (const [table, write] of Object.entries(answer.rows ?? {})) {
    for (const key of write.delete ?? []) store.deleteWhere(table, key);
    for (const u of write.upsert ?? []) store.upsert(table, u.key, u.values);
  }
  for (const [name, write] of Object.entries(answer.collections ?? {})) {
    for (const id of write.delete ?? []) store.deleteWhere(collectionTable(name), { id });
    for (const doc of write.upsert ?? [])
      if (typeof doc.id === "string") store.upsert(collectionTable(name), { id: doc.id }, doc);
  }
  const needs = answer.needs;
  if (!needs) return null;
  const pages = needs.pages ?? [];
  if (pages.length > FEED_NEEDS_PAGES_MAX)
    throw new FeedRuleBroken(
      `${handler} asked for ${pages.length} other pages in one answer; at most ${FEED_NEEDS_PAGES_MAX} come per chunk — subscribe to what every page needs (details, ownRows) instead of asking for it`,
    );
  for (const [table, want] of Object.entries(needs.ownRows ?? {}))
    if (want.values.length > FEED_NEEDS_KEYS_MAX)
      throw new FeedRuleBroken(
        `${handler} asked for ${want.values.length} values of its table "${table}"; at most ${FEED_NEEDS_KEYS_MAX} come per chunk — key the rows to pages (ownRows) or read the table once per run (runInputs.ownTables)`,
      );
  return needs;
}

/** One full pass of a stage-feed subscription over `model`. */
async function stagePass(
  manifest: PluginManifest,
  sub: ContentFeedSubscription,
  run: OperationRunner,
  operation: string,
  store: MemoryStore,
  model: SiteModel,
  meter: StorageMeter,
): Promise<void> {
  const details = new Set(sub.details ?? []);
  const pageOf = (i: number): ContentFeedPage => {
    const p = model.pages[i] as SiteModel["pages"][number];
    return {
      pageId: p.pageId,
      ...(details.has("output") ? { output: p.output } : {}),
      ...(details.has("audit") ? { audit: p.audit } : {}),
      ...(details.has("settings")
        ? { settings: { page: null, modules: {}, contentInstances: {} } }
        : {}),
      ownRows: ownRowsOf(sub, store, p.pageId),
    };
  };
  const handler = `${operation} (${sub.name})`;
  const inputs = runInputs(manifest, store, model, "stage");
  const total = model.pages.length;
  const call = async (
    pages: ContentFeedPage[],
    done: number,
    final: boolean,
    more: ContentFeedArgs["more"],
  ) => {
    const args: ContentFeedArgs = {
      feed: "stage",
      subscription: sub.name,
      runId: null,
      pass: { id: "measure", reason: "new", done, total },
      pages,
      linkedRows: {},
      removed: [],
      placementChanges: [],
      final,
      publishedPageCount: total,
      run: inputs,
      more,
    };
    return run(operation, feedContext(manifest, store, meter), args);
  };
  for (let i = 0; i < total; i += FEED_CALL_PAGES) {
    const pages = Array.from({ length: Math.min(FEED_CALL_PAGES, total - i) }, (_, j) =>
      pageOf(i + j),
    );
    const needs = applyAnswer(store, await call(pages, i, false, null), handler);
    if (needs) {
      const byId = new Map(model.pages.map((p, n) => [p.pageId, n]));
      const more = {
        pages: (needs.pages ?? []).flatMap((id) => {
          const n = byId.get(id);
          return n === undefined ? [] : [pageOf(n)];
        }),
        ownRows: Object.fromEntries(
          Object.entries(needs.ownRows ?? {}).map(([table, want]) => [
            table,
            store
              .rows(table)
              .filter((r) => want.values.map(String).includes(String(r[want.column]))),
          ]),
        ),
      };
      if (applyAnswer(store, await call(pages, i, false, more), handler))
        throw new FeedRuleBroken(
          `${handler} asked for more again in the call that answered what it asked for`,
        );
    }
  }
  applyAnswer(store, await call([], total, true, null), handler);
}

type DraftKind = "modules" | "sharedContent" | "lists" | "pages";

/** One full pass of a draft-feed subscription over `model` (main's items, in chunks). */
async function draftPass(
  manifest: PluginManifest,
  sub: ContentFeedSubscription,
  run: OperationRunner,
  operation: string,
  store: MemoryStore,
  model: SiteModel,
  meter: StorageMeter,
): Promise<void> {
  const handler = `${operation} (${sub.name})`;
  const kind = sub.items as DraftKind | "ownRows";
  const contents: { id: string; content: unknown }[] =
    kind === "ownRows"
      ? []
      : kind === "pages"
        ? model.pages.map((p) => ({ id: p.pageId, content: p.draft }))
        : (model[kind] as readonly { id: string }[]).map((c) => ({ id: c.id, content: c }));
  const inputs = runInputs(manifest, store, model, "draft");
  const empty = { modules: [], sharedContent: [], lists: [], pages: [], ownRowChanges: [] };
  const call = (items: typeof contents, done: number, final: boolean) => {
    const args = {
      ...empty,
      ...(kind === "ownRows"
        ? {}
        : {
            [kind]: items.map(
              (it): ContentFeedDraftItem<unknown> => ({
                id: it.id,
                reason: "pass",
                content: it.content,
                ownRows: ownRowsOf(sub, store, it.id),
              }),
            ),
          }),
      feed: "draft",
      branchId: null,
      pass: { id: "measure", reason: "new", done, total: contents.length },
      final,
      run: inputs,
      more: null,
    } as unknown as ContentFeedDraftArgs;
    return run(operation, feedContext(manifest, store, meter), args);
  };
  for (let i = 0; i < contents.length; i += FEED_CALL_PAGES) {
    const items = contents.slice(i, i + FEED_CALL_PAGES);
    // The draft feed's needs round reads other items; for the measurement
    // what counts is that the handler asked within the limits.
    applyAnswer(store, await call(items, i, false), handler);
  }
  applyAnswer(store, await call([], contents.length, true), handler);
}

/** Measure one subscription on one site: a warm-up pass, then the measured one. */
async function sample(
  manifest: PluginManifest,
  sub: ContentFeedSubscription,
  run: OperationRunner,
  pages: number,
): Promise<CostSample> {
  const operation = manifest.contentFeed?.operation as string;
  const model = siteModel(pages);
  const store = new MemoryStore();
  const pass = sub.feed === "stage" ? stagePass : draftPass;
  await pass(manifest, sub, run, operation, store, model, newMeter());
  const meter = newMeter();
  await pass(manifest, sub, run, operation, store, model, meter);
  return { pages, calls: meter.calls, rows: meter.rows, largest: meter.largest };
}

/** The cost per page of a metric grew from the small site to the large one. */
function grewBy(
  small: number,
  large: number,
  smallPages: number,
  largePages: number,
  allowance: number,
) {
  const s = small / smallPages;
  const l = large / largePages;
  return l > allowance && l > s * GROWTH_FACTOR ? { s, l } : null;
}

/**
 * Measure every content-feed handler of `manifest` (see the file header).
 * A handler that breaks a feed rule (a core read, asking for more than a
 * chunk carries) is refused with the host's own words; one that throws
 * otherwise is reported as failing the measurement.
 */
export async function measureFeedCost(
  manifest: PluginManifest,
  run: OperationRunner,
): Promise<CostMeasurement> {
  const handlers: HandlerCost[] = [];
  const [smallSize, largeSize] = MEASURE_SIZES;
  for (const sub of manifest.contentFeed?.subscriptions ?? []) {
    const handler = `${manifest.contentFeed?.operation} (${sub.name})`;
    let small: CostSample;
    let large: CostSample;
    try {
      small = await sample(manifest, sub, run, smallSize);
      large = await sample(manifest, sub, run, largeSize);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        handlers,
        refusal:
          e instanceof FeedRuleBroken
            ? `${manifest.slug}: ${message}`
            : `${manifest.slug}: ${handler} failed on a generated site of ${smallSize} pages before it could be measured: ${message} — fix the handler (it must work on any site) and submit a new version`,
      };
    }
    const rows = grewBy(small.rows, large.rows, small.pages, large.pages, ALLOWANCE_PER_PAGE.rows);
    const calls = grewBy(
      small.calls,
      large.calls,
      small.pages,
      large.pages,
      ALLOWANCE_PER_PAGE.calls,
    );
    const worst = rows ?? calls;
    handlers.push({
      handler,
      small,
      large,
      grew: worst
        ? {
            what: rows ? "rows read" : "storage calls",
            smallPerPage: worst.s,
            largePerPage: worst.l,
            largest: large.largest?.call ?? null,
          }
        : null,
    });
  }
  const grown = handlers.filter((h) => h.grew !== null);
  return {
    handlers,
    refusal:
      grown.length === 0
        ? null
        : grown
            .map(
              (h) =>
                `${manifest.slug}: the cost per page of ${h.handler} grows with the site: ${h.grew?.what} per page rose from ${round(h.grew?.smallPerPage ?? 0)} on ${smallSize} pages to ${round(h.grew?.largePerPage ?? 0)} on ${largeSize} pages${h.grew?.largest ? ` (most in one call: ${h.grew.largest})` : ""}. It reads more than its pages need on every call — read rows by the keys of the call's pages (readByKeys, or contentFeed ownRows), and a table every page needs once per run (contentFeed runInputs.ownTables), then submit a new version`,
            )
            .join("; "),
  };
}

function round(n: number): string {
  return n >= 10 ? n.toFixed(0) : n.toFixed(2);
}

/**
 * The measurement in an Owner's words, for the approval card: what the
 * plugin's handlers read per page on a small and a large site.
 */
export function describeCost(m: CostMeasurement): string[] {
  if (m.handlers.length === 0) return [];
  const [smallSize, largeSize] = MEASURE_SIZES;
  const lines = m.handlers.map(
    (h) =>
      `${h.handler}: ${round(h.small.rows / h.small.pages)} of its own rows read per page on a site of ${smallSize} pages, ${round(h.large.rows / h.large.pages)} on ${largeSize.toLocaleString("en")} pages${h.grew ? " — grows with the site" : ""}`,
  );
  return [
    m.refusal === null
      ? "Measured before activation: what it reads per page does not grow with the site."
      : "Measured before activation: what it reads per page grows with the site, so it cannot be activated.",
    ...lines.map((l) => `- ${l}`),
  ];
}
