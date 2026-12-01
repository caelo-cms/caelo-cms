// SPDX-License-Identifier: MPL-2.0

/**
 * P8 — static-generator SEO pass.
 *
 *  - Per-page <head> rewriter — injects meta description, canonical,
 *    Open Graph, Twitter card, and JSON-LD WebPage. hreflang returns
 *    as a head contribution from the international-site plugin (#398).
 *  - sitemap.xml writer — flat list of every published non-noindex
 *    page, with lastmod/changefreq/priority. `lastmod` is the date what
 *    the page shows last changed live: every indexable page is recorded
 *    in the build's {@link ContentStates}, which also feed `/feed.xml`
 *    (docs/dev/search-engine-feed.md).
 *  - robots.txt extension — adds the Owner's rules (#1706) and the
 *    `Sitemap:` lines in production.
 *
 * Environment-independent on purpose: a staging build is byte-for-byte
 * what "Publish live" ships to production (deploy.promote copies it),
 * so nothing here may depend on the target's `robotsDefault`. The page
 * `<meta name="robots">` carries ONLY the page's own SEO setting, and
 * the sitemap is written for every env. Keeping staging out of search
 * engines is the job of the per-env artefacts that promote rewrites or
 * drops: robots.txt (`Disallow: /`, no `Sitemap:` line) and the
 * `X-Robots-Tag: noindex` response header the staging serving layer
 * adds (Caddy staging vhost, Firebase staging version config, the GCS
 * staging-preview proxy). Baking the env's noindex into the HTML is
 * what made every promoted page `noindex` in production.
 *
 * Ordering: runs AFTER `media-pass` (URLs already rewritten to
 * /_assets/...) so the og:image href resolves to the deployed asset
 * path. Per the no-fallbacks rule a share image the build cannot publish
 * (deleted, no image file, a reference image) refuses the deploy — except
 * on a Stage (#1719, #1604), which ships those pages without `og:image`
 * and reports each one ({@link SeoPass.renderFailures}); Publish live
 * refuses that build.
 *
 * #1452 — a page without its own image shows its language's default (a
 * plugin's answer) or the site default (the active theme's `socialShare`
 * slot), see `pickShareImage`. Both are read here, per build, and nothing
 * lands on the page's SEO row: its own image keeps winning, and a changed
 * default reaches visitors with the next Stage and Publish live.
 *
 * #1271 — prepared once ({@link prepareSeoPass}: every page's SEO row,
 * plugin contributions and public URL — a small record per page) and
 * applied page batch by page batch, so the build never holds every page's
 * HTML for this pass; the sitemap is written from the records at the end.
 */

