// SPDX-License-Identifier: MPL-2.0

/**
 * #1926 — one page's part of the reference check, and what its references
 * read.
 *
 * A page is scanned alone: the scan's model is handed to it through maps
 * that note every lookup (a read key per entity, the kind's catch-all for a
 * walk of every entity), the link index records the targets it resolved, and
 * the link lookup the paths, media slugs and hosts it asked. A field added
 * to the scan's model fails to compile until `RECORDED` says how it is
 * recorded. A scope is the main line or one chat branch, whose pending
 * states (O(pending), the draft head) are applied to the main line's rows.
 */

import { hasLinkResolveContributors, resolveLinkVariants } from "@caelo-cms/plugin-host";
import { type TransactionRunner, uuidArray } from "@caelo-cms/query-api";
import {
  createSiteLinkIndex,
  type LinkPageVariant,
  type LinkTargetLookup,
  normaliseLinkPath,
  type PageUrlStyle,
  type RenderReadSink,
  type SiteLinkIndex,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { loadPageRows } from "../lists/pages-view.js";
import { type LookupDigests, loadLinkTargetLookup } from "./canonicalise.js";
import type { ActiveImportTargets } from "./import-targets.js";
import type { LinkTargets } from "./link-targets.js";
import {
  designInstanceSeeds,
  loadInstanceClosure,
  loadMainPages,
  loadPlacedInstances,
  MergedRecords,
  type PlacedInstances,
  REFERENCE_CHUNK_PAGES,
} from "./reference-chunks.js";
import { REFERENCE_PROBLEMS, type ReferencePlace, type ReferenceProblem } from "./reference-fix.js";
import {
  finishReferenceFindings,
  type ReferenceCheckEnv,
  type ReferenceFinding,
  type ReferenceScanRecords,
  referencePageInfo,
  scanReferenceRecords,
} from "./reference-integrity.js";
import { storedKey } from "./reference-keys.js";
import {
  applyPageOverlay,
  type BranchOverlays,
  loadBranchOverlays,
  loadBranchSiteReferenceSources,
  loadMainSiteReferenceSources,
  loadSourcePlacements,
  pageDataOf,
  pageTemplatesOf,
  type ReferenceSourceModel,
  type SiteReferenceSources,
  type SourceInstance,
  type SourcePlacement,
} from "./reference-sources.js";

/** One issue of a page, as the page's record keeps it. */
export interface StoredIssue {
  readonly key: string;
  readonly problem: ReferenceProblem;
  readonly target: string;
  readonly targetPageId: string | null;
  readonly variant: string | null;
  readonly where: string;
  readonly placeKey: string;
}

/** A page's issues and the places they are at. */
export interface StoredIssues {
  readonly issues: readonly StoredIssue[];
  readonly places: Readonly<
    Record<string, { readonly place: ReferencePlace; readonly synced: boolean }>
  >;
}

/**
 * Review of #1926 — what a link to a page reads of it: its path, status,
 * language and group. A change of the page reaches the links to it only
 * when this moved (`reference-records.ts`).
 */
export interface TargetFace {
  readonly path: string;
  readonly status: string;
  readonly variant: string | null;
  readonly group: string | null;
}

const id = z.string().min(1).max(200);
const name = z.string().max(1000);
const referencePlaceSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("content"),
      moduleId: id,
      moduleName: name,
      contentInstanceId: id,
      field: name,
      nested: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal("module-html"), moduleId: id, moduleName: name }).strict(),
  z
    .object({ kind: z.literal("module-default"), moduleId: id, moduleName: name, field: name })
    .strict(),
  z.object({ kind: z.literal("layout-html"), layoutId: id, layoutName: name }).strict(),
  z.object({ kind: z.literal("template-html"), templateId: id, templateName: name }).strict(),
  z
    .object({
      kind: z.literal("plugin"),
      pluginSlug: id,
      label: name,
      area: name.optional(),
    })
    .strict(),
  z
    .object({ kind: z.literal("module-field"), moduleId: id, moduleName: name, field: name })
    .strict(),
  z.object({ kind: z.literal("list"), listId: id, listSlug: name, listName: name }).strict(),
  z.object({ kind: z.literal("list-type"), listTypeId: id, listTypeSlug: name }).strict(),
  z.object({ kind: z.literal("page"), pageId: id, pagePath: name }).strict(),
]) satisfies z.ZodType<ReferencePlace>;

