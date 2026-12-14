// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 steps B and E (#1878, #1881) — the generator's side of a
 * Stage's plan: the faces of every page, the site key, the facts the build
 * takes over the whole site, and the plan itself.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import { type ListRenderData, readKey, sortsBefore } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import type { ContentStates } from "../content-states.js";
import type { BuildLinkIndex } from "../link-index.js";
import { faceDigest, linkDigestOf, type PageFace, setFaceOf, stableJson } from "./faces.js";
import {
  type ChangedKey,
  type PlanBase,
  type PlanNow,
  type PlanPoint,
  planStage,
  type RecordedPage,
  type SeenFace,
  type StagePlan,
} from "./plan.js";
import {
  type BuildProgress,
  depKeyRowsInStep,
  type FaceChange,
  holdsDepKeyRows,
  holdsDepKeys,
  loadBuildRuns,
  loadChanges,
  loadFaceChanges,
  loadProgress,
  loadRecordBase,
  loadRunBuilds,
  loadRunPluginReads,
  mergeReads,
  rebuildDepKeyRows,
  recordReader,
  runsKeptKeyRows,
  runsNeitherEndedNorContinued,
} from "./record-io.js";
import type { SiteKey } from "./site-key.js";

/** Every live main-line page's face (published or not): what other pages read of it. */
export async function loadFaces(
  tx: TransactionRunner,
  args: {
    readonly listData: ListRenderData;
    readonly linkIndex: BuildLinkIndex;
    readonly contentStates: ContentStates;
  },
): Promise<Map<string, PageFace>> {
  const canonicals = new Map(
    (
      (await tx.execute(sql`
        SELECT s.page_id::text AS page_id, s.canonical_url
        FROM pages_seo s
        WHERE s.canonical_url IS NOT NULL AND s.canonical_url <> ''
      `)) as unknown as { page_id: string; canonical_url: string }[]
    ).map((r) => [r.page_id, r.canonical_url]),
  );
  // #1880 — the few noindex pages, by their partial index (pages_seo_noindex_idx, migration 0027).
  const noindex = new Set(
    (
      (await tx.execute(sql`
        SELECT s.page_id::text AS page_id FROM pages_seo s WHERE s.noindex
      `)) as unknown as { page_id: string }[]
    ).map((r) => r.page_id),
  );
  const faces = new Map<string, PageFace>();
  for (const [id, facts] of args.linkIndex.pageFacts) {
    const p = args.listData.pages.get(id);
    if (!p) {
      throw new Error(
        `static-generator: page ${id} is in the link index but not in the list data; both read the main line's live pages`,
      );
    }
    const v = args.listData.pageVariants?.get(id);
    faces.set(id, {
      inBuild: p.inBuild,
      status: facts.status,
      path: facts.path,
      title: p.title,
      shortTitle: p.shortTitle,
      parentId: p.parentId,
      pageTypeSlug: p.pageTypeSlug,
      properties: p.properties,
      terms: p.terms,
      firstPublishedAt: p.firstPublishedAt,
      updatedAt: p.updatedAt,
      summary: p.summary,
      image: p.image,
      variant: v?.variant ?? null,
      group: v?.group ?? null,
      canonical: canonicals.get(id) ?? null,
      noindex: noindex.has(id),
      live: args.contentStates.liveState(id),
    });
  }
  return faces;
}

/**
 * The facts the build takes over the whole site, by the read key they
 * reach: per module its withheld-module verdict and the placement count
 * observers are told, per shared content instance its placement count.
 */
export function keyFactsOf(
  deferred: Readonly<Record<string, unknown>>,
  counts: {
    readonly modules: ReadonlyMap<string, number>;
    readonly instances: ReadonlyMap<string, number>;
  } | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  const modules = new Set([...Object.keys(deferred), ...(counts?.modules.keys() ?? [])]);
  for (const id of modules) {
    out[readKey.module(id)] = stableJson({
      v: deferred[id] ?? null,
      c: counts?.modules.get(id) ?? null,
    });
  }
  for (const [id, n] of counts?.instances ?? []) out[readKey.instance(id)] = String(n);
  return out;
}

