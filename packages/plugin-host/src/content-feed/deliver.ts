// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — one chunk of the content feed, delivered to every subscriber
 * that needs part of it: the Stage's build (stage.ts) and the full pass
 * (pass.ts) both end here.
 *
 * Per chunk and plugin: its own rows by key (one read per table), one call
 * per batch of at most {@link FEED_CALL_PAGES} pages and
 * {@link FEED_CALL_BYTES}, its answers stored in bulk, and once more with
 * `more` when it named needs: Caelo fetches every plugin's needs of the
 * chunk together (one read of the staged page store). A page whose facts,
 * settings and steps the plugin received before is recorded without a call.
 *
 * Findings (#1843, wave 2): each plugin's audit findings of the pages it
 * was given in this chunk replace what those pages had, in one statement
 * for every plugin of the chunk (`content_feed.store_findings`). A page
 * recorded without a call keeps its findings. A finding that names a page
 * the plugin was not given here fails the plugin's call: it would be
 * replaced by nothing when that page comes again.
 *
 * Chrome (S3, #1876): a page's facts come in parts, its own and one per
 * stretch of its layout's chrome, each part keyed by the hash of its facts
 * (`ChunkChromePart`). Every call carries the parts its pages name, once.
 * What the plugin received of a page is its own facts' hash with its parts'
 * (`receivedHashOf`, `<own>.<chrome>`), so a page whose only change is its
 * chrome is told apart: to a subscription with `chrome: "items"` it comes
 * as a reference change (`chromeChanges`, no own facts, its findings kept);
 * with `chrome: "pages"` (the default) it comes again whole.
 */

import {
  type ContentFeedArgs,
  type ContentFeedChromeChange,
  type ContentFeedChromePart,
  type ContentFeedChromeRefs,
  type ContentFeedMore,
  type ContentFeedPage,
  type ContentFeedPassProgress,
  type ContentFeedRow,
  type ContentFeedRunInputs,
  type ContentFeedSettings,
  FEED_CALL_BYTES,
  FEED_CALL_PAGES,
  FEED_FINDINGS_PER_PAGE,
  FEED_NEEDS_KEYS_MAX,
  FEED_NEEDS_PAGES_MAX,
  FEED_REMOVED_PER_CALL,
  type PageOutputFacts,
  type PlacementChange,
  type PluginAuditFinding,
  type PluginAuditPageFacts,
  type PluginConfigReader,
  placementStep,
} from "@caelo-cms/plugin-sdk";
import { execute } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { hostInfra, hostSystemActorId, runPluginOperation } from "../dispatch.js";
import type { HostAdminQuery } from "../host-admin-query.js";
import { type FeedAnswer, type FeedNeeds, needsOf, parseAnswer, storeAnswer } from "./answers.js";
import { ownRowParts } from "./own-row-parts.js";
import {
  readLinkedRows,
  readOwnRows,
  readOwnRowsByValues,
  readOwnRowsWithGroups,
  readSettings,
  runInputCallBytes,
} from "./reader.js";
import {
  feedHash,
  feedReadInvocation,
  type PageSubscriber,
  type PlacementThresholds,
  stableJson,
} from "./subscribers.js";

/** A subscriber as one run (a Stage, a pass's tick) serves it. */
export interface FeedTarget {
  readonly sub: PageSubscriber;
  /** What shapes its view of every page; its deliveries are recorded under it. */
  readonly digest: string;
  readonly steps: PlacementThresholds | null;
  readonly reader: PluginConfigReader | null;
  readonly query: HostAdminQuery;
  readonly run: ContentFeedRunInputs;
}

/**
 * One page of a chunk: the hash of what it ships, its own facts, its
 * chrome's parts, and its placements as the build counted them.
 */
export interface ChunkPage {
  readonly pageId: string;
  readonly sourceHash: string;
  /** Its own output facts: the body's texts and links, everything page-wide. */
  readonly facts: PageOutputFacts;
  /** Its own audit facts (`details: ["audit"]`) and their hash. */
  readonly audit: PluginAuditPageFacts;
  readonly auditHash: string;
  /** Its layout's parts around its body, by hash. */
  readonly chrome: ContentFeedChromeRefs;
  readonly placements: Placements;
}

/** One part of a page's chrome with both kinds of facts, as the store and a chunk hold it. */
export interface ChunkChromePart {
  readonly hash: string;
  readonly output: NonNullable<ContentFeedChromePart["output"]>;
  readonly audit: NonNullable<ContentFeedChromePart["audit"]>;
}

/** The chrome parts a chunk's pages name, by hash. */
export type ChunkParts = ReadonlyMap<string, ChunkChromePart>;

/** The hashes of a page's parts, in document order. */
function partsOf(refs: ContentFeedChromeRefs): string[] {
  return [...refs.before, ...refs.after];
}

/** One key for a page's chrome ("" without parts): a part replaced, moved or gone changes it. */
export function chromeKeyOf(refs: ContentFeedChromeRefs): string {
  if (refs.before.length === 0 && refs.after.length === 0) return "";
  return feedHash(`${refs.before.join(",")}|${refs.after.join(",")}`);
}

/** What one plugin received of one page, as `content_feed.record` stores it. */
export interface DeliveryRecord {
  readonly pluginId: string;
  readonly pageId: string;
  readonly sourceHash: string;
  readonly itemHash: string;
  readonly receivedHash: string;
  readonly digest: string;
}

/** A page's placements with their content counts ({@link placementKey}). */
export type Placements = readonly (readonly [key: string, contentCount: number])[];

/** The steps of a page's placements under a subscriber's thresholds ("" without steps). */
export function stepsKeyOf(
  steps: PlacementThresholds | null,
  placements: Placements,
  publishedPageCount: number,
): string {
  if (!steps) return "";
  return placements
    .map(
      ([key, count]) =>
        `${key}:${placementStep(count, publishedPageCount, steps.thresholds, steps.halfFrom)}`,
    )
    .sort()
    .join(",");
}

/** The hash of the plugin's page settings, or "" when it keeps none. */
export function settingsHashOf(settings: ContentFeedSettings | undefined): string {
  return settings?.page ? feedHash(stableJson(settings.page)) : "";
}

/**
 * The plugin's item hash: the page's source with its page settings and its
 * modules' steps. A change of any of them makes the page come again.
 */
export function itemHashOf(sourceHash: string, settingsHash: string, stepsKey: string): string {
  let h = settingsHash ? feedHash(`${sourceHash}\n${settingsHash}`) : sourceHash;
  if (stepsKey) h = feedHash(`${h}\n${stepsKey}`);
  return h;
}

/**
 * The hash of what the plugin received: the page's own facts with its page
 * settings and steps, and its own audit facts when it subscribes to them
 * (`auditHash`, else ""): a JSON-LD block the output facts do not carry
 * changes them. Then, after a dot, its chrome's key (`chromeKey`, else
 * nothing), so a change of the chrome alone is told apart
 * ({@link ownReceived}).
 */
export function receivedHashOf(
  factsHash: string,
  settingsHash: string,
  stepsKey: string,
  auditHash = "",
  chromeKey = "",
): string {
  let h = settingsHash ? feedHash(`${factsHash}\n${settingsHash}`) : factsHash;
  if (auditHash) h = feedHash(`${h}\naudit:${auditHash}`);
  // The modules' steps: a block whose step moved with the site's size comes
  // again although the page's facts are the same.
  if (stepsKey) h = feedHash(`${h}\nsteps:${stepsKey}`);
  return chromeKey ? `${h}.${chromeKey}` : h;
}

/** The part of a received hash that its own facts, settings and steps make (before the chrome's key). */
export function ownReceived(received: string): string {
  const dot = received.indexOf(".");
  return dot === -1 ? received : received.slice(0, dot);
}

/** One target's part of a chunk. */
export interface TargetChunk {
  readonly target: FeedTarget;
  /** The pages it needs, with what it received of each before (null: never, or under another digest). */
  readonly pages: readonly { readonly pageId: string; readonly receivedBefore: string | null }[];
  /** Its settings for the chunk's pages, read once for the item hashes. */
  readonly settings: ReadonlyMap<string, ContentFeedSettings>;
}

/** What delivering a chunk did. */
export interface ChunkResult {
  readonly records: DeliveryRecord[];
  /** Findings stored, per plugin id (pages whose findings were replaced, findings). */
  readonly findings: ReadonlyMap<string, { readonly pages: number; readonly findings: number }>;
  /** Plugins whose handler failed, with the first error: nothing of theirs is recorded. */
  readonly failed: Map<string, string>;
  /** Handler calls made (for tests and the cost measurement). */
  readonly calls: number;
  /** Plugins whose answer asked for a full pass (a Stage's calls only). */
  readonly passRequested: ReadonlySet<string>;
}

/**
 * Pages one `ownRows` group may tie together: a group always comes in one
 * call (#1843 review, X7), so a larger one is refused for its plugin.
 */
export const FEED_GROUP_PAGES_MAX = 1000;

/** The answer bytes a feed call may return: collection documents of 200 pages. */
const FEED_ANSWER_BYTES = 32 * 1024 * 1024;

/** Calls one subscriber's handler; the checked answer, or the reason it failed. */
export async function callHandler(
  target: FeedTarget,
  args: ContentFeedArgs,
  runId: string | null,
): Promise<FeedAnswer | Error> {
  const { plugin } = target.sub;
  const operation = plugin.definition.contentFeed?.operation as string;
  const r = await runPluginOperation({
    pluginSlug: plugin.slug,
    operationName: operation,
    args,
    invocation: feedReadInvocation(runId),
    maxAnswerBytes: FEED_ANSWER_BYTES,
  });
  if (!r.ok) return new Error(r.error.message);
  const answer = parseAnswer(plugin.slug, r.value);
  return typeof answer === "string" ? new Error(answer) : answer;
}

/**
 * Splits pages into calls of at most {@link FEED_CALL_PAGES} and the bytes
 * left beside the run inputs. Pages that belong together (`together`: the
 * same id, an `ownRows` group) are never split: they go into one call,
 * which may then pass the limits by that one group.
 */
export function feedBatches(
  pages: readonly ContentFeedPage[],
  run: ContentFeedRunInputs | number,
  together: ReadonlyMap<string, string> = new Map(),
  partBytes: ReadonlyMap<string, number> = new Map(),
): ContentFeedPage[][] {
  // Units in the order of their first page: a group, or a page alone.
  const units = new Map<string, ContentFeedPage[]>();
  for (const p of pages) {
    const key = together.get(p.pageId) ?? `page:${p.pageId}`;
    const unit = units.get(key) ?? [];
    unit.push(p);
    units.set(key, unit);
  }
  return packCalls([...units.values()], run, partBytes, (p) => p.chrome);
}

/**
 * Splits entries into calls of at most {@link FEED_CALL_PAGES} and the bytes
 * left beside the run inputs, each unit whole: an entry's own bytes, and
 * each chrome part it names once per call (`partBytes`, a part's facts as
 * the call carries them; a part not in it counts nothing).
 */
function packCalls<T>(
  units: readonly (readonly T[])[],
  run: ContentFeedRunInputs | number,
  partBytes: ReadonlyMap<string, number>,
  chromeOf: (entry: T) => ContentFeedChromeRefs | undefined,
): T[][] {
  // The run inputs' bytes that travel with the call (`runInputCallBytes`).
  const runBytes = typeof run === "number" ? run : Buffer.byteLength(JSON.stringify(run));
  const room = Math.max(64 * 1024, FEED_CALL_BYTES - runBytes);
  const out: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  let carried = new Set<string>();
  for (const unit of units) {
    const named = new Set(
      unit.flatMap((e) => {
        const refs = chromeOf(e);
        return refs ? partsOf(refs) : [];
      }),
    );
    const own = unit.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e)), 0);
    const partsFor = (have: ReadonlySet<string>) =>
      [...named].reduce((n, h) => n + (have.has(h) ? 0 : (partBytes.get(h) ?? 0)), 0);
    if (
      batch.length > 0 &&
      (batch.length + unit.length > FEED_CALL_PAGES || bytes + own + partsFor(carried) > room)
    ) {
      out.push(batch);
      batch = [];
      bytes = 0;
      carried = new Set();
    }
    bytes += own + partsFor(carried);
    for (const h of named) carried.add(h);
    batch.push(...unit);
  }
  if (batch.length > 0) out.push(batch);
  return out;
}

