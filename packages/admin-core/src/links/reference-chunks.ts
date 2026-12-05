// SPDX-License-Identifier: MPL-2.0

/**
 * #1882 — the main line's reference check, scanned in chunks of pages.
 *
 * The check before every build (`buildReferenceGate`) read the whole site
 * into one model: every content instance with its link-bearing values,
 * every placement, every page with its properties and terms. At 3,620
 * pages that was 2.1 s and 700 MB more admin memory (the flow-budget job
 * at c4844a3e9); at 50,000 pages it would not fit the smallest admin at
 * all. A larger site is scanned in chunks of {@link REFERENCE_CHUNK_PAGES}
 * pages instead, so the check holds the targets of the whole site (id,
 * path, title, status per page), its design (modules, templates, layouts,
 * lists, list types, plugin values) and one chunk's content at a time. A
 * site that fits one chunk is read whole, as before.
 *
 * The findings are the whole scan's, exactly (the equality test in
 * `reference-chunks.integration.test.ts`). A chunk's scan
 * (`scanReferenceRecords`) gives the part of the whole site's records its
 * pages render: every issue is recorded per rendering page, and chunks
 * partition the pages. Records of chunks merge by issue identity. What a
 * finding says beyond its pages comes from its place, and for one kind of
 * place a chunk does not see all of it: a content instance's place is
 * "nested" unless the instance has a placement of its own somewhere, and
 * its fix is on the instance when the place renders on more than one page
 * or through a synced placement. So the content places of instances whose
 * pages can lie in more than one chunk are kept and added up across
 * chunks ({@link PlacedInstances}); every other place renders in one chunk
 * or reads the same in each.
 */

import { hasLinkResolveContributors, resolveLinkVariants } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { createSiteLinkIndex, type LinkTargetLookup, type PageUrlStyle } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { loadPageRows } from "../lists/pages-view.js";
import { loadLinkTargetLookup } from "./canonicalise.js";
import type { ActiveImportTargets } from "./import-targets.js";
import type { LinkTargetPage, LinkTargets } from "./link-targets.js";
import type { ReferencePlace } from "./reference-fix.js";
import {
  finishReferenceFindings,
  type ReferenceCheckEnv,
  type ReferenceFinding,
  type ReferenceScanRecords,
  referencePageInfo,
  type ScannedIssue,
  type ScannedPlace,
  scanReferenceRecords,
} from "./reference-integrity.js";
import {
  applyInstanceOverlay,
  type BranchOverlays,
  loadMainSiteReferenceSources,
  loadSourceInstances,
  loadSourcePlacements,
  pageDataOf,
  pageTemplatesOf,
  type SiteReferenceSources,
  type SourceInstance,
} from "./reference-sources.js";

/**
 * Pages one chunk scans: the model of a chunk is what the check holds at
 * once. Measured on the scale-gate fixture (searchVIU's shape, about 37
 * content instances per page): about 90 MB of admin heap per 1,000 pages,
 * so a chunk stays near 350 MB of a 2 GiB admin. Larger chunks read less:
 * every chunk walks the content instances' primary key for its ids (random
 * UUIDs, so a chunk's keys lie on every leaf), where one model reads the
 * table once in sequence.
 */
export const REFERENCE_CHUNK_PAGES = 4000;

/** One scan of the main line, as the gates and the check op read it. */
export interface MainReferenceScan {
  readonly findings: ReferenceFinding[];
  /** The link targets of the whole main line (paths, `pageIdForPath`). */
  readonly lookup: LinkTargetLookup & { readonly targets: LinkTargets };
}

/**
 * Every content instance that has a placement on a live main-line page,
 * and whether it is shared: placed on more than one page or synced. The
 * places of an instance that is placed once, unsynced, render on that one
 * page wherever else nothing nests it; where something does, its nested
 * places are kept across chunks.
 */