/** The plan of a staging build with a record (see plan.ts), and what it was made from. */
export interface BuildPlan {
  readonly plan: StagePlan;
  readonly base: PlanBase | null;
  /** The highest changed-key mark the plan read (the Stage clears up to it). */
  readonly throughSeq: string | null;

  readonly faces: ReadonlyMap<
    string,
    { readonly digest: string; readonly linkDigest: string; readonly face: PageFace }
  >;
  /**
   * #1883 — the stopped build this one continues, with the runs whose
   * files it keeps (`adopted`); null when it continues none.
   */
  readonly continuing: (BuildProgress & { readonly adopted: readonly string[] }) | null;
  /**
   * #1883 — the pages whose face this run sees changed as it begins: the
   * run records them with its progress, before any row of its own.
   */
  readonly faceChanges: readonly Omit<FaceChange, "runId">[];
  /**
   * #2001 — whether the build's chunks write the key rows with the arrays.
   * False for a build of every page of a target that holds no key rows yet
   * (its first Stage, the first after the update to them) or holds rows no
   * writer kept: the Stage that ends it writes them once, from the arrays,
   * in page order (`key-rows.ts` `rebuildKeyRows`), which fills the
   * page-ordered index in sequence instead of a page here and there.
   */
  readonly keyRowsByChunk: boolean;
}

/** Runs one build may span (the progress row's `run_ids` holds at most 100). */
const MAX_LINEAGE_RUNS = 99;

/**
 * Plan a Stage of `targetId`.
 *
 * #1883 — a Stage that continues a stopped build plans each page by the
 * build that last built it (docs/dev/build-record.md, "Continuing a
 * stopped build"): the run of the stopped build that last built it, if its
 * files can be kept, else the last Stage that ended. A page is built again
 * when a key it reads was noted after that build's mark, a fact it reads
 * differs from the facts that build saw, or a face it reads differs from
 * the face that build saw. Which faces a build saw follows from the face
 * changes each run recorded as it began: a page built by a run saw the
 * faces as that run's own changes left them, so only changes of LATER runs
 * reach it.
 */