/** The chrome parts a call carries for a subscriber: those its entries name, with the details it reads. */
function callChrome(
  target: FeedTarget,
  parts: ChunkParts,
  refs: readonly (ContentFeedChromeRefs | undefined)[],
): Record<string, ContentFeedChromePart> {
  const details = new Set(target.sub.subscription.details ?? []);
  const out: Record<string, ContentFeedChromePart> = {};
  for (const r of refs) {
    if (!r) continue;
    for (const hash of partsOf(r)) {
      if (out[hash]) continue;
      const part = parts.get(hash);
      if (!part)
        throw new Error(
          `content feed: a page names chrome part ${hash}, which neither the build nor the staged page store holds — a fault in the store's commit, report it with bug_report`,
        );
      out[hash] = {
        hash,
        ...(details.has("output") ? { output: part.output } : {}),
        ...(details.has("audit") ? { audit: part.audit } : {}),
      };
    }
  }
  return out;
}

/** Whether a subscriber reads a page's facts, and so its chrome parts. */
function readsChrome(t: FeedTarget): boolean {
  const details = t.sub.subscription.details ?? [];
  return details.includes("output") || details.includes("audit");
}

/** A subscriber's chrome mode ({@link ContentFeedChromeMode}; absent: "pages"). */
function chromeMode(t: FeedTarget): "pages" | "items" {
  return t.sub.subscription.chrome ?? "pages";
}

