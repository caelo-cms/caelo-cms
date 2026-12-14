// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the build's plugin services of a run
 * on which no plugin is active.
 *
 * The passes ask the plugin host many questions while they render
 * (`BuildPluginServices`). With no plugin active every answer is fixed: no
 * contributor to any composition point, no list source, no head entry. A
 * shard has no plugin host to ask and no database behind one, so it gets
 * these answers as values. The two that depend on the install (the list
 * sources that installed, inactive plugins declare) come with the bundle.
 *
 * A question whose answer would need a plugin is a bug of the gate that
 * decided this run builds on the pipeline: it throws, loudly, instead of
 * rendering a page without the plugin's part.
 */

import type { BuildPluginServices } from "@caelo-cms/plugin-host";
import { resolveCanonicalUrl } from "@caelo-cms/shared";

/** A plugin answer a run without plugins can never need. */
function never(method: string): never {
  throw new Error(
    `the Stage pipeline asked the plugin host for "${method}", which only a build with an active plugin needs; such a build runs on the generator (a Caelo bug)`,
  );
}

/**
 * The plugin services of a run without active plugins.
 *
 * @param site the names of list sources plugins declare: the `dormant` ones
 *   (installed, not active), which a module may still iterate, and every
 *   declared name, for the marker check.
 */
export function noPluginServices(site: {
  readonly dormantSources: Readonly<Record<string, string>>;
  readonly pluginListNames: readonly string[];
}): BuildPluginServices {
  return {
    resolveListSources: async () => new Map(),
    dormantListSourceNames: async () => ({ ...site.dormantSources }),
    declaredListSourceNames: async () => [...site.pluginListNames],
    declaredPageSources: async () => [],
    hasListResolveContributors: async () => false,
    resolveListOverlays: async () => never("resolveListOverlays"),
    reportListOverlayIssues: async () => never("reportListOverlayIssues"),
    hasDeferralContributors: async () => false,
    resolveModuleDeferrals: async () => never("resolveModuleDeferrals"),
    hasContentVariantContributors: async () => false,
    resolveContentVariants: async () => never("resolveContentVariants"),
    hasLinkResolveContributors: async () => false,
    resolveLinkVariants: async () => never("resolveLinkVariants"),
    collectContributions: async () => ({
      head: new Map(),
      sitemap: new Map(),
      lang: new Map(),
      refused: new Map(),
    }),
    resolveShareImages: async () => ({ images: new Map(), refused: new Map() }),
    hasStructuredDataContributors: async () => false,
    collectStructuredData: async () => never("collectStructuredData"),
    hasSitemapEntriesContributors: async () => false,
    collectSitemapEntries: async () => never("collectSitemapEntries"),
    // No plugin claims the host slot: the URL is core's own composition.
    resolvePublicPageUrls: async (pages, urlContext) =>
      new Map(
        pages.map((page) => [
          page.id,
          resolveCanonicalUrl({
            siteBaseUrl: urlContext.siteBaseUrl,
            pagePath: page.currentPath,
            override: page.canonicalOverride,
            pageUrlStyle: urlContext.pageUrlStyle,
            host: null,
          }),
        ]),
      ),
    collectBuildAssets: async () => [],
    resolveAgentFiles: async () => ({ llmsTxt: false, llmsTxtBy: [] }),
    pluginPageReads: async () => ({}),
    listOverlayUnitReads: async () => [],
    addressKeyTemplate: async () => never("addressKeyTemplate"),
    stampedImportRenderKeys: async () => [],
    hasFeedSubscribers: async () => false,
    feedStageAdopt: async () => never("feedStageAdopt"),
    feedStageNeeds: async () => never("feedStageNeeds"),
    feedStageDeliver: async () => never("feedStageDeliver"),
    feedStageFinish: async () => never("feedStageFinish"),
  };
}