/**
 * Review of #1926 — a page's stored issues, as a record holds them: read
 * through this schema, never cast. A record this release cannot read is no
 * record: the check builds every page's anew.
 */
export const storedIssuesSchema = z
  .object({
    issues: z.array(
      z
        .object({
          key: z.string().min(1).max(10_000),
          problem: z.enum(REFERENCE_PROBLEMS),
          target: z.string().max(10_000),
          targetPageId: z.string().nullable(),
          variant: z.string().nullable(),
          where: z.string().max(10_000),
          placeKey: z.string().min(1).max(1000),
        })
        .strict(),
    ),
    places: z.record(
      z.string(),
      z.object({ place: referencePlaceSchema, synced: z.boolean() }).strict(),
    ),
  })
  .strict() satisfies z.ZodType<StoredIssues>;

/** One page's part of the check. */
export interface PageRecord {
  readonly pageId: string;
  readonly keys: readonly string[];
  readonly issues: StoredIssues | null;
  readonly pendingImport: boolean;
  readonly targetFace: TargetFace;
}

/** What the check of a scope reads once: the link targets, the design, the index. */
export interface ReferenceScope {
  readonly lookup: LinkTargetLookup & {
    readonly targets: LinkTargets;
    readonly digests: LookupDigests;
    readonly redirectTargetOf: (path: string) => string | null;
  };
  /** Each page's language and group, as the link-resolve plugins answer them. */
  readonly variants: ReadonlyMap<string, LinkPageVariant>;
  readonly targets: LinkTargets;
  readonly index: SiteLinkIndex;
  readonly site: SiteReferenceSources;
  /** Instances the design names (module defaults, lists, plugin values) and those they nest. */
  readonly designInstances: ReadonlyMap<string, SourceInstance>;
  /** The scope's live pages in the order a check of every page scans them. */
  readonly scanOrder: readonly string[];
  /** Page id → its normalised path (for the paths a changed page answers). */
  readonly pathOf: (pageId: string) => string | null;
  /** The scope's target pages by id. */
  readonly targetById: ReadonlyMap<string, LinkTargets["pages"][number]>;
  /** The chat branch the scope is, with its pending states; null: the main line. */
  readonly branch: {
    readonly id: string;
    readonly overlays: BranchOverlays;
    /**
     * Third review of #1926 — the pages whose path the branch recomposes
     * (its pending page rows, what lies below a pending rename or move,
     * what a pending URL plugin row names) and the pages its other pending
     * plugin rows name: with the changed pages, the only faces a branch's
     * check compares with the records.
     */
    readonly drift: ReadonlySet<string>;
  } | null;
}

/** Read what a check of the main line reads once. */
export async function loadMainReferenceScope(
  tx: TransactionRunner,
  opts: {
    readonly env: ReferenceCheckEnv;
    readonly pageUrlStyle: PageUrlStyle;
    readonly importTargets: ActiveImportTargets | null;
    readonly pluginScopeBranchId: string | null;
  },
): Promise<ReferenceScope> {
  const pages = await loadMainPages(tx);
  const lookup = await loadLinkTargetLookup(tx, null, [], opts.importTargets, {
    targetPages: pages.targets,
  });
  const pageVariants =
    lookup.targets.pages.length > 0 && hasLinkResolveContributors()
      ? await resolveLinkVariants(
          lookup.targets.pages.map((p) => p.id),
          { chatBranchId: opts.pluginScopeBranchId },
        )
      : undefined;
  const index = createSiteLinkIndex({
    pages: lookup.targets.pages,
    media: lookup.targets.media,
    env: opts.env,
    pageUrlStyle: opts.pageUrlStyle,
    ...(pageVariants ? { pageVariants } : {}),
  });
  const site = await loadMainSiteReferenceSources(tx, {
    pluginScopeBranchId: opts.pluginScopeBranchId,
  });
  const paths = new Map(lookup.targets.pages.map((p) => [p.id, normaliseLinkPath(p.path)]));
  return {
    lookup,
    variants: pageVariants ?? new Map(),
    targets: lookup.targets,
    index,
    site,
    designInstances: await loadInstanceClosure(tx, designInstanceSeeds(site), new Map()),
    scanOrder: pages.scanOrder,
    pathOf: (id) => paths.get(id) ?? null,
    targetById: new Map(lookup.targets.pages.map((p) => [p.id, p])),
    branch: null,
  };
}

