// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — a shard's render of one chunk: compose
 * every page, run the per-page passes, and hand back the files with what
 * each page gives the record (`docs/dev/stage-pipeline.md`).
 *
 * This is the generator's page loop (generate.ts: `composePage` and
 * `finishChunk`) over a chunk input instead of the database. The passes
 * are the generator's own; what they read comes from the run's bundle
 * ({@link SiteContext}) and the chunk. Nothing here reaches a database:
 * the one transaction handle the passes are given throws on use.
 *
 * What a build of every page gathered across its batches in one process
 * (the media it references, the output paths, the reports) is not gathered
 * here: each page's entries carry its part, and the coordinator assembles
 * them for every built page, rendered now or kept, exactly as a Stage that
 * keeps pages does (`build-record/site-files.ts`).
 */

import { createHash } from "node:crypto";
import { injectPluginAssets, PLUGIN_ASSETS_LEFT_OUT } from "@caelo-cms/plugin-host";
import {
  ChromeRenders,
  ComposeError,
  composePageWithLayout,
  LIST_QUERY_MAX_LIMIT,
  linkMarkersOf,
  type MarkupLeftOpen,
  type MediaRef,
  neutraliseSourceMarkers,
  type ObservedLinkResolution,
  PAGE_BODY_END,
  type PaginationRequest,
  type PartTiming,
  PhaseTimer,
  type PhaseTiming,
  pagedPath,
  type ReadKey,
  RenderReads,
  readKey,
  refusedReferenceImage,
  renderEveryPage,
  stripContentInstances,
} from "@caelo-cms/shared";
import { frameKeys } from "../build-record/build-plan.js";
import type { PageEntries, PageMediaRef } from "../build-record/entries.js";
import { pageCspFacts } from "../build-record/site-files.js";
import { BuildRefusal } from "../build-refusal.js";
import type { BodyDigests } from "../content-fingerprint.js";
import { ContentStates } from "../content-states.js";
import { type ContentTimes, contentTimeOf } from "../content-times.js";
import { applyContentVariants } from "../content-variants-pass.js";
import {
  builtPageOutputPath,
  type CrossVariantLink,
  chunkHtmlCharsOf,
  pageOutputPath,
  pluginMarkerHits,
  type UnpublishedLinkTarget,
} from "../generate.js";
import { MediaPass, mediaRenderFailure } from "../media-pass.js";
import { MinifyCache, minifyPageAssets } from "../minify-pass.js";
import {
  type ModuleDefinition,
  moduleDefinitionOf,
  nestedResourceOf,
} from "../module-definitions.js";
import {
  type LoadedNestedModules,
  nestedModulesOf,
  type RenderFailure,
  renderFailuresOf,
} from "../nested-modules-pass.js";
import {
  type ComposeBlock,
  composeBlocksOf,
  contentValuesOf,
  type PageRow,
} from "../page-batch.js";
import { PageScripts } from "../page-scripts-pass.js";
import {
  assertPaginationRenderable,
  followUpCollisionError,
  type TruncatedListReport,
} from "../pagination-pass.js";
import { rewritePreviewFontUrls } from "../preview-font-urls.js";
import { GENERATOR_MEMORY } from "../process-memory.js";
import { prepareSeoPass, type SeoBundleRow } from "../seo-pass.js";
import type { ChunkInput, ChunkPage } from "./formats.js";
import { instancesOf, NO_DATABASE, type SiteContext } from "./site-context.js";

/**
 * Heap a shard may fill beyond twice its live heap before it collects
 * (`ChunkRenderer`): a chunk's composing allocates about ten times its
 * HTML in short-lived strings, so this is a few pieces of work.
 */
const GC_SLACK_BYTES = 192 * 1024 * 1024;

/** One file a chunk's render wrote. */
export interface RenderedFile {
  readonly relPath: string;
  readonly content: string;
  readonly contentType?: string;
}