import {
  type BuildPluginServices,
  composeHeadBlock,
  resolveLink,
  type SiteHosts,
  type SitemapAlternates,
} from "@caelo-cms/plugin-host";
import { SITEMAP_KIND_FILES } from "@caelo-cms/plugin-sdk";
import type { TransactionRunner } from "@caelo-cms/query-api";
import {
  ARTICLE_MODIFIED_TIME_PENDING,
  applyDocumentLanguage,
  type BreadcrumbJsonLdItem,
  breadcrumbJsonLdItems,
  buildPageGraph,
  completeSeoOrigins,
  injectSeoIntoHead,
  MAX_IMAGE_PREVIEW_VALUES,
  type OgImageFailure,
  ogImageFailureMarker,
  type PageSeoHeadFields,
  type PageTypeSeo,
  type PageUrlStyle,
  PLUGIN_STRUCTURED_DATA_POINT,
  pagedUrl,
  pageTypeSeoSchema,
  pickShareImage,
  pluginValueRefusedMarker,
  type ResolvedPageSeoHead,
  type RobotsRules,
  renderSeoHead,
  resolveDocumentLanguage,
  resolvePageSeoHead,
  robotsRulesSchema,
  robotsTxt,
  type SiteSeoSettings,
  seoOriginsSchema,
  seoTitleVariableMarker,
  setArticleModifiedTime,
  type TitleTemplateVariable,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { BuildRefusal } from "./build-refusal.js";
import { pageContentFingerprint, pluginRegionsDigest } from "./content-fingerprint.js";
import type { ContentStates } from "./content-states.js";
import type { MediaPass, OgImageOutcome } from "./media-pass.js";
import type { RenderFailure } from "./nested-modules-pass.js";
import { SITEMAP_IMAGE_NS, sitemapImageLines, sitemapImagesOf } from "./sitemap-images.js";
import {
  ExtraSitemaps,
  prepareStructuredDataPass,
  structuredDataRenderFailure,
} from "./structured-data-pass.js";

interface PageSeoBundle {
  pageId: string;
  slug: string;
  /** The composed public path (pages.current_path, #390). */
  currentPath: string;
  title: string;
  shortTitle: string;
  metaDescription: string;
  noindex: boolean;
  /** #1752 — the page's own head fields, as the resolver reads them. */
  seo: PageSeoHeadFields;
  /** #1752 — its page type's SEO (absent = the type adds nothing). */
  pageTypeSeo: PageTypeSeo | undefined;
  changefreq: string;
  priority: number;
  canonicalOverride: string | null;
  ogImageAssetId: string | null;
  updatedAt: string;
  firstPublishedAt: string | null;
}

export interface SeoPagesContext {
  pageId: string;
  pageSlug: string;
  pageTitle: string;
  html: string;
  /**
   * The digest of what the page's own body shows (`bodyContentDigest` of
   * the composed `contentHtml`); null on a follow-up page, which shares
   * page 1's state.
   */
  bodyDigest: string | null;
  /** #1142 — the trail the page's breadcrumbs rendered (`ListPageContext.breadcrumbTrail`). */
  breadcrumbTrail?: readonly string[] | null;
  /** #1759 — the pages its page queries showed (`ListPageContext.listedPages`). */
  listedPages?: readonly string[];
  /**
   * #1257 — page `n` ≥ 2 of a paginated overview (same page id as page
   * 1): self-canonical, `noindex` and out of the sitemap unless indexable.
   */
  followUp?: { readonly page: number; readonly indexable: boolean };
}

/** The SEO pass of one build, prepared once and applied page batch by page batch. */
export interface SeoPass {
  /**
   * Inject head meta, the JSON-LD graph + `<html lang>` into one batch of
   * pages, in place. Returns what the batch could not render as given
   * (#1753: plugin structured data core refused), for the build's render
   * failures.
   */
  apply(pages: SeoPagesContext[]): Promise<RenderFailure[]>;
  /**
   * #1761 — write the news and video sitemaps (when the sitemap is on and
   * plugins listed pages for them) from what every batch collected; call
   * once after the last batch. Returns the files written, for robots.txt.
   */
  writeExtraSitemaps(write: (relPath: string, content: string) => Promise<void>): Promise<string[]>;
  /**
   * Record one batch's indexable pages in the live comparison, once their
   * HTML is final (after the plugin pass): page 1 of every indexable page,
   * which is what the feed, the sitemap date and IndexNow speak for.
   */
  recordStates(pages: readonly SeoPagesContext[]): void;
  /**
   * Write sitemap.xml (when enabled) from what every batch recorded; call
   * once after the last batch. Returns whether it was written. Each
   * `<lastmod>` is the date what the page shows last changed live
   * ({@link ContentStates}).
   */
  writeSitemap(write: (relPath: string, content: string) => Promise<void>): Promise<boolean>;
  /** The public URL this build gave a page: what its canonical carries. */
  publicUrl(pageId: string): string;
  /**
   * #1843 — the `<xhtml:link>` alternates sitemap.xml gives each page, keyed
   * by the path key of its `<loc>` as the audit's sitemap parse keys them
   * (`parseSitemapAlternates`), or "no-sitemap" when the build ships none:
   * the content feed's audit facts read them before the sitemap is written.
   */
  sitemapAlternates(hosts: SiteHosts): SitemapAlternates;
  /**
   * #1763 — the pages of the build's indexing state: indexable (the sitemap's
   * pages) and canonical to themselves, in build order, with the URL, title
   * and meta description they ship. What `/llms.txt` lists.
   */
  indexedPages(): Promise<IndexedPage[]>;
  /**
   * #1719 — on a Stage, every page whose share image the build could not
   * publish (it ships without `og:image`); always empty on other builds,
   * which refused it while preparing.
   */
  readonly renderFailures: readonly RenderFailure[];
}

/** One page of the build's indexing state ({@link SeoPass.indexedPages}). */
export interface IndexedPage {
  readonly pageId: string;
  /** Its absolute public URL. */
  readonly url: string;
  readonly title: string;
  readonly metaDescription: string;
}

/** A JSON value bound as one jsonb parameter. */
function jsonb(value: unknown): ReturnType<typeof sql> {
  return sql`(${JSON.stringify(value)}::text)::jsonb`;
}

/** The `pages_seo` head columns of a bundle row (#1752). */
interface HeadFieldRow {
  seo_title: string;
  meta_description: string;
  og_title: string;
  og_description: string;
  noindex: boolean;
  nofollow: boolean;
  noarchive: boolean;
  nosnippet: boolean;
  noimageindex: boolean;
  max_snippet: number | string | null;
  max_image_preview: string;
  max_video_preview: number | string | null;
  value_origins: unknown;
  autofilled_at: Date | string | null;
  optimized_at: Date | string | null;
}

/**
 * A row's head fields. Every write checks them, so a value that fails here
 * was written past the ops: the build refuses it instead of guessing.
 */
function headFieldsOf(r: HeadFieldRow & { page_id: string }): PageSeoHeadFields {
  const preview = z.enum(MAX_IMAGE_PREVIEW_VALUES).safeParse(r.max_image_preview);
  const origins = seoOriginsSchema.safeParse(r.value_origins);
  if (!preview.success || !origins.success) {
    throw new BuildRefusal(
      `pages_seo of page ${r.page_id} holds values no op could have written (max_image_preview or value_origins). Next step: set the page's SEO again (set_page_seo_many), then Stage again.`,
    );
  }
  const texts = {
    seoTitle: r.seo_title,
    metaDescription: r.meta_description,
    ogTitle: r.og_title,
    ogDescription: r.og_description,
  };
  const at = (v: Date | string | null): string | null =>
    v === null ? null : v instanceof Date ? v.toISOString() : String(v);
  return {
    ...texts,
    origins: completeSeoOrigins({
      ...texts,
      origins: origins.data,
      autofilledAt: at(r.autofilled_at),
      optimizedAt: at(r.optimized_at),
    }),
    noindex: r.noindex,
    nofollow: r.nofollow,
    noarchive: r.noarchive,
    nosnippet: r.nosnippet,
    noimageindex: r.noimageindex,
    maxSnippet: r.max_snippet === null ? null : Number(r.max_snippet),
    maxImagePreview: preview.data,
    maxVideoPreview: r.max_video_preview === null ? null : Number(r.max_video_preview),
  };
}

/** A page type's stored SEO (`definition.seo`), checked like every page type write checks it. */
function pageTypeSeoOf(pageId: string, raw: unknown): PageTypeSeo | undefined {
  if (raw === null || raw === undefined) return undefined;
  const parsed = pageTypeSeoSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BuildRefusal(
      `the page type of page ${pageId} holds SEO no op could have written (${parsed.error.issues.map((i) => i.message).join("; ")}). Next step: set it again with set_page_type_seo_many, then Stage again.`,
    );
  }
  return parsed.data;
}

/**
 * Prepare the SEO pass of a build (#1271: so pages can be written batch by
 * batch instead of all held for one pass). Loads every page's SEO row in
 * one statement, publishes the og:images through the media pass, and asks
 * the plugins for every page's head/sitemap contributions and public URL —
 * a small per-page record each, never the HTML.
 */
