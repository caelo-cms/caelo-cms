// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the content feed at a Stage, the host's side.
 *
 * The generator, building a Stage, sends each chunk's page hashes
 * ({@link feedStageNeeds}); the host answers which pages it must read: those
 * the staged page store lacks in this form, and those a caught-up plugin
 * has not received. The generator reads the facts of those pages only and
 * sends them ({@link feedStageDeliver}); the host keeps them in the store
 * and delivers the chunk to every caught-up plugin (deliver.ts). At the end
 * ({@link feedStageFinish}) the store drops the pages the Stage no longer
 * builds, and each caught-up plugin gets its final call.
 *
 * A plugin that is not caught up (newly active, a new version or new
 * settings, or it asked) is not delivered to: its full pass (pass.ts)
 * catches it up from the store this Stage fills. Deliveries are pending
 * for the run until `collections.finish_stage` commits them; a failed
 * Stage discards them (`content_feed.discard_run`).
 */

import {
  type ContentFeedSettings,
  FEED_CALL_PAGES,
  type PageOutputFacts,
  type PlacementChange,
  type PluginAuditPageFacts,
} from "@caelo-cms/plugin-sdk";
import { execute } from "@caelo-cms/query-api";
import type { ExecutionContext } from "@caelo-cms/shared";
import { hostInfra, hostSystemActorId, loadedPlugins } from "../dispatch.js";
import {
  type ChunkPage,
  callFinal,
  type DeliveryRecord,
  deliverChunk,
  type FeedTarget,
  itemHashOf,
  type Placements,
  settingsHashOf,
  stepsKeyOf,
  storePages,
  wantPass,
} from "./deliver.js";
import { feedAdminQuery, readOwnRowsWithGroups, readRunInputs, readSettings } from "./reader.js";
import {
  feedConfigReader,
  feedDigestOf,
  hasGrantedCapability,
  type PageSubscriber,
  placementThresholdsOf,
  stagePageSubscribers,
  versionOf,
} from "./subscribers.js";

/** One page the generator offers: its id, the hash of what it ships, its placements. */
export interface OfferedPage {
  readonly pageId: string;
  /** The hash of its final HTML and page data. */
  readonly htmlHash: string;
  /** Its placements ({@link placementKey}) with the pages showing the same content. */
  readonly modules?: Placements;
}

/** One page's facts, with the hash they were read from and its placements as offered. */
export interface DeliveredPage {
  readonly htmlHash: string;
  readonly facts: PageOutputFacts;
  /** Its audit facts (the content feed's `audit` detail) and their hash. */
  readonly audit: PluginAuditPageFacts;
  readonly auditHash: string;
  readonly placements: Placements;
}

/**
 * What the end of a build reports: which plugins' handlers failed, with
 * why, and which plugins the Stage skipped because they were catching up
 * (their full pass ran when it began): the Stage's search index and audit
 * wait for them.
 */
export interface FeedStageFinish {
  readonly failed: readonly {
    readonly pluginId: string;
    readonly slug: string;
    readonly error: string;
  }[];
  readonly waiting: readonly { readonly pluginId: string; readonly slug: string }[];
}

interface StageTarget {
  readonly sub: PageSubscriber;
  readonly digest: string;
  readonly caughtUp: boolean;
  readonly steps: FeedTarget["steps"];
  readonly reader: FeedTarget["reader"];
  readonly query: FeedTarget["query"];
  /** Read when the plugin is first delivered to in this run. */
  run: FeedTarget["run"] | null;
}

interface RunState {
  readonly targets: StageTarget[];
  publishedPageCount: number;
  /** Per caught-up plugin, per needed page: what it received before (null: never). */
  readonly needs: Map<string, Map<string, string | null>>;
  /** Per caught-up plugin, its settings for the pages offered. */
  readonly settings: Map<string, Map<string, ContentFeedSettings>>;
  /** Per page offered, the hash it ships under. */
  readonly sources: Map<string, string>;
  /** Plugins whose handler failed in this run, with the first error. */
  readonly failed: Map<string, string>;
  /** Plugins whose answer to a call with pages asked for a full pass: asked at the Stage's end. */
  readonly passWanted: Set<string>;
}

const runs = new Map<string, Promise<RunState>>();

const systemCtx = (): ExecutionContext => ({
  actorId: hostSystemActorId(),
  actorKind: "system",
  requestId: "content-feed",
});

async function op<T>(name: string, input: unknown): Promise<T> {
  const infra = hostInfra();
  const r = await execute(infra.registry, infra.adapter, systemCtx(), name, input);
  if (!r.ok)
    throw new Error(`${name}: ${"message" in r.error ? String(r.error.message) : r.error.kind}`);
  return r.value as T;
}