export type PlacedInstances = ReadonlyMap<string, boolean>;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Every UUID in `value`, lowercased: a superset of the instances it can nest. */
function uuidsIn(value: unknown, into: Set<string>): void {
  const text = JSON.stringify(value);
  if (text === undefined) return;
  for (const m of text.matchAll(UUID_RE)) into.add(m[0].toLowerCase());
}

/**
 * The instances `seeds` name and every instance those name, to any depth,
 * except the ones in `known`. Ids that name no live main-line instance (a
 * page, a medium) are asked once and dropped, so the result is a superset
 * of what the scan looks up: an instance it renders or checks for
 * existence (an embedded module) is never missing from the model.
 */
export async function loadInstanceClosure(
  tx: TransactionRunner,
  seeds: ReadonlySet<string>,
  known: ReadonlyMap<string, SourceInstance>,
  branch: { readonly id: string; readonly overlays: BranchOverlays } | null = null,
): Promise<Map<string, SourceInstance>> {
  const out = new Map<string, SourceInstance>();
  const asked = new Set<string>(known.keys());
  let wanted = [...seeds].filter((id) => !asked.has(id));
  while (wanted.length > 0) {
    for (const id of wanted) asked.add(id);
    const loaded = await loadSourceInstances(tx, branch?.id ?? null, wanted);
    // #1926 — on a branch, its pending states of the instances asked.
    if (branch) applyInstanceOverlay(branch.overlays, loaded, new Set(wanted));
    const next = new Set<string>();
    for (const [id, inst] of loaded) {
      out.set(id, inst);
      uuidsIn(inst.values, next);
    }
    wanted = [...next].filter((id) => !asked.has(id));
  }
  return out;
}

/**
 * The live main-line pages as link targets, and the order a check scans
 * them in. The targets are the rows `loadLinkTargets` gives the main line,
 * without the properties and terms of every page. The scan goes by
 * creation: a page's placements and content instances are mostly written
 * with it, so a chunk of pages created together reads rows that lie
 * together, and its index reads touch few heap pages.
 */
export async function loadMainPages(
  tx: TransactionRunner,
): Promise<{ targets: LinkTargetPage[]; scanOrder: string[] }> {
  // Pages created in one statement (an import, a bulk create) share their
  // created_at; their order in the heap is the order they were written in.
  const rows = (await tx.execute(sql`
    SELECT p.id::text AS id, p.current_path AS path, p.title, p.status,
           row_number() OVER (ORDER BY p.created_at, p.ctid)::int AS scan_rank
    FROM pages p
    WHERE p.chat_branch_id IS NULL AND p.deleted_at IS NULL
    ORDER BY p.current_path, p.id
  `)) as unknown as (LinkTargetPage & { scan_rank: number })[];
  const scanOrder = rows.map((r) => r.id);
  const rank = new Map(rows.map((r) => [r.id, r.scan_rank]));
  scanOrder.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
  return {
    targets: rows.map((r) => ({ id: r.id, path: r.path, title: r.title, status: r.status })),
    scanOrder,
  };
}

/** {@link PlacedInstances} of the main line: one pass over its placements. */
export async function loadPlacedInstances(tx: TransactionRunner): Promise<PlacedInstances> {
  const rows = (await tx.execute(sql`
    SELECT pm.content_instance_id::text AS id,
           (count(DISTINCT pm.page_id) > 1 OR bool_or(pm.sync_mode = 'synced')) AS shared
    FROM page_modules pm
    JOIN pages p ON p.id = pm.page_id AND p.deleted_at IS NULL AND p.chat_branch_id IS NULL
    -- A placement of a deleted module renders nothing (the scan skips it).
    JOIN modules m ON m.id = pm.module_id AND m.deleted_at IS NULL AND m.chat_branch_id IS NULL
    GROUP BY pm.content_instance_id
  `)) as unknown as { id: string | null; shared: boolean }[];
  // The placements without an instance (pre-v0.12) group under null.
  return new Map(rows.flatMap((r) => (r.id === null ? [] : [[r.id, r.shared] as const])));
}