/** The bytes each part takes in a call of this subscriber (its details only). */
function partBytesOf(target: FeedTarget, parts: ChunkParts): Map<string, number> {
  const details = new Set(target.sub.subscription.details ?? []);
  const out = new Map<string, number>();
  for (const [hash, p] of parts)
    out.set(
      hash,
      Buffer.byteLength(
        JSON.stringify({
          hash,
          ...(details.has("output") ? { output: p.output } : {}),
          ...(details.has("audit") ? { audit: p.audit } : {}),
        }),
      ),
    );
  return out;
}

/** The pages a call's pages link to, as their output facts name them, their chrome's included. */
function linkTargetsOf(pages: readonly ChunkPage[], parts: ChunkParts): string[] {
  const ids = new Set<string>();
  for (const p of pages) {
    for (const l of p.facts.links) if (l.targetPageId) ids.add(l.targetPageId);
    for (const hash of partsOf(p.chrome))
      for (const l of parts.get(hash)?.output.links ?? [])
        if (l.targetPageId) ids.add(l.targetPageId);
  }
  return [...ids];
}

/** A page as its subscription details it. */
function feedPage(
  target: FeedTarget,
  page: ChunkPage,
  settings: ContentFeedSettings | undefined,
  ownRows: Readonly<Record<string, readonly ContentFeedRow[]>>,
): ContentFeedPage {
  const details = new Set(target.sub.subscription.details ?? []);
  return {
    pageId: page.pageId,
    ...(details.has("output") ? { output: page.facts } : {}),
    ...(details.has("settings") && settings ? { settings } : {}),
    ...(details.has("audit") ? { audit: page.audit } : {}),
    ...(readsChrome(target) ? { chrome: page.chrome } : {}),
    ownRows,
  };
}

const systemCtx = (): ExecutionContext => ({
  actorId: hostSystemActorId(),
  actorKind: "system",
  requestId: "content-feed",
});

/** Page ids one `content_feed.read` by id takes. */
const READ_PAGES = 1000;

/**
 * Reads pages of the staged page store by id (a handler's `needs`, a
 * group's other pages), {@link READ_PAGES} a read, so a request of any
 * size is served. `runId`: the Stage reading, whose own facts of a page
 * win over the committed store's; null in a full pass.
 */
