// SPDX-License-Identifier: MPL-2.0

/**
 * #1271 — the build's SEO pass in one call, for tests that check its output
 * on a few pages: prepared for exactly these pages, applied as one batch,
 * sitemap written into `buildDir` (what generate.ts does batch by batch).
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { addressKeysFrom, type BuildPluginServices } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { makeDateFormatter, type PageUrlStyle, type SiteSeoSettings } from "@caelo-cms/shared";
import {
  bodyContentDigests,
  ContentStates,
  ExtraSitemaps,
  MediaPass,
  prepareSeoPass,
  SITEMAP_PART_URLS,
  SiteFiles,
} from "@caelo-cms/static-generator";
import type { RenderFailure } from "../../deploy/render-failures.js";

export async function runSeoPass(args: {
  tx: TransactionRunner;
  plugins: BuildPluginServices;
  buildDir: string;
  /** Where og:images are read from (none of these fixtures has one unless set). */
  mediaRoot: string;
  pages: {
    pageId: string;
    pageSlug: string;
    pageTitle?: string;
    html: string;
    breadcrumbTrail?: readonly string[] | null;
  }[];
  /** #1752 — the title template and site name default to today's title and none. */
  settings: Omit<SiteSeoSettings, "titleTemplate" | "siteName"> &
    Partial<Pick<SiteSeoSettings, "titleTemplate" | "siteName">>;
  pageUrlStyle: PageUrlStyle;
  notFoundPageId: string | null;
  /** #1452 — the theme's bound default share image; none unless set. */
  siteShareImageAssetId?: string | null;
  /** The feed every page links; none unless set. */
  feed?: { readonly url: string; readonly title: string } | null;
  /** `report` builds as a Stage does (#1719); default `refuse`, as every other build. */
  unresolved?: "refuse" | "report";
  /**
   * #1900 — the first publication `{{page.updated_at}}` falls back to for a
   * page outside the record; by default no page of a fixture shows one.
   */
  firstPublishedAt?: (pageId: string) => string | null;
}): Promise<{
  sitemapEmitted: boolean;
  extraSitemaps: string[];
  renderFailures: readonly RenderFailure[];
}> {
  const media = new MediaPass({
    tx: args.tx,
    buildDir: args.buildDir,
    mediaRoot: args.mediaRoot,
    settings: { cdnEnabled: false, threshold: 5 },
    delivery: "link",
    unresolved: args.unresolved ?? "refuse",
  });
  const seo = await prepareSeoPass({
    tx: args.tx,
    plugins: args.plugins,
    // A test build's named pages: what composing their addresses reads.
    addressKeysOf: async (ids) => {
      const template = await args.plugins.addressKeyTemplate();
      return new Map([...new Set(ids)].map((id) => [id, addressKeysFrom(template, id)]));
    },
    media,
    pageIds: [...new Set(args.pages.map((p) => p.pageId))],
    settings: { titleTemplate: "{page_title}", siteName: null, ...args.settings },
    pageUrlStyle: args.pageUrlStyle,
    notFoundPageId: args.notFoundPageId,
    siteShareImageAssetId: args.siteShareImageAssetId ?? null,
    contentStates: await ContentStates.load(args.tx, { publishAt: new Date().toISOString() }),
    pageDates: {
      firstPublishedAt:
        args.firstPublishedAt ??
        ((pageId) => {
          throw new Error(`fixture: page ${pageId} shows {{page.updated_at}}; pass firstPublishedAt`);
        }),
      formatDate: makeDateFormatter(args.settings.siteLanguage),
    },
    feed: args.feed ?? null,
  });
  const pages = args.pages.map((p) => ({
    ...p,
    pageTitle: p.pageTitle ?? p.pageSlug,
    bodyDigests: bodyContentDigests(p.html),
  }));
  // #1753 — what the batch's structured data could not carry as given.
  const batchFailures = await seo.apply(pages);
  // The fixture renders no body through the generator: its pages are dated by their own rows.
  seo.recordStates(pages, (_pageId, updatedAt) => updatedAt);
  pages.forEach((p, i) => {
    const original = args.pages[i];
    if (original) original.html = p.html;
  });
  const write = (rel: string, content: string) =>
    writeFile(join(args.buildDir, rel), content, "utf8");
  // #1879 — the site files from the pages' entries, as the generator writes them.
  const extra = new ExtraSitemaps(args.settings.siteName ?? null);
  const site = new SiteFiles(extra);
  for (const [pageId, e] of await seo.entriesOf(pages)) {
    const page = pages.find((p) => p.pageId === pageId);
    site.add(
      pageId,
      {
        slug: page?.pageSlug ?? pageId,
        path: `/${page?.pageSlug ?? pageId}`,
        outputPath: `${page?.pageSlug ?? pageId}/index.html`,
        media: [],
        scripts: [],
        csp: [],
        ...e,
      },
      false,
    );
  }
  const sitemapEmitted = args.settings.sitemapEnabled && args.settings.siteBaseUrl.length > 0;
  if (sitemapEmitted) {
    // #1879 — the index and its parts, as the generator writes them.
    const sitemap = site.sitemapFiles(args.settings.siteBaseUrl);
    for (const [file, xml] of sitemap.parts) await write(file, xml);
    await write("sitemap.xml", sitemap.index);
  }
  // #1761 — the news and video sitemaps, as the generator writes them.
  const extraSitemaps = sitemapEmitted
    ? (await extra.write(write, { partUrls: SITEMAP_PART_URLS, hash: (xml) => xml })).files
    : [];
  return {
    sitemapEmitted,
    extraSitemaps,
    renderFailures: [...seo.renderFailures, ...batchFailures],
  };
}
