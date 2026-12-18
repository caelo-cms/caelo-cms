// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — everything a render reads of the site,
 * built from a run's bundle (`site-inputs.ts`) and nothing else.
 *
 * A shard builds one for its run; the coordinator builds the same one for
 * what it assembles across pages. The objects are the generator's own
 * (list render data, link index, live record, module definitions), each
 * made from rows already read, so a page renders here as it renders in a
 * build that reads the database itself.
 */

import type { BuildPluginServices } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import {
  type ComposeFonts,
  type ComposeTheme,
  createListRenderContext,
  hasPageUpdatedToken,
  type LinkIndexMedia,
  type LinkIndexPage,
  type ListRenderContext,
  makeDateFormatter,
  type NestedContentInstanceResource,
  type ReadKey,
  readKey,
  resolveCanonicalUrl,
  type SiteSeoSettings,
  setPageUpdatedDates,
  siteFeedLink,
} from "@caelo-cms/shared";
import { type BodyDigests, bodyContentDigests } from "../content-fingerprint.js";
import type { LiveState } from "../content-states.js";
import type { ContentTimes } from "../content-times.js";
import { type BuildLinkIndex, buildLinkIndexOf } from "../link-index.js";
import { assembleListRenderDataFrom, type LoadedListRenderData } from "../list-data.js";
import { type MediaVariantRow, type MediaVariantSource, shareImageRank } from "../media-pass.js";
import { type ModuleDefinition, moduleDefinitionOf } from "../module-definitions.js";
import type { LayoutModule } from "../page-batch.js";
import {
  type BuildLayouts,
  type BuildTemplates,
  composeThemeOf,
  layoutModulesOf,
} from "../site-reads.js";
import type { PageTypeSeo } from "./content.js";
import type { ChunkInstance } from "./content-format.js";
import { noPluginServices } from "./no-plugins.js";
import {
  listRenderBaseOf,
  listRenderSourcesOf,
  type MediaRow,
  type PageFaceRow,
  type SiteSegment,
} from "./site-inputs.js";

/**
 * The targets a render may link to, and what else it may read of another
 * page: one lookup, so where the rows come from can change without
 * touching the renderer (a run-wide table today).
 */
export interface LinkTargets {
  page(id: string): (LinkIndexPage & { readonly title: string }) | undefined;
  media(id: string): LinkIndexMedia | undefined;
}

/** A transaction handle for code that must never read: every statement throws. */
export const NO_DATABASE: TransactionRunner = {
  execute: () => {
    throw new Error(
      "a Stage pipeline shard has no database: the render reached for a statement (a Caelo bug)",
    );
  },
} as unknown as TransactionRunner;

/** The render context of one run. */
export interface SiteContext {
  readonly site: SiteSegment;
  readonly seoSettings: SiteSeoSettings;
  readonly feed: ReturnType<typeof siteFeedLink>;
  readonly plugins: BuildPluginServices;
  readonly listData: LoadedListRenderData;
  readonly listContext: ListRenderContext;
  readonly linkIndex: BuildLinkIndex;
  readonly targets: LinkTargets;
  readonly templates: BuildTemplates;
  readonly layouts: BuildLayouts;
  readonly layoutModulesByLayout: ReadonlyMap<string, Map<string, LayoutModule[]>>;
  readonly theme: ComposeTheme | undefined;
  readonly fonts: ComposeFonts | undefined;
  /** The font files the run ships under `_assets/fonts/`, by relative path. */
  readonly shippedFonts: ReadonlySet<string>;
  /** The bundle's module definitions, by id. */
  readonly definitions: ReadonlyMap<string, ModuleDefinition>;
  /** The instances the layouts' modules and shared list entries embed. */
  readonly sharedInstances: ReadonlyMap<string, NestedContentInstanceResource>;
  /** What each page type adds to a page's SEO row (`content.ts`). */
  readonly pageTypeSeo: ReadonlyMap<string, PageTypeSeo>;
  /** The dates of the site's rows, the chrome's modules and the shared instances. */
  readonly siteTimes: readonly ContentTimes[];
  readonly media: MediaVariantSource;
  /** A media asset's row, by slug and by id. */
  readonly mediaRow: (ref: string) => MediaRow | undefined;
  /** Every live main-line page's face, in page-id order. */
  readonly pages: readonly PageFaceRow[];
  /** A page's face, by id. */
  readonly face: (pageId: string) => PageFaceRow | undefined;
  /** The live record as the run started from it. */
  readonly live: ReadonlyMap<string, LiveState>;
  /** A page's public URL: its canonical. */
  readonly publicUrlOf: (pageId: string) => string | undefined;
  readonly formatDate: (iso: string) => string;
  /** The digests of what a page's own body shows (docs/dev/search-engine-feed.md). */
  readonly bodyDigestsOf: (body: string, regionsShown: boolean) => BodyDigests;
}