export async function storePages(
  pageIds: readonly string[],
  runId: string | null = null,
): Promise<StoredPages> {
  const infra = hostInfra();
  const pages: ChunkPage[] = [];
  const parts = new Map<string, ChunkChromePart>();
  for (let i = 0; i < pageIds.length; i += READ_PAGES) {
    const r = await execute(infra.registry, infra.adapter, systemCtx(), "content_feed.read", {
      pageIds: pageIds.slice(i, i + READ_PAGES),
      pluginIds: [],
      ...(runId !== null ? { runId } : {}),
    });
    if (!r.ok)
      throw new Error(
        `content_feed.read: ${"message" in r.error ? String(r.error.message) : r.error.kind}`,
      );
    const read = r.value as { pages: ChunkPage[]; parts: ChunkChromePart[] };
    for (const p of read.pages) pages.push(chunkPageOf(p));
    for (const part of read.parts) parts.set(part.hash, part);
  }
  return { pages, parts };
}

/** Pages read from the staged page store, with the chrome parts they name. */
export interface StoredPages {
  readonly pages: ChunkPage[];
  readonly parts: Map<string, ChunkChromePart>;
}

/** A store row as a chunk page (only the fields a chunk carries). */
export function chunkPageOf(p: ChunkPage): ChunkPage {
  return {
    pageId: p.pageId,
    sourceHash: p.sourceHash,
    facts: p.facts,
    audit: p.audit,
    auditHash: p.auditHash,
    chrome: p.chrome,
    placements: p.placements,
  };
}

/** The args of one call, the rest filled in. */
function argsOf(
  target: FeedTarget,
  base: {
    readonly runId: string | null;
    readonly pass: ContentFeedPassProgress | null;
    readonly publishedPageCount: number;
  },
  part: Partial<
    Pick<
      ContentFeedArgs,
      | "pages"
      | "linkedRows"
      | "more"
      | "final"
      | "removed"
      | "placementChanges"
      | "chrome"
      | "chromeChanges"
    >
  >,
): ContentFeedArgs {
  return {
    feed: "stage",
    subscription: target.sub.subscription.name,
    runId: base.runId,
    pass: base.pass,
    pages: part.pages ?? [],
    linkedRows: part.linkedRows ?? {},
    removed: part.removed ?? [],
    placementChanges: part.placementChanges ?? [],
    final: part.final ?? false,
    publishedPageCount: base.publishedPageCount,
    run: target.run,
    more: part.more ?? null,
    chrome: part.chrome ?? {},
    chromeChanges: part.chromeChanges ?? [],
  };
}

/**
 * Delivers one chunk to every target that needs part of it (see the
 * header). `pass` gives a full pass's progress per plugin (null at a
 * Stage); `runId` is the Stage's run, or null in a pass.
 */
