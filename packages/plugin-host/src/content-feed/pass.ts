// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the content feed's full pass ("all pages again"), run on the
 * scheduler tick inside the admin's request (CLAUDE.md §11.B Tier 5: no
 * timer of its own, no execution to book).
 *
 * A pass is due when a subscriber's digest moved (activation, a new
 * version or settings) or the plugin asked; `content_feed.ensure_passes`
 * starts it. It walks the staged page store in page-id order, a chunk at a
 * time, for every plugin at the same place together, then sweeps what a
 * Stage changed after the walk passed it, then makes the final call and
 * commits the new digest. Its cursor and counts live in
 * `plugin_feed_states`: a tick cut off, or an admin restarted, goes on from
 * the last chunk. A handler that fails keeps its cursor; the error is
 * recorded for the plugin's health and shown by `content_feed.status`, and
 * the next tick retries.
 *
 * Collection writes of a pass belong to no Stage: the next Stage's index
 * takes them, as it takes a batch's.
 */

import type {
  ContentFeedPassProgress,
  PageOutputFacts,
  PlacementChange,
  PluginAuditPageFacts,
} from "@caelo-cms/plugin-sdk";
import { execute } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { hostInfra, hostSystemActorId, type LoadedPlugin } from "../dispatch.js";
import { recordPluginError } from "../runtime-health.js";
import {
  type ChunkPage,
  callFinal,
  deliverChunk,
  type FeedTarget,
  type Placements,
  settingsHashOf,
  type TargetChunk,
} from "./deliver.js";
import { feedAdminQuery, readRunInputs, readSettings } from "./reader.js";
import { recordDeliveries } from "./stage.js";
import {
  feedConfigReader,
  feedDigestOf,
  feedHash,
  hasGrantedCapability,
  placementThresholdsOf,
  stableJson,
  stagePageSubscribers,
  versionOf,
} from "./subscribers.js";

/** Pages a pass reads from the store per chunk. */
export const PASS_CHUNK_PAGES = 100;

interface PassState {
  readonly pluginId: string;
  readonly passDigest: string | null;
  readonly passReason: ContentFeedPassProgress["reason"] | null;
  readonly passPhase: "walk" | "sweep" | null;
  readonly passCursor: string | null;
  readonly passDone: number;
  readonly passTotal: number;
}

interface StoreRow {
  readonly pageId: string;
  readonly sourceHash: string;
  readonly facts: PageOutputFacts;
  readonly audit: PluginAuditPageFacts;
  readonly auditHash: string;
  readonly placements: Placements;
}

interface Delivery {
  readonly pluginId: string;
  readonly pageId: string;
  readonly sourceHash: string;
  readonly receivedHash: string;
  readonly digest: string;
}

const systemCtx = (): ExecutionContext => ({
  actorId: hostSystemActorId(),
  actorKind: "system",
  requestId: "content-feed-pass",
});

async function op<T>(name: string, input: unknown): Promise<T> {
  const infra = hostInfra();
  const r = await execute(infra.registry, infra.adapter, systemCtx(), name, input);
  if (!r.ok)
    throw new Error(`${name}: ${"message" in r.error ? String(r.error.message) : r.error.kind}`);
  return r.value as T;
}

/** What one tick's slice of the passes did. */
export interface PassSlice {
  /** Pages delivered per plugin slug in this slice. */
  readonly delivered: Readonly<Record<string, number>>;
  /** Plugins whose pass finished in this slice. */
  readonly finished: readonly string[];
  /** Plugins whose handler failed, with why. */
  readonly failed: Readonly<Record<string, string>>;
  /** True when a pass is due but no Stage has filled the staged page store yet. */
  readonly waitingForStage: boolean;
  /**
   * Stage runs whose search index waited for a pass that ended in this
   * slice: the caller starts their index job (collection_index).
   */
  readonly indexRuns: readonly string[];
}

/**
 * #1845's flow budget — what this instance's last slice found when it had
 * nothing to do: its subscribers (the loaded plugins: a reload or an
 * activation starts afresh), the journal position taken before it read
 * their settings, each one's state row as it left it, and whether it
 * waited for a Stage to fill the store. The next slice asks
 * `content_feed.passes_idle` whether all of that still holds before it
 * reads any settings, so an idle tick reads no plugin's settings, digest
 * or state, and starts nothing.
 */