export async function prepareSeoPass(args: {
  tx: TransactionRunner;
  /** #605 — the plugin host answering head contributions and URLs. */
  plugins: BuildPluginServices;
  /** The build's media pass: og:images are published through it (#667, #1271). */
  media: MediaPass;
  /** Every page this build renders (page 1 of each paginated overview). */
  pageIds: readonly string[];
  settings: SiteSeoSettings;
  /** The target's page emission style (v0.2.85). Every URL of the pass
   *  — canonical, sitemap `<loc>`, plugin hreflang — follows it (#590). */
  pageUrlStyle: PageUrlStyle;
  /** #802 — the designated 404 page (shipped as `/404.html`), or null.
   *  It gets {@link notFoundPageSeo} and never enters the sitemap. */
  notFoundPageId: string | null;
  /** #1452 — the active theme's bound `socialShare` asset: the site's
   *  default share image, or null when none is bound. The raw binding, so
   *  an asset deleted after binding is refused (reported on a Stage)
   *  instead of vanishing. */
  siteShareImageAssetId: string | null;
  /** The live record every indexable page is compared with (docs/dev/search-engine-feed.md). */
  contentStates: ContentStates;
  /** The feed every page links, or null when the site has none. */
  feed: { readonly url: string; readonly title: string } | null;
}): Promise<SeoPass> {
  const { tx, plugins, settings, pageUrlStyle, notFoundPageId, contentStates } = args;
  const urlArgs = { siteBaseUrl: settings.siteBaseUrl, pageUrlStyle };

  // Every page's sidecar SEO row — by id: slugs repeat across parents
  // once pages nest (epic #690). One statement, the ids bound as jsonb.
  const seoBundles: PageSeoBundle[] = [];
  const BUNDLE_BATCH = 1000;
  for (let at = 0; at < args.pageIds.length; at += BUNDLE_BATCH) {
    const ids = args.pageIds.slice(at, at + BUNDLE_BATCH);
    // A page without a row reads as the column defaults (migrations 0027,
    // 0894): the coalesces below spell those defaults where the LEFT JOIN
    // finds no row.
    const rows = (await tx.execute(sql`
      SELECT
        p.id::text AS page_id, p.slug, p.current_path, p.title, p.short_title,
        coalesce(s.seo_title, '') AS seo_title,
        coalesce(s.meta_description, '') AS meta_description,
        coalesce(s.og_title, '') AS og_title,
        coalesce(s.og_description, '') AS og_description,
        coalesce(s.noindex, false) AS noindex,
        coalesce(s.nofollow, false) AS nofollow,
        coalesce(s.noarchive, false) AS noarchive,
        coalesce(s.nosnippet, false) AS nosnippet,
        coalesce(s.noimageindex, false) AS noimageindex,
        s.max_snippet, coalesce(s.max_image_preview, 'large') AS max_image_preview,
        s.max_video_preview, coalesce(s.value_origins, '{}'::jsonb) AS value_origins,
        s.autofilled_at, s.optimized_at,
        coalesce(s.changefreq, 'weekly') AS changefreq,
        coalesce(s.priority, 0.5) AS priority,
        s.canonical_url AS canonical_override,
        s.og_image_asset_id::text AS og_image_asset_id,
        pt.definition->'seo' AS type_seo,
        p.updated_at, p.first_published_at
      FROM pages p
      JOIN page_types pt ON pt.id = p.page_type_id
      LEFT JOIN pages_seo s ON s.page_id = p.id
      WHERE p.id IN (SELECT jsonb_array_elements_text(${jsonb(ids)})::uuid)
        AND p.deleted_at IS NULL
    `)) as unknown as (HeadFieldRow & {
      page_id: string;
      slug: string;
      current_path: string;
      title: string;
      short_title: string;
      type_seo: unknown;
      changefreq: string;
      priority: number | string;
      canonical_override: string | null;
      og_image_asset_id: string | null;
      updated_at: Date | string;
      first_published_at: Date | string | null;
    })[];
    const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : String(v));
    for (const r of rows) {
      seoBundles.push({
        pageId: r.page_id,
        slug: r.slug,
        currentPath: r.current_path,
        title: r.title,
        shortTitle: r.short_title,
        metaDescription: r.meta_description,
        noindex: r.noindex,
        seo: headFieldsOf(r),
        pageTypeSeo: pageTypeSeoOf(r.page_id, r.type_seo),
        changefreq: r.changefreq,
        priority: Number(r.priority),
        canonicalOverride: r.canonical_override,
        ogImageAssetId: r.og_image_asset_id,
        updatedAt: iso(r.updated_at),
        firstPublishedAt: r.first_published_at === null ? null : iso(r.first_published_at),
      });
    }
  }
  // The sitemap lists pages in the build's page order (deterministic).
  const order = new Map(args.pageIds.map((id, i) => [id, i]));
  seoBundles.sort((a, b) => (order.get(a.pageId) ?? 0) - (order.get(b.pageId) ?? 0));
  const bundleById = new Map<string, PageSeoBundle>(seoBundles.map((b) => [b.pageId, b]));

  // #1452 — the image each page shows: its own, its language's, the site's.
  const languageImages = await plugins.resolveShareImages(
    seoBundles.filter((b) => b.ogImageAssetId === null).map((b) => b.pageId),
  );
  const pickedOf = new Map(
    seoBundles.map((b) => [
      b.pageId,
      // #1729 — a language default core refused (no library image) is not
      // replaced by the site's: the page ships without og:image, and the
      // refusal is a render failure (below).
      languageImages.refused.has(b.pageId)
        ? ({ source: "none", assetId: null } as const)
        : pickShareImage({
            page: b.ogImageAssetId,
            language: languageImages.images.get(b.pageId) ?? null,
            site: args.siteShareImageAssetId,
          }),
    ]),
  );
  const shareImageOf = new Map([...pickedOf].map(([pageId, p]) => [pageId, p.assetId]));

  // Resolve every shown image to a public URL and publish that file with
  // the build: the og:image need not appear on any page, so the media pass
  // may not have published it. Same content-hashed name as the media pass
  // (#667), so a file that is also on a page lands on the same path.
  const base = settings.siteBaseUrl.replace(/\/$/, "");
  const ogImageUrlByAsset = new Map<string, string>();
  const unpublishable = new Map<string, Exclude<OgImageOutcome["kind"], "published">>();
  for (const id of new Set(shareImageOf.values())) {
    if (id === null) continue;
    const outcome = await args.media.publishOgImage(id);
    if (outcome.kind === "published") ogImageUrlByAsset.set(id, `${base}/${outcome.path}`);
    else unpublishable.set(id, outcome.kind);
  }
  // #1719 — a Stage ships those pages without og:image and reports each.
  const renderFailures = seoBundles.flatMap((b): RenderFailure[] => {
    const picked = pickedOf.get(b.pageId);
    const problem = picked?.assetId ? unpublishable.get(picked.assetId) : undefined;
    if (!picked?.assetId || picked.source === "none" || problem === undefined) return [];
    return [
      shareImageRenderFailure(b, { problem, source: picked.source, assetId: picked.assetId }),
    ];
  });

  // #1752 — every page's head, resolved like the editor preview and
  // get_page_seo resolve it (seo-head.ts).
  const headOf = (b: PageSeoBundle, forceNoindex: boolean): ResolvedPageSeoHead =>
    resolvePageSeoHead({
      pageTitle: b.title,
      shortTitle: b.shortTitle,
      seo: b.seo,
      pageTypeSeo: b.pageTypeSeo,
      site: { titleTemplate: settings.titleTemplate, siteName: settings.siteName },
      forceNoindex,
    });
  // A title template variable without a value (`{site_name}` before the
  // site has a name) ships raw on a Stage and is reported; every other
  // build refuses it with the render failures.
  for (const b of seoBundles) {
    for (const v of headOf(b, false).unsetVariables) {
      renderFailures.push(titleVariableRenderFailure(b, v));
    }
  }

  // #391 — collect every plugin's head/sitemap contributions in ONE
  // batch call. Checked against the vocabulary + contradiction-checked by
  // the host, which builds every alternate's URL itself (#1729);
  // serialization shares the exact code path the preview uses
  // (composeHeadBlock), so both surfaces stay byte-identical.
  const contributions = await plugins.collectContributions(
    seoBundles.map((b) => b.pageId),
    urlArgs,
  );
  // #1729 — what the host refused from a plugin (a head entry outside the
  // vocabulary, a share image that is no library image): the page ships
  // without it, and the failure is recorded (a Stage) or stops the build.
  for (const b of seoBundles) {
    const refusedImage = languageImages.refused.get(b.pageId);
    const markers = [
      ...(refusedImage ? [refusedImage.marker] : []),
      ...(contributions.refused.get(b.pageId) ?? []),
    ];
    for (const marker of markers) renderFailures.push(pluginRefusalRenderFailure(b, marker));
  }
  // A page search engines may list: in the sitemap, the feed and the live
  // record. #391 — a plugin can exclude one (an unpublished language
  // variant must not appear; clean-404 semantics).
  const isIndexable = (b: PageSeoBundle): boolean =>
    isSitemapEntry(b, notFoundPageId) && contributions.sitemap.get(b.pageId)?.exclude !== true;

  // #590 — canonical and sitemap `<loc>` come from the ONE public URL
  // builder plugins also use for hreflang, so they agree byte for byte
  // (host-strategy locales included).
  const publicUrls = new Map(
    await plugins.resolvePublicPageUrls(
      seoBundles.map((b) => ({
        id: b.pageId,
        slug: b.slug,
        currentPath: b.currentPath,
        canonicalOverride: b.canonicalOverride,
      })),
      urlArgs,
    ),
  );
  const publicUrlOf = (b: PageSeoBundle): string => {
    const url = publicUrls.get(b.pageId);
    if (url === undefined) throw new Error(`seo-pass: no public URL resolved for page ${b.pageId}`);
    return url;
  };
  // #1257 — follow-up pages are self-canonical: built from the overview's
  // own public URL, never from a canonical override pointing elsewhere.
  // Resolved as batches meet paginated overviews.
  const ownUrls = new Map<string, string>();
  const followUpUrlOf = (b: PageSeoBundle, n: number): string => {
    const url = ownUrls.get(b.pageId);
    if (url === undefined) throw new Error(`seo-pass: no public URL resolved for page ${b.pageId}`);
    return pagedUrl(url, n, pageUrlStyle);
  };
  // #1142 — breadcrumb pages: every built page, plus trail pages this pass
  // has no bundle for (an incremental build), loaded as batches name them.
  const crumbById = new Map<string, CrumbPage>(seoBundles.map((b) => [b.pageId, b]));
  const crumbTried = new Set<string>();
  const crumbOf = (pageId: string): BreadcrumbJsonLdItem | null => {
    const c = crumbById.get(pageId);
    const url = c ? publicUrls.get(pageId) : undefined;
    return c && url !== undefined ? { name: c.shortTitle, url } : null;
  };
  // #1257 — indexable follow-up pages of each overview, for the sitemap.
  const followUpsOf = new Map<string, number[]>();
  // #1762 — page 1's library images, for its sitemap entry.
  const imagesOf = new Map<string, string[]>();
  // #1753, #1761 — what plugins add to the graphs and the news and video
  // sitemaps; null when no plugin contributes (nothing is loaded then).
  const structured = await prepareStructuredDataPass({
    tx,
    plugins,
    media: args.media,
    siteBaseUrl: settings.siteBaseUrl,
    pageUrlStyle,
    site: { organization: Boolean(settings.organization.name), name: settings.siteName },
    publishAt: contentStates.publishAt,
  });
  const extraSitemaps = new ExtraSitemaps(settings.siteName);
  // `<html lang>`: the build always has the site language.
  const languageOf = (pageId: string): string =>
    contributions.lang.get(pageId) ?? settings.siteLanguage;

  return {
    renderFailures,

    recordStates(pages) {
      for (const p of pages) {
        const bundle = bundleById.get(p.pageId);
        if (!bundle || p.followUp || !isIndexable(bundle)) {
          if (p.html.includes(ARTICLE_MODIFIED_TIME_PENDING)) {
            throw new Error(
              `seo-pass: page ${p.pageId} carries an undated article:modified_time but is not recorded`,
            );
          }
          continue;
        }
        if (p.bodyDigest === null) {
          throw new Error(`seo-pass: page ${bundle.pageId} was composed without a body digest`);
        }
        contentStates.record({
          pageId: bundle.pageId,
          // The feed and IndexNow need an absolute address; a canonical
          // override may be written relative to the site.
          url: new URL(publicUrlOf(bundle), settings.siteBaseUrl).href,
          // #1752 — the `<title>` search results show is part of what the
          // page shows, next to its title (the feed and JSON-LD name).
          fingerprint: pageContentFingerprint({
            title: bundle.title,
            headTitle: headOf(bundle, false).title.value,
            metaDescription: bundle.metaDescription,
            bodyDigest: p.bodyDigest,
          }),
          // What the plugins baked into it (comments): the same digest the
          // plugin-data build takes from the live file it re-bakes.
          pluginFingerprint: pluginRegionsDigest(p.html),
          title: bundle.title,
          summary: bundle.metaDescription,
          firstPublishedAt: bundle.firstPublishedAt,
          updatedAt: bundle.updatedAt,
        });
        // #1762 — the library images the page shows, as it ships.
        imagesOf.set(bundle.pageId, sitemapImagesOf(p.html, settings.siteBaseUrl));
        // #1752 — the article's modified time is the date the record gives.
        p.html = setArticleModifiedTime(p.html, contentStates.changedAt(bundle.pageId));
        // #1753 — and every graph value that asked for it: one that kept the
        // marker would ship undated (the vocabulary refuses every such shape).
        if (p.html.includes(ARTICLE_MODIFIED_TIME_PENDING)) {
          throw new Error(
            `seo-pass: page ${bundle.pageId} still carries an undated modified date after dating it`,
          );
        }
      }
    },

    publicUrl(pageId) {
      const url = publicUrls.get(pageId);
      if (url === undefined) throw new Error(`seo-pass: no public URL resolved for page ${pageId}`);
      return url;
    },

    async indexedPages() {
      const indexable = seoBundles.filter(isIndexable);
      // A canonical override points elsewhere unless it names the page's own
      // URL: resolve those pages' own URLs once, without the override.
      const overridden = indexable.filter((b) => b.canonicalOverride !== null);
      const own = new Map(
        overridden.length === 0
          ? []
          : await plugins.resolvePublicPageUrls(
              overridden.map((b) => ({
                id: b.pageId,
                slug: b.slug,
                currentPath: b.currentPath,
                canonicalOverride: null,
              })),
              urlArgs,
            ),
      );
      const absolute = (url: string) => new URL(url, settings.siteBaseUrl).href;
      return indexable.flatMap((b): IndexedPage[] => {
        const canonical = absolute(publicUrlOf(b));
        const ownUrl = own.get(b.pageId);
        if (ownUrl !== undefined && absolute(ownUrl) !== canonical) return [];
        return [
          { pageId: b.pageId, url: canonical, title: b.title, metaDescription: b.metaDescription },
        ];
      });
    },

    async apply(pages) {
      const wantCrumbs = new Set<string>();
      for (const p of pages) {
        for (const id of p.breadcrumbTrail ?? []) {
          if (!crumbById.has(id) && !crumbTried.has(id)) wantCrumbs.add(id);
        }
      }
      if (wantCrumbs.size > 0) {
        for (const id of wantCrumbs) crumbTried.add(id);
        const crumbs = await loadCrumbPages(tx, [...wantCrumbs]);
        for (const c of crumbs) crumbById.set(c.pageId, c);
        const urls = await plugins.resolvePublicPageUrls(
          crumbs.map((c) => ({
            id: c.pageId,
            slug: c.slug,
            currentPath: c.currentPath,
            canonicalOverride: c.canonicalOverride,
          })),
          urlArgs,
        );
        for (const [id, url] of urls) publicUrls.set(id, url);
      }
      const paged = [
        ...new Set(pages.filter((p) => p.followUp && !ownUrls.has(p.pageId)).map((p) => p.pageId)),
      ]
        .map((id) => bundleById.get(id))
        .filter((b): b is PageSeoBundle => b !== undefined);
      if (paged.length > 0) {
        const urls = await plugins.resolvePublicPageUrls(
          paged.map((b) => ({
            id: b.pageId,
            slug: b.slug,
            currentPath: b.currentPath,
            canonicalOverride: null,
          })),
          urlArgs,
        );
        for (const [id, url] of urls) ownUrls.set(id, url);
      }

      // #1753 — the plugins' structured data of this batch's pages (page 1
      // of each; a follow-up page and the 404 page carry core's nodes only).
      const batchFailures: RenderFailure[] = [];
      const own = pages
        .filter((p) => !p.followUp && p.pageId !== notFoundPageId && bundleById.has(p.pageId))
        .map((p) => {
          const b = bundleById.get(p.pageId) as PageSeoBundle;
          return {
            pageId: b.pageId,
            lang: languageOf(b.pageId),
            description: headOf(b, false).metaDescription.value,
            shareImage: shareImageOf.get(b.pageId) ?? null,
            live: isIndexable(b),
            listed: p.listedPages ?? [],
          };
        });
      const sd = structured && own.length > 0 ? await structured.forBatch(own) : null;
      for (const [pageId, markers] of sd?.refused ?? []) {
        const b = bundleById.get(pageId);
        if (b) for (const m of markers) batchFailures.push(structuredDataRenderFailure(b, m));
      }

      // #390 — canonical follows the MATERIALIZED composed path; home
      // designation, prefixes, and slug formats are already baked into
      // pages.current_path by the write ops.
      for (const p of pages) {
        const bundle = bundleById.get(p.pageId);
        if (!bundle) continue;
        if (p.followUp?.indexable) {
          followUpsOf.set(p.pageId, [...(followUpsOf.get(p.pageId) ?? []), p.followUp.page]);
        }
        const isNotFoundPage = bundle.pageId === notFoundPageId;
        const shareImage = shareImageOf.get(bundle.pageId) ?? null;
        const ogImageUrl = shareImage === null ? null : (ogImageUrlByAsset.get(shareImage) ?? null);
        const notFound = isNotFoundPage ? notFoundPageSeo() : null;
        const head = headOf(
          bundle,
          notFound !== null || (p.followUp !== undefined && !p.followUp.indexable),
        );
        // #1752 — an article recorded in the live comparison (indexable page
        // 1) carries its dates; the modified one is set once
        // `recordStates` dated the page.
        const article =
          head.ogType.value === "article" && !p.followUp && isIndexable(bundle)
            ? {
                publishedTime: bundle.firstPublishedAt ?? contentStates.publishAt,
                modifiedTime: ARTICLE_MODIFIED_TIME_PENDING,
              }
            : null;
        const canonical =
          notFound !== null
            ? notFound.canonical
            : p.followUp
              ? followUpUrlOf(bundle, p.followUp.page)
              : publicUrlOf(bundle);
        // #1753 — one graph: core's nodes with fixed ids, then what plugins
        // add. A page in the live record carries its live dates, the
        // modified one dated with `article:modified_time` in recordStates.
        const recorded = !p.followUp && isIndexable(bundle);
        const lang = languageOf(bundle.pageId);
        const built = buildPageGraph(
          {
            siteBaseUrl: settings.siteBaseUrl,
            canonical,
            siteName: settings.siteName,
            siteLanguage: settings.siteLanguage,
            pageLanguage: lang,
            pageTitle: bundle.title,
            description: head.metaDescription.value,
            imageUrl: ogImageUrl,
            organization: settings.organization,
            breadcrumbs:
              notFound !== null ? [] : breadcrumbJsonLdItems(p.breadcrumbTrail ?? null, crumbOf),
            liveDates: recorded
              ? {
                  published: bundle.firstPublishedAt ?? contentStates.publishAt,
                  modified: ARTICLE_MODIFIED_TIME_PENDING,
                }
              : null,
          },
          p.followUp || isNotFoundPage ? [] : (sd?.parts.get(bundle.pageId) ?? []),
          sd?.mediaUrl ?? (() => null),
        );
        for (const r of built.refusals) {
          batchFailures.push(
            structuredDataRenderFailure(
              bundle,
              pluginValueRefusedMarker(r.plugin, PLUGIN_STRUCTURED_DATA_POINT, r.field, r.rule),
            ),
          );
        }
        // #1761 — the news and video sitemaps list pages of the live record.
        if (recorded && sd?.sitemap) {
          extraSitemaps.add(bundle, {
            loc: publicUrlOf(bundle),
            language: lang,
            publishedAt: bundle.firstPublishedAt ?? contentStates.publishAt,
            news: sd.sitemap.news.get(bundle.pageId),
            videos: sd.sitemap.videos.get(bundle.pageId),
            mediaUrl: sd.mediaUrl,
          });
        }
        const headBlock = renderSeoHead({
          head,
          pageTitle: bundle.title,
          siteName: settings.siteName,
          article,
          ogImageUrl,
          feed: args.feed,
          canonical,
          jsonLd: built.graph,
        });
        const contributed = contributions.head.get(bundle.pageId);
        p.html = injectSeoIntoHead(
          p.html,
          // #802 — no plugin head contributions on the 404 page: it answers
          // every unknown URL, so hreflang alternates would be false claims.
          composeHeadBlock(
            headBlock,
            isNotFoundPage
              ? undefined
              : p.followUp
                ? followUpHeadEntries(contributed)
                : contributed,
          ),
        );
        // `<html lang>` — same resolution as the admin preview.
        p.html = applyDocumentLanguage(
          p.html,
          resolveDocumentLanguage({
            contributed: contributions.lang.get(bundle.pageId),
            siteLanguage: settings.siteLanguage,
          }),
        );
      }
      return batchFailures;
    },

    async writeExtraSitemaps(write) {
      // Gated with sitemap.xml: robots.txt lists them next to it.
      if (!settings.sitemapEnabled || settings.siteBaseUrl.length === 0) return [];
      return extraSitemaps.write(write);
    },

    sitemapAlternates(hosts) {
      const sitemapEnabled =
        seoBundles.length > 0 && settings.sitemapEnabled && settings.siteBaseUrl.length > 0;
      if (!sitemapEnabled) return "no-sitemap";
      const out = new Map<string, { hreflang: string; href: string; path: string | null }[]>();
      for (const b of seoBundles.filter(isIndexable)) {
        const loc = publicUrlOf(b);
        const at = resolveLink(loc, loc, hosts);
        if (at.kind !== "same-site") continue;
        out.set(
          at.key,
          [...(contributions.sitemap.get(b.pageId)?.alternates ?? [])]
            .sort((x, y) => x.hreflang.localeCompare(y.hreflang))
            .map((a) => {
              const r = resolveLink(a.href, a.href, hosts);
              return {
                hreflang: a.hreflang,
                href: a.href,
                path: r.kind === "same-site" ? r.key : null,
              };
            }),
        );
      }
      return out;
    },

    async writeSitemap(write) {
      // sitemap.xml — written for every env (see the file header): staging
      // never references it (its robots.txt has no `Sitemap:` line and the
      // host answers `X-Robots-Tag: noindex`), and promote ships it as-is.
      // #567 — the Owner's toggle gates it; robots.txt follows
      // `sitemapEmitted`, so turning it off also drops the `Sitemap:` line.
      const sitemapEnabled =
        seoBundles.length > 0 && settings.sitemapEnabled && settings.siteBaseUrl.length > 0;
      if (!sitemapEnabled) return false;
      const entries = seoBundles.filter(isIndexable).flatMap((b) => {
        // What the page shows last changed live — not the last draft edit
        // of its row (docs/dev/search-engine-feed.md).
        const lastmod = contentStates.changedAt(b.pageId);
        const urlEntry = (
          loc: string,
          alternates: readonly string[],
          images: readonly string[] = [],
        ): string =>
          [
            "  <url>",
            `    <loc>${enc(loc)}</loc>`,
            ...alternates,
            ...sitemapImageLines(images),
            `    <lastmod>${lastmod}</lastmod>`,
            `    <changefreq>${b.changefreq}</changefreq>`,
            `    <priority>${b.priority.toFixed(1)}</priority>`,
            "  </url>",
          ].join("\n");
        // #391 — contributed xhtml alternates (hreflang) inside the
        // page's <url> entry, sorted for deterministic output. Follow-up
        // pages carry none: the alternates are page 1's twins.
        const alternates = [...(contributions.sitemap.get(b.pageId)?.alternates ?? [])]
          .sort((x, y) => x.hreflang.localeCompare(y.hreflang))
          .map(
            (a) =>
              `    <xhtml:link rel="alternate" hreflang="${enc(a.hreflang)}" href="${enc(a.href)}" />`,
          );
        return [
          urlEntry(publicUrlOf(b), alternates, imagesOf.get(b.pageId)),
          ...(followUpsOf.get(b.pageId) ?? [])
            .sort((x, y) => x - y)
            .map((n) => urlEntry(followUpUrlOf(b, n), [])),
        ];
      });
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        // #1762 — the image namespace only where an entry lists an image.
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml"${[...imagesOf.values()].some((i) => i.length > 0) ? ` xmlns:image="${SITEMAP_IMAGE_NS}"` : ""}>`,
        ...entries,
        "</urlset>",
        "",
      ].join("\n");
      await write("sitemap.xml", xml);
      return true;
    },
  };
}