/** One page of a rendered chunk. */
export interface RenderedChunkPage {
  readonly pageId: string;
  readonly path: string;
  readonly title: string;
  /** Page 1 first, then the follow-up pages of a paginated overview. */
  readonly files: readonly (RenderedFile & { readonly followUp: boolean })[];
  readonly entries: PageEntries;
  readonly reads: {
    readonly keys: readonly string[];
    readonly pageSets: ReturnType<RenderReads["pageSets"]> | null;
    readonly clock: boolean;
  };
  /** Every reference its render resolved, with the outcome. */
  readonly links: readonly ObservedLinkResolution[];
  /** The spots it could not render. */
  readonly failures: readonly RenderFailure[];
}

/** What one chunk's render produced. */
export interface RenderedChunk {
  readonly pages: readonly RenderedChunkPage[];
  /** Files no single page owns: the page scripts the chunk's pages reference. */
  readonly shared: readonly RenderedFile[];
  readonly phases: readonly PhaseTiming[];
  /**
   * A module's definition as the chunk rendered with it: the bundle's, or
   * the chunk input's own where the module moved since the bundle was
   * read; undefined when the module is gone.
   */
  readonly moduleOf: (id: string) => ModuleDefinition | undefined;
}

/** One rendered page file, as every per-page pass rewrites it (generate.ts `BuiltPage`). */
interface BuiltPage {
  html: string;
  pageId: string;
  pageSlug: string;
  pageTitle: string;
  relPath: string;
  bodyDigests: BodyDigests | null;
  hasSourceRegions?: boolean;
  breadcrumbTrail: readonly string[] | null;
  listedPages: readonly string[];
  followUp?: { page: number; indexable: boolean };
  bodyEndInContent: boolean;
  markupLeftOpen: readonly MarkupLeftOpen[];
  scripts?: string[];
  mediaRefs?: MediaRef[];
}

/** The pages of a chunk composed since its last piece was written. */
interface Piece {
  readonly pages: BuiltPage[];
  readonly paginatedOverviews: { path: string; slug: string }[];
  pageCount: number;
  htmlChars: number;
}

const newPiece = (): Piece => ({ pages: [], paginatedOverviews: [], pageCount: 0, htmlChars: 0 });

/** The content hash a page file's record entry carries (generate.ts `fileHash`). */
export function fileHash(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("base64url").slice(0, 32);
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

/** Media references without repeats, in a stable order. */
function uniqueRefs(refs: readonly PageMediaRef[]): PageMediaRef[] {
  const seen = new Map<string, PageMediaRef>();
  for (const r of refs) seen.set(`${r.isSlug ? "s" : "i"}:${r.ref}:${r.variant}`, r);
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, r]) => r);
}

function nonEmpty<K extends string, T>(
  name: K,
  values: readonly T[] | undefined,
): { [P in K]?: readonly T[] } {
  return values && values.length > 0 ? ({ [name]: values } as { [P in K]: readonly T[] }) : {};
}

const emptyCsp = (): ReturnType<typeof pageCspFacts> => ({ o: {}, obj: [], h: [], ob: [], b: [] });

/**
 * The batch's nested modules as one page's render reads them: every module
 * and content instance it looks up lands in the page's record (#1878).
 */
function recordingNested(nested: LoadedNestedModules, reads: RenderReads): LoadedNestedModules {
  return {
    modules: nested.modules,
    contentInstanceIds: nested.contentInstanceIds,
    contentTimes: nested.contentTimes,
    getModule(id) {
      reads.key(readKey.module(id));
      return nested.getModule(id);
    },
    getContentInstance(id) {
      reads.key(readKey.instance(id));
      return nested.getContentInstance(id);
    },
  };
}