let idleSlice: {
  readonly subs: readonly LoadedPlugin[];
  readonly at: string;
  readonly waitingForStage: boolean;
  readonly plugins: readonly { readonly pluginId: string; readonly fingerprint: string }[];
} | null = null;

/**
 * Runs the due full passes until `deadline` (epoch ms) or until none is
 * left. Starts the passes whose digest moved first.
 */
export async function runContentFeedPasses(opts: {
  readonly deadline: number;
  readonly now?: () => number;
}): Promise<PassSlice> {
  const now = opts.now ?? Date.now;
  const delivered: Record<string, number> = {};
  const finished: string[] = [];
  const failed: Record<string, string> = {};
  const indexRuns: string[] = [];
  const subs = stagePageSubscribers();
  if (subs.length === 0) return { delivered, finished, failed, waitingForStage: false, indexRuns };
  const last =
    idleSlice !== null &&
    idleSlice.subs.length === subs.length &&
    idleSlice.subs.every((p, i) => subs[i]?.plugin === p)
      ? idleSlice
      : null;
  idleSlice = null;
  const check = await op<{ at: string; idle: boolean }>("content_feed.passes_idle", {
    since: last && { at: last.at, waitingForStage: last.waitingForStage, plugins: last.plugins },
  });
  if (last && check.idle) {
    idleSlice = last;
    return { delivered, finished, failed, waitingForStage: last.waitingForStage, indexRuns };
  }
  const prepared = [];
  for (const sub of subs) {
    const reader = feedConfigReader(sub.plugin, null);
    prepared.push({
      sub,
      reader,
      digest: await feedDigestOf(sub.plugin, reader),
      steps: await placementThresholdsOf(sub, reader),
      query: hasGrantedCapability(sub.plugin, "cms_admin_schema")
        ? feedAdminQuery(sub.plugin, null)
        : null,
    });
  }
  const ensured = await op<{
    states: PassState[];
    fingerprints: { pluginId: string; fingerprint: string }[];
  }>("content_feed.ensure_passes", {
    plugins: prepared.map((p) => ({
      pluginId: p.sub.plugin.pluginId,
      digest: p.digest,
      version: versionOf(p.sub.plugin),
    })),
  });
  const states = new Map(ensured.states.map((s) => [s.pluginId, s] as const));
  // A pass runs under the digest it started with; one whose digest moved
  // again was restarted by ensure_passes above.
  const passing = prepared.filter((p) => {
    const s = states.get(p.sub.plugin.pluginId);
    return s?.passDigest === p.digest;
  });
  /** Nothing to do until something changes: the next slice may skip. */
  const idle = (waitingForStage: boolean): PassSlice => {
    idleSlice = {
      subs: subs.map((s) => s.plugin),
      at: check.at,
      waitingForStage,
      plugins: ensured.fingerprints,
    };
    return { delivered, finished, failed, waitingForStage, indexRuns };
  };
  if (passing.length === 0) return idle(false);
  const store = await op<{
    filled: boolean;
    pageCount: number;
    moduleCounts: [string, number][];
  }>("content_feed.store", {});
  if (!store.filled) return idle(true);

  const targets = new Map<string, FeedTarget>();
  const progress = new Map<string, ContentFeedPassProgress>();
  const cursor = new Map<string, { phase: "walk" | "sweep"; at: string | null }>();
  for (const p of passing) {
    const s = states.get(p.sub.plugin.pluginId) as PassState;
    progress.set(p.sub.plugin.pluginId, {
      id: `pass:${p.digest.slice(0, 16)}`,
      reason: s.passReason ?? "new",
      done: s.passDone,
      total: s.passTotal,
    });
    cursor.set(p.sub.plugin.pluginId, { phase: s.passPhase ?? "walk", at: s.passCursor });
  }
  const skip = new Set<string>();
  /**
   * Plugins whose current sweep round delivered pages, so one more round
   * follows. A round resumed from an earlier tick counts as such: what its
   * windows before delivered is not known here.
   */
  const dirtyRound = new Set<string>(
    passing
      .map((p) => p.sub.plugin.pluginId)
      .filter((id) => {
        const s = states.get(id) as PassState;
        return s.passPhase === "sweep" && s.passCursor !== null;
      }),
  );
  /**
   * Per plugin, the pages this tick offered again in its sweep: those it
   * keeps settings for, then those the sweep found owed. Each was
   * delivered with its item hash as the host computes it, settings
   * included, so the sweep's step check skips them.
   */
  const settingsSwept = new Map<string, Set<string>>();
  /** Per plugin, the settings hash of a page it keeps no settings for. */
  const unconfiguredHash = new Map<string, string>();
  const failWith = async (target: FeedTarget, error: string): Promise<void> => {
    const { plugin } = target.sub;
    skip.add(plugin.pluginId);
    failed[plugin.slug] = error;
    await op("content_feed.pass_step", {
      kind: "failed",
      pluginId: plugin.pluginId,
      digest: target.digest,
      error: error.slice(0, 2000),
    });
    const infra = hostInfra();
    await recordPluginError({
      infra,
      systemActorId: hostSystemActorId(),
      slug: plugin.slug,
      pluginId: plugin.pluginId,
      phase: "operation",
      error: new Error(`content-feed full pass: ${error}`),
    });
  };
  /** The run inputs, once per plugin and tick; null after a failure. */
  const targetOf = async (pluginId: string): Promise<FeedTarget | null> => {
    const known = targets.get(pluginId);
    if (known) return known;
    const p = passing.find((x) => x.sub.plugin.pluginId === pluginId);
    if (!p) return null;
    const base = { ...p, run: { lists: {}, listsByRole: {}, ownTables: {} } } as FeedTarget;
    try {
      const target = { ...base, run: await readRunInputs(p.sub, p.reader, p.query) };
      // #1843 review (X11) — a pass judges each tick's chunks by that
      // tick's run inputs. When they changed since an earlier tick of this
      // pass (a glossary edit), its earlier chunks were judged by others:
      // one more pass follows this one, so the mark the plugin stores at
      // the end is never newer than the findings it holds.
      await op("content_feed.pass_step", {
        kind: "inputs",
        pluginId,
        digest: p.digest,
        inputsHash: feedHash(stableJson(target.run)),
      });
      targets.set(pluginId, target);
      return target;
    } catch (e) {
      await failWith(base, e instanceof Error ? e.message : String(e));
      return null;
    }
  };
  /** Delivers `pages` to `pluginIds`, recording what each received. */
  const deliver = async (
    pluginIds: readonly string[],
    pages: readonly StoreRow[],
    deliveries: readonly Delivery[],
  ): Promise<Set<string>> => {
    const chunkPages = new Map<string, ChunkPage>(
      pages.map((p) => [
        p.pageId,
        {
          pageId: p.pageId,
          sourceHash: p.sourceHash,
          facts: p.facts,
          audit: p.audit,
          auditHash: p.auditHash,
          placements: p.placements,
        },
      ]),
    );
    const got = new Map(deliveries.map((d) => [`${d.pluginId}:${d.pageId}`, d] as const));
    const chunks: TargetChunk[] = [];
    for (const pluginId of pluginIds) {
      const target = await targetOf(pluginId);
      if (!target) continue;
      const settings = await readSettings(
        target.sub.plugin,
        target.reader,
        pages.map((p) => p.facts),
      );
      chunks.push({
        target,
        settings,
        pages: pages.map((p) => {
          const d = got.get(`${pluginId}:${p.pageId}`);
          // Under the pass's digest a page is owed again only when a Stage
          // changed it; under any other it is owed in full.
          return {
            pageId: p.pageId,
            receivedBefore: d && d.digest === target.digest ? d.receivedHash : null,
          };
        }),
      });
    }
    const result = await deliverChunk({
      runId: null,
      pass: progress,
      publishedPageCount: store.pageCount,
      pages: chunkPages,
      targets: chunks,
    });
    await recordDeliveries(null, result.records);
    for (const [pluginId, error] of result.failed) {
      const target = targets.get(pluginId);
      if (target) await failWith(target, error);
    }
    return new Set(
      chunks.map((c) => c.target.sub.plugin.pluginId).filter((id) => !result.failed.has(id)),
    );
  };
  /** Records one chunk's progress for every plugin it served, in one statement. */
  const step = async (
    pluginIds: readonly string[],
    phase: "walk" | "sweep",
    at: string | null,
    n: number,
  ) => {
    const served = pluginIds.filter((id) => targets.has(id));
    if (served.length === 0) return;
    await op("content_feed.pass_step", {
      kind: "progress",
      plugins: served.map((pluginId) => ({
        pluginId,
        digest: (targets.get(pluginId) as FeedTarget).digest,
      })),
      phase,
      cursor: at,
      delivered: n,
    });
    for (const pluginId of served) {
      const target = targets.get(pluginId) as FeedTarget;
      cursor.set(pluginId, { phase, at });
      const before = progress.get(pluginId) as ContentFeedPassProgress;
      progress.set(pluginId, { ...before, done: before.done + n });
      delivered[target.sub.plugin.slug] = (delivered[target.sub.plugin.slug] ?? 0) + n;
    }
  };

  while (now() < opts.deadline) {
    const live = [...cursor.entries()].filter(([id]) => !skip.has(id));
    if (live.length === 0) break;
    const walking = live.filter(([, c]) => c.phase === "walk");
    if (walking.length > 0) {
      // The plugins furthest behind share this chunk's reads.
      const at =
        walking
          .map(([, c]) => c.at)
          .sort((a, b) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1))[0] ??
        null;
      const group = walking.filter(([, c]) => c.at === at).map(([id]) => id);
      const read = await op<{ pages: StoreRow[]; deliveries: Delivery[] }>("content_feed.read", {
        after: { cursor: at, limit: PASS_CHUNK_PAGES },
        pluginIds: group,
      });
      if (read.pages.length === 0) {
        for (const id of group) await targetOf(id);
        await step(group, "sweep", null, 0);
        continue;
      }
      const ok = await deliver(group, read.pages, read.deliveries);
      const last = (read.pages[read.pages.length - 1] as StoreRow).pageId;
      await step([...ok], "walk", last, read.pages.length);
      continue;
    }
    // Sweeping: what a Stage changed after the walk passed it, then the end.
    const [pluginId] = live[0] as [string, unknown];
    const target = await targetOf(pluginId);
    if (!target) continue;
    // The pages whose own settings changed after the walk passed them (an
    // Owner excluding a page from the search): their HTML and the digest
    // are the same, so the hash comparison below cannot see them. Each
    // page with settings is offered again; only one whose settings moved
    // is called (Codex on #1845).
    let swept = settingsSwept.get(pluginId);
    if (swept === undefined) {
      const configured = await sweepPageSettings(target, deliver);
      if (configured === null) continue;
      swept = new Set(configured);
      settingsSwept.set(pluginId, swept);
    }
    // A page whose modules changed step after the walk passed it (a Stage
    // moved a placement count) is owed as well: its HTML is the same, so
    // only its steps tell (Codex on #1845).
    let steps: Record<string, unknown> = {};
    if (target.steps) {
      let settingsHash = unconfiguredHash.get(pluginId);
      if (settingsHash === undefined) {
        settingsHash = await unconfiguredSettingsHash(target);
        unconfiguredHash.set(pluginId, settingsHash);
      }
      steps = {
        steps: {
          thresholds: [...target.steps.thresholds],
          ...(target.steps.halfFrom !== undefined ? { halfFrom: target.steps.halfFrom } : {}),
          pageCount: store.pageCount,
          settingsHash,
        },
      };
    }
    // One window of the store per call (#1845): the sweep reads the
    // store's pages in order, never the whole store at once.
    const at = (cursor.get(pluginId) as { at: string | null }).at;
    const owed = await op<{
      owed: string[];
      stepsMoved: string[];
      next: string | null;
      removed: string[];
      placementChanges: PlacementChange[];
    }>("content_feed.sweep", {
      pluginId,
      digest: target.digest,
      after: at,
      window: SWEEP_WINDOW_PAGES,
      ...steps,
    });
    // A page with own settings, or one this tick offered again, carries
    // the hash the host computed with its settings: not owed for its steps.
    const due = [...owed.owed, ...owed.stepsMoved.filter((id) => !swept.has(id))];
    let ok = true;
    for (let i = 0; i < due.length && ok; i += PASS_CHUNK_PAGES) {
      const ids = due.slice(i, i + PASS_CHUNK_PAGES);
      const read = await op<{ pages: StoreRow[]; deliveries: Delivery[] }>("content_feed.read", {
        pageIds: ids,
        pluginIds: [pluginId],
      });
      ok = (await deliver([pluginId], read.pages, read.deliveries)).has(pluginId);
      if (ok) {
        for (const id of ids) swept.add(id);
        await step([pluginId], "sweep", at, read.pages.length);
      }
    }
    if (!ok) continue;
    if (due.length > 0) dirtyRound.add(pluginId);
    if (owed.next !== null) {
      await step([pluginId], "sweep", owed.next, 0);
      continue;
    }
    // A round that delivered anything is followed by one more: the pass
    // ends on a round that found every page received as it is.
    if (dirtyRound.has(pluginId)) {
      dirtyRound.delete(pluginId);
      await step([pluginId], "sweep", null, 0);
      continue;
    }
    const error = await callFinal(
      target,
      {
        runId: null,
        pass: progress.get(pluginId) ?? null,
        publishedPageCount: store.pageCount,
      },
      owed.removed,
      owed.placementChanges,
    );
    if (error !== null) {
      await failWith(target, error);
      continue;
    }
    const end = await op<{ indexRuns: string[] }>("content_feed.pass_step", {
      kind: "finish",
      pluginId,
      digest: target.digest,
      moduleCounts: store.moduleCounts,
      removed: owed.removed,
    });
    indexRuns.push(...end.indexRuns);
    cursor.delete(pluginId);
    finished.push(target.sub.plugin.slug);
  }
  return { delivered, finished, failed, waitingForStage: false, indexRuns };
}