/**
 * Read what a check of chat branch `branchId` reads once: its link targets
 * (the branch's pending titles, statuses and paths), its design with the
 * branch's pending modules and templates, and the plugins' answers asked as
 * the branch.
 */
export async function loadBranchReferenceScope(
  tx: TransactionRunner,
  branchId: string,
  opts: {
    readonly env: ReferenceCheckEnv;
    readonly pageUrlStyle: PageUrlStyle;
    readonly importTargets: ActiveImportTargets | null;
  },
): Promise<ReferenceScope> {
  const drift = new Set<string>();
  const lookup = await loadLinkTargetLookup(tx, branchId, [], opts.importTargets, { drift });
  // Third review of #1926 — the pages a pending plugin row names (a
  // language version's row, its status): their faces are compared, not
  // every page's.
  for (const r of (await tx.execute(sql`
    SELECT DISTINCT page_id::text AS page_id FROM draft_pending_entities
    WHERE chat_branch_id = ${branchId}::uuid AND entity_kind = 'pluginRow' AND page_id IS NOT NULL
  `)) as unknown as { page_id: string }[])
    drift.add(r.page_id);
  const pageVariants =
    lookup.targets.pages.length > 0 && hasLinkResolveContributors()
      ? await resolveLinkVariants(
          lookup.targets.pages.map((p) => p.id),
          { chatBranchId: branchId },
        )
      : undefined;
  const index = createSiteLinkIndex({
    pages: lookup.targets.pages,
    media: lookup.targets.media,
    env: opts.env,
    pageUrlStyle: opts.pageUrlStyle,
    ...(pageVariants ? { pageVariants } : {}),
  });
  const overlays = await loadBranchOverlays(tx, branchId);
  const site = await loadBranchSiteReferenceSources(tx, branchId, overlays);
  const branch = { id: branchId, overlays, drift };
  const paths = new Map(lookup.targets.pages.map((p) => [p.id, normaliseLinkPath(p.path)]));
  return {
    lookup,
    variants: pageVariants ?? new Map(),
    targets: lookup.targets,
    index,
    site,
    designInstances: await loadInstanceClosure(tx, designInstanceSeeds(site), new Map(), branch),
    scanOrder: lookup.targets.pages.map((p) => p.id),
    pathOf: (id) => paths.get(id) ?? null,
    targetById: new Map(lookup.targets.pages.map((p) => [p.id, p])),
    branch,
  };
}

/** A map that notes each lookup as `<prefix>:<key>`, and a walk as `<prefix>:*`. */
function recordingMap<V>(
  inner: ReadonlyMap<string, V>,
  prefix: string,
  keys: Set<string>,
): ReadonlyMap<string, V> {
  const all = (): void => void keys.add(`${prefix}:*`);
  return {
    get size() {
      all();
      return inner.size;
    },
    get(key: string) {
      keys.add(`${prefix}:${key}`);
      return inner.get(key);
    },
    has(key: string) {
      keys.add(`${prefix}:${key}`);
      return inner.has(key);
    },
    forEach(cb: (value: V, key: string, map: ReadonlyMap<string, V>) => void, thisArg?: unknown) {
      all();
      for (const [k, v] of inner) cb.call(thisArg, v, k, this);
    },
    entries() {
      all();
      return inner.entries();
    },
    keys() {
      all();
      return inner.keys();
    },
    values() {
      all();
      return inner.values();
    },
    [Symbol.iterator]() {
      all();
      return inner[Symbol.iterator]();
    },
  } as ReadonlyMap<string, V>;
}