export async function deliverChunk(input: {
  readonly runId: string | null;
  readonly pass: ReadonlyMap<string, ContentFeedPassProgress> | null;
  readonly publishedPageCount: number;
  readonly pages: ReadonlyMap<string, ChunkPage>;
  /** The chrome parts the chunk's pages name. */
  readonly parts: ChunkParts;
  readonly targets: readonly TargetChunk[];
  /**
   * Whether the build ships a page, where that is known (the end of a
   * Stage): a group's page that it no longer ships is not brought along
   * from the staged page store, which still holds it until the commit.
   */
  readonly shipped?: (pageId: string) => boolean;
}): Promise<ChunkResult> {
  const failed = new Map<string, string>();
  const passRequested = new Set<string>();
  const records: DeliveryRecord[] = [];
  const asked = new Map<
    string,
    { chunk: TargetChunk; needs: Exclude<ReturnType<typeof needsOf>, null | string> }
  >();
  let calls = 0;
  /** Per plugin: the pages it was given in this chunk, and their findings so far. */
  const found = new Map<
    string,
    { readonly given: Set<string>; readonly byPage: Map<string, PluginAuditFinding[]> }
  >();
  const findingsOf = (t: FeedTarget) => {
    let f = found.get(t.sub.plugin.pluginId);
    if (!f) {
      f = { given: new Set(), byPage: new Map() };
      found.set(t.sub.plugin.pluginId, f);
    }
    return f;
  };
  /** Takes an answer's findings in; the reason when one names a page it may not. */
  const takeFindings = (t: FeedTarget, answer: FeedAnswer): string | null => {
    const list = answer.findings ?? [];
    if (list.length === 0) return null;
    const mine = findingsOf(t);
    for (const f of list) {
      if (!mine.given.has(f.pageId))
        return `plugin "${t.sub.plugin.slug}": its content-feed handler answered a finding for page ${f.pageId}, which this call did not give it — a finding names one of the call's pages (args.pages, or on the call with \`more\` the pages of the call that asked); a check that spans pages belongs in its siteAuditOperation`;
      const page = mine.byPage.get(f.pageId) ?? [];
      if (page.length >= FEED_FINDINGS_PER_PAGE)
        return `plugin "${t.sub.plugin.slug}": its content-feed handler answered more than ${FEED_FINDINGS_PER_PAGE} findings for page ${f.pageId} — answer one finding per rule and page, naming what repeats in its message`;
      page.push(f);
      mine.byPage.set(f.pageId, page);
    }
    return null;
  };
  const base = (t: FeedTarget) => ({
    runId: input.runId,
    pass: input.pass?.get(t.sub.plugin.pluginId) ?? null,
    publishedPageCount: input.publishedPageCount,
  });
  const fail = (t: FeedTarget, error: string) => {
    if (!failed.has(t.sub.plugin.pluginId)) failed.set(t.sub.plugin.pluginId, error);
  };
  /** Stores an answer and remembers its needs; false when the plugin failed. */
  const settle = async (
    chunk: TargetChunk,
    answer: FeedAnswer | Error,
    round: 1 | 2,
  ): Promise<boolean> => {
    const t = chunk.target;
    if (answer instanceof Error) {
      fail(t, answer.message);
      return false;
    }
    const needs = needsOf(t.sub.plugin.slug, answer);
    if (typeof needs === "string") {
      fail(t, needs);
      return false;
    }
    if (needs && round === 2) {
      fail(
        t,
        `plugin "${t.sub.plugin.slug}": its content-feed handler asked for more twice in one chunk — name everything it needs in its first answer`,
      );
      return false;
    }
    // A Stage's call may ask for every page again (what the plugin judges
    // every page by changed, and it saw so on this page): Caelo asks once,
    // at the Stage's end. A pass delivers every page anyway.
    if (answer.requestFullPass && input.pass === null) passRequested.add(t.sub.plugin.pluginId);
    const refused = takeFindings(t, answer);
    if (refused !== null) {
      fail(t, refused);
      return false;
    }
    try {
      await storeAnswer(t.sub.plugin, t.query, input.runId, answer);
    } catch (e) {
      fail(t, e instanceof Error ? e.message : String(e));
      return false;
    }
    if (needs) {
      // The calls of one chunk name their needs together (#1843 review,
      // X6): one read per table and column, every value any of them named,
      // and the pages of all of them, as the draft feed merges them.
      const prior = asked.get(t.sub.plugin.pluginId);
      const pages = [...new Set([...(prior?.needs.pages ?? []), ...needs.pages])];
      if (pages.length > FEED_NEEDS_PAGES_MAX) {
        fail(
          t,
          `plugin "${t.sub.plugin.slug}": its content-feed handler asked for ${pages.length} other pages over the calls of one chunk; at most ${FEED_NEEDS_PAGES_MAX} come per chunk — subscribe to the items instead (every page comes in its own chunk), or keep what crosses pages in your own rows`,
        );
        return false;
      }
      const ownRows: Record<string, FeedNeeds["ownRows"][string]> = { ...prior?.needs.ownRows };
      for (const [table, want] of Object.entries(needs.ownRows)) {
        const had = ownRows[table];
        if (had && had.column !== want.column) {
          fail(
            t,
            `plugin "${t.sub.plugin.slug}": its content-feed handler asked for rows of its table "${table}" by two columns (${had.column}, ${want.column}) in one chunk — name one column per table`,
          );
          return false;
        }
        const values = [...new Set([...(had?.values ?? []), ...want.values])];
        if (values.length > FEED_NEEDS_KEYS_MAX) {
          fail(
            t,
            `plugin "${t.sub.plugin.slug}": its content-feed handler asked for ${values.length} values of its table "${table}" over the calls of one chunk; at most ${FEED_NEEDS_KEYS_MAX} come per chunk — key the rows to pages (contentFeed ownRows) or read the table once per run (runInputs.ownTables)`,
          );
          return false;
        }
        ownRows[table] = { column: want.column, values };
      }
      asked.set(t.sub.plugin.pluginId, { chunk, needs: { pages, ownRows } });
    }
    return true;
  };

  /** The parts the chunk's pages name, and those read from the store with siblings and needs. */
  const parts = new Map<string, ChunkChromePart>(input.parts);
  for (const chunk of input.targets) {
    const t = chunk.target;
    const stepsOf = (p: ChunkPage) => stepsKeyOf(t.steps, p.placements, input.publishedPageCount);
    const chromeKey = (p: ChunkPage) => (readsChrome(t) ? chromeKeyOf(p.chrome) : "");
    const hashes = new Map<string, { itemHash: string; receivedHash: string }>();
    const toCall: ChunkPage[] = [];
    /** `chrome: "items"`: pages whose only change is their chrome. */
    const changed: ChunkPage[] = [];
    for (const { pageId, receivedBefore } of chunk.pages) {
      const page = input.pages.get(pageId);
      if (!page) continue;
      const settingsHash = settingsHashOf(chunk.settings.get(pageId));
      const steps = stepsOf(page);
      const receivedHash = receivedHashOf(
        page.facts.outputHash,
        settingsHash,
        steps,
        auditHashFor(t, page),
        chromeKey(page),
      );
      hashes.set(pageId, {
        itemHash: itemHashOf(page.sourceHash, settingsHash, steps),
        receivedHash,
      });
      if (receivedBefore === receivedHash) continue;
      if (
        chromeMode(t) === "items" &&
        receivedBefore !== null &&
        ownReceived(receivedBefore) === ownReceived(receivedHash)
      )
        changed.push(page);
      else toCall.push(page);
    }
    /** The pages of this target's calls: the chunk's, and the group siblings read from the store. */
    const known = new Map<string, ChunkPage>(input.pages);
    try {
      const own = await readOwnRowsWithGroups(
        t.sub,
        t.query,
        toCall.map((p) => p.pageId),
      );
      // An `ownRows` group: the other pages of each group the build ships
      // come in the same call, from this chunk or from the staged page
      // store, and count as given like the page that brought them.
      const settings = new Map(chunk.settings);
      const due = new Set(toCall.map((p) => p.pageId));
      const siblingIds = own.siblings.filter((id) => !due.has(id) && (input.shipped?.(id) ?? true));
      const largest = largestGroup(own.together);
      if (largest !== null && largest.pages > FEED_GROUP_PAGES_MAX)
        throw new Error(
          `plugin "${t.sub.plugin.slug}": its ownRows group ${largest.key} ties ${largest.pages} pages together, more than the ${FEED_GROUP_PAGES_MAX} one call carries (a group always comes in one call) — tie fewer pages together by the group column (contentFeed.subscriptions[].ownRows[].group)`,
        );
      if (siblingIds.length > 0) {
        const missing = siblingIds.filter((id) => !known.has(id));
        const stored = await storePages(missing, input.runId);
        for (const p of stored.pages) known.set(p.pageId, p);
        for (const [hash, part] of stored.parts) parts.set(hash, part);
        const siblings = siblingIds
          .map((id) => known.get(id))
          .filter((p): p is ChunkPage => p !== undefined);
        const read = await readSettings(
          t.sub.plugin,
          t.reader,
          siblings.filter((p) => !settings.has(p.pageId)).map((p) => p.facts),
        );
        for (const [pageId, value] of read) settings.set(pageId, value);
        for (const p of siblings) {
          const settingsHash = settingsHashOf(settings.get(p.pageId));
          const steps = stepsOf(p);
          hashes.set(p.pageId, {
            itemHash: itemHashOf(p.sourceHash, settingsHash, steps),
            receivedHash: receivedHashOf(
              p.facts.outputHash,
              settingsHash,
              steps,
              auditHashFor(t, p),
              chromeKey(p),
            ),
          });
          toCall.push(p);
        }
      }
      // The pages given to the plugin in this chunk: their findings are replaced.
      for (const p of toCall) findingsOf(t).given.add(p.pageId);
      const linked = await readLinkedRows(t.sub, t.query, linkTargetsOf(toCall, parts));
      const linkedFor = (batch: readonly ContentFeedPage[]) => {
        const targets = new Set(
          linkTargetsOf(
            batch.map((p) => known.get(p.pageId) as ChunkPage),
            parts,
          ),
        );
        return Object.fromEntries(
          (t.sub.subscription.ownRows ?? [])
            .filter((o) => o.linked)
            .map((o) => [
              o.table,
              (linked[o.table] ?? []).filter((r) =>
                targets.has(String(r[o.key] ?? "").toLowerCase()),
              ),
            ]),
        );
      };
      const pages = toCall.map((p) =>
        feedPage(t, p, settings.get(p.pageId), own.rows.get(p.pageId) ?? {}),
      );
      const runBytes = runInputCallBytes(t.sub, t.run);
      const partBytes = readsChrome(t) ? partBytesOf(t, parts) : new Map<string, number>();
      for (const batch of feedBatches(pages, runBytes, own.together, partBytes)) {
        calls++;
        const chrome = readsChrome(t)
          ? callChrome(
              t,
              parts,
              batch.map((p) => p.chrome),
            )
          : {};
        if (
          !(await settle(
            chunk,
            await callHandler(
              t,
              argsOf(t, base(t), { pages: batch, linkedRows: linkedFor(batch), chrome }),
              input.runId,
            ),
            1,
          ))
        )
          break;
      }
      // A page whose only change is its chrome, to `chrome: "items"`: a
      // reference change with its parts, never its own facts; its findings
      // stay as they are (it is not given).
      if (!failed.has(t.sub.plugin.pluginId) && changed.length > 0) {
        const details = new Set(t.sub.subscription.details ?? []);
        const entries: ContentFeedChromeChange[] = changed.map((p) => {
          const s = settings.get(p.pageId);
          return {
            pageId: p.pageId,
            lang: p.facts.lang,
            chrome: p.chrome,
            modules: p.facts.modules.filter((m) => m.zone === "layout"),
            ...(details.has("settings") && s ? { settings: s } : {}),
          };
        });
        for (const batch of packCalls(
          entries.map((e) => [e]),
          runBytes,
          partBytes,
          (e) => e.chrome,
        )) {
          calls++;
          const chrome = callChrome(
            t,
            parts,
            batch.map((e) => e.chrome),
          );
          if (
            !(await settle(
              chunk,
              await callHandler(
                t,
                argsOf(t, base(t), { chromeChanges: batch, chrome }),
                input.runId,
              ),
              1,
            ))
          )
            break;
        }
      }
    } catch (e) {
      fail(t, e instanceof Error ? e.message : String(e));
    }
    if (failed.has(t.sub.plugin.pluginId)) continue;
    for (const [pageId, h] of hashes) {
      const page = known.get(pageId) as ChunkPage;
      records.push({
        pluginId: t.sub.plugin.pluginId,
        pageId,
        sourceHash: page.sourceHash,
        itemHash: h.itemHash,
        receivedHash: h.receivedHash,
        digest: t.digest,
      });
    }
  }

  // "Needs more": every plugin's needs of the chunk, fetched together.
  if (asked.size > 0) {
    const wanted = [...new Set([...asked.values()].flatMap((a) => a.needs.pages))];
    let fetched: Map<string, ChunkPage>;
    try {
      const read = await storePages(wanted, input.runId);
      fetched = new Map(read.pages.map((p) => [p.pageId, p] as const));
      for (const [hash, part] of read.parts) parts.set(hash, part);
    } catch (e) {
      for (const { chunk } of asked.values())
        fail(chunk.target, e instanceof Error ? e.message : String(e));
      fetched = new Map();
    }
    for (const { chunk, needs } of asked.values()) {
      const t = chunk.target;
      if (failed.has(t.sub.plugin.pluginId)) continue;
      try {
        const pages = needs.pages
          .map((id) => fetched.get(id))
          .filter((p): p is ChunkPage => p !== undefined);
        const settings = await readSettings(
          t.sub.plugin,
          t.reader,
          pages.map((p) => p.facts),
        );
        const own = await readOwnRows(
          t.sub,
          t.query,
          pages.map((p) => p.pageId),
        );
        const answer = stageMoreCalls(
          pages.map((p) => feedPage(t, p, settings.get(p.pageId), own.get(p.pageId) ?? {})),
          await readOwnRowsByValues(t.query, needs.ownRows),
          runInputCallBytes(t.sub, t.run),
          readsChrome(t) ? partBytesOf(t, parts) : new Map(),
        );
        for (const more of answer) {
          calls++;
          const chrome = readsChrome(t)
            ? callChrome(
                t,
                parts,
                more.pages.map((p) => p.chrome),
              )
            : {};
          await settle(
            chunk,
            await callHandler(t, argsOf(t, base(t), { more, chrome }), input.runId),
            2,
          );
          if (failed.has(t.sub.plugin.pluginId)) break;
        }
      } catch (e) {
        fail(t, e instanceof Error ? e.message : String(e));
      }
    }
  }
  // Every plugin's findings of the chunk, in one statement pair.
  const stored = new Map<string, { pages: number; findings: number }>();
  const writes = [...found.entries()]
    .filter(([pluginId, f]) => !failed.has(pluginId) && f.given.size > 0)
    .map(([pluginId, f]) => ({
      pluginId,
      pageIds: [...f.given],
      findings: [...f.byPage.entries()].map(([pageId, list]) => ({
        pageId,
        findings: list.map(({ pageId: _page, ...rest }) => rest),
      })),
    }));
  if (writes.length > 0) {
    const refused = await storeFindings(input.runId, writes);
    for (const w of writes) {
      const error = refused.get(w.pluginId);
      // Its findings could not be kept: nothing of it counts as received.
      if (error !== undefined) {
        if (!failed.has(w.pluginId)) failed.set(w.pluginId, error);
        continue;
      }
      stored.set(w.pluginId, {
        pages: w.pageIds.length,
        findings: w.findings.reduce((n, p) => n + p.findings.length, 0),
      });
    }
  }
  return {
    records: records.filter((r) => !failed.has(r.pluginId)),
    findings: stored,
    failed,
    calls,
    passRequested: new Set([...passRequested].filter((id) => !failed.has(id))),
  };
}