export async function planBuild(
  tx: TransactionRunner,
  args: {
    readonly targetId: string;
    readonly force: string | null;
    /** Plan from changed keys up to this number (null: every key there is). */
    readonly keysThrough: string | null;
    readonly siteKey: SiteKey;
    readonly faces: ReadonlyMap<string, PageFace>;
    readonly built: readonly string[];
    readonly keyFacts: Readonly<Record<string, string>>;
    readonly listData: ListRenderData;
    readonly mediaSlugs: ReadonlyMap<string, string>;
    /** This run. */
    readonly runId: string;
    /**
     * Epic #1893 — keys that changed beyond the journal: the declared
     * sources of the imports run `runId` stamped or took the stamp of
     * (plugin-host `stampedImportKeys`). Asked for this run and each run of
     * the build it continues.
     */
    readonly importKeysOf: (runId: string) => Promise<readonly string[]>;
    /** Whether the output can take files over from the base build. */
    readonly canKeepFrom: (runId: string) => Promise<boolean>;
  },
): Promise<BuildPlan> {
  const loaded = await loadRecordBase(tx, args.targetId);
  // #1883 — a build of this target that stopped before it ended: under the
  // same site key this Stage continues it, under another it builds every
  // page (what the stopped build wrote was rendered under other settings).
  // Review of #1883 — a Stage forced to build every page (asked for, or
  // its changes unknown) continues nothing. A base it cannot plan from
  // (no Stage ended yet, a fact missing, a plugin that did not run) only
  // stops an incremental build from continuing: a build of every page
  // does not depend on the base.
  const progress = await loadProgress(tx, args.targetId);
  // #1964, #2001 — the planner's readers and every chunk's write diff
  // against the keys' rows: rebuilt from the arrays, a chunk of pages at a
  // time, when a writer did not keep them (a release before them, after a
  // rollback; the first Stage after the update to this release), before
  // the plan reads them or the build writes. A target without any record
  // has nothing to rebuild.
  let keyRowsInStep = depKeyRowsInStep(
    loaded?.keyGroups ?? null,
    progress === null ? null : await runsKeptKeyRows(tx, progress.runIds),
    await holdsDepKeys(tx, args.targetId),
  );
  const keyRowsReady = async (): Promise<void> => {
    if (keyRowsInStep) return;
    await rebuildDepKeyRows(tx, args.targetId, progress?.runIds ?? []);
    keyRowsInStep = true;
  };
  let force = args.force;
  const baseForce = loaded?.base ? loaded.unusable : null;
  let continuing: BuildProgress | null = null;
  if (progress !== null && force === null) {
    if (progress.runIds.length >= MAX_LINEAGE_RUNS)
      force = `the build stopped ${progress.runIds.length} times in a row; this Stage builds every page anew`;
    else if (progress.siteKey !== args.siteKey.key)
      force = "the last Stage stopped before it ended, under other site settings";
    else if (progress.fullBuild || (loaded?.base && baseForce === null)) continuing = progress;
  }
  if (force === null && continuing === null) force = baseForce;
  // A build of every page keeps no page of an earlier build.
  const keepsBase = continuing === null || !continuing.fullBuild;
  const chain = continuing?.runIds ?? [];
  // Second review of #1883 — rows of a run that neither ended nor belongs to
  // the build this Stage continues (a retry after a sample mismatch that
  // failed before it wrote its progress, a progress row lost otherwise)
  // hold faces and files no record of this build describes: the faces
  // the base's pages saw are gone with them. A build of every page keeps
  // none of those pages and reads no face the base saw, so it checks none.
  if (force === null && loaded !== null && keepsBase) {
    const stray = await runsNeitherEndedNorContinued(
      tx,
      [...new Set([...loaded.recorded.values()].flatMap((r) => (r.runId ? [r.runId] : [])))],
      chain,
    );
    if (stray.length > 0)
      force = `the build record holds pages of a Stage that stopped and that no Stage continues (build ${stray[0]}${stray.length > 1 ? ` and ${stray.length - 1} more` : ""})`;
  }
  const runs = await loadBuildRuns(tx, chain);
  const missingRun = chain.find((id) => !runs.has(id));
  if (force === null && missingRun !== undefined)
    force = `the build record lacks what the stopped Stage (build ${missingRun}) planned with`;
  const changes = await loadChanges(tx, args.targetId, args.keysThrough);
  const faces = new Map(
    [...args.faces].map(
      ([id, face]) =>
        [id, { digest: faceDigest(face), linkDigest: linkDigestOf(face), face }] as const,
    ),
  );
  const collator = new Intl.Collator(args.listData.siteLanguage);
  const now: PlanNow = {
    siteKey: args.siteKey.key,
    siteKeyParts: args.siteKey.parts,
    faces: new Map(
      [...faces].map(([id, f]) => [
        id,
        { digest: f.digest, linkDigest: f.linkDigest, setFace: setFaceOf(f.face) },
      ]),
    ),
    built: args.built,
    keyFacts: args.keyFacts,
    lists: new Map(
      [...args.listData.lists.values()].map((l) => [l.id, { slug: l.slug, typeSlug: l.typeSlug }]),
    ),
    listTypeSlugs: new Map([...args.listData.listTypes.values()].map((t) => [t.id, t.def.slug])),
    pageTypeSlugs: new Map([...args.listData.pageTypes.values()].map((t) => [t.id, t.def.slug])),
    mediaSlugs: args.mediaSlugs,
    sortsBefore: (window, pageId) => {
      const page = args.listData.pages.get(pageId);
      return (
        page !== undefined &&
        sortsBefore(window.order as Parameters<typeof sortsBefore>[0], window.last, page, collator)
      );
    },
  };
  const reader = recordReader(tx, args.targetId, keyRowsReady);
  const rows = loaded?.recorded ?? new Map<string, RecordedPage>();
  // The runs of the stopped build whose files this build can keep.
  const adopted = new Set<string>();
  for (const runId of chain) if (await args.canKeepFrom(runId)) adopted.add(runId);
  if (force === null && keepsBase && loaded?.base && !(await args.canKeepFrom(loaded.base.runId))) {
    force = `the files of the last Stage (build ${loaded.base.runId}) are no longer where this build could keep them from`;
  }

  // The faces as the stopped build's runs saw them, and the changes this
  // run sees as it begins (the latest face seen, else the row's).
  const ordinal = new Map(chain.map((id, i) => [id, i] as const));
  const stored = (await loadFaceChanges(tx, chain)).map((c) => ({
    ...c,
    ordinal: ordinal.get(c.runId) as number,
  }));
  const thisRun = chain.length;
  const sees = await facesThisRunSees(stored, rows, now, reader);
  const ownFaces = [...stored, ...sees.map((c) => ({ ...c, ordinal: thisRun }))];
  /** The pages whose face now differs from what a build that began at `o` saw. */
  const changedSince = (o: number): Map<string, SeenFace | null> => {
    const earliest = new Map<string, (typeof ownFaces)[number]>();
    for (const c of ownFaces) {
      if (c.ordinal <= o) continue;
      const was = earliest.get(c.pageId);
      if (was === undefined || c.ordinal < was.ordinal) earliest.set(c.pageId, c);
    }
    const out = new Map<string, SeenFace | null>();
    for (const [pageId, c] of earliest) {
      if ((c.before?.digest ?? null) !== (now.faces.get(pageId)?.digest ?? null))
        out.set(pageId, c.before);
    }
    return out;
  };

  // Which build last built each row's page (its point), or not built.
  const builtBy = new Map<string, number>();
  for (const [pageId, runId] of await loadRunBuilds(
    tx,
    chain.filter((id) => adopted.has(id)),
  )) {
    const o = ordinal.get(runId) as number;
    if ((builtBy.get(pageId) ?? -1) < o) builtBy.set(pageId, o);
  }
  const points: PlanPoint[] = [];
  const pointAt = new Map<number, number>();
  const pointOf = (o: number): number => {
    let at = pointAt.get(o);
    if (at === undefined) {
      const run = o < 0 ? null : runs.get(chain[o] as string);
      at = points.length;
      points.push({
        ordinal: o,
        mark: run ? run.keysThrough : null,
        keyFacts: run ? run.keyFacts : (loaded?.base?.keyFacts ?? {}),
        changedFaces: changedSince(o),
      });
      pointAt.set(o, at);
    }
    return at;
  };
  const recorded = new Map<string, RecordedPage>();
  for (const [pageId, r] of rows) {
    const ofChain = r.runId !== undefined && ordinal.has(r.runId);
    const by = builtBy.get(pageId);
    // A row a run of this build wrote whose files it cannot keep, or a row
    // older than a build of every page, is not built; a page a kept run
    // built is that run's; any other row is the last Stage's.
    const point =
      !r.built || (ofChain && !adopted.has(r.runId as string))
        ? null
        : by !== undefined
          ? pointOf(by)
          : ofChain || !keepsBase
            ? null
            : pointOf(-1);
    recorded.set(pageId, point === null ? { ...r, built: false } : { ...r, point });
  }

  // Review of #1883 — the pages kept from the stopped runs read what their
  // plugin calls read; a build of every page keeps no other page, so the
  // base's reads count only for an incremental one.
  const lineageReads = await loadRunPluginReads(tx, [...adopted]);
  const base: PlanBase | null =
    continuing === null
      ? (loaded?.base ?? null)
      : {
          runId: loaded?.base?.runId ?? (chain[0] as string),
          siteKey: now.siteKey,
          siteKeyParts: now.siteKeyParts,
          pluginReads:
            keepsBase && loaded?.base
              ? mergeReads([loaded.base.pluginReads, lineageReads])
              : lineageReads,
          keyFacts: loaded?.base?.keyFacts ?? {},
          siteFiles: loaded?.base?.siteFiles ?? {},
        };
  // Epic #1893 — changes no journal row records: the imports a run of this
  // build stamped (or stamped undone, or took the stamp of) as it began,
  // this one included. The builds that began from the stamp on show them.
  const importKeys: ChangedKey[] = [];
  for (const [o, runId] of [...chain, args.runId].entries())
    for (const key of await args.importKeysOf(runId)) importKeys.push({ key, last: "0", byRun: o });
  const plan = await planStage({
    force,
    base,
    recorded,
    now,
    changes:
      importKeys.length === 0 ? changes : { ...changes, keys: [...changes.keys, ...importKeys] },
    reader,
    points,
  });
  // #2001 — a build that keeps pages diffs against the rows (rebuilt from
  // the arrays first when a writer did not keep them). A build of every page
  // over rows that are in step does too (it writes only what changed); one
  // over none, or over rows nobody kept, leaves them to its end.
  const keyRowsByChunk =
    plan.kind !== "full" || (keyRowsInStep && (await holdsDepKeyRows(tx, args.targetId)));
  if (keyRowsByChunk) await keyRowsReady();
  return {
    keyRowsByChunk,
    plan,
    base,
    throughSeq: changes.throughSeq,
    faces,
    continuing: continuing === null ? null : { ...continuing, adopted: [...adopted] },
    // A build of every page begins a new build: its changes are against
    // the record's faces alone (what an earlier build's runs saw is gone).
    faceChanges:
      plan.kind === "full" && stored.length > 0
        ? await facesThisRunSees([], rows, now, reader)
        : sees,
  };
}