/** The instance a content place belongs to (`content:<instance>:<field>`), else null. */
function contentInstanceOf(place: ReferencePlace): string | null {
  return place.kind === "content" ? place.contentInstanceId : null;
}

/**
 * Chunk records merged into the records of the pages they cover together.
 * Issues merge by identity (their pages are disjoint across chunks); a
 * place is kept when an issue names it or when it is the content place of
 * an instance whose pages can lie in several chunks, and kept places add
 * up their page counts.
 */
export class MergedRecords {
  private readonly issues = new Map<string, ScannedIssue & { readonly pages: Set<string> }>();
  private readonly places = new Map<string, ScannedPlace>();
  private blockOfChrome: ReadonlyMap<string, string> = new Map();

  constructor(private readonly placed: PlacedInstances) {}

  add(chunk: ReferenceScanRecords): void {
    this.blockOfChrome = chunk.blockOfChrome;
    const named = new Set<string>();
    for (const [key, issue] of chunk.issues) {
      named.add(issue.placeKey);
      const into = this.issues.get(key);
      if (into) for (const p of issue.pages) into.pages.add(p);
      else this.issues.set(key, { ...issue, pages: new Set(issue.pages) });
    }
    for (const [key, place] of chunk.places) {
      const into = this.places.get(key);
      if (into) this.places.set(key, mergePlaces(into, place));
      else if (named.has(key) || this.spansChunks(place)) this.places.set(key, place);
    }
  }

  /**
   * Whether a content place's pages can lie in another chunk too, so its
   * page count must add up: its instance is shared, or it is nested here
   * and the instance is also placed (on a page of another chunk, since a
   * placement makes the place top-level in its own chunk). Other places
   * either render in one chunk (a page's own content, its properties) or
   * read the same in every chunk that renders them (a module, layout,
   * template, list or plugin value).
   */
  private spansChunks(p: ScannedPlace): boolean {
    const instance = contentInstanceOf(p.place);
    if (instance === null) return false;
    const shared = this.placed.get(instance);
    if (shared === undefined) return false;
    return shared || (p.place.kind === "content" && p.place.nested);
  }

  /**
   * The merged records. A content place kept only from chunks where it was
   * nested, of an instance placed once (unsynced), misses its placement's
   * chunk, where it rendered top-level: it is not nested, and its pages are
   * that page and the ones kept (at least two, which is all a finding asks
   * of the count: more than one page means the fix is on the instance).
   */
  records(): ReferenceScanRecords {
    const places = new Map<string, ScannedPlace>();
    for (const [key, p] of this.places) {
      const instance = contentInstanceOf(p.place);
      const placedOnce = instance !== null && this.placed.get(instance) === false;
      places.set(
        key,
        placedOnce && p.place.kind === "content" && p.place.nested
          ? { ...p, place: { ...p.place, nested: false }, pageCount: p.pageCount + 1 }
          : p,
      );
    }
    return { issues: this.issues, places, blockOfChrome: this.blockOfChrome };
  }
}

/**
 * Two chunks' view of one place. A content place is nested only where its
 * instance has no placement of its own, and the place renders top-level
 * where it has one, so the merged place is nested only when both are.
 */
function mergePlaces(a: ScannedPlace, b: ScannedPlace): ScannedPlace {
  const place =
    a.place.kind === "content" && b.place.kind === "content" && a.place.nested && !b.place.nested
      ? b.place
      : a.place;
  return {
    place,
    pageCount: a.pageCount + b.pageCount,
    siteWide: a.siteWide || b.siteWide,
    synced: a.synced || b.synced,
  };
}

/** The instances the design renders wherever it renders: nested by module defaults, lists, plugin values. */
export function designInstanceSeeds(site: SiteReferenceSources): Set<string> {
  const seeds = new Set<string>();
  for (const m of site.modules.values()) uuidsIn(m.fields, seeds);
  for (const l of site.lists.values()) uuidsIn(l.items, seeds);
  for (const t of site.listTypes.values()) uuidsIn(t.def, seeds);
  for (const pv of site.plugins) uuidsIn(pv.value, seeds);
  return seeds;
}