/** The render of one shard: what lasts from chunk to chunk. */
export class ChunkRenderer {
  readonly #ctx: SiteContext;
  readonly #media: MediaPass;
  readonly #minify = new MinifyCache();
  readonly #chunkHtmlChars: number;
  /** Every published page's path, for the follow-up collision check. */
  #publishedPaths: string[] | null = null;
  /** The heap in use after the last full collection; null before the first. */
  #liveAfterGc: number | null = null;

  constructor(ctx: SiteContext, env: Readonly<Record<string, string | undefined>> = process.env) {
    this.#ctx = ctx;
    this.#chunkHtmlChars = chunkHtmlCharsOf(env);
    this.#media = new MediaPass({
      source: ctx.media,
      buildDir: "/nonexistent-shard-build",
      mediaRoot: "/nonexistent-shard-media",
      settings: { cdnEnabled: false, threshold: 0 },
      // A shard has no media store: it names files by their stored digests.
      delivery: "listed",
      // #1600 — a Stage ships a reference nothing answers and reports it.
      unresolved: "report",
    });
  }

  /**
   * A full collection when the heap has grown enough since the last one.
   *
   * The generator collects after every chunk (#1271): what a chunk held is
   * garbage then, and the engine grows its heap with the allocation rate.
   * But a full collection walks the live heap, and a shard's live heap
   * holds the run's bundle, which grows with the site: at 50,000 pages a
   * collection per chunk was 17 % of the build (146 s). So a shard
   * collects when its heap is twice what the last collection left plus
   * {@link GC_SLACK_BYTES}: the work stays a fixed share of what was
   * allocated, whatever the site's size, and the heap stays within a
   * small multiple of what is live.
   */
  #collectWhenDue(): void {
    const used = process.memoryUsage().heapUsed;
    if (this.#liveAfterGc !== null && used < this.#liveAfterGc * 2 + GC_SLACK_BYTES) return;
    Bun.gc(true);
    this.#liveAfterGc = process.memoryUsage().heapUsed;
  }

  /** The run's render context. */
  get context(): SiteContext {
    return this.#ctx;
  }

  /** Render one chunk. */
  async render(input: ChunkInput): Promise<RenderedChunk> {
    const ctx = this.#ctx;
    const { site } = ctx;
    const timer = PhaseTimer.withMemory({ readings: GENERATOR_MEMORY });
    const parts = new Map<string, PartTiming>();
    try {
      const rendered: RenderedChunkPage[] = [];
      const shared = new Map<string, RenderedFile>();
      const batch = loadedBatchOf(ctx, input);
      const contentStates = ContentStates.fromRecord({
        base: site.live.base,
        live: ctx.live,
        publishAt: site.publishAt,
        latestLiveAt: site.live.latestLiveAt,
      });
      const pageUrlStyle = site.target.pageUrlStyle;
      const rows: PageRow[] = input.pages.map(pageRowOf);
      const rowOf = new Map(rows.map((p) => [p.page_id, p]));
      const seo = await prepareSeoPass({
        tx: NO_DATABASE,
        plugins: ctx.plugins,
        addressKeysOf: async () => new Map(),
        media: this.#media,
        pageIds: rows.map((p) => p.page_id),
        rows: input.pages.map((p) => p.seo as unknown as SeoBundleRow),
        settings: ctx.seoSettings,
        pageUrlStyle,
        notFoundPageId: site.notFoundPageId,
        siteShareImageAssetId: site.theme?.social_share_media_id ?? null,
        contentStates,
        pageDates: {
          firstPublishedAt: (pageId) => ctx.listData.pages.get(pageId)?.firstPublishedAt ?? null,
          formatDate: ctx.formatDate,
        },
        feed: ctx.feed,
        // A crumb of a built page outside this chunk: its short title and
        // public URL, as the chunk that renders it names it.
        keptCrumbs: async (ids) => {
          const out = new Map<string, { name: string; url: string }>();
          for (const id of ids) {
            const face = ctx.face(id);
            const url = ctx.publicUrlOf(id);
            if (face?.published && url !== undefined) out.set(id, { name: face.shortTitle, url });
          }
          return out;
        },
      });
      const renderFailures: RenderFailure[] = [...seo.renderFailures];
      const unpublishedLinkTargets: UnpublishedLinkTarget[] = [];
      const crossVariantLinks: CrossVariantLink[] = [];
      const truncatedLists: TruncatedListReport[] = [];
      const pageReads = new Map<string, RenderReads>();
      const pageLinks = new Map<string, ObservedLinkResolution[]>();
      const outputPathOf = (p: PageRow): string =>
        builtPageOutputPath(
          { pageId: p.page_id, currentPath: p.current_path },
          site.notFoundPageId,
          pageUrlStyle,
        );
      const chromeVariant = (pageId: string): string =>
        JSON.stringify([
          ctx.listData.pageVariants?.get(pageId)?.variant ?? null,
          ctx.linkIndex.variantOf(pageId),
        ]);
      const chromeRenders = new ChromeRenders();

      const composePage = (page: PageRow, piece: Piece): void => {
        const { pages, paginatedOverviews } = piece;
        const composeInput = batch.composeInputs.get(page.page_id);
        if (!composeInput) return;
        const { blocks, layoutBlocks } = composeInput;
        const template = ctx.templates.get(page.template_id);
        const layout = ctx.layouts.get(page.layout_id);
        if (!template || !layout) {
          throw new Error(
            `static-generator: page slug=${page.slug}: its template or layout was not loaded`,
          );
        }
        const reads = new RenderReads();
        pageReads.set(page.page_id, reads);
        const links: ObservedLinkResolution[] = [];
        pageLinks.set(page.page_id, links);
        const nestedModules = recordingNested(batch.nestedModules, reads);
        for (const key of frameKeys({
          pageId: page.page_id,
          templateId: page.template_id,
          layoutId: page.layout_id,
          group: ctx.listData.pageVariants?.get(page.page_id)?.group ?? null,
        })) {
          reads.key(key);
        }
        for (const b of blocks) {
          for (const m of b.modules) {
            reads.key(readKey.module(m.moduleId));
            const instance = m.contentInstanceId ?? m.sourceInstanceId;
            if (instance) reads.key(readKey.instance(instance));
          }
        }
        for (const b of layoutBlocks)
          for (const m of b.modules) reads.key(readKey.module(m.moduleId));
        const renderAt = (pagination?: PaginationRequest) => {
          const linkResolver = ctx.linkIndex.forPage(page.page_id, reads);
          const lists = ctx.listContext.forPage(page.page_id, {
            linkResolver,
            pluginSources: {},
            pageUrlStyle,
            ...(pagination ? { pagination } : {}),
            reads,
          });
          try {
            const composed = composePageWithLayout({
              templateHtml: template.html,
              templateCss: template.css,
              blocks,
              theme: ctx.theme,
              fonts: ctx.fonts,
              layoutHtml: layout.html,
              layoutCss: layout.css,
              layoutBlocks,
              layoutSlug: layout.slug,
              lists,
              deferredModules: {},
              nestedModules,
              linkResolver,
              stampContentInstances: false,
              markParts: false,
              markBodyEnd: true,
              chrome: { renders: chromeRenders, variant: chromeVariant(page.page_id) },
              reads,
            });
            return {
              composed: { ...composed, html: neutraliseSourceMarkers(composed.html) },
              regionsShown: false,
              lists,
              linkResolver,
            };
          } catch (e) {
            if (e instanceof ComposeError) {
              throw new Error(`static-generator: page slug=${page.slug}: ${e.message}`);
            }
            throw e;
          }
        };
        const renders = renderEveryPage(renderAt);
        const pagination = renders[0]?.lists.pagination() ?? null;
        assertPaginationRenderable(page, pagination, site.notFoundPageId);
        if (renders.length > 1)
          paginatedOverviews.push({ path: page.current_path, slug: page.slug });

        const seenTargets = new Set<string>();
        const seenCrossVariant = new Set<string>();
        renders.forEach(({ composed, regionsShown, lists, linkResolver }, index) => {
          const n = index + 1;
          pages.push({
            html: composed.html,
            pageId: page.page_id,
            pageSlug: page.slug,
            pageTitle: page.title,
            bodyDigests:
              n === 1
                ? ctx.bodyDigestsOf(stripContentInstances(composed.contentHtml), regionsShown)
                : null,
            hasSourceRegions: regionsShown,
            relPath:
              n === 1
                ? outputPathOf(page)
                : pageOutputPath(pagedPath(page.current_path, n), pageUrlStyle),
            breadcrumbTrail: lists.breadcrumbTrail(),
            bodyEndInContent: true,
            markupLeftOpen: composed.markupLeftOpen,
            listedPages: lists.listedPages(),
            ...(n > 1 && pagination
              ? { followUp: { page: n, indexable: pagination.followUps === "index" } }
              : {}),
          });
          piece.htmlChars += composed.html.length;
          renderFailures.push(
            ...renderFailuresOf(
              {
                pageId: page.page_id,
                pageSlug: n === 1 ? page.slug : `${page.slug} (page ${n})`,
                pageTitle: page.title,
                pagePath: page.current_path,
                html: composed.html,
                moduleFailures: composed.moduleFailures,
                layoutLinkMarkers: linkMarkersOf(composed.missingSlots),
                markupLeftOpen: composed.markupLeftOpen,
              },
              (pageId) => {
                const path = ctx.linkIndex.pathOf(pageId);
                return path === null
                  ? null
                  : { pageId, path, title: ctx.linkIndex.titleOf(pageId) ?? path };
              },
            ),
          );
          links.push(...linkResolver.observed);
          for (const o of linkResolver.observed) {
            if (o.resolution.status === "no-variant" && o.resolution.staged !== null) {
              const { pageId: targetPageId, url: targetUrl } = o.resolution.staged;
              if (seenCrossVariant.has(targetPageId)) continue;
              seenCrossVariant.add(targetPageId);
              crossVariantLinks.push({
                pageId: page.page_id,
                pagePath: page.current_path,
                targetPageId,
                targetUrl,
                variant: o.resolution.variant,
              });
              continue;
            }
            if (o.resolution.status !== "unpublished") continue;
            const targetPageId = o.resolution.pageId;
            if (seenTargets.has(targetPageId)) continue;
            seenTargets.add(targetPageId);
            unpublishedLinkTargets.push({
              pageSlug: page.slug,
              pagePath: page.current_path,
              targetPageId,
              targetUrl: o.resolution.url,
            });
          }
        });
        for (const cut of renders[0]?.lists.truncatedLists() ?? []) {
          // #1257 — a list cut by the query cap (not a chosen teaser limit).
          if (cut.limit < LIST_QUERY_MAX_LIMIT) continue;
          truncatedLists.push({ pageSlug: page.slug, pagePath: page.current_path, ...cut });
        }
      };

      const finishPiece = async (piece: Piece): Promise<void> => {
        const { pages, paginatedOverviews } = piece;
        // #1257 — a page where an overview puts its follow-up pages.
        if (paginatedOverviews.length > 0) {
          this.#publishedPaths ??= ctx.pages.filter((p) => p.published).map((p) => p.path);
          const collision = followUpCollisionError(paginatedOverviews, this.#publishedPaths);
          if (collision !== null) throw new BuildRefusal(collision);
        }
        const pagePathOf = (pageId: string): string | undefined =>
          ctx.linkIndex.pathOf(pageId) ?? undefined;

        await timer.measure(parts, "media", async () => {
          rewritePreviewFontUrls(pages, ctx.shippedFonts);
          const pageFailures = (await this.#media.rewritePages(pages)).map((u) =>
            mediaRenderFailure(u, pagePathOf(u.page.pageId)),
          );
          renderFailures.push(...pageFailures);
        });
        renderFailures.push(...(await timer.measure(parts, "seo", () => seo.apply(pages))));
        const imagesOf = new Map<string, ReadKey[]>();
        for (const p of pages) {
          const keys = imagesOf.get(p.pageId) ?? [];
          for (const r of p.mediaRefs ?? []) {
            const asset = r.isSlug ? this.#media.assetIdOf(r.ref) : r.ref;
            if (asset !== null) keys.push(readKey.media(asset));
          }
          imagesOf.set(p.pageId, keys);
        }
        seo.recordStates(pages, (pageId, ownRowsAt) =>
          contentTimeOf(
            ownRowsAt,
            [...(pageReads.get(pageId)?.keys() ?? []), ...(imagesOf.get(pageId) ?? [])],
            [...ctx.siteTimes, batch.contentTimes],
          ),
        );
        const seoEntries = await seo.entriesOf(pages);
        await timer.measure(parts, "plugin-assets", () => {
          for (const p of pages) {
            const injected = injectPluginAssets(p.html, [], "linked", {
              mark: PAGE_BODY_END,
              inContent: p.bodyEndInContent,
            });
            p.html = injected.html;
            if (!injected.leftOut) continue;
            renderFailures.push({
              pageId: p.pageId,
              pageTitle: p.pageTitle,
              pagePath: pagePathOf(p.pageId) ?? `/${p.relPath}`,
              blockName: null,
              moduleSlug: null,
              field: null,
              reason: PLUGIN_ASSETS_LEFT_OUT,
              target: null,
              ...(p.markupLeftOpen.length > 0 ? { markupLeftOpen: p.markupLeftOpen } : {}),
              line: `page "${p.pageSlug}": the plugins' scripts and data were left out — a part of the page leaves markup open before the end of its body`,
            });
          }
          // #605, #1604 — a plugin list-source section that survived
          // composition ships as the preview shows it and is reported.
          for (const hit of pluginMarkerHits(pages, site.pluginListNames)) {
            renderFailures.push(
              ...hit.names.map((name) => ({
                pageId: hit.page.pageId,
                pageTitle: hit.page.pageTitle,
                pagePath: pagePathOf(hit.page.pageId) ?? `/${hit.page.relPath}`,
                blockName: null,
                moduleSlug: null,
                field: null,
                reason: `plugin-list-unavailable:${name}`,
                target: null,
                line: `page "${hit.page.pageSlug}": plugin data list "${name}" — the plugin that offers it is not running`,
              })),
            );
          }
        });
        await timer.measure(parts, "minify", () => minifyPageAssets(pages, this.#minify));
        // A script file is in the pack of every chunk whose pages name it.
        const scripts = new PageScripts(async (relPath, content) => {
          shared.set(relPath, { relPath, content });
        });
        await timer.measure(parts, "page-scripts", () => scripts.externalize(pages));
        const cspOf = new Map<BuiltPage, ReturnType<typeof pageCspFacts>>();
        await timer.measure(parts, "csp-scan", () => {
          for (const p of pages)
            cspOf.set(p, pageCspFacts(ctx.seoSettings.siteBaseUrl, p.html, `/${p.relPath}`));
        });
        await timer.measure(parts, "record", () => {
          const failuresOf = groupBy(renderFailures, (f) => f.pageId);
          for (const [pageId, files] of groupBy(pages, (p) => p.pageId)) {
            const first = files.find((p) => !p.followUp) ?? files[0];
            const row = rowOf.get(pageId);
            if (!first || !row) continue;
            const seoEntry = seoEntries.get(pageId);
            const entries: PageEntries = {
              slug: row.slug,
              path: row.current_path,
              url: seoEntry?.url ?? seo.publicUrl(pageId),
              outputPath: first.relPath,
              ...(files.length > 1
                ? { followUps: files.filter((f) => f !== first).map((f) => f.relPath) }
                : {}),
              ...(seoEntry?.state ? { state: seoEntry.state } : {}),
              ...(seoEntry?.sitemap
                ? { sitemap: seoEntry.sitemap, sitemapImages: seoEntry.sitemapImages === true }
                : {}),
              ...(seoEntry?.news ? { news: seoEntry.news } : {}),
              ...(seoEntry?.video ? { video: seoEntry.video } : {}),
              ...(seoEntry?.llms ? { llms: seoEntry.llms } : {}),
              ...(seoEntry?.ogImage ? { ogImage: seoEntry.ogImage } : {}),
              ...(seoEntry?.assets ? { assets: seoEntry.assets } : {}),
              media: uniqueRefs(
                files
                  .flatMap((f) => f.mediaRefs ?? [])
                  .map((r) => ({ ref: r.ref, isSlug: r.isSlug, variant: r.variant })),
              ),
              scripts: [...new Set(files.flatMap((f) => f.scripts ?? []))].sort(),
              csp: files.map((f) => ({ path: `/${f.relPath}`, facts: cspOf.get(f) ?? emptyCsp() })),
              ...nonEmpty("failures", failuresOf.get(pageId)),
              ...nonEmpty(
                "unpublishedLinks",
                unpublishedLinkTargets.filter((l) => l.pagePath === row.current_path),
              ),
              ...nonEmpty(
                "crossVariantLinks",
                crossVariantLinks.filter((l) => l.pageId === pageId),
              ),
              ...nonEmpty(
                "truncatedLists",
                truncatedLists.filter((l) => l.pagePath === row.current_path),
              ),
            };
            const reads = pageReads.get(pageId);
            if (!reads) throw new Error(`static-generator: page ${pageId} has no read record`);
            for (const ref of entries.media) {
              if (ref.isSlug) reads.key(readKey.mediaSlug(ref.ref));
              const asset = ref.isSlug ? this.#media.assetIdOf(ref.ref) : ref.ref;
              if (asset !== null) reads.key(readKey.media(asset));
            }
            for (const key of seoEntry?.readKeys ?? []) reads.key(key);
            for (const f of failuresOf.get(pageId) ?? []) {
              const image = refusedReferenceImage(f.reason);
              if (image !== null) reads.key(readKey.media(image));
            }
            if (entries.news) reads.clock();
            rendered.push({
              pageId,
              path: row.current_path,
              title: row.title,
              files: [first, ...files.filter((f) => f !== first)].map((f) => ({
                relPath: f.relPath,
                content: f.html,
                followUp: f.followUp !== undefined,
                ...(pageUrlStyle === "no-extension" && !f.relPath.endsWith(".html")
                  ? { contentType: "text/html; charset=utf-8" }
                  : {}),
              })),
              entries,
              reads: {
                keys: reads.keys(),
                pageSets: reads.pageSets().length > 0 ? reads.pageSets() : null,
                clock: reads.readsClock() || entries.state?.changedAt === contentStates.publishAt,
              },
              links: pageLinks.get(pageId) ?? [],
              failures: failuresOf.get(pageId) ?? [],
            });
          }
        });
        for (const p of pages) {
          pageReads.delete(p.pageId);
          pageLinks.delete(p.pageId);
        }
        await timer.measure(parts, "gc", () => this.#collectWhenDue());
      };

      let piece = newPiece();
      for (const page of rows) {
        piece.pageCount += 1;
        await timer.measure(parts, "compose", () => composePage(page, piece));
        if (piece.htmlChars >= this.#chunkHtmlChars) {
          await finishPiece(piece);
          piece = newPiece();
        }
      }
      if (piece.pageCount > 0) await finishPiece(piece);
      timer.lapParts(parts, "chunk");
      // In the input's page order, whatever order the pieces finished in.
      const order = new Map(rows.map((p, i) => [p.page_id, i]));
      rendered.sort((a, b) => (order.get(a.pageId) ?? 0) - (order.get(b.pageId) ?? 0));
      return {
        pages: rendered,
        shared: [...shared.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : 1)),
        phases: timer.phases(),
        moduleOf: batch.definitionOf,
      };
    } finally {
      timer.close();
    }
  }
}

/** A chunk page as the generator's page row. */
function pageRowOf(p: ChunkPage): PageRow {
  return {
    page_id: p.id,
    slug: p.slug,
    current_path: p.path,
    title: p.title,
    status: p.status,
    template_id: p.templateId,
    layout_id: p.layoutId,
  };
}

/** What a chunk's pages compose from (page-batch.ts `LoadedBatch`), over the chunk input. */
function loadedBatchOf(
  ctx: SiteContext,
  input: ChunkInput,
): {
  readonly composeInputs: ReadonlyMap<
    string,
    {
      blocks: ComposeBlock[];
      layoutBlocks: ReturnType<typeof applyContentVariants>["layoutBlocks"];
    }
  >;
  readonly nestedModules: LoadedNestedModules;
  readonly contentTimes: ContentTimes;
  /** A module's definition as the chunk renders with it; undefined: gone. */
  readonly definitionOf: (id: string) => ModuleDefinition | undefined;
} {
  // The chunk's definitions over the bundle's: a module that moved since the
  // bundle was read renders at the version its placements were read with.
  const overrides = new Map(input.modules.map((row) => [row.id, moduleDefinitionOf(row)]));
  const gone = new Set(input.gone);
  const definitionOf = (id: string): ModuleDefinition | undefined =>
    gone.has(id) ? undefined : (overrides.get(id) ?? ctx.definitions.get(id));
  const chunk = instancesOf(input.instances);
  const times = new Map<ReadKey, number>(chunk.times);
  for (const def of ctx.definitions.values())
    times.set(readKey.module(def.moduleId), def.updatedAt);
  for (const def of overrides.values()) times.set(readKey.module(def.moduleId), def.updatedAt);
  const noLayoutModules = new Map<string, never[]>();
  const composeInputs = new Map<
    string,
    {
      blocks: ComposeBlock[];
      layoutBlocks: ReturnType<typeof applyContentVariants>["layoutBlocks"];
    }
  >();
  for (const page of input.pages) {
    const rows = page.placements.flatMap((pl) => {
      // A content object holds every placement of a page; one whose module
      // is no main-line module (deleted, or of a chat) is not placed, as
      // the generator's read leaves it out.
      const module = definitionOf(pl.m);
      if (module === undefined) return [];
      times.set(readKey.instance(pl.i), Date.parse(pl.u));
      return [
        {
          block_name: pl.b,
          position: pl.p,
          module_id: pl.m,
          module,
          content_instance_id: pl.i,
          nosnippet: pl.n,
          values: contentValuesOf(pl.v),
        },
      ];
    });
    const applied = applyContentVariants(
      page.id,
      ctx.layoutModulesByLayout.get(page.layoutId) ?? noLayoutModules,
      rows,
      new Map(),
      new Map(),
    );
    composeInputs.set(page.id, {
      blocks: composeBlocksOf(rows),
      layoutBlocks: applied.layoutBlocks,
    });
  }
  const instances = new Map([...ctx.sharedInstances, ...chunk.instances]);
  const resources = new Map<string, ReturnType<typeof nestedResourceOf>>();
  const nested = nestedModulesOf(resources, instances, times);
  return {
    composeInputs,
    definitionOf,
    // A nested module's code comes from the definitions, looked up as it is asked.
    nestedModules: {
      ...nested,
      getModule: (id) => {
        const def = definitionOf(id);
        return def ? nestedResourceOf(def) : null;
      },
    },
    contentTimes: times,
  };
}