/** Pages one store read takes by id. */
const SETTINGS_READ_PAGES = 1000;

/** Pages one sweep call compares: one window of the store, read by its primary key. */
const SWEEP_WINDOW_PAGES = 1000;

/** No page has this id: its settings are those of a page with none of its own. */
const NO_PAGE = "00000000-0000-0000-0000-000000000000";

/**
 * The settings hash of a page the plugin keeps no settings for (its
 * defaults; "" when it declares no page settings), read as delivery reads
 * every page's settings, so the sweep's step check computes the same
 * item hash.
 */
async function unconfiguredSettingsHash(target: FeedTarget): Promise<string> {
  const settings = await readSettings(target.sub.plugin, target.reader, [
    { pageId: NO_PAGE, modules: [] },
  ]);
  return settingsHashOf(settings.get(NO_PAGE));
}

/**
 * Offers every staged page the plugin keeps settings for again, so a page
 * whose settings changed after the walk passed it reaches the plugin
 * before its pass ends (`deliver` calls only the pages whose received hash,
 * settings included, moved). The pages it offered; null when their
 * delivery failed.
 */
async function sweepPageSettings(
  target: FeedTarget,
  deliver: (
    pluginIds: readonly string[],
    pages: readonly StoreRow[],
    deliveries: readonly Delivery[],
  ) => Promise<Set<string>>,
): Promise<string[] | null> {
  const { plugin } = target.sub;
  if (!target.reader || !plugin.definition.entityConfig?.page) return [];
  const ids = [...(await target.reader.configured("page"))];
  for (let i = 0; i < ids.length; i += SETTINGS_READ_PAGES) {
    const read = await op<{ pages: StoreRow[]; deliveries: Delivery[] }>("content_feed.read", {
      pageIds: ids.slice(i, i + SETTINGS_READ_PAGES),
      pluginIds: [plugin.pluginId],
    });
    if (read.pages.length === 0) continue;
    const ok = await deliver([plugin.pluginId], read.pages, read.deliveries);
    if (!ok.has(plugin.pluginId)) return null;
  }
  return ids;
}
