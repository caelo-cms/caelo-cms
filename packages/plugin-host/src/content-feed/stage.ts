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

import type {
  ContentFeedSettings,
  PageOutputFacts,
  PlacementChange,
  PluginAuditPageFacts,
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
} from "./deliver.js";
import { feedAdminQuery, readRunInputs, readSettings } from "./reader.js";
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

/** What the end of a build reports: which plugins' handlers failed, with why. */
export interface FeedStageFinish {
  readonly failed: readonly {
    readonly pluginId: string;
    readonly slug: string;
    readonly error: string;
  }[];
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
  /** Pages whose facts the store lacks in this form: kept when they arrive. */
  readonly storeStale: Set<string>;
  /** Per caught-up plugin, per needed page: what it received before (null: never). */
  readonly needs: Map<string, Map<string, string | null>>;
  /** Per caught-up plugin, its settings for the pages offered. */
  readonly settings: Map<string, Map<string, ContentFeedSettings>>;
  /** Per page offered, the hash it ships under. */
  readonly sources: Map<string, string>;
  /** Plugins whose handler failed in this run, with the first error. */
  readonly failed: Map<string, string>;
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
    storeStale: new Set(),
    needs: new Map(),
    settings: new Map(),
    sources: new Map(),
    failed: new Map(),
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
      pages: chunk.map((p) => ({ pageId: p.pageId, sourceHash: p.htmlHash })),
      plugins,
    });
    for (const id of r.read) {
      state.storeStale.add(id);
      out.add(id);
    }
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
  const fresh = delivered.filter((d) => state.storeStale.has(d.facts.pageId));
  for (const write of storeWrites(fresh)) {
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
  for (const d of fresh) state.storeStale.delete(d.facts.pageId);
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
      const error = await callFinal(
        { ...t, run: t.run } as FeedTarget,
        { runId, pass: null, publishedPageCount: builtPageIds.length },
        p.removed,
        p.placementChanges,
      );
      if (error !== null) state.failed.set(t.sub.plugin.pluginId, error);
    }
    // A plugin that is catching up received none of this Stage's pages: its
    // search index for this Stage lacks them, so Publish live must not ship
    // it (its releases fail with this reason). Its full pass catches it up
    // from the store this Stage filled; the next Stage is complete.
    for (const t of state.targets) {
      if (t.caughtUp || state.failed.has(t.sub.plugin.pluginId)) continue;
      if (Object.keys(t.sub.plugin.definition.collections ?? {}).length === 0) continue;
      state.failed.set(
        t.sub.plugin.pluginId,
        `plugin "${t.sub.plugin.slug}" was re-reading every page (its full pass after activation, a new version or new settings) when this Stage was built, so this Stage's index lacks its entries — Stage again once it has caught up (get_plugin shows its progress; the quality check waits for it)`,
      );
    }
    return {
      failed: [...state.failed.entries()].map(([pluginId, error]) => ({
        pluginId,
        slug: loadedPlugins.byId(pluginId)?.slug ?? pluginId,
        error,
      })),
    };
  } finally {
    runs.delete(runId);
  }
}

/** For tests: forget every run in flight. */
export function resetFeedStageRuns(): void {
  runs.clear();
}