/** The audit facts' hash when the subscriber reads them, else "". */
export function auditHashFor(t: FeedTarget, page: Pick<ChunkPage, "auditHash">): string {
  return (t.sub.subscription.details ?? []).includes("audit") ? page.auditHash : "";
}

/** A plugin's findings of one chunk: the pages they replace, and per page its findings. */
export interface FindingsWrite {
  readonly pluginId: string;
  readonly pageIds: readonly string[];
  readonly findings: readonly {
    readonly pageId: string;
    readonly findings: readonly Omit<PluginAuditFinding, "pageId">[];
  }[];
}

/** Pages one `content_feed.store_findings` takes (its input's cap per plugin and per call). */
const FINDINGS_WRITE_PAGES = 2000;

/** A plugin's findings write in parts of at most {@link FINDINGS_WRITE_PAGES} pages. */
function findingsParts(w: FindingsWrite): FindingsWrite[] {
  if (w.pageIds.length <= FINDINGS_WRITE_PAGES) return [w];
  const byPage = new Map(w.findings.map((f) => [f.pageId, f] as const));
  const out: FindingsWrite[] = [];
  for (let i = 0; i < w.pageIds.length; i += FINDINGS_WRITE_PAGES) {
    const pageIds = w.pageIds.slice(i, i + FINDINGS_WRITE_PAGES);
    out.push({
      pluginId: w.pluginId,
      pageIds,
      findings: pageIds.flatMap((id) => {
        const f = byPage.get(id);
        return f ? [f] : [];
      }),
    });
  }
  return out;
}