/**
 * Check every stored link of the main line, a chunk of pages at a time,
 * and return the same findings as one scan of the whole site.
 *
 * @param opts.pluginScopeBranchId the scope plugins answer in (see
 *   `loadReferenceSources`); main when absent.
 * @param opts.chunkPages pages per chunk; {@link REFERENCE_CHUNK_PAGES}
 *   unless a test splits a small site.
 */
export async function scanMainReferences(
  tx: TransactionRunner,
  opts: {
    readonly env: ReferenceCheckEnv;
    readonly pageUrlStyle: PageUrlStyle;
    readonly importTargets: ActiveImportTargets | null;
    readonly pluginScopeBranchId?: string | null;
    readonly chunkPages?: number;
  },
): Promise<MainReferenceScan> {
  const chunkPages = opts.chunkPages ?? REFERENCE_CHUNK_PAGES;
  const pluginScope = opts.pluginScopeBranchId ?? null;
  const pages = await loadMainPages(tx);
  const lookup = await loadLinkTargetLookup(tx, null, [], opts.importTargets, {
    targetPages: pages.targets,
  });
  const pageVariants =
    lookup.targets.pages.length > 0 && hasLinkResolveContributors()
      ? await resolveLinkVariants(
          lookup.targets.pages.map((p) => p.id),
          { chatBranchId: pluginScope },
        )
      : undefined;
  const index = createSiteLinkIndex({
    pages: lookup.targets.pages,
    media: lookup.targets.media,
    env: opts.env,
    pageUrlStyle: opts.pageUrlStyle,
    ...(pageVariants ? { pageVariants } : {}),
  });
  const site = await loadMainSiteReferenceSources(tx, { pluginScopeBranchId: pluginScope });
  const scanInput = { lookup, targets: lookup.targets, index };
  const pageInfo = referencePageInfo(lookup.targets);

  // A site that fits one chunk is read whole, as before #1882: one
  // sequential read per table, and nothing to merge. Reading by id costs
  // index reads a sequential read does not (the content instances' keys are
  // random), so only a site too large for one model pays them.
  const pageIds = pages.scanOrder;
  if (pageIds.length <= chunkPages) {
    // The pages' properties and terms by id: the targets above were the
    // site's one read of its pages (#1594).
    const rows = await loadPageRows(tx, null, { ids: pageIds });
    const records = scanReferenceRecords({
      ...scanInput,
      model: {
        ...site,
        pageTemplates: pageTemplatesOf(rows),
        placements: await loadSourcePlacements(tx, null, null),
        instances: await loadSourceInstances(tx, null, null),
        pageData: pageDataOf(rows),
      },
    });
    return { findings: finishReferenceFindings(records, pageInfo), lookup };
  }

  const designInstances = await loadInstanceClosure(tx, designInstanceSeeds(site), new Map());
  const merged = new MergedRecords(await loadPlacedInstances(tx));
  for (let start = 0; start < pageIds.length; start += chunkPages) {
    const ids = pageIds.slice(start, start + chunkPages);
    const rows = await loadPageRows(tx, null, { ids });
    const placements = await loadSourcePlacements(tx, null, ids);
    const seeds = new Set<string>();
    for (const pl of placements) {
      if (pl.contentInstanceId !== null) seeds.add(pl.contentInstanceId.toLowerCase());
    }
    const own = await loadInstanceClosure(tx, seeds, designInstances);
    merged.add(
      scanReferenceRecords({
        ...scanInput,
        model: {
          ...site,
          pageTemplates: pageTemplatesOf(rows),
          placements,
          instances: new Map([...designInstances, ...own]),
          pageData: pageDataOf(rows),
        },
      }),
    );
  }
  return { findings: finishReferenceFindings(merged.records(), pageInfo), lookup };
}