/**
 * #1883 — the pages whose face now differs from the face last seen: the
 * one the latest of `stored` left, else the one the row holds (none: the
 * page was not there).
 */
async function facesThisRunSees(
  stored: readonly (FaceChange & { readonly ordinal: number })[],
  rows: ReadonlyMap<string, RecordedPage>,
  now: PlanNow,
  reader: ReturnType<typeof recordReader>,
): Promise<Omit<FaceChange, "runId">[]> {
  const latest = new Map<string, FaceChange & { readonly ordinal: number }>();
  for (const c of stored) {
    const was = latest.get(c.pageId);
    if (was === undefined || c.ordinal > was.ordinal) latest.set(c.pageId, c);
  }
  const ids = new Set([...now.faces.keys(), ...rows.keys(), ...latest.keys()]);
  const seenDigest = (id: string): string | null => {
    const c = latest.get(id);
    if (c !== undefined) return c.after?.digest ?? null;
    return rows.get(id)?.faceDigest ?? null;
  };
  const changed = [...ids]
    .filter((id) => seenDigest(id) !== (now.faces.get(id)?.digest ?? null))
    .sort();
  const fromRows = await reader.setFaces(changed.filter((id) => !latest.has(id) && rows.has(id)));
  return changed.map((pageId) => {
    const c = latest.get(pageId);
    const row = rows.get(pageId);
    const rowSet = fromRows.get(pageId);
    const before: SeenFace | null =
      c !== undefined
        ? c.after
        : row !== undefined && rowSet !== undefined
          ? { digest: row.faceDigest, linkDigest: row.linkDigest, setFace: rowSet }
          : null;
    const current = now.faces.get(pageId);
    return {
      pageId,
      before,
      after: current
        ? { digest: current.digest, linkDigest: current.linkDigest, setFace: current.setFace }
        : null,
    };
  });
}

/** Keys every page's record holds for what frames it. */
export function frameKeys(page: {
  readonly pageId: string;
  readonly templateId: string;
  readonly layoutId: string;
  readonly group: string | null;
}): string[] {
  return [
    readKey.page(page.pageId),
    readKey.template(page.templateId),
    readKey.layout(page.layoutId),
    ...(page.group !== null ? [readKey.group(page.group)] : []),
  ];
}