/** The pages of a chunk: their rows, placements and the instances they render. */
export interface ChunkModel {
  readonly pageTemplates: ReadonlyMap<string, string>;
  readonly pageData: ReferenceSourceModel["pageData"];
  readonly placements: ReadonlyMap<string, readonly SourcePlacement[]>;
  readonly instances: ReadonlyMap<string, SourceInstance>;
}

/**
 * How one page's scan reads each part of the model: the page's own rows
 * (its `page:` key), the rest through recording maps. A `Record` over the
 * model's fields: a field added to the model fails to compile here until it
 * says how it is recorded.
 */
const RECORDED: {
  readonly [K in keyof ReferenceSourceModel]: (
    scope: ReferenceScope,
    chunk: ChunkModel,
    pageId: string,
    keys: Set<string>,
  ) => ReferenceSourceModel[K];
} = {
  // The page's own rows, read under its `page:` key.
  pageTemplates: (_s, c, id) => {
    const t = c.pageTemplates.get(id);
    return t === undefined ? new Map() : new Map([[id, t]]);
  },
  placements: (_s, c, id) => c.placements.get(id) ?? [],
  pageData: (_s, c, id) => {
    const d = c.pageData.get(id);
    return d === undefined ? new Map() : new Map([[id, d]]);
  },
  modules: (s, _c, _id, keys) => recordingMap(s.site.modules, "module", keys),
  instances: (_s, c, _id, keys) => recordingMap(c.instances, "instance", keys),
  templates: (s, _c, _id, keys) => recordingMap(s.site.templates, "template", keys),
  layouts: (s, _c, _id, keys) => recordingMap(s.site.layouts, "layout", keys),
  lists: (s, _c, _id, keys) => recordingMap(s.site.lists, "list", keys),
  listTypes: (s, _c, _id, keys) => recordingMap(s.site.listTypes, "listType", keys),
  // A language's own chrome: plugin data, whose change checks every page
  // again (`referenceKeyReach`). Values of no language belong to no page.
  plugins: (s) => s.site.plugins.filter((pv) => pv.variant !== null),
};

function recordingModel(
  scope: ReferenceScope,
  chunk: ChunkModel,
  pageId: string,
  keys: Set<string>,
): ReferenceSourceModel {
  const model = {} as Record<keyof ReferenceSourceModel, unknown>;
  for (const field of Object.keys(RECORDED) as (keyof ReferenceSourceModel)[]) {
    model[field] = RECORDED[field](scope, chunk, pageId, keys);
  }
  return model as unknown as ReferenceSourceModel;
}

/** The link lookup as one page's scan asks it: each path, slug and host it asked. */
function recordingLookup(lookup: ReferenceScope["lookup"], keys: Set<string>): LinkTargetLookup {
  const isPending = lookup.isPendingPagePath;
  return {
    ...lookup,
    pageIdForPath(path) {
      keys.add(`path:${path}`);
      keys.add("lookup:path");
      // Review of #1926 — a page created where a redirect sends the path
      // answers it too.
      const to = lookup.redirectTargetOf(path);
      if (to !== null) keys.add(`path:${to}`);
      const id = lookup.pageIdForPath(path);
      if (id !== null) keys.add(`target:${id}`);
      return id;
    },
    mediaIdForSlug(slug) {
      keys.add(`mediaSlug:${slug}`);
      const id = lookup.mediaIdForSlug(slug);
      if (id !== null) keys.add(`media:${id}`);
      return id;
    },
    pageExists(id) {
      keys.add(`target:${id}`);
      return lookup.pageExists(id);
    },
    mediaExists(id) {
      keys.add(`media:${id}`);
      return lookup.mediaExists(id);
    },
    isOwnHost(host) {
      keys.add("lookup:host");
      return lookup.isOwnHost(host);
    },
    ...(isPending
      ? {
          isPendingPagePath(path: string) {
            keys.add(`path:${path}`);
            keys.add("lookup:path");
            return isPending(path);
          },
        }
      : {}),
  };
}

