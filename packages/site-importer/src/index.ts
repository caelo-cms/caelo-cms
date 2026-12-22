// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/site-importer — P14.
 *
 * Crawl an existing public site at a URL, extract per-page modules
 * (heuristic: header / N x sections / footer), pull theme tokens
 * from sampled CSS, and stage the result as draft pages the Owner
 * reviews + accepts in /settings/import.
 *
 * Pure ESM, depends only on htmlparser2 (already in the tree). Does
 * not require Playwright — uses Bun's native `fetch` + same-origin
 * BFS within `depth` + `maxPages` bounds. Screenshot capture +
 * computed-style token sampling (issue #247) run as the crawl worker's
 * always-on ground-truth pass via the Playwright screenshotter in
 * `screenshot.ts`; pages that end up without a screenshot carry a loud
 * `screenshot_missing` note, never a silent skip.
 */

export {
  type BoilerplateCandidate,
  type BoilerplatePageInput,
  type BoilerplatePlacement,
  type BoilerplateReport,
  type DetectBoilerplateOptions,
  detectBoilerplate,
} from "./boilerplate.js";
export {
  type ContentInventory,
  type ContentItem,
  type ContentItemKind,
  type CoverageOptions,
  type CoverageReport,
  checkContentCoverage,
  checkInventoryCoverage,
  extractContentInventory,
  imageBasename,
  type MissingContentItem,
  normHref,
} from "./content-inventory.js";
export {
  type BoilerplateStripTarget,
  collapseDuplicateNavs,
  filterPresetThemeTokens,
  type StrippedChromeBlock,
  stripBoilerplateSubtrees,
} from "./content-only.js";
export {
  type CrawlScope,
  hreflangMatchesLocale,
  isPathInScope,
  MAX_SKIPPED_REPORTED,
  normalizeCrawlUrl,
  pickLocaleAlternate,
  type SkippedUrl,
  stripTrailingSlashes,
} from "./crawl-scope.js";
export {
  CRAWL_SKIP,
  type CrawlCheckpoint,
  type CrawledPage,
  type CrawlFetchResult,
  type CrawlOptions,
  type CrawlProgress,
  type CrawlResult,
  crawlSite,
  isCrawlSkipError,
  type ListModeResolution,
  resolveListModeUrls,
} from "./crawler.js";
export {
  aggregateSiteDesignTokens,
  COLLECT_STYLE_SAMPLES_SCRIPT,
  deriveDesignTokens,
  type ElementStyleSample,
  normalizeColor,
  type PageDesignTokens,
  SAMPLE_ROLES,
  type SampleRole,
  type SiteDesignTokens,
  type TokenFrequency,
} from "./design-tokens.js";
export {
  type CrawlScopeEstimate,
  type EstimateOptions,
  estimateCrawlScope,
  estimateListScope,
} from "./estimate.js";
export {
  type ExtractedModule,
  type ExtractedPage,
  extractModulesFromHtml,
  extractPageCss,
  extractThemeTokens,
  extractTitle,
  type ModuleExtraction,
  stripCommentThreads,
  stripConsentNoise,
  stripConsentSubtrees,
} from "./extractor.js";
export { REMOVE_HIDDEN_ELEMENTS_SCRIPT } from "./hidden-elements.js";
export { htmlToMarkdown } from "./html-to-markdown.js";
export {
  type CdpSession,
  type IsolatedWorld,
  type IsolatedWorldPage,
  openIsolatedWorld,
} from "./isolated-world.js";
export {
  type ProposedModuleBlock,
  rebuiltHeaderHasLogoRef,
  type SourceLogoSignal,
  sourceHeaderHasLogoImage,
} from "./logo-signal.js";
export {
  type AltTextEntry,
  extractAltTexts,
  extractOutboundLinks,
  extractPageMeta,
  type HreflangAlternate,
  type LinkLocation,
  type OutboundLink,
  type PageMeta,
} from "./page-facets.js";
export {
  type ClusterSummary,
  computePageSignature,
  type PageSignatureInput,
  pathShape,
  summariseClusters,
} from "./page-signature.js";
export {
  type ClassifierLink,
  type ClassifyPageTypesInput,
  classifyPageTypes,
  type FilteredUrl,
  type PageType,
  type PageTypeMap,
  type PageTypeSource,
} from "./page-type-map.js";
export {
  fetchRenderedHtml,
  type RenderedFetchErr,
  type RenderedFetchOk,
  type RenderedFetchResult,
} from "./rendered-fetch.js";
export { type RepeatedSubtreeStrip, stripRepeatedSubtrees } from "./repeated-strip.js";
export { isPathAllowed, parseRobotsTxt, type RobotsRules } from "./robots.js";
export {
  assertPublicHttpUrl,
  EXTERNAL_URL_BLOCKED,
  ExternalUrlBlockedError,
  isExternalUrlBlockedError,
  isPublicIpAddress,
  type SafeFetchBinaryResponse,
  type SafeFetchOptions,
  type SafeFetchResponse,
  safeExternalFetch,
  safeExternalFetchBinary,
} from "./safe-fetch.js";
export {
  type BundledChromiumLaunch,
  bundledChromiumLaunchOptions,
  createPlaywrightScreenshotter,
  launchBundledChromium,
  type OriginHeaders,
  type RenderedHtml,
  type Screenshot,
  type Screenshotter,
  type ServedResponse,
  type ServeOwnOrigin,
} from "./screenshot.js";
export {
  discoverSitemapUrls,
  extractLocValues,
  type SitemapDiscovery,
  type TextFetcher,
} from "./sitemap.js";
