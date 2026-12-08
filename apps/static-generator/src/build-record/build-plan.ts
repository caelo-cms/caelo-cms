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
import { type PlanBase, type PlanNow, planStage, type StagePlan } from "./plan.js";
import { loadChanges, loadRecordBase, recordReader } from "./record-io.js";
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
}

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
    /**
     * Epic #1893 — keys that changed beyond the journal: the declared
     * sources of the imports this run stamped (record-io.ts `stampedImportKeys`).
     */
    readonly importKeys: readonly string[];
    /** Whether the output can take files over from the base build. */
    readonly canKeepFrom: (runId: string) => Promise<boolean>;
  },
): Promise<BuildPlan> {
  const loaded = await loadRecordBase(tx, args.targetId);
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
  let force = args.force ?? loaded?.unusable ?? null;
  if (force === null && loaded !== null && !(await args.canKeepFrom(loaded.base.runId))) {
    force = `the files of the last Stage (build ${loaded.base.runId}) are no longer where this build could keep them from`;
  }
  const plan = await planStage({
    force,
    base: loaded?.base ?? null,
    recorded: loaded?.recorded ?? new Map(),
    now,
    changes:
      args.importKeys.length === 0
        ? changes
        : { ...changes, keys: [...changes.keys, ...args.importKeys] },
    reader: recordReader(tx, args.targetId),
  });
  return {
    plan,
    base: loaded?.base ?? null,
    throughSeq: changes.throughSeq,
    faces,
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