/**
 * #1257 — the plugin head entries a follow-up page keeps: everything but
 * hreflang alternates. Those name the overview's versions in other
 * languages — equivalents of page 1, not of page n — and a follow-up page
 * has no translated twin to point at.
 */
export function followUpHeadEntries<
  E extends { readonly kind: string; readonly hreflang?: string },
>(entries: readonly E[] | undefined): E[] | undefined {
  return entries?.filter((e) => !(e.kind === "link" && e.hreflang !== undefined));
}

/** The level that chose a share image, in the words of a render failure line. */
const SHARE_IMAGE_LEVEL: Readonly<Record<OgImageFailure["source"], string>> = {
  page: "the page's own share image",
  language: "its language's default share image",
  site: "the site's default share image (theme slot socialShare)",
};

/**
 * #1719 — the render failure a Stage records for a page whose share image
 * the build could not publish; the page ships without `og:image`.
 */
function shareImageRenderFailure(
  b: Pick<PageSeoBundle, "pageId" | "slug" | "title" | "currentPath">,
  f: OgImageFailure,
): RenderFailure {
  const what =
    f.problem === "missing"
      ? "was deleted or has no image file"
      : "is a reference image, which is never published";
  return {
    pageId: b.pageId,
    pageTitle: b.title,
    pagePath: b.currentPath,
    blockName: null,
    moduleSlug: null,
    field: null,
    reason: ogImageFailureMarker(f),
    target: null,
    line: `page "${b.slug}": ${SHARE_IMAGE_LEVEL[f.source]} (og:image, media ${f.assetId}) ${what}`,
  };
}

