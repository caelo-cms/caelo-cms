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
 */

import {
  type ContentFeedArgs,
  type ContentFeedMore,
  type ContentFeedPage,
  type ContentFeedPassProgress,
  type ContentFeedRow,
  type ContentFeedRunInputs,
  type ContentFeedSettings,
  FEED_CALL_BYTES,
  FEED_CALL_PAGES,
  type PageOutputFacts,
  type PlacementChange,
  type PluginConfigReader,
  placementStep,
} from "@caelo-cms/plugin-sdk";
import { execute } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { hostInfra, hostSystemActorId, runPluginOperation } from "../dispatch.js";
import type { HostAdminQuery } from "../host-admin-query.js";
import { type FeedAnswer, needsOf, parseAnswer, storeAnswer } from "./answers.js";
import { readOwnRows, readOwnRowsByValues, readSettings } from "./reader.js";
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
  readonly query: HostAdminQuery | null;
  readonly run: ContentFeedRunInputs;
}

/** One page of a chunk: the hash of what it ships, its facts, and its placements as the build counted them. */
export interface ChunkPage {
  readonly pageId: string;
  readonly sourceHash: string;
  readonly facts: PageOutputFacts;
  readonly placements: Placements;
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

/** The hash of what the plugin received: the facts with its page settings and steps. */
export function receivedHashOf(factsHash: string, settingsHash: string, stepsKey: string): string {
  let h = settingsHash ? feedHash(`${factsHash}\n${settingsHash}`) : factsHash;
  // The modules' steps: a block whose step moved with the site's size comes
  // again although the page's facts are the same.
  if (stepsKey) h = feedHash(`${h}\nsteps:${stepsKey}`);
  return h;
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
  /** Plugins whose handler failed, with the first error: nothing of theirs is recorded. */
  readonly failed: Map<string, string>;
  /** Handler calls made (for tests and the cost measurement). */
  readonly calls: number;
}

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

/** Splits pages into calls of at most {@link FEED_CALL_PAGES} and the bytes left beside the run inputs. */
export function feedBatches(
  pages: readonly ContentFeedPage[],
  run: ContentFeedRunInputs,
): ContentFeedPage[][] {
  const room = Math.max(64 * 1024, FEED_CALL_BYTES - Buffer.byteLength(JSON.stringify(run)));
  const out: ContentFeedPage[][] = [];
  let batch: ContentFeedPage[] = [];
  let bytes = 0;
  for (const p of pages) {
    const size = Buffer.byteLength(JSON.stringify(p));
    if (batch.length > 0 && (batch.length === FEED_CALL_PAGES || bytes + size > room)) {
      out.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(p);
    bytes += size;
  }
  if (batch.length > 0) out.push(batch);
  return out;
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
    ownRows,
  };
}

const systemCtx = (): ExecutionContext => ({
  actorId: hostSystemActorId(),
  actorKind: "system",
  requestId: "content-feed",
});

/** Reads pages of the staged page store by id (a handler's `needs`). */
async function storePages(pageIds: readonly string[]): Promise<ChunkPage[]> {
  if (pageIds.length === 0) return [];
  const infra = hostInfra();
  const r = await execute(infra.registry, infra.adapter, systemCtx(), "content_feed.read", {
    pageIds: [...pageIds],
    pluginIds: [],
  });
  if (!r.ok)
    throw new Error(
      `content_feed.read: ${"message" in r.error ? String(r.error.message) : r.error.kind}`,
    );
  return (r.value as { pages: ChunkPage[] }).pages.map((p) => ({
    pageId: p.pageId,
    sourceHash: p.sourceHash,
    facts: p.facts,
    placements: p.placements,
  }));
}

/** The args of one call, the rest filled in. */
function argsOf(
  target: FeedTarget,
  base: {
    readonly runId: string | null;
    readonly pass: ContentFeedPassProgress | null;
    readonly publishedPageCount: number;
  },
  part: Partial<Pick<ContentFeedArgs, "pages" | "more" | "final" | "removed" | "placementChanges">>,
): ContentFeedArgs {
  return {
    feed: "stage",
    subscription: target.sub.subscription.name,
    runId: base.runId,
    pass: base.pass,
    pages: part.pages ?? [],
    removed: part.removed ?? [],
    placementChanges: part.placementChanges ?? [],
    final: part.final ?? false,
    publishedPageCount: base.publishedPageCount,
    run: target.run,
    more: part.more ?? null,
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
  readonly targets: readonly TargetChunk[];
}): Promise<ChunkResult> {
  const failed = new Map<string, string>();
  const records: DeliveryRecord[] = [];
  const asked = new Map<
    string,
    { chunk: TargetChunk; needs: Exclude<ReturnType<typeof needsOf>, null | string> }
  >();
  let calls = 0;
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
    try {
      await storeAnswer(t.sub.plugin, t.query, input.runId, answer);
    } catch (e) {
      fail(t, e instanceof Error ? e.message : String(e));
      return false;
    }
    if (needs) {
      const prior = asked.get(t.sub.plugin.pluginId);
      asked.set(t.sub.plugin.pluginId, {
        chunk,
        needs: prior
          ? {
              pages: [...new Set([...prior.needs.pages, ...needs.pages])],
              ownRows: { ...prior.needs.ownRows, ...needs.ownRows },
            }
          : needs,
      });
    }
    return true;
  };

