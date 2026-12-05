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
  type PlanBase,
  type PlanNow,
  planStage,
  type RecordedPage,
  type StagePlan,
} from "./plan.js";
import {
  type BuildProgress,
  loadChanges,
  loadProgress,
  loadRecordBase,
  loadRunPluginReads,
  mergeReads,
  progressRemainder,
  recordReader,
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
}

/** Runs one build may span (the progress row's `run_ids` holds at most 100). */
const MAX_LINEAGE_RUNS = 99;

/** Plan a Stage of `targetId`. */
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
    /** Plugins whose region bakes data ({@link PlanNow.bakingPlugins}). */
    readonly bakingPlugins: ReadonlySet<string>;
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
  // Second review of #1883 — rows of a run that neither ended nor belongs to
  // the build this Stage continues (a retry after a sample mismatch that
  // failed before it wrote its progress, a progress row lost otherwise)
  // hold pages whose files no Stage keeps: what they recorded is unknown.
  // Third review — a build of every page being continued counts no row of
  // another run as built anyway (below), so it checks none: forcing it
  // would start the build anew at every Stage while such rows remain past
  // where it stops.
  if (force === null && loaded !== null && !continuing?.fullBuild) {
    const stray = await runsNeitherEndedNorContinued(
      tx,
      [...new Set([...loaded.recorded.values()].flatMap((r) => (r.runId ? [r.runId] : [])))],
      continuing?.runIds ?? [],
    );
    if (stray.length > 0)
      force = `the build record holds pages of a Stage that stopped and that no Stage continues (build ${stray[0]}${stray.length > 1 ? ` and ${stray.length - 1} more` : ""})`;
  }
  const changes = await loadChanges(
    tx,
    args.targetId,
    args.keysThrough,
    continuing?.keysThrough ?? null,
  );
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
    bakingPlugins: args.bakingPlugins,
    sortsBefore: (window, pageId) => {
      const page = args.listData.pages.get(pageId);
      return (
        page !== undefined &&
        sortsBefore(window.order as Parameters<typeof sortsBefore>[0], window.last, page, collator)
      );
    },
  };
  // #1883 — what the stopped runs wrote counts as built where this build
  // can keep their files; what they did not write, or wrote where this
  // build cannot keep it, is built again. Continuing a build of every
  // page, only their rows are of this site key.
  let recorded = loaded?.recorded ?? new Map<string, RecordedPage>();
  let adopted: string[] = [];
  if (continuing !== null) {
    const lineage = continuing.runIds;
    adopted = [];
    for (const runId of lineage) if (await args.canKeepFrom(runId)) adopted.push(runId);
    recorded = new Map(
      [...recorded].map(([pageId, r]) => {
        const ofLineage = r.runId !== undefined && lineage.includes(r.runId);
        const usable = ofLineage ? adopted.includes(r.runId as string) : !continuing?.fullBuild;
        return [pageId, usable ? r : { ...r, built: false }];
      }),
    );
  }
  const keepsBase = continuing === null || !continuing.fullBuild;
  if (force === null && keepsBase && loaded?.base && !(await args.canKeepFrom(loaded.base.runId))) {
    force = `the files of the last Stage (build ${loaded.base.runId}) are no longer where this build could keep them from`;
  }
  // Continuing, the record is of the stopped build's site key, which is the
  // one now; a stopped first build has no earlier one to keep pages from.
  // Review of #1883 — the pages kept from the stopped runs read what their
  // plugin calls read; a build of every page keeps no other page, so the
  // base's reads count only for an incremental one. Second review of
  // #1883 — the facts are the last run's: every page the lineage planned
  // until then is in its progress (continued below), every other page shows
  // the facts as that run planned with them, so what changed since is what
  // reaches pages now. (Against the served build's, a fact that went A, B,
  // A between runs would keep the pages a run built under B, and a fact
  // that moved once would plan its readers again at every run.)
  const lineageReads = await loadRunPluginReads(tx, adopted);
  const oldBase = continuing !== null && !continuing.fullBuild ? (loaded?.base ?? null) : null;
  const base: PlanBase | null =
    continuing === null
      ? (loaded?.base ?? null)
      : {
          runId: loaded?.base?.runId ?? (continuing.runIds[0] as string),
          siteKey: now.siteKey,
          siteKeyParts: now.siteKeyParts,
          pluginReads: oldBase ? mergeReads([oldBase.pluginReads, lineageReads]) : lineageReads,
          keyFacts: continuing.keyFacts,
          siteFiles: loaded?.base?.siteFiles ?? {},
        };
  let plan = await planStage({
    force,
    base,
    recorded,
    now,
    changes,
    reader: recordReader(tx, args.targetId),
  });
  // A build that stopped: the pages its last run planned and did not build
  // are built now. Third review of #1883 — only that run's builds count: a
  // page an earlier run built and the last one planned again (a fact or a
  // key moved in between) is stale until a run builds it after that plan.
  // A build of every page plans its pages by what no run of it built yet
  // (`recorded`), and its later runs' plans are lists too.
  if (plan.kind === "incremental" && continuing !== null) {
    const incremental = plan;
    const builtNow = new Set(now.built);
    const last = continuing.runIds[continuing.runIds.length - 1] as string;
    const rest = (
      await progressRemainder(tx, args.targetId, adopted.includes(last) ? [last] : [])
    ).filter((id) => builtNow.has(id) && !incremental.render.has(id));
    if (rest.length > 0)
      plan = {
        ...incremental,
        render: new Set([...incremental.render, ...rest]),
        reasons: { ...incremental.reasons, continued: rest.length },
      };
  }
  return {
    plan,
    base,
    throughSeq: changes.throughSeq,
    faces,
    continuing: continuing === null ? null : { ...continuing, adopted },
  };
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