/** Load the pages of `ids` for a check (main line). */
export async function loadChunk(
  tx: TransactionRunner,
  scope: ReferenceScope,
  ids: readonly string[],
): Promise<ChunkModel> {
  const branchId = scope.branch?.id ?? null;
  const rows = await loadPageRows(tx, branchId, { ids });
  const pageTemplates = pageTemplatesOf(rows);
  let placements = await loadSourcePlacements(tx, branchId, ids);
  if (scope.branch)
    placements = applyPageOverlay(scope.branch.overlays, { pageTemplates, placements });
  const byPage = new Map<string, SourcePlacement[]>();
  const seeds = new Set<string>();
  for (const pl of placements) {
    const list = byPage.get(pl.pageId) ?? [];
    list.push(pl);
    byPage.set(pl.pageId, list);
    if (pl.contentInstanceId !== null) seeds.add(pl.contentInstanceId.toLowerCase());
  }
  const own = await loadInstanceClosure(tx, seeds, scope.designInstances, scope.branch);
  return {
    pageTemplates,
    pageData: pageDataOf(rows),
    placements: byPage,
    instances: new Map([...scope.designInstances, ...own]),
  };
}

/** What a link to page `pageId` reads of it now (it must be a target of the scope). */
export function targetFaceOf(scope: ReferenceScope, pageId: string): TargetFace | null {
  const path = scope.pathOf(pageId);
  const page = scope.targetById.get(pageId);
  if (path === null || page === undefined) return null;
  const v = scope.variants.get(pageId);
  return { path, status: page.status, variant: v?.variant ?? null, group: v?.group ?? null };
}

/** Scan one page alone: its issues and what its references read. */
export function scanPage(scope: ReferenceScope, chunk: ChunkModel, pageId: string): PageRecord {
  const keys = new Set<string>([`page:${pageId}`]);
  const reads: RenderReadSink = {
    key: (k) => void keys.add(k),
    pageSet: () => void keys.add("pages:*"),
    clock: () => {},
  };
  const records = scanReferenceRecords({
    model: recordingModel(scope, chunk, pageId, keys),
    lookup: recordingLookup(scope.lookup, keys),
    targets: scope.targets,
    index: scope.index,
    reads,
  });
  const issues: StoredIssue[] = [...records.issues].map(([key, i]) => ({
    // Its identity, without the NUL separators jsonb cannot hold.
    key: key.replaceAll("\u0000", "\u001f"),
    problem: i.problem,
    target: i.target,
    targetPageId: i.targetPageId,
    variant: i.variant,
    where: i.where,
    placeKey: i.placeKey,
  }));
  const places: Record<string, { place: ReferencePlace; synced: boolean }> = {};
  for (const i of issues) {
    const p = records.places.get(i.placeKey);
    if (p) places[i.placeKey] = { place: p.place, synced: p.synced };
  }
  const targetFace = targetFaceOf(scope, pageId);
  if (targetFace === null)
    throw new Error(`reference records: page ${pageId} is scanned but no target of its scope`);
  return {
    pageId,
    // Review of #1926 — only what a reach reads (reference-keys.ts).
    keys: [...keys].filter(storedKey).sort(),
    issues: issues.length > 0 ? { issues, places } : null,
    pendingImport: issues.some((i) => i.problem === "pending-import-link"),
    targetFace,
  };
}

/** Scan the pages of `ids` (any number), a chunk of pages at a time. */
export async function scanPages(
  tx: TransactionRunner,
  scope: ReferenceScope,
  ids: readonly string[],
): Promise<PageRecord[]> {
  const live = new Set(scope.targets.pages.map((p) => p.id));
  const out: PageRecord[] = [];
  const wanted = ids.filter((id) => live.has(id));
  for (let at = 0; at < wanted.length; at += REFERENCE_CHUNK_PAGES) {
    const slice = wanted.slice(at, at + REFERENCE_CHUNK_PAGES);
    const chunk = await loadChunk(tx, scope, slice);
    for (const id of slice) out.push(scanPage(scope, chunk, id));
  }
  return out;
}

/** The plugin values that name no language: checked once, apart from every page. */
export function scanSiteWide(scope: ReferenceScope): ReferenceScanRecords {
  return scanReferenceRecords({
    model: {
      ...scope.site,
      pageTemplates: new Map(),
      placements: [],
      instances: scope.designInstances,
      pageData: new Map(),
      plugins: scope.site.plugins.filter((pv) => pv.variant === null),
    },
    lookup: scope.lookup,
    targets: scope.targets,
    index: scope.index,
  });
}