  for (const chunk of input.targets) {
    const t = chunk.target;
    const stepsOf = (p: ChunkPage) => stepsKeyOf(t.steps, p.placements, input.publishedPageCount);
    const hashes = new Map<string, { itemHash: string; receivedHash: string }>();
    const toCall: ChunkPage[] = [];
    for (const { pageId, receivedBefore } of chunk.pages) {
      const page = input.pages.get(pageId);
      if (!page) continue;
      const settingsHash = settingsHashOf(chunk.settings.get(pageId));
      const steps = stepsOf(page);
      const receivedHash = receivedHashOf(page.facts.outputHash, settingsHash, steps);
      hashes.set(pageId, {
        itemHash: itemHashOf(page.sourceHash, settingsHash, steps),
        receivedHash,
      });
      if (receivedBefore !== receivedHash) toCall.push(page);
    }
    try {
      const ownRows = await readOwnRows(
        t.sub,
        t.query,
        toCall.map((p) => p.pageId),
      );
      const pages = toCall.map((p) =>
        feedPage(t, p, chunk.settings.get(p.pageId), ownRows.get(p.pageId) ?? {}),
      );
      for (const batch of feedBatches(pages, t.run)) {
        calls++;
        if (
          !(await settle(
            chunk,
            await callHandler(t, argsOf(t, base(t), { pages: batch }), input.runId),
            1,
          ))
        )
          break;
      }
    } catch (e) {
      fail(t, e instanceof Error ? e.message : String(e));
    }
    if (failed.has(t.sub.plugin.pluginId)) continue;
    for (const [pageId, h] of hashes) {
      const page = input.pages.get(pageId) as ChunkPage;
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
      fetched = new Map((await storePages(wanted)).map((p) => [p.pageId, p] as const));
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
        const more: ContentFeedMore = {
          pages: pages.map((p) => feedPage(t, p, settings.get(p.pageId), own.get(p.pageId) ?? {})),
          ownRows: await readOwnRowsByValues(t.query, t.sub.plugin.slug, needs.ownRows),
        };
        calls++;
        await settle(chunk, await callHandler(t, argsOf(t, base(t), { more }), input.runId), 2);
      } catch (e) {
        fail(t, e instanceof Error ? e.message : String(e));
      }
    }
  }
  return {
    records: records.filter((r) => !failed.has(r.pluginId)),
    failed,
    calls,
  };
}

/** The last call of a Stage or a full pass: pages gone and placement counts changed. */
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
  const answer = await callHandler(
    target,
    argsOf(target, base, { final: true, removed, placementChanges }),
    base.runId,
  );
  if (answer instanceof Error) return answer.message;
  const needs = needsOf(target.sub.plugin.slug, answer);
  if (typeof needs === "string") return needs;
  if (needs)
    return `plugin "${target.sub.plugin.slug}": its content-feed handler named needs on its final call, which has no pages to fetch them for — ask on the call of the page that needs them`;
  try {
    await storeAnswer(target.sub.plugin, target.query, base.runId, answer);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return null;
}