/**
 * #1752 — the render failure of a title template variable without a value
 * on a page: the page ships it raw in its `<title>` on a Stage.
 */
function titleVariableRenderFailure(
  b: Pick<PageSeoBundle, "pageId" | "slug" | "title" | "currentPath">,
  variable: TitleTemplateVariable,
): RenderFailure {
  return {
    pageId: b.pageId,
    pageTitle: b.title,
    pagePath: b.currentPath,
    blockName: null,
    moduleSlug: null,
    field: null,
    reason: seoTitleVariableMarker(variable),
    target: null,
    line: `page "${b.slug}": its title template uses {${variable}}, which has no value (the <title> shows it raw)`,
  };
}

/**
 * #1729 — the render failure a build records for a page whose plugin head
 * entry, sitemap adjustment or default share image the host refused
 * (`plugin-value-refused:<plugin>.<point>.<field>:<rule>`).
 */
function pluginRefusalRenderFailure(
  b: Pick<PageSeoBundle, "pageId" | "slug" | "title" | "currentPath">,
  marker: string,
): RenderFailure {
  return {
    pageId: b.pageId,
    pageTitle: b.title,
    pagePath: b.currentPath,
    blockName: null,
    moduleSlug: null,
    field: null,
    reason: marker,
    target: null,
    line: `page "${b.slug}": a plugin's head contribution was refused (${marker})`,
  };
}