/**
 * Writes findings of every plugin of a chunk (`content_feed.store_findings`),
 * in parts that stay small: pending for a Stage's run until it commits, at
 * once in a full pass (`runId` null). A plugin given more pages than one
 * write takes (a large group) is written in parts. A write that fails is
 * tried again plugin by plugin, so a failure fails only the plugin whose
 * findings caused it (#1843 review, X7).
 *
 * @returns per plugin id, why its findings could not be kept.
 */
async function storeFindings(
  runId: string | null,
  writes: readonly FindingsWrite[],
): Promise<Map<string, string>> {
  const infra = hostInfra();
  const write = async (part: readonly FindingsWrite[]): Promise<string | null> => {
    const r = await execute(
      infra.registry,
      infra.adapter,
      systemCtx(),
      "content_feed.store_findings",
      { runId, plugins: part },
    );
    return r.ok
      ? null
      : `content_feed.store_findings: ${"message" in r.error ? String(r.error.message) : r.error.kind}`;
  };
  const refused = new Map<string, string>();
  let batch: FindingsWrite[] = [];
  let pages = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const error = await write(batch);
    if (error !== null) {
      // Whose part was it: each plugin's parts alone.
      const plugins = [...new Set(batch.map((w) => w.pluginId))];
      if (plugins.length === 1) refused.set(plugins[0] as string, error);
      else
        for (const pluginId of plugins)
          for (const part of batch.filter((w) => w.pluginId === pluginId)) {
            const own = await write([part]);
            if (own !== null && !refused.has(pluginId)) refused.set(pluginId, own);
          }
    }
    batch = [];
    pages = 0;
  };
  for (const part of writes.flatMap(findingsParts)) {
    if (pages + part.pageIds.length > FINDINGS_WRITE_PAGES) await flush();
    batch.push(part);
    pages += part.pageIds.length;
  }
  await flush();
  return refused;
}