/** Whether page `pageId`'s scan renders the place `placeKey` (on a page it shows on). */
export function rendersPlace(
  scope: ReferenceScope,
  chunk: ChunkModel,
  pageId: string,
  placeKey: string,
): boolean {
  const records = scanReferenceRecords({
    model: recordingModel(scope, chunk, pageId, new Set()),
    lookup: scope.lookup,
    targets: scope.targets,
    index: scope.index,
  });
  const p = records.places.get(placeKey);
  return p !== undefined && p.pageCount > 0;
}

/**
 * {@link PlacedInstances} of a scope: the main line's, or a branch's, where
 * its pending page layouts replace the placements of their pages and a
 * module it deleted places nothing.
 */
async function placedInstancesOf(
  tx: TransactionRunner,
  scope: ReferenceScope,
): Promise<PlacedInstances> {
  const branch = scope.branch;
  if (!branch) return loadPlacedInstances(tx);
  const pending = [...branch.overlays.layouts.keys()];
  const rows = (await tx.execute(sql`
    SELECT pm.content_instance_id::text AS id, pm.module_id::text AS module_id,
           count(DISTINCT pm.page_id)::int AS pages, bool_or(pm.sync_mode = 'synced') AS synced
    FROM page_modules pm
    JOIN pages p ON p.id = pm.page_id AND p.deleted_at IS NULL
      AND (p.chat_branch_id IS NULL OR p.chat_branch_id = ${branch.id}::uuid)
    WHERE pm.content_instance_id IS NOT NULL AND NOT (pm.page_id = ANY(${uuidArray(pending)}))
    GROUP BY pm.content_instance_id, pm.module_id
  `)) as unknown as { id: string; module_id: string; pages: number; synced: boolean }[];
  const placed = new Map<string, { pages: number; synced: boolean }>();
  const add = (id: string, pages: number, synced: boolean) => {
    const p = placed.get(id) ?? { pages: 0, synced: false };
    placed.set(id, { pages: p.pages + pages, synced: p.synced || synced });
  };
  for (const r of rows) if (scope.site.modules.has(r.module_id)) add(r.id, r.pages, r.synced);
  const live = new Set(scope.targets.pages.map((p) => p.id));
  const chunk = await loadChunk(
    tx,
    scope,
    pending.filter((id) => live.has(id)),
  );
  for (const list of chunk.placements.values()) {
    const seen = new Set<string>();
    for (const pl of list) {
      if (pl.contentInstanceId === null || !scope.site.modules.has(pl.moduleId)) continue;
      const once = !seen.has(pl.contentInstanceId);
      seen.add(pl.contentInstanceId);
      add(pl.contentInstanceId, once ? 1 : 0, pl.syncMode === "synced");
    }
  }
  return new Map([...placed].map(([id, p]) => [id, p.pages > 1 || p.synced]));
}

/**
 * #1926 — every stored link of a scope, a chunk of pages at a time, with
 * the same findings as one scan of the whole scope (`reference-chunks.ts`
 * for the main line): what a check reads when no record serves it, with its
 * memory bounded by a chunk.
 */
export async function scanScopeChunked(
  tx: TransactionRunner,
  scope: ReferenceScope,
  chunkPages: number = REFERENCE_CHUNK_PAGES,
): Promise<ReferenceFinding[]> {
  const merged = new MergedRecords(await placedInstancesOf(tx, scope));
  for (let at = 0; at < scope.scanOrder.length; at += chunkPages) {
    const chunk = await loadChunk(tx, scope, scope.scanOrder.slice(at, at + chunkPages));
    merged.add(
      scanReferenceRecords({
        model: {
          ...scope.site,
          pageTemplates: chunk.pageTemplates,
          placements: [...chunk.placements.values()].flat(),
          instances: chunk.instances,
          pageData: chunk.pageData,
        },
        lookup: scope.lookup,
        targets: scope.targets,
        index: scope.index,
      }),
    );
  }
  return finishReferenceFindings(merged.records(), referencePageInfo(scope.targets));
}