/**
 * #802 — head fields of the 404 page. It is served for every unknown URL,
 * so it has no canonical URL of its own (no canonical, og:url or JSON-LD
 * url) and must never be indexed, whatever its page SEO says.
 */
export function notFoundPageSeo(): { canonical: null; noindex: true } {
  return { canonical: null, noindex: true };
}

/**
 * Does the page get a sitemap `<url>`? Not when it is noindex, and never
 * the 404 page (#802), which is not reachable at its own URL.
 */
export function isSitemapEntry(
  page: { readonly pageId: string; readonly noindex: boolean },
  notFoundPageId: string | null,
): boolean {
  return !page.noindex && page.pageId !== notFoundPageId;
}

function enc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Read the SEO settings from `site_defaults` for the deploy run.
 * Same shape as `site_defaults.get_seo` in the admin op layer. The
 * singleton row must exist: it carries the stored site language.
 *
 * Throws when the site base URL is not configured (#551): every canonical,
 * og:url, JSON-LD url and sitemap entry is absolute, and a substituted
 * localhost default shipped unreachable canonicals to production. The
 * message names the setting and how to set it.
 *
 * The site language comes back as stored, `null` when unset (migration
 * 0232): promote and rollback read this only for the base URL and ship an
 * already-built tree, so they must not be blocked by it. A new build goes
 * through {@link requireSiteLanguage}.
 */
export async function readSeoSettings(tx: TransactionRunner): Promise<StoredSeoSettings> {
  const rows = (await tx.execute(sql`
    SELECT site_base_url, sitemap_enabled, feed_enabled, indexnow_enabled, indexnow_key,
           organization_json::text AS organization_json, site_language, site_name,
           seo_title_template
    FROM site_defaults WHERE id = 1
    LIMIT 1
  `)) as unknown as {
    site_base_url: string | null;
    sitemap_enabled: boolean;
    feed_enabled: boolean;
    indexnow_enabled: boolean;
    indexnow_key: string;
    organization_json: string | null;
    site_language: string | null;
    site_name: string | null;
    seo_title_template: string;
  }[];
  const r = rows[0];
  if (!r) {
    // No row means no stored language for `<html lang>` either; a guessed
    // one would mislabel the whole site (CLAUDE.md §2).
    throw new Error(
      "site_defaults row (id=1) is missing — the cms_admin migrations did not seed it. " +
        "Without it pages have no stored language for <html lang> and no site URL. " +
        "Next step: run the cms_admin migrations, then redeploy.",
    );
  }
  if (!r.site_base_url) {
    throw new Error(
      "Site base URL is not configured (site_defaults.site_base_url is NULL). Canonical " +
        "URLs, og:url, JSON-LD and the sitemap need the public site URL. Next step: ask the " +
        "AI in the editor chat to set it — it calls propose_set_site_seo({siteBaseUrl: " +
        '"https://<your domain>"}) and the Owner approves — or set it under Settings → SEO ' +
        "in the admin, or set CAELO_SITE_URL on the admin service (provisioning does this " +
        "from the install domain) and restart it. Then publish again.",
    );
  }
  let organization: SiteSeoSettings["organization"] = {};
  if (r.organization_json) {
    try {
      organization = JSON.parse(r.organization_json) as SiteSeoSettings["organization"];
    } catch {
      // Defensive: malformed JSON column is treated as empty.
      organization = {};
    }
  }
  return {
    siteBaseUrl: r.site_base_url,
    sitemapEnabled: r.sitemap_enabled,
    feedEnabled: r.feed_enabled,
    indexNowEnabled: r.indexnow_enabled,
    indexNowKey: r.indexnow_key,
    siteLanguage: r.site_language,
    siteName: r.site_name,
    titleTemplate: r.seo_title_template,
    organization,
  };
}

/** {@link SiteSeoSettings} as stored: the site language may be unset. */
export type StoredSeoSettings = Omit<SiteSeoSettings, "siteLanguage"> & {
  siteLanguage: string | null;
};

/**
 * Narrow the stored settings for a new build. Throws when the site language
 * is not configured (migration 0232): every built page needs a real
 * `<html lang>`, and a substituted `en` mislabels every non-English site.
 * The message names the setting and how to set it.
 */
export function requireSiteLanguage(settings: StoredSeoSettings): SiteSeoSettings {
  const { siteLanguage } = settings;
  if (!siteLanguage) {
    throw new Error(
      "Site language is not configured (site_defaults.site_language is NULL). Every page " +
        "needs <html lang> for screen readers and search engines. Next step: tell the AI in " +
        "the editor chat which language the site is written in — it calls " +
        'set_site_identity({siteLanguage: "<BCP 47 tag, e.g. de>"}) — or set it under ' +
        "Settings → SEO in the admin, then publish again.",
    );
  }
  return { ...settings, siteLanguage };
}

/**
 * Build a robots.txt body: in production the Owner's rules (#1706, the
 * ones the build carries) and the Sitemap: lines (the sitemap, and the
 * Atom feed, which search engines take as a sitemap of the latest
 * changes). Staging stays Disallow:/ regardless. Used by the generator
 * AND by every publisher's promote, which rewrites robots.txt for the
 * destination target from the files and the rules the build carries
 * (`deploy_runs.robots_rules`), never from the settings as they are by
 * then. #1761 — `extraSitemaps` are the news and video sitemaps the build
 * wrote (`SITEMAP_KIND_FILES`), listed after the others.
 */
export function buildRobotsTxtWithSitemap(
  robots: "index" | "noindex",
  siteBaseUrl: string,
  emitted: {
    readonly sitemap: boolean;
    readonly feed: boolean;
    readonly extraSitemaps?: readonly string[];
  },
  rules: RobotsRules,
): string {
  const body = robotsTxt({
    robots,
    siteBaseUrl,
    sitemap: emitted.sitemap,
    feed: emitted.feed,
    rules,
  });
  const extra = emitted.extraSitemaps ?? [];
  if (robots === "noindex" || extra.length === 0) return body;
  const base = siteBaseUrl.replace(/\/$/, "");
  const lines = extra.map((file) => `Sitemap: ${base}/${file}`).join("\n");
  // robotsTxt ends its Sitemap: lines with a newline, or its groups with a
  // blank line before the first Sitemap: line.
  return emitted.sitemap || emitted.feed ? `${body}${lines}\n` : `${body}\n${lines}\n`;
}

/** The news and video sitemaps a build's files carry, for robots.txt. */
export function extraSitemapFiles(hasFile: (relPath: string) => boolean): string[] {
  return Object.values(SITEMAP_KIND_FILES).filter((file) => hasFile(file));
}

/**
 * #1706 — the Owner's robots.txt rules (`site_defaults.robots_rules`),
 * checked: every write validates them, so a row that fails here was
 * written past the ops and the build refuses instead of shipping it.
 */
export async function readRobotsRules(tx: TransactionRunner): Promise<RobotsRules> {
  const rows = (await tx.execute(sql`
    SELECT robots_rules FROM site_defaults WHERE id = 1 LIMIT 1
  `)) as unknown as { robots_rules: unknown }[];
  const parsed = robotsRulesSchema.safeParse(rows[0]?.robots_rules);
  if (!parsed.success) {
    throw new Error(
      `site_defaults.robots_rules holds rules no op could have written (${parsed.error.issues.map((i) => i.message).join("; ")}). Next step: set the robots.txt rules again in Settings → SEO (or propose_set_site_seo robotsRules), then Stage again.`,
    );
  }
  return parsed.data;
}

/** What a crumb needs: its label and the inputs of the public URL builder. */
type CrumbPage = Pick<
  PageSeoBundle,
  "pageId" | "slug" | "currentPath" | "shortTitle" | "canonicalOverride"
>;

/**
 * The trail pages (#1142) this pass has no bundle for — an incremental
 * build re-renders a page without its unchanged ancestors. Only pages
 * published on the main line count: a draft has no public URL. The
 * `breadcrumbs` source already leaves pages outside the build out of the
 * trail (#1598), so this filter only keeps the JSON-LD honest.
 */
async function loadCrumbPages(tx: TransactionRunner, ids: readonly string[]): Promise<CrumbPage[]> {
  if (ids.length === 0) return [];
  const rows = (await tx.execute(sql`
    SELECT p.id::text AS page_id, p.slug, p.current_path, p.short_title,
           s.canonical_url AS canonical_override
    FROM pages p
    LEFT JOIN pages_seo s ON s.page_id = p.id
    WHERE p.id IN (SELECT jsonb_array_elements_text(${jsonb(ids)})::uuid)
      AND p.deleted_at IS NULL AND p.chat_branch_id IS NULL
      AND p.status = 'published'
  `)) as unknown as {
    page_id: string;
    slug: string;
    current_path: string;
    short_title: string;
    canonical_override: string | null;
  }[];
  return rows.map((r) => ({
    pageId: r.page_id,
    slug: r.slug,
    currentPath: r.current_path,
    shortTitle: r.short_title,
    canonicalOverride: r.canonical_override,
  }));
}