/** The largest `ownRows` group of a target's pages (its key and page count), or null. */
function largestGroup(
  together: ReadonlyMap<string, string>,
): { readonly key: string; readonly pages: number } | null {
  const count = new Map<string, number>();
  for (const key of together.values()) count.set(key, (count.get(key) ?? 0) + 1);
  let best: { key: string; pages: number } | null = null;
  for (const [key, pages] of count) if (!best || pages > best.pages) best = { key, pages };
  return best;
}

/**
 * The answer to a chunk's `needs` in calls a call can carry (#1845 review:
 * up to 200 pages with their output and audit facts, and every own row
 * named by value, went in one call, which a runtime-installed plugin's
 * sandbox refuses past 1 MB, so the chunk came again and failed again).
 * The own rows first, in parts of the bytes a call has beside its run
 * inputs ({@link ownRowParts}), then the pages, split like a chunk's
 * ({@link feedBatches}). One call, empty, when nothing was found.
 */
export function stageMoreCalls(
  pages: readonly ContentFeedPage[],
  ownRows: Readonly<Record<string, readonly ContentFeedRow[]>>,
  runBytes: number,
  partBytes: ReadonlyMap<string, number> = new Map(),
): ContentFeedMore[] {
  const room = Math.max(64 * 1024, FEED_CALL_BYTES - runBytes);
  const calls: ContentFeedMore[] = [
    ...ownRowParts(ownRows, room).map((part) => ({ pages: [], ownRows: part })),
    ...(pages.length > 0 ? feedBatches(pages, runBytes, new Map(), partBytes) : []).map(
      (batch) => ({
        pages: batch,
        ownRows: {},
      }),
    ),
  ];
  return calls.length > 0 ? calls : [{ pages: [], ownRows: {} }];
}

/** The bytes one id of `removed` takes in a call's JSON: a quoted uuid and its comma. */
const REMOVED_ID_BYTES = 40;

/**
 * The shares of `removed` the last calls carry: at most
 * {@link FEED_REMOVED_PER_CALL} ids, and no more bytes than a call has
 * beside its run inputs (`runBytes`, as {@link feedBatches} counts them).
 * The last share, empty when no page is gone, goes with the final call.
 */
export function removedShares(removed: readonly string[], runBytes: number): string[][] {
  const room = Math.max(64 * 1024, FEED_CALL_BYTES - runBytes);
  const perCall = Math.min(FEED_REMOVED_PER_CALL, Math.floor(room / REMOVED_ID_BYTES));
  const shares: string[][] = [];
  for (let i = 0; i < removed.length; i += perCall) shares.push(removed.slice(i, i + perCall));
  return shares.length > 0 ? shares : [[]];
}

/**
 * The last calls of a Stage or a full pass: the pages gone, in shares a
 * call and its answer can hold (Codex on #1845: a Stage that removed more
 * pages than an answer's delete list takes failed every plugin's final
 * call), then the final call with the rest and the placement counts that
 * changed.
 */
export async function callFinal(
  target: FeedTarget,
  base: {
    readonly runId: string | null;
    readonly pass: ContentFeedPassProgress | null;
    readonly publishedPageCount: number;
  },
  removed: readonly string[],
  placementChanges: readonly PlacementChange[],
): Promise<string | null> {
  const shares = removedShares(removed, runInputCallBytes(target.sub, target.run));
  for (const [i, share] of shares.entries()) {
    const error = await callLast(
      target,
      base,
      i === shares.length - 1
        ? { final: true, removed: share, placementChanges }
        : { removed: share },
    );
    if (error !== null) return error;
  }
  return null;
}

/** One of the last calls ({@link callFinal}); the reason it failed, or null. */
async function callLast(
  target: FeedTarget,
  base: {
    readonly runId: string | null;
    readonly pass: ContentFeedPassProgress | null;
    readonly publishedPageCount: number;
  },
  part: {
    readonly final?: true;
    readonly removed: readonly string[];
    readonly placementChanges?: readonly PlacementChange[];
  },
): Promise<string | null> {
  const answer = await callHandler(target, argsOf(target, base, part), base.runId);
  if (answer instanceof Error) return answer.message;
  const call = part.final ? "its final call" : "a call that hands it only pages gone";
  const needs = needsOf(target.sub.plugin.slug, answer);
  if (typeof needs === "string") return needs;
  if (needs)
    return `plugin "${target.sub.plugin.slug}": its content-feed handler named needs on ${call}, which has no pages to fetch them for — ask on the call of the page that needs them`;
  if ((answer.findings ?? []).length > 0)
    return `plugin "${target.sub.plugin.slug}": its content-feed handler answered findings on ${call}, which gives it no page — answer a page's findings on the call that gives the page; a check that spans pages belongs in its siteAuditOperation`;
  try {
    await storeAnswer(target.sub.plugin, target.query, base.runId, answer);
    // A Stage's last call may ask for every page again, which counts at
    // the Stage's commit; a pass delivers them all anyway.
    if (answer.requestFullPass && base.pass === null && base.runId !== null)
      await wantPass(base.runId, target.sub.plugin.pluginId);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return null;
}

/**
 * Records that a Stage's answer asked for every page again
 * (`content_feed.want_pass`): the ask counts at the Stage's commit, with
 * its deliveries, and a Stage that fails asks nothing.
 */
export async function wantPass(runId: string, pluginId: string): Promise<void> {
  const infra = hostInfra();
  const r = await execute(infra.registry, infra.adapter, systemCtx(), "content_feed.want_pass", {
    runId,
    pluginId,
  });
  if (!r.ok)
    throw new Error(
      `content_feed.want_pass: ${"message" in r.error ? String(r.error.message) : r.error.kind}`,
    );
}