/** Whether any active plugin subscribes to the staged pages (else the build reads none). */
export function hasStageFeedSubscribers(): boolean {
  return stagePageSubscribers().length > 0;
}

/**
 * The run's targets: each subscriber's digest, and whether it is caught
 * up. A moved digest starts the subscriber's full pass now
 * (`content_feed.ensure_passes`), so the Stage leaves it to the pass.
 */
async function openRun(runId: string): Promise<RunState> {
  const subs = stagePageSubscribers();
  const prepared = [];
  for (const sub of subs) {
    const reader = feedConfigReader(sub.plugin, runId);
    prepared.push({
      sub,
      reader,
      digest: await feedDigestOf(sub.plugin, reader),
      steps: await placementThresholdsOf(sub, reader),
    });
  }
  const ensured = await op<{
    states: { pluginId: string; digest: string | null; passDigest: string | null }[];
  }>("content_feed.ensure_passes", {
    plugins: prepared.map((p) => ({
      pluginId: p.sub.plugin.pluginId,
      digest: p.digest,
      version: versionOf(p.sub.plugin),
    })),
    // The plugins caught up now are recorded with the run: its commit
    // counts their deliveries only if nothing about them moved meanwhile.
    runId,
  });
  const states = new Map(ensured.states.map((s) => [s.pluginId, s] as const));
  return {
    targets: prepared.map((p) => {
      const s = states.get(p.sub.plugin.pluginId);
      return {
        ...p,
        caughtUp: s?.digest === p.digest && s.passDigest === null,
        query: hasGrantedCapability(p.sub.plugin, "cms_admin_schema")
          ? feedAdminQuery(p.sub.plugin, runId)
          : null,
        run: null,
      };
    }),
    publishedPageCount: 0,
    needs: new Map(),
    settings: new Map(),
    sources: new Map(),
    failed: new Map(),
    passWanted: new Set(),
  };
}

function stateOf(runId: string): Promise<RunState> {
  let s = runs.get(runId);
  if (!s) {
    s = openRun(runId);
    runs.set(runId, s);
    // A run that could not open is not kept: the next call reports its own reason.
    s.catch(() => runs.delete(runId));
  }
  return s;
}

/**
 * Review of #1883 — the build continues the stopped runs `from` (oldest
 * first; empty when it continues none): it takes over what they delivered,
 * and what other Stages of the target left pending is discarded
 * (`content_feed.adopt_runs`). Called once, after the build planned and
 * before it offers a page.
 */
export async function feedStageAdopt(
  runId: string,
  targetId: string,
  from: readonly string[],
): Promise<void> {
  await op("content_feed.adopt_runs", { runId, targetId, from });
}

/** The pages of a chunk whose facts the generator must read. */
export async function feedStageNeeds(
  runId: string,
  pages: readonly OfferedPage[],
  publishedPageCount: number,
): Promise<string[]> {
  if (pages.length === 0) return [];
  const state = await stateOf(runId);
  state.publishedPageCount = publishedPageCount;
  const out = new Set<string>();
  for (let i = 0; i < pages.length; i += 1000) {
    const chunk = pages.slice(i, i + 1000);
    for (const p of chunk) state.sources.set(p.pageId, p.htmlHash);
    const plugins = [];
    for (const t of state.targets.filter((x) => x.caughtUp)) {
      // The page settings are part of the item hash; the rest come with delivery.
      const settings = await readSettings(
        t.sub.plugin,
        t.reader,
        chunk.map((p) => ({ pageId: p.pageId, modules: [] })),
      );
      let mine = state.settings.get(t.sub.plugin.pluginId);
      if (!mine) {
        mine = new Map();
        state.settings.set(t.sub.plugin.pluginId, mine);
      }
      for (const [id, s] of settings) mine.set(id, s);
      plugins.push({
        pluginId: t.sub.plugin.pluginId,
        digest: t.digest,
        items: chunk.map((p) => ({
          pageId: p.pageId,
          itemHash: itemHashOf(
            p.htmlHash,
            settingsHashOf(settings.get(p.pageId)),
            stepsKeyOf(t.steps, p.modules ?? [], publishedPageCount),
          ),
        })),
      });
    }
    const r = await op<{
      read: string[];
      needs: { pluginId: string; pageId: string; receivedHash: string | null }[];
    }>("content_feed.stage_offer", {
      runId,
      pages: chunk.map((p) => ({
        pageId: p.pageId,
        sourceHash: p.htmlHash,
        placements: p.modules ?? [],
      })),
      plugins,
    });
    for (const id of r.read) out.add(id);
    for (const n of r.needs) {
      let m = state.needs.get(n.pluginId);
      if (!m) {
        m = new Map();
        state.needs.set(n.pluginId, m);
      }
      m.set(n.pageId, n.receivedHash);
      out.add(n.pageId);
    }
  }
  return [...out];
}