/** The media table as the media pass reads variants from it. */
export function tableMediaSource(media: readonly MediaRow[]): {
  readonly source: MediaVariantSource;
  readonly row: (ref: string) => MediaRow | undefined;
} {
  const bySlug = new Map(media.map((m) => [m.slug, m]));
  const byId = new Map(media.map((m) => [m.id, m]));
  const rowsOf = (m: MediaRow, ref: string): MediaVariantRow[] =>
    m.variants.map((v) => ({
      asset_id: m.id,
      slug: m.slug,
      original_name: m.originalName,
      source_kind: m.sourceKind,
      source_detail: m.sourceDetail,
      variant: v.variant,
      format: v.format,
      width: v.width,
      storage_key: v.storageKey,
      size_bytes: v.size,
      usage_count: m.usageCount,
      visibility: m.visibility,
      content_sha256: v.sha,
      gzip_sha256: v.gzipSha,
      gzip_size: v.gzipSize,
      digest_profile: v.profile,
      ref,
    }));
  return {
    row: (ref) => bySlug.get(ref) ?? byId.get(ref),
    source: {
      bySlugs: async (slugs) =>
        slugs.flatMap((slug) => {
          const m = bySlug.get(slug);
          return m ? rowsOf(m, slug) : [];
        }),
      byIds: async (ids) =>
        ids.flatMap((id) => {
          const m = byId.get(id);
          return m ? rowsOf(m, id) : [];
        }),
      ogImage: async (assetId) => {
        const m = byId.get(assetId);
        if (!m) return undefined;
        // The first of the best rank, the variants in name order (as the
        // table carries them): one pick whatever order they were read in.
        return rowsOf(m, m.slug).sort((a, b) => shareImageRank(a) - shareImageRank(b))[0];
      },
    },
  };
}

/** Build the render context of a run from its bundle. */
export function siteContextOf(bundle: {
  readonly site: SiteSegment;
  readonly pages: readonly PageFaceRow[];
  readonly media: readonly MediaRow[];
}): SiteContext {
  const { site, pages, media } = bundle;
  const seoSettings = site.seoSettings;
  const listData = assembleListRenderDataFrom(
    listRenderSourcesOf(site, pages),
    listRenderBaseOf(pages, media, site),
  );
  const faces = new Map(pages.map((p) => [p.id, p]));
  const mediaById = new Map(media.map((m) => [m.id, m]));
  const targets: LinkTargets = {
    page: (id) => {
      const p = faces.get(id);
      return p ? { id: p.id, path: p.path, status: p.status, title: p.title } : undefined;
    },
    media: (id) => {
      const m = mediaById.get(id);
      return m ? { id: m.id, slug: m.slug } : undefined;
    },
  };
  const linkIndex = buildLinkIndexOf({
    pages: pages.map((p) => ({ id: p.id, path: p.path, status: p.status, title: p.title })),
    media: media.map((m) => ({ id: m.id, slug: m.slug })),
    targetEnv: site.target.env,
    pageUrlStyle: site.target.pageUrlStyle,
  });
  const { layoutModulesByLayout, layoutModuleTimes } = layoutModulesOf(site.layoutModules);
  const definitions = new Map(
    site.modules.map((row) => [row.id, moduleDefinitionOf(row)] as const),
  );
  const shared = instancesOf(site.listInstances);
  const plugins = noPluginServices(site);
  const table = tableMediaSource(media);
  const formatDate = makeDateFormatter(listData.siteLanguage);
  const live = new Map<string, LiveState>();
  for (const p of pages) if (p.live !== null) live.set(p.id, p.live);
  return {
    site,
    seoSettings,
    feed: siteFeedLink(seoSettings.feedEnabled, seoSettings.siteBaseUrl),
    plugins,
    listData,
    listContext: createListRenderContext(listData, { dormantPluginSources: site.dormantSources }),
    linkIndex,
    targets,
    templates: new Map(site.templates),
    layouts: new Map(site.layouts),
    layoutModulesByLayout,
    theme: site.theme === null ? undefined : composeThemeOf(site.theme),
    fonts: site.fonts === null ? undefined : { css: site.fonts.css, preloads: site.fonts.preloads },
    shippedFonts: new Set(site.fonts?.shipped ?? []),
    definitions,
    sharedInstances: shared.instances,
    pageTypeSeo: new Map(Object.entries(site.pageTypeSeo)),
    siteTimes: [new Map(site.contentTimes) as ContentTimes, layoutModuleTimes, shared.times],
    media: table.source,
    mediaRow: table.row,
    pages,
    face: (pageId) => faces.get(pageId),
    live,
    publicUrlOf: (pageId) => {
      const p = faces.get(pageId);
      return p
        ? resolveCanonicalUrl({
            siteBaseUrl: seoSettings.siteBaseUrl,
            pagePath: p.path,
            override: p.canonical,
            pageUrlStyle: site.target.pageUrlStyle,
            host: null,
          })
        : undefined;
    },
    formatDate,
    // #1900 — a body's digests. Fingerprint version 1 saw `{{page.updated_at}}`
    // as the page row's date, so a body that shows one is read that way once
    // more for it: a page whose live row is of version 1 stays unchanged.
    bodyDigestsOf: (body, regionsShown) =>
      bodyContentDigests(
        body,
        hasPageUpdatedToken(body)
          ? setPageUpdatedDates(
              body,
              (id) => {
                const row = listData.pages.get(id);
                if (!row)
                  throw new Error(
                    `a body shows the updated date of page ${id}, which the build does not know`,
                  );
                return row.updatedAt;
              },
              formatDate,
            )
          : body,
        regionsShown,
      ),
  };
}

/** Chunk or bundle instances as the nested renderer takes them, with their dates. */
export function instancesOf(rows: Readonly<Record<string, ChunkInstance>>): {
  readonly instances: Map<string, NestedContentInstanceResource>;
  readonly times: Map<ReadKey, number>;
} {
  const instances = new Map<string, NestedContentInstanceResource>();
  const times = new Map<ReadKey, number>();
  for (const [id, row] of Object.entries(rows)) {
    instances.set(id, { id, moduleId: row.m, values: row.v ?? {}, deletedAt: null });
    times.set(readKey.instance(id), Date.parse(row.u));
  }
  return { instances, times };
}
