// SPDX-License-Identifier: MPL-2.0

// #1271 — what a build references instead of containing (media, fonts),
// and the stored digests every provider knows those files by.
export {
  ASSET_REFERENCES_FILE,
  type AssetReference,
  type AssetReferences,
  assetSourcePath,
  BUILD_INTERNAL_FILES,
  parseAssetReferences,
  readAssetReferences,
} from "./asset-references.js";
// #1877 — where a build's files go, and a bounded window of files in flight.
export {
  type BuildFileWrite,
  type BuildOutput,
  DiskOutput,
  FilesInFlight,
} from "./build-output.js";
// Epic #1872 (#1878–#1881) — the Stage's build record: the site files
// assembled from every built page's entries, and how a Stage plans.
export type { PageEntries } from "./build-record/entries.js";
export {
  faceDigest,
  linkDigestOf,
  type PageFace,
  setFaceOf,
  stableJson,
} from "./build-record/faces.js";
export {
  applyKeyRows,
  dropKeyRowsOf,
  holdsKeyRows,
  holdsKeys,
  type KeyGroup,
  type KeyRowsPlan,
  type KeySource,
  type KeyState,
  keyGroupHash,
  keyStatesOf,
  planKeyRows,
  prepareKeyRows,
  readerPairsOf,
  readersOf,
  rebuildKeyRows,
  wipeKeyRows,
} from "./build-record/key-rows.js";
export {
  type PlanBase,
  type PlanNow,
  type PlanReason,
  planStage,
  type RecordedPage,
  type RecordReader,
  type StagePlan,
} from "./build-record/plan.js";
export {
  loadChanges,
  loadRunPluginReads,
  mergeReads,
  runsKeptKeyRows,
  stageConsumerName,
} from "./build-record/record-io.js";
// #1881 — the sample check's pick, shared with the Stage pipeline.
export { pickSample, samplePagesOf, stratifiedSample } from "./build-record/sample.js";
export {
  PAGE_SEGMENTS,
  pageSegmentOf,
  type SegmentSummary,
  type SiteSummary,
  siteSummarySchema,
} from "./build-record/segments.js";
export { pageCspFacts, SiteFiles } from "./build-record/site-files.js";
export { RENDER_EPOCH, siteKeyOf } from "./build-record/site-key.js";
export { BuildRefusal } from "./build-refusal.js";
// #1875 D2 — the check verdicts a build leaves, stored after its transaction.
export {
  BuildVerdicts,
  storeVerdicts,
  storeVerdictsAfterBuild,
  type VerdictWrites,
} from "./check-verdicts.js";
export { withChunkTransactions } from "./chunk-transactions.js";
// docs/dev/search-engine-feed.md — what a build changes live per page.
export {
  type BodyDigests,
  bodyContentDigests,
  pageContentFingerprint,
  pageContentFingerprintV1,
  pluginRegionsDigest,
} from "./content-fingerprint.js";
export { ContentStates, type FeedEntry } from "./content-states.js";
// issue #150 — theme web-font resolver (see fonts-resolver.ts header
// for why it lives here). admin-core re-exports this surface.
// #592 — the build's content-variants pass (resolution + loud refusal).
export { resolveBuildContentVariants } from "./content-variants-pass.js";
export {
  clearSiteFontUsageCache,
  loadSiteFontUsage,
  siteFontUsageReads,
} from "./font-usage-sources.js";
export {
  clearFontResolverMemo,
  defaultFontsCacheDir,
  type ResolvedThemeFonts,
  type ResolveThemeFontsArgs,
  resolveThemeFonts,
} from "./fonts-resolver.js";
export type { BuildRecordSummary } from "./generate.js";
export {
  BuildStopped,
  buildRobotsTxt,
  type DeployTarget,
  envNoindexBuildError,
  type GenerateResult,
  generateSite,
  manifestBakesEnvNoindex,
  PAGE_BATCH,
  pageOutputPath,
} from "./generate.js";
// Epic #1107 — the list render data assembler the preview loader shares
// with the build (admin-core `lists/load.ts`).
export {
  assembleListRenderData,
  assembleListRenderDataFrom,
  type ListRenderBase,
  ListRenderDataError,
  type ListRenderSources,
  type LoadedListRenderData,
  renderVariants,
  withListOverlays,
} from "./list-data.js";
export {
  parseAtomFeed,
  patchSitemapLastmod,
  updateAtomFeed,
} from "./live-search-files.js";
// #1271 — the build's media pass (references by stored digest).
export { type MediaDelivery, MediaPass } from "./media-pass.js";
// SEO fill-once at the build: the admin's start gate and a Stage by reach (#1882).
export {
  MissingMetaDescriptionRefusal,
  type MissingMetaDescriptions,
  pagesMissingMetaDescription,
} from "./missing-meta-descriptions.js";
// #802 — the file the designated 404 page ships as (the quality audit
// loads it there, not at the page's own path).
export { NOT_FOUND_PAGE_FILE } from "./not-found-page.js";
export type { PageRow } from "./page-batch.js";
export {
  axisSpecHash,
  cachedPinnedFaceSlices,
  type PinnedSlice,
  type SliceManifest,
} from "./pinned-font-delivery.js";
// Epic #1872 — the Stage pipeline (docs/dev/stage-pipeline.md): the formats
// of a run's objects, the coordinator's reads and assembly, and the shard.
export {
  decodeBundle,
  type EncodedSegment,
  encodeBundle,
  sha256Hex,
} from "./pipeline/bundle.js";
export {
  type ChunkContentRead,
  headPageOf,
  readChunkContent,
} from "./pipeline/chunk-read.js";
export {
  type BatchConsumer,
  CORE_CONSUMERS,
  type ConsumerContext,
  type ConsumerOutput,
  consumersFingerprint,
  consumerVersions,
  type RenderedPage,
  registerConsumer,
  stageConsumers,
} from "./pipeline/consumers.js";
export { CONTENT_READ_CODE, heldInstancesOf } from "./pipeline/content.js";
export {
  type ChunkContent,
  CONTENT_FORMAT,
  chunkContentSchema,
} from "./pipeline/content-format.js";
export {
  type EntriesRules,
  type PlannedEntriesPage,
  pageEntriesIssues,
} from "./pipeline/entries-check.js";
export {
  CHUNK_PAGES,
  type ChunkHead,
  type ChunkInput,
  type ChunkRef,
  type ChunkResult,
  chunkResultSchema,
  type Finding,
  INPUT_POLL_MS,
  type PackFile,
  type PackIndex,
  type PackPage,
  PIPELINE_FORMAT,
  packIndexSchema,
  type RunManifest,
  runManifestSchema,
  type SegmentRef,
  type ShardSummary,
  shardSummarySchema,
} from "./pipeline/formats.js";
export { packFileBytes } from "./pipeline/pack.js";
export {
  MAX_FILES_PER_PAGE,
  MAX_SHARED_FILES,
  type PackPathRules,
  type PlannedPackPage,
  packPathIssues,
  pageScriptNameFits,
  plannedFileOf,
} from "./pipeline/pack-check.js";
export {
  type FaceDigests,
  facesOf,
  PIPELINE_RECORD,
  pipelineSiteKey,
  planNowOf,
} from "./pipeline/plan.js";
export { assertServableSite, chunkPagesOf, chunksOf } from "./pipeline/preflight.js";
export { fileHash } from "./pipeline/render-chunk.js";
export { runShard, type ShardChunkEvent, ShardSetupError } from "./pipeline/shard.js";
export {
  type AssembledSite,
  type AssemblyPage,
  type BuildAssets,
  type KeptSegments,
  SiteAssembly,
} from "./pipeline/site-assembly.js";
export { type SiteContext, siteContextOf } from "./pipeline/site-context.js";
export {
  type MediaRow,
  type PageFaceRow,
  readSiteInputs,
  type SiteInputs,
  type SiteSegment,
} from "./pipeline/site-inputs.js";
export {
  type ObjectTransport,
  registerTransport,
} from "./pipeline/transports.js";
export {
  chunkedFileStream,
  chunkedStream,
  digestBytes,
  digestFile,
  digestProfile,
  digestStream,
  gzipHostingBytes,
  HOSTING_GZIP_LEVEL,
  hostingChunks,
  hostingGzip,
  hostingGzipOf,
  type PublishedDigest,
} from "./published-digest.js";
// #1454 — the CSP a build derives from its pages and plugin sources, for a
// fixture that serves a page with the headers a host would send.
export { type CspPageFacts, type CspPartial, CspScanner } from "./security-headers-pass.js";
export {
  buildRobotsTxtWithSitemap,
  extraSitemapFiles,
  followUpHeadEntries,
  prepareSeoPass,
  readSeoSettings,
} from "./seo-pass.js";
// #1879 — the sitemap index and its parts, for every reader of the sitemap.
export {
  isSitemapPart,
  patchIndexLastmod,
  readWholeSitemap,
  SITEMAP_INDEX_FILE,
  SITEMAP_PART_URLS,
  sitemapPartFiles,
  sitemapPartIn,
} from "./sitemap-index.js";
export { ExtraSitemaps } from "./structured-data-pass.js";
// #1877 — the mirror into `current/` by hard links; the self-hosted
// publisher's promote, rollback and plugin-data releases use it too.
export { type SyncSummary, syncContents } from "./sync-contents.js";
