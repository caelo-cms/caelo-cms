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
 * a shipped plugin's handler is called in-process by CI, a runtime-installed
 * plugin's in the sandbox when it is submitted, with the same context.
 *
 * #1845 — the context is a production feed call's (origin `feed`, the
 * call's feed named, the handles the plugin's grants would give it), so a
 * handler cannot tell it is measured by what it holds. A handle that would
 * reach outside the plugin (`ctx.ai`, `ctx.imports`, chat tools, consent
 * purposes, the public API) answers with an empty result and counts as a
 * call; what a production feed call refuses (a core read, a public-table
 * write, a mail) is refused with the host's words. A handler that asks for
 * every page again on a Stage or a change whose inputs did not change is
 * measured too: each such pass re-reads the whole site.
 *
 * Bounded (#1845): the memory the plugin's rows take
 * (./memory-store.ts) and the whole measurement's time
 * ({@link MEASURE_TIME_MS}). A full sandbox pool or the time bound leaves
 * the plugin `unfinished` (try again), never refused.
 */

import {
  type ContentFeedAnswer,
  type ContentFeedArgs,
  type ContentFeedChromePart,
  type ContentFeedChromeRefs,
  type ContentFeedDraftArgs,
  type ContentFeedDraftItem,
  type ContentFeedPage,
  type ContentFeedRow,
  type ContentFeedRunInputs,
  type ContentFeedSubscription,
  configDefaults,
  contentFeedAnswer,
  FEED_CALL_PAGES,
  FEED_DRAFT_CALL_ITEMS,
  FEED_NEEDS_KEYS_MAX,
  FEED_NEEDS_PAGES_MAX,
  type PluginManifest,
  runInputTables,
} from "@caelo-cms/plugin-sdk";
import { MemoryStore, MemoryStoreFull, newMeter, type StorageMeter } from "./memory-store.js";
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

/**
 * #1845 — how long a whole measurement may take: every handler, both
 * sites, both passes. Each call keeps its own budget (the sandbox's).
 */
export const MEASURE_TIME_MS = 10 * 60 * 1000;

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
  /**
   * Set when the cost per page grew with the site. `full passes asked
   * for`: the handler asks for every page again on a Stage or a change
   * whose inputs did not change, so every Stage re-reads the whole site.
   */
  readonly grew: {
    readonly what: "storage calls" | "rows read" | "full passes asked for";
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
  /**
   * #1845 — why the measurement could not finish for a reason that is not
   * the plugin's (every sandbox slot taken, the time bound), with the next
   * step: measure again. Until a measurement finishes the plugin is not
   * activated. Absent (null) when it finished.
   */
  readonly unfinished?: string | null;
}

/** Runs one operation of the plugin with a context (in-process, or in the sandbox). */
export type OperationRunner = (operation: string, ctx: unknown, args: unknown) => Promise<unknown>;

/** A handler's call broke a feed rule: the measurement names it like the host's refusal. */
class FeedRuleBroken extends Error {}

/** The measurement could not finish for a reason that is not the plugin's. */
class MeasurementUnfinished extends Error {}

const READ_CORE_REFUSAL =
  "a content-feed handler reads no core content: subscribe to it (contentFeed subscriptions, their details or runInputs), or name it in your answer's `needs`";

/** The system actor a feed call acts as. */
const FEED_ACTOR = "00000000-0000-0000-0000-00000000ffff";

/** Counts one call of a handle that reaches outside the plugin, and answers `value`. */
function counted<T>(meter: StorageMeter, value: () => T): () => Promise<T> {
  return async () => {
    meter.calls += 1;
    return value();
  };
}

/**
 * A context as a production feed call of `feed` gets it (#1845): origin
 * `feed`, the handles the plugin's requested grants give a feed call, its
 * own storage and collections in memory, everything that reaches outside
 * the plugin a counted stub, and what a feed call refuses refused with the
 * host's words.
 */
function feedContext(
  manifest: PluginManifest,
  store: MemoryStore,
  meter: StorageMeter,
  feed: "stage" | "draft",
): unknown {
  const granted = new Set(manifest.requestedCapabilities ?? []);
  const defaults = manifest.config ? configDefaults(manifest.config) : {};
  const refuse = (what: string) => async () => {
    throw new FeedRuleBroken(what);
  };
  return {
    invocation: { origin: "feed", feed, actorId: FEED_ACTOR },
    // What every context carries; a feed call has no visitor.
    visitor: { id: null, ipHash: null, publicUserId: null },
    theme: { tokens: {} },
    api: { list: counted(meter, () => []), get: counted(meter, () => null) },
    captcha: {
      requireProof: refuse(
        `ctx.captcha: plugin "${manifest.slug}" has no visitor to ask for proof in a content-feed call`,
      ),
    },
    // Epic #1893 — a plugin's own `tables` need no grant.
    adminQuery: store.query(meter),
    ...(manifest.config
      ? {
          config: {
            get: async () => defaults,
            entity: async () => ({}),
            entities: async () => new Map(),
            configured: async () => [],
          },
        }
      : {}),
    ...(granted.has("cms_admin")
      ? {
          cms: {
            call: async (op: string) => {
              throw new FeedRuleBroken(`ctx.cms.call("${op}"): ${READ_CORE_REFUSAL}`);
            },
          },
        }
      : {}),
    // Its search collections, as the next index holds them: what its own
    // answers put there, read back metered like its tables.
    ...(granted.has("collections") && Object.keys(manifest.collections ?? {}).length > 0
      ? {
          collections: Object.fromEntries(
            Object.keys(manifest.collections ?? {}).map((name) => [
              name,
              collectionHandle(store, meter, name),
            ]),
          ),
        }
      : {}),
    ...(granted.has("visitor_ai") && (manifest.aiChatOperations ?? []).length > 0
      ? {
          chatTools: {
            run: counted(meter, () => ({ state: "none", error: null, hits: [] })),
          },
        }
      : {}),
    ...(granted.has("ai_provider")
      ? {
          ai: {
            complete: counted(meter, () => ({ text: "", inputTokens: 0, outputTokens: 0 })),
            generateObject: counted(meter, () => ({
              object: undefined,
              inputTokens: 0,
              outputTokens: 0,
            })),
          },
        }
      : {}),
    ...(granted.has("email")
      ? {
          email: {
            send: refuse(
              `ctx.email.send: plugin "${manifest.slug}" cannot mail from a feed call — send it from a worker, the Owner panel or an approved tool call`,
            ),
          },
        }
      : {}),
    ...(granted.has("consent_provider")
      ? { consentPurposes: { list: counted(meter, () => []) } }
      : {}),
    ...((manifest.imports ?? []).length > 0 ? { imports: { rows: counted(meter, () => []) } } : {}),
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

/** What an answer named in `needs`. */
type AnswerNeeds = NonNullable<ContentFeedAnswer["needs"]>;

/** Store an answer's rows as Caelo stores them (not metered); the `needs` it named. */
function applyAnswer(store: MemoryStore, raw: unknown, handler: string): AnswerNeeds | null {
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
  return answer.needs ?? null;
}

/** The own rows `needs` named by value, from the store. */
function neededOwnRows(store: MemoryStore, needs: AnswerNeeds): Record<string, ContentFeedRow[]> {
  return Object.fromEntries(
    Object.entries(needs.ownRows ?? {}).map(([table, want]) => [
      table,
      store.rows(table).filter((r) => want.values.map(String).includes(String(r[want.column]))),
    ]),
  );
}

/** A stage call's `needs`, checked as the Stage's delivery checks it (deliver.ts). */
function stageNeeds(needs: AnswerNeeds | null, handler: string): AnswerNeeds | null {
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

/** The draft kinds a `needs` may name. */
const DRAFT_NEED_KINDS = ["modules", "sharedContent", "lists", "pages"] as const;

/**
 * A draft call's `needs`, checked as the draft feed checks it (draft.ts):
 * only kinds the plugin subscribes to, at most
 * {@link FEED_DRAFT_CALL_ITEMS} items and {@link FEED_NEEDS_KEYS_MAX}
 * values per own table. Null when it named nothing.
 */
function draftNeeds(
  needs: AnswerNeeds | null,
  handler: string,
  subscribed: ReadonlySet<string>,
): AnswerNeeds | null {
  if (!needs) return null;
  const foreign = DRAFT_NEED_KINDS.filter((k) => (needs[k] ?? []).length > 0 && !subscribed.has(k));
  if (foreign.length > 0)
    throw new FeedRuleBroken(
      `${handler} named ${foreign.join(", ")} in needs, which it does not subscribe to — subscribe to ${foreign.join(", ")} (a draft subscription with those items), or keep what crosses items in your own rows`,
    );
  const count = DRAFT_NEED_KINDS.reduce((s, k) => s + new Set(needs[k] ?? []).size, 0);
  if (count > FEED_DRAFT_CALL_ITEMS)
    throw new FeedRuleBroken(
      `${handler} asked for ${count} other items; at most ${FEED_DRAFT_CALL_ITEMS} come per batch — subscribe to the kind instead (its changes come on their own), or keep what crosses items in your own rows`,
    );
  for (const [table, want] of Object.entries(needs.ownRows ?? {}))
    if (want.values.length > FEED_NEEDS_KEYS_MAX)
      throw new FeedRuleBroken(
        `${handler} asked for ${want.values.length} values of its table "${table}"; at most ${FEED_NEEDS_KEYS_MAX} come per batch — key the rows to items (contentFeed ownRows)`,
      );
  const named = count > 0 || Object.keys(needs.ownRows ?? {}).length > 0;
  return named ? needs : null;
}

/** A run's deadline: every call checks it first. */
interface Clock {
  readonly deadline: number;
}

/** Throws {@link MeasurementUnfinished} once the measurement is past its time. */
function inTime(clock: Clock): void {
  if (Date.now() > clock.deadline)
    throw new MeasurementUnfinished(
      `the measurement took longer than ${MEASURE_TIME_MS / 60_000} minutes`,
    );
}

/**
 * How a measured stage-feed round calls: a full pass over every page
 * (`pass`), an ordinary Stage of the model's first chunk after a pass
 * (`stage`: the pages came again although nothing they are judged by
 * changed), or (`chrome`, review of #1952) a Stage after an edit of the
 * footer's menu, which changes every page's chrome and nothing else: a
 * subscription with `chrome: "items"` gets every page as a chrome change.
 */
type StageRound = "pass" | "stage" | "chrome";

/** Whether a subscription receives a page whose only change is its chrome as a chrome change. */
function takesChromeChanges(sub: ContentFeedSubscription): boolean {
  const details = sub.details ?? [];
  return (
    sub.feed === "stage" &&
    sub.chrome === "items" &&
    (details.includes("output") || details.includes("audit"))
  );
}

/**
 * One round of a stage-feed subscription over `model` ({@link StageRound}).
 * Returns whether an answer asked for a full pass.
 */
async function stagePass(
  manifest: PluginManifest,
  sub: ContentFeedSubscription,
  run: OperationRunner,
  operation: string,
  store: MemoryStore,
  model: SiteModel,
  meter: StorageMeter,
  clock: Clock,
  round: StageRound = "pass",
): Promise<boolean> {
  const stage = round !== "pass";
  const details = new Set(sub.details ?? []);
  const withFacts = details.has("output") || details.has("audit");
  /** A page's chrome as this round shows it: the edited footer in a chrome round. */
  const refsOf = (p: SiteModel["pages"][number]): ContentFeedChromeRefs =>
    round === "chrome" ? { before: p.chrome.before, after: [model.changedFooter.hash] } : p.chrome;
  const pageOf = (i: number): ContentFeedPage => {
    const p = model.pages[i] as SiteModel["pages"][number];
    return {
      pageId: p.pageId,
      ...(details.has("output") ? { output: p.output } : {}),
      ...(details.has("audit") ? { audit: p.audit } : {}),
      ...(withFacts ? { chrome: refsOf(p) } : {}),
      ...(details.has("settings")
        ? { settings: { page: null, modules: {}, contentInstances: {} } }
        : {}),
      ownRows: ownRowsOf(sub, store, p.pageId),
    };
  };
  const handler = `${operation} (${sub.name})`;
  const inputs = runInputs(manifest, store, model, "stage");
  const total =
    round === "stage" ? Math.min(FEED_CALL_PAGES, model.pages.length) : model.pages.length;
  const parts = { ...model.chrome, [model.changedFooter.hash]: model.changedFooter };
  /** The parts the call's pages and changes name, with the details subscribed (as the host sends them). */
  const chromeOf = (refs: readonly ContentFeedChromeRefs[]): ContentFeedArgs["chrome"] => {
    if (!withFacts) return {};
    const out: Record<string, ContentFeedChromePart> = {};
    for (const r of refs)
      for (const hash of [...r.before, ...r.after]) {
        const part = parts[hash] as Required<ContentFeedChromePart>;
        out[hash] = {
          hash,
          ...(details.has("output") ? { output: part.output } : {}),
          ...(details.has("audit") ? { audit: part.audit } : {}),
        };
      }
    return out;
  };
  let askedForPass = false;
  const call = async (
    pages: ContentFeedPage[],
    done: number,
    final: boolean,
    more: ContentFeedArgs["more"],
    changes: readonly number[] = [],
  ) => {
    inTime(clock);
    const chromeChanges = changes.map((i) => {
      const p = model.pages[i] as SiteModel["pages"][number];
      return {
        pageId: p.pageId,
        lang: p.output.lang,
        chrome: refsOf(p),
        modules: p.output.modules.filter((m) => m.zone === "layout"),
        ...(details.has("settings")
          ? { settings: { page: null, modules: {}, contentInstances: {} } }
          : {}),
      };
    });
    const args: ContentFeedArgs = {
      feed: "stage",
      subscription: sub.name,
      // A Stage names its run; a full pass has none (its writes go to the
      // next Stage's index), as in production.
      runId: stage ? MEASURE_STAGE_RUN : null,
      pass: stage ? null : { id: "measure", reason: "new", done, total },
      pages,
      linkedRows: {},
      removed: [],
      placementChanges: [],
      final,
      publishedPageCount: total,
      run: inputs,
      more,
      // S3 (#1876): the parts the call's pages name, with the details subscribed.
      chrome: chromeOf([
        ...[...pages, ...(more?.pages ?? [])].flatMap((p) => (p.chrome ? [p.chrome] : [])),
        ...chromeChanges.map((c) => c.chrome),
      ]),
      chromeChanges,
    };
    const answer = await run(operation, feedContext(manifest, store, meter, "stage"), args);
    askedForPass ||= asksForPass(answer);
    return answer;
  };
  for (let i = 0; i < total; i += FEED_CALL_PAGES) {
    const chunk = Array.from({ length: Math.min(FEED_CALL_PAGES, total - i) }, (_, j) => i + j);
    // A chrome round's pages come as chrome changes, without their own facts.
    const pages = round === "chrome" ? [] : chunk.map(pageOf);
    const changes = round === "chrome" ? chunk : [];
    const needs = stageNeeds(
      applyAnswer(store, await call(pages, i, false, null, changes), handler),
      handler,
    );
    if (needs) {
      const byId = new Map(model.pages.map((p, n) => [p.pageId, n]));
      const more = {
        pages: (needs.pages ?? []).flatMap((id) => {
          const n = byId.get(id);
          return n === undefined ? [] : [pageOf(n)];
        }),
        ownRows: neededOwnRows(store, needs),
      };
      if (applyAnswer(store, await call(pages, i, false, more, changes), handler))
        throw new FeedRuleBroken(
          `${handler} asked for more again in the call that answered what it asked for`,
        );
    }
  }
  applyAnswer(store, await call([], total, true, null), handler);
  return askedForPass;
}

/** The run id a measured Stage names (no index is built from it). */
const MEASURE_STAGE_RUN = "00000000-0000-4000-8000-00000000c057";

/** Whether an answer asks for a full pass. */
function asksForPass(answer: unknown): boolean {
  return (
    typeof answer === "object" &&
    answer !== null &&
    (answer as { requestFullPass?: unknown }).requestFullPass === true
  );
}

type DraftKind = "modules" | "sharedContent" | "lists" | "pages";

/**
 * One full pass of a draft-feed subscription over `model` (main's items,
 * in chunks), or (`change`) an ordinary batch of the first chunk's items
 * after a pass: they changed, nothing else did. Returns whether an answer
 * asked for a full pass.
 */
async function draftPass(
  manifest: PluginManifest,
  sub: ContentFeedSubscription,
  run: OperationRunner,
  operation: string,
  store: MemoryStore,
  model: SiteModel,
  meter: StorageMeter,
  clock: Clock,
  change = false,
): Promise<boolean> {
  const handler = `${operation} (${sub.name})`;
  const kind = sub.items as DraftKind | "ownRows";
  const all: { id: string; content: unknown }[] =
    kind === "ownRows"
      ? []
      : kind === "pages"
        ? model.pages.map((p) => ({ id: p.pageId, content: p.draft }))
        : (model[kind] as readonly { id: string }[]).map((c) => ({ id: c.id, content: c }));
  const contents = change ? all.slice(0, FEED_CALL_PAGES) : all;
  let askedForPass = false;
  const inputs = runInputs(manifest, store, model, "draft");
  const empty = { modules: [], sharedContent: [], lists: [], pages: [], ownRowChanges: [] };
  const drafts = (manifest.contentFeed?.subscriptions ?? []).filter((s) => s.feed === "draft");
  const subscribed = new Set<string>(drafts.map((s) => s.items));
  /** The items `needs` named, as the draft feed hands them in `more` (reason `needed`). */
  const neededOf = (kind: DraftKind, ids: readonly string[]): ContentFeedDraftItem<unknown>[] => {
    const of = drafts.find((s) => s.items === kind) ?? sub;
    const byId: ReadonlyMap<string, unknown> =
      kind === "pages"
        ? new Map(model.pages.map((p) => [p.pageId, p.draft]))
        : new Map((model[kind] as readonly { id: string }[]).map((c) => [c.id, c]));
    return [...new Set(ids)].map((id) => ({
      id,
      reason: "needed",
      content: byId.get(id) ?? null,
      ownRows: ownRowsOf(of, store, id),
    }));
  };
  const call = async (
    items: typeof contents,
    done: number,
    final: boolean,
    more: ContentFeedDraftArgs["more"] = null,
  ) => {
    inTime(clock);
    const args = {
      ...empty,
      ...(kind === "ownRows"
        ? {}
        : {
            [kind]: items.map(
              (it): ContentFeedDraftItem<unknown> => ({
                id: it.id,
                reason: change ? "changed" : "pass",
                content: it.content,
                ownRows: ownRowsOf(sub, store, it.id),
              }),
            ),
          }),
      feed: "draft",
      branchId: null,
      pass: change ? null : { id: "measure", reason: "new", done, total: contents.length },
      final: change ? false : final,
      run: inputs,
      more,
    } as unknown as ContentFeedDraftArgs;
    const answer = await run(operation, feedContext(manifest, store, meter, "draft"), args);
    askedForPass ||= asksForPass(answer);
    return answer;
  };
  for (let i = 0; i < contents.length; i += FEED_CALL_PAGES) {
    const items = contents.slice(i, i + FEED_CALL_PAGES);
    const needs = draftNeeds(
      applyAnswer(store, await call(items, i, false), handler),
      handler,
      subscribed,
    );
    if (!needs) continue;
    // The draft feed's needs round (draft.ts): Caelo reads what the answer
    // named, after storing its rows, and calls once more with it alone, as
    // production does (Copilot on #1845).
    const more = {
      modules: neededOf("modules", needs.modules ?? []),
      sharedContent: neededOf("sharedContent", needs.sharedContent ?? []),
      lists: neededOf("lists", needs.lists ?? []),
      pages: neededOf("pages", needs.pages ?? []),
      ownRowChanges: [],
      ownRows: neededOwnRows(store, needs),
    } as unknown as NonNullable<ContentFeedDraftArgs["more"]>;
    if (
      draftNeeds(applyAnswer(store, await call([], i, false, more), handler), handler, subscribed)
    )
      throw new FeedRuleBroken(
        `${handler} asked for more twice in one batch — name everything it needs in its first answer`,
      );
  }
  // A change batch has no last call; a pass ends with one.
  if (!change) applyAnswer(store, await call([], contents.length, true), handler);
  return askedForPass;
}

/**
 * Measure one subscription on one site: a warm-up pass, then the measured
 * one, then an ordinary Stage (or change batch) of one chunk with nothing
 * else changed, which must not ask for every page again. A subscription
 * that takes chrome changes (`chrome: "items"`) is measured on a Stage
 * after a menu edit too, every page a chrome change (review of #1952),
 * counted with the measured pass.
 */
async function sample(
  manifest: PluginManifest,
  sub: ContentFeedSubscription,
  run: OperationRunner,
  pages: number,
  clock: Clock,
): Promise<CostSample & { readonly asksForPass: boolean }> {
  const operation = manifest.contentFeed?.operation as string;
  const model = siteModel(pages);
  const store = new MemoryStore();
  const pass = (meter: StorageMeter, round: StageRound) =>
    sub.feed === "stage"
      ? stagePass(manifest, sub, run, operation, store, model, meter, clock, round)
      : draftPass(manifest, sub, run, operation, store, model, meter, clock, round === "stage");
  await pass(newMeter(), "pass");
  const meter = newMeter();
  await pass(meter, "pass");
  const chromeAsks = takesChromeChanges(sub) ? await pass(meter, "chrome") : false;
  const asksForPass = (await pass(newMeter(), "stage")) || chromeAsks;
  return { pages, calls: meter.calls, rows: meter.rows, largest: meter.largest, asksForPass };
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
  opts: { readonly timeMs?: number } = {},
): Promise<CostMeasurement> {
  const handlers: HandlerCost[] = [];
  const [smallSize, largeSize] = MEASURE_SIZES;
  const clock: Clock = { deadline: Date.now() + (opts.timeMs ?? MEASURE_TIME_MS) };
  for (const sub of manifest.contentFeed?.subscriptions ?? []) {
    const handler = `${manifest.contentFeed?.operation} (${sub.name})`;
    let small: CostSample & { readonly asksForPass: boolean };
    let large: CostSample & { readonly asksForPass: boolean };
    let size: number = smallSize;
    try {
      small = await sample(manifest, sub, run, smallSize, clock);
      size = largeSize;
      large = await sample(manifest, sub, run, largeSize, clock);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof MeasurementUnfinished || message.includes("SandboxBusy"))
        return {
          handlers,
          refusal: null,
          unfinished: `${manifest.slug}: the measurement of ${handler} could not finish: ${message} — this is no fault of the plugin; measure it again (submit the same package again, or revalidate it) once the server is less busy`,
        };
      return {
        handlers,
        refusal:
          e instanceof FeedRuleBroken
            ? `${manifest.slug}: ${message}`
            : e instanceof MemoryStoreFull
              ? `${manifest.slug}: ${handler} ${message}, more than its pages need — keep per page only what a page's checks or index need, and submit a new version`
              : `${manifest.slug}: ${handler} failed on a generated site of ${size.toLocaleString("en")} pages before it could be measured: ${message} — fix the handler (it must work on any site) and submit a new version`,
        unfinished: null,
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
    // A pass on every Stage (or change) re-reads every page of the site
    // each time: a cost per Stage that grows with the site.
    const passes = small.asksForPass || large.asksForPass;
    handlers.push({
      handler,
      small: sampleOf(small),
      large: sampleOf(large),
      grew: passes
        ? {
            what: "full passes asked for",
            smallPerPage: small.asksForPass ? 1 : 0,
            largePerPage: large.asksForPass ? 1 : 0,
            largest: null,
          }
        : worst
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
    refusal: grown.length === 0 ? null : grown.map((h) => growthRefusal(manifest, h)).join("; "),
    unfinished: null,
  };
}

/** A sample as reported (without the pass flag, which `grew` carries). */
function sampleOf(s: CostSample): CostSample {
  return { pages: s.pages, calls: s.calls, rows: s.rows, largest: s.largest };
}

/** Why a handler whose cost grew may not run, with the next step. */
function growthRefusal(manifest: PluginManifest, h: HandlerCost): string {
  const [smallSize, largeSize] = MEASURE_SIZES;
  if (h.grew?.what === "full passes asked for")
    return `${manifest.slug}: ${h.handler} asks for every page again (requestFullPass) on an ordinary Stage or change whose inputs did not change, so every one of them re-reads the whole site — ask for a full pass only when what every page is judged by changed (keep a digest of those inputs in your own rows and compare it), then submit a new version`;
  return `${manifest.slug}: the cost per page of ${h.handler} grows with the site: ${h.grew?.what} per page rose from ${round(h.grew?.smallPerPage ?? 0)} on ${smallSize} pages to ${round(h.grew?.largePerPage ?? 0)} on ${largeSize} pages${h.grew?.largest ? ` (most in one call: ${h.grew.largest})` : ""}. It reads more than its pages need on every call — read rows by the keys of the call's pages (readByKeys, or contentFeed ownRows), and a table every page needs once per run (contentFeed runInputs.ownTables), then submit a new version`;
}

function round(n: number): string {
  return n >= 10 ? n.toFixed(0) : n.toFixed(2);
}

/**
 * The measurement in an Owner's words, for the approval card: what the
 * plugin's handlers read per page on a small and a large site.
 */
export function describeCost(m: CostMeasurement): string[] {
  if (m.unfinished) return [`Not measured yet, so it cannot be activated: ${m.unfinished}`];
  const grown = m.handlers.some((h) => h.grew !== null);
  if (m.refusal !== null && !grown)
    return [`Measured before activation: it cannot be activated: ${m.refusal}`];
  if (m.handlers.length === 0) return [];
  const [smallSize, largeSize] = MEASURE_SIZES;
  const lines = m.handlers.map(
    (h) =>
      `${h.handler}: ${round(h.small.rows / h.small.pages)} of its own rows read per page on a site of ${smallSize} pages, ${round(h.large.rows / h.large.pages)} on ${largeSize.toLocaleString("en")} pages${h.grew?.what === "full passes asked for" ? " — asks for every page again on every Stage" : h.grew ? " — grows with the site" : ""}`,
  );
  return [
    m.refusal === null
      ? "Measured before activation: what it reads per page does not grow with the site."
      : "Measured before activation: what it reads per page grows with the site, so it cannot be activated.",
    ...lines.map((l) => `- ${l}`),
  ];
}