/** Facts per store write: a page's facts can take a few hundred KB. */
const STORE_WRITE_PAGES = 100;
/** Bytes of facts per store write: one statement's parameter stays small. */
const STORE_WRITE_BYTES = 8 * 1024 * 1024;

/** The fresh pages in writes of at most {@link STORE_WRITE_PAGES} and {@link STORE_WRITE_BYTES}. */
function storeWrites(pages: readonly DeliveredPage[]): DeliveredPage[][] {
  const out: DeliveredPage[][] = [];
  let batch: DeliveredPage[] = [];
  let bytes = 0;
  for (const p of pages) {
    const size =
      Buffer.byteLength(JSON.stringify(p.facts)) + Buffer.byteLength(JSON.stringify(p.audit));
    if (
      batch.length > 0 &&
      (batch.length === STORE_WRITE_PAGES || bytes + size > STORE_WRITE_BYTES)
    ) {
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

/** Keeps the facts the store lacks and delivers them to every caught-up plugin that needs them. */
export async function feedStageDeliver(
  runId: string,
  delivered: readonly DeliveredPage[],
): Promise<void> {
  const state = await stateOf(runId);
  // Every page read is kept for the run, also one whose HTML is unchanged
  // but which a plugin needed again (a module's placement step moved): its
  // facts carry the counts this build saw (Codex on #1845).
  for (const write of storeWrites(delivered)) {
    await op("content_feed.store_facts", {
      runId,
      pages: write.map((d) => ({
        pageId: d.facts.pageId,
        sourceHash: d.htmlHash,
        factsHash: d.facts.outputHash,
        facts: d.facts,
        auditHash: d.auditHash,
        audit: d.audit,
        placements: d.placements,
      })),
    });
  }
  const pages = new Map<string, ChunkPage>(
    delivered.map((d) => [
      d.facts.pageId,
      {
        pageId: d.facts.pageId,
        sourceHash: d.htmlHash,
        facts: d.facts,
        audit: d.audit,
        auditHash: d.auditHash,
        placements: d.placements,
      },
    ]),
  );
  const chunks = [];
  for (const t of state.targets) {
    if (!t.caughtUp || state.failed.has(t.sub.plugin.pluginId)) continue;
    const needs = state.needs.get(t.sub.plugin.pluginId);
    const mine = [...pages.keys()].filter((id) => needs?.has(id));
    if (mine.length === 0) continue;
    if (t.run === null) {
      try {
        t.run = await readRunInputs(t.sub, t.reader, t.query);
      } catch (e) {
        state.failed.set(t.sub.plugin.pluginId, e instanceof Error ? e.message : String(e));
        continue;
      }
    }
    // Module and content-block settings come with delivery, for these pages only.
    const settings = await readSettings(
      t.sub.plugin,
      t.reader,
      mine.map((id) => (pages.get(id) as ChunkPage).facts),
    );
    chunks.push({
      target: { ...t, run: t.run } as FeedTarget,
      pages: mine.map((pageId) => ({ pageId, receivedBefore: needs?.get(pageId) ?? null })),
      settings,
    });
    for (const id of mine) needs?.delete(id);
  }
  if (chunks.length === 0) return;
  const result = await deliverChunk({
    runId,
    pass: null,
    publishedPageCount: state.publishedPageCount,
    pages,
    targets: chunks,
  });
  for (const [pluginId, error] of result.failed)
    if (!state.failed.has(pluginId)) state.failed.set(pluginId, error);
  for (const pluginId of result.passRequested) state.passWanted.add(pluginId);
  await recordDeliveries(runId, result.records);
}

/** Records deliveries of every plugin of a chunk together (pending for a Stage). */
export async function recordDeliveries(
  runId: string | null,
  records: readonly DeliveryRecord[],
): Promise<void> {
  for (let i = 0; i < records.length; i += 5000)
    await op("content_feed.record", { runId, deliveries: records.slice(i, i + 5000) });
}

/** The end of the build: the store's pages, and each caught-up plugin's final call. */
export async function feedStageFinish(
  runId: string,
  builtPageIds: readonly string[],
  moduleCounts: readonly (readonly [string, number])[],
): Promise<FeedStageFinish> {
  const state = await stateOf(runId);
  try {
    const caughtUp = state.targets.filter(
      (t) => t.caughtUp && !state.failed.has(t.sub.plugin.pluginId),
    );
    const plan = await op<{
      plugins: { pluginId: string; removed: string[]; placementChanges: PlacementChange[] }[];
    }>("content_feed.stage_finish", {
      runId,
      builtPageIds,
      moduleCounts,
      pluginIds: caughtUp.map((t) => t.sub.plugin.pluginId),
    });
    const byPlugin = new Map(plan.plugins.map((p) => [p.pluginId, p] as const));
    for (const t of caughtUp) {
      const p = byPlugin.get(t.sub.plugin.pluginId);
      if (!p) continue;
      if (t.run === null) {
        try {
          t.run = await readRunInputs(t.sub, t.reader, t.query);
        } catch (e) {
          state.failed.set(t.sub.plugin.pluginId, e instanceof Error ? e.message : String(e));
          continue;
        }
      }
      const target = { ...t, run: t.run } as FeedTarget;
      const regrouped = await regroupAfterRemoval(runId, target, p.removed, builtPageIds);
      if (regrouped !== null) {
        state.failed.set(t.sub.plugin.pluginId, regrouped);
        continue;
      }
      const error = await callFinal(
        target,
        { runId, pass: null, publishedPageCount: builtPageIds.length },
        p.removed,
        p.placementChanges,
      );
      if (error !== null) state.failed.set(t.sub.plugin.pluginId, error);
      else if (state.passWanted.has(t.sub.plugin.pluginId)) {
        try {
          await wantPass(runId, t.sub.plugin.pluginId);
        } catch (e) {
          state.failed.set(t.sub.plugin.pluginId, e instanceof Error ? e.message : String(e));
        }
      }
    }
    // A plugin that is catching up received none of this Stage's pages: its
    // full pass delivers them from the store this Stage filled, and the
    // Stage's index of it waits for that pass (collections.finish_stage
    // records its releases as waiting; the pass's end plans them).
    const waiting = state.targets
      .filter((t) => !t.caughtUp && !state.failed.has(t.sub.plugin.pluginId))
      .map((t) => ({ pluginId: t.sub.plugin.pluginId, slug: t.sub.plugin.slug }));
    return {
      failed: [...state.failed.entries()].map(([pluginId, error]) => ({
        pluginId,
        slug: loadedPlugins.byId(pluginId)?.slug ?? pluginId,
        error,
      })),
      waiting,
    };
  } finally {
    runs.delete(runId);
  }
}

/**
 * A subscription with an `ownRows` group: the pages that share a group
 * with a page the build no longer ships come again, without it. A page
 * given to the plugin earlier in this build may have brought the leaving
 * page along from the staged page store, which holds it until the commit;
 * what the plugin judged about the group then is judged again here, from
 * the pages the build does ship. Returns the plugin's error, or null.
 */
async function regroupAfterRemoval(
  runId: string,
  target: FeedTarget,
  removed: readonly string[],
  builtPageIds: readonly string[],
): Promise<string | null> {
  const grouped = (target.sub.subscription.ownRows ?? []).some((o) => o.group !== undefined);
  if (!grouped || removed.length === 0) return null;
  try {
    const built = new Set(builtPageIds);
    const again: string[] = [];
    for (let i = 0; i < removed.length; i += 1000) {
      const own = await readOwnRowsWithGroups(target.sub, target.query, removed.slice(i, i + 1000));
      for (const id of own.siblings) if (built.has(id) && !again.includes(id)) again.push(id);
    }
    for (let i = 0; i < again.length; i += FEED_CALL_PAGES) {
      const slice = again.slice(i, i + FEED_CALL_PAGES);
      const pages = new Map((await storePages(slice, runId)).map((p) => [p.pageId, p] as const));
      const result = await deliverChunk({
        runId,
        pass: null,
        publishedPageCount: builtPageIds.length,
        pages,
        targets: [
          {
            target,
            pages: [...pages.keys()].map((pageId) => ({ pageId, receivedBefore: null })),
            settings: await readSettings(
              target.sub.plugin,
              target.reader,
              [...pages.values()].map((p) => p.facts),
            ),
          },
        ],
        shipped: (pageId) => built.has(pageId),
      });
      const error = result.failed.get(target.sub.plugin.pluginId);
      if (error !== undefined) return error;
      await recordDeliveries(runId, result.records);
    }
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * Forgets a run's state whatever ended it (#1843 review, X8): a build that
 * failed or was stopped never reaches {@link feedStageFinish}, and its run
 * inputs (a glossary of up to 32 MB) and per-page maps would stay until
 * the process restarts. Called from the build's `finally`.
 */
export function forgetFeedStageRun(runId: string): void {
  runs.delete(runId);
}

/** The runs whose state the host holds (for tests). */
export function feedStageRunsInFlight(): string[] {
  return [...runs.keys()];
}

/** For tests: forget every run in flight. */
export function resetFeedStageRuns(): void {
  runs.clear();
}
