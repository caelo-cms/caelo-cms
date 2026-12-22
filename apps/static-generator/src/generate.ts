// SPDX-License-Identifier: MPL-2.0

import { fontReader } from "@caelo-cms/font-service";
import {
  type ComposedModuleRef,
  type FeedStageFinish,
  type ListOverlayUnitReads,
  placementKey,
} from "@caelo-cms/plugin-host";
import type { ListUnitKind } from "@caelo-cms/plugin-sdk";
import {
  MissingMetaDescriptionRefusal,
  pagesMissingMetaDescription,
} from "./missing-meta-descriptions.js";
import { ModuleDefinitions } from "./module-definitions.js";
import { PageOutputCollector, PUBLISHED_PAGES_FILTER } from "./page-output.js";
import { SITEMAP_INDEX_FILE, sitemapPartUrlsOf } from "./sitemap-index.js";

/**
 * Static generator entry point. Takes a transaction handle on `cms_admin`
 * plus a `DeployTarget` and emits one HTML file per published page into
 * a fresh build directory, then mirrors the build into `current/` so
 * the serving layer (Caddy / nginx) sees the latest content.
 *
 * Layout per env:
 *   output/<env>/builds/<runId>/  ← fresh build, immutable once done
 *   output/<env>/builds/<runId>/index.html / robots.txt / ...
 *   output/<env>/current/         ← regular dir mirroring the latest build
 *
 * Caddy bind-mounts `output/<env>` and serves from `/srv/current`. We
 * sync the build into `current/` in place rather than swapping a symlink
 * because Docker Desktop / VirtioFS bind mounts on macOS don't follow
 * symlinks reliably across the host/container boundary. The
 * `builds/<runId>/` archive stays immutable for content-addressed
 * rollback (`deploy.rollback` re-syncs an older build into `current/`).
 *
 * Composition reuses `composePageWithLayout` from shared, with nested
 * modules rendered by the same recursive renderer as the editor preview,
 * so preview and production produce the same HTML.
 *
 * #1271 — memory does not grow with the site. Pages are loaded
 * {@link PAGE_BATCH} at a time (their placements, variants and nested
 * modules, page-batch.ts) and composed, rewritten and written in chunks of
 * at most {@link CHUNK_HTML_CHARS} of HTML; what a
 * later step needs from every page is a small record per page. Media and
 * fonts are never read: the build references them by their stored digests
 * (asset-references.ts) and the publisher delivers them — self-hosted
 * hard-links them into the build (`mediaDelivery: "link"`).
 *
 * #1812 — a build is never partial: it renders every page of its target,
 * and nobody tells it which pages changed. Every publisher makes the
 * served site equal to the build's file list (a page the build does not
 * list is deleted), so a build of some pages would take every other page
 * offline. The build's page record is its `routing-manifest.json`.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type AddressKeyTemplate,
  addressKeysFrom,
  type BuildPluginServices,
  injectPluginAssets,
  PLUGIN_ASSETS_LEFT_OUT,
  stampedImportKeys,
  stampedImportsOf,
  withAssetContent,
} from "@caelo-cms/plugin-host";
import { type TransactionRunner, textArray, uuidArray } from "@caelo-cms/query-api";
import {
  assertNoPageParts,
  type BuildSearchFeed,
  buildMediaUrl,
  ChromeRenders,
  ComposeError,
  type ComposeFonts,
  type ComposeTheme,
  type ComposeThemeAsset,
  collectListModuleRefs,
  composePageWithLayout,
  composeSiteHeaders,
  createListRenderContext,
  FAVICON_VARIANT,
  FEED_CONTENT_TYPE,
  FEED_FILE,
  fontUnresolvableMarker,
  formatStaticFilesManifest,
  hasPageUpdatedToken,
  indexNowKeyFile,
  isRasterImageMime,
  LIST_QUERY_MAX_LIMIT,
  type ListRenderContext,
  linkMarkersOf,
  type MarkupLeftOpen,
  type MediaRef,
  makeDateFormatter,
  neutraliseSourceMarkers,
  PAGE_BODY_END,
  type PaginationRequest,
  type PartTiming,
  PhaseTimer,
  type PhaseTiming,
  type PluginCspSources,
  pagedPath,
  pluginCspSourcesSchema,
  type ReadKey,
  RenderReads,
  type RobotsRules,
  readKey,
  refusedReferenceImage,
  renderEveryPage,
  runBatched,
  SECURITY_HEADERS_BUILD_FILE,
  type SiteHeaderSet,
  type SiteSecurityPolicy,
  STATIC_FILES_MANIFEST_FILE,
  type StaticFileContentType,
  sectionListName,
  servableRedirectTargetIssue,
  setPageUpdatedDates,
  siteFeedLink,
  siteSecurityPolicySchema,
  staticFileCollisions,
  staticFileContentTypeHeader,
  stripContentInstances,
  stripPageParts,
  type ThemeDocument,
  themeFaviconRendition,
  trimSlashes,
  useVerdictStore,
  WEBSUB_HUB_URL,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { ASSET_REFERENCES_FILE, serializeAssetReferences } from "./asset-references.js";
import { renderAtomFeed } from "./atom-feed.js";
import { type BuildOutput, DiskOutput } from "./build-output.js";
import {
  type BuildPlan,
  frameKeys,
  keyFactsOf,
  loadFaces,
  planBuild,
} from "./build-record/build-plan.js";
import { type PageEntries, type PageMediaRef, readPageEntries } from "./build-record/entries.js";
import { setFaceOf } from "./build-record/faces.js";
import {
  keptOffers,
  keptPages,
  type RecordRow,
  readerPages,
  writeProgress,
  writeRecordRows,
} from "./build-record/record-io.js";
import {
  compareSample,
  type RecordedOutput,
  RecordUnreadableError,
  recordedOutputs,
  type SampleMismatch,
  SampleMismatchError,
  samplePagesOf,
  stratifiedSample,
} from "./build-record/sample.js";
import { pageCspFacts, SiteFiles } from "./build-record/site-files.js";
import { type SiteKey, siteKeyOf } from "./build-record/site-key.js";
import { BuildRefusal } from "./build-refusal.js";
import { BuildVerdicts, type VerdictWrites } from "./check-verdicts.js";
import { type BodyDigests, bodyContentDigests } from "./content-fingerprint.js";
import { ContentStates } from "./content-states.js";
import { type ContentTimes, contentTimeOf, readSiteContentTimes } from "./content-times.js";
import type { VariantComposeModule } from "./content-variants-pass.js";
import { publishFontFiles } from "./font-assets.js";
import { loadSiteFontUsage } from "./font-usage-sources.js";
import { defaultFontsCacheDir, resolveThemeFonts } from "./fonts-resolver.js";
import { loadBuildLinkIndex } from "./link-index.js";
import { loadBuildListRenderData, renderVariants, withListOverlays } from "./list-data.js";
import {
  type BatchListOverlays,
  BuildListOverlays,
  type OverlayBatchPage,
} from "./list-overlay-batches.js";
import { buildLlmsTxt, LLMS_TXT_CONTENT_TYPE, LLMS_TXT_FILE } from "./llms-txt.js";
import {
  type MediaDelivery,
  MediaPass,
  mediaRenderFailure,
  readMediaSettings,
} from "./media-pass.js";
import { MinifyCache, minifyPageAssets, minifyPluginAsset } from "./minify-pass.js";
import {
  assertNoRenderFailures,
  type RenderFailure,
  renderFailuresOf,
  stagedRenderFailures,
} from "./nested-modules-pass.js";
import {
  NOT_FOUND_PAGE_FILE,
  notFoundPageBuildError,
  readNotFoundPageId,
} from "./not-found-page.js";
import {
  type LayoutModule,
  type LoadedBatch,
  loadBatch,
  type PageRow,
  parseModuleFields,
  resolveDeferredModules,
} from "./page-batch.js";
import {
  type BuildPageData,
  buildPageUrls,
  buildPublicUrls,
  listTypeSourceNames,
} from "./page-data-pass.js";
import { PageDataRegions } from "./page-data-regions.js";
import { PageScripts } from "./page-scripts-pass.js";
import {
  assertPaginationRenderable,
  followUpCollisionError,
  type TruncatedListReport,
} from "./pagination-pass.js";
import { rewritePreviewFontUrls } from "./preview-font-urls.js";
import {
  GENERATOR_MEMORY,
  liveHeapBytes,
  measuresLiveHeap,
  peakRssBytes,
} from "./process-memory.js";
import { ReadAhead } from "./read-ahead.js";
import { redirectFiles } from "./redirects-pass.js";
import { CspScanner } from "./security-headers-pass.js";
import {
  buildRobotsTxtWithSitemap,
  prepareSeoPass,
  readRobotsRules,
  readSeoSettings,
  requireSiteLanguage,
} from "./seo-pass.js";
import { ExtraSitemaps } from "./structured-data-pass.js";
import { syncContents } from "./sync-contents.js";

/** #1881 — files taken over from the last Stage at once (a link each, or a copy in the provider). */
const KEEP_PARALLELISM = 32;

/**
 * #1271 — pages loaded together (placements, variants, nested modules,
 * plugin list sources): one round of statements and plugin calls per 200
 * pages. They are composed and written in chunks ({@link CHUNK_HTML_CHARS}).
 */
export const PAGE_BATCH = 200;

/**
 * #1883 — a build asked to stop (its request's limit is near, or the
 * operator's Stop) ends between two chunks: what it built is committed
 * with its record and progress, and the next Stage continues from there.
 */
export class BuildStopped extends Error {
  override readonly name = "BuildStopped";
  constructor(
    readonly pagesDone: number,
    readonly pagesTotal: number,
  ) {
    super(`${pagesDone} of the ${pagesTotal} pages it planned were built before the build stopped`);
  }
}

/**
 * #1883 — the pages of one batch: {@link PAGE_BATCH}, or fewer when
 * `CAELO_PAGE_BATCH` asks (the tests build a small site in several chunks).
 */
export function pageBatchOf(env: Readonly<Record<string, string | undefined>>): number {
  const asked = Number(env.CAELO_PAGE_BATCH);
  return Number.isInteger(asked) && asked > 0 && asked < PAGE_BATCH ? asked : PAGE_BATCH;
}

/**
 * Composed HTML (in string length) a chunk of a batch reaches before its
 * pages go through the per-page passes and are written. What bounds the
 * build's memory is not the page count but the bytes composed between two
 * collections: composing and rewriting a page (slot fills, head
 * injections, media, SEO, plugin passes, minify) allocates ~10x its HTML in
 * short-lived string copies, which the engine collects late (the full
 * collection after each chunk). Measured on 170 KB pages (searchVIU-like,
 * 2026-11-01): a 200-page batch was 34 MB of HTML and peaked the generator
 * at ~650 MB; in 8 MB chunks it stays at ~370 MB whatever the page count
 * (docs/dev/build-memory.md). Small pages still go 200 at a time
 * (PAGE_BATCH is reached first).
 */
export const CHUNK_HTML_CHARS = 8 * 1024 * 1024;

/**
 * #1876 S3 — {@link CHUNK_HTML_CHARS}, or less when `CAELO_CHUNK_HTML_CHARS`
 * asks (the tests write a batch of small pages in several chunks).
 */
export function chunkHtmlCharsOf(env: Readonly<Record<string, string | undefined>>): number {
  const asked = Number(env.CAELO_CHUNK_HTML_CHARS);
  return Number.isInteger(asked) && asked > 0 && asked < CHUNK_HTML_CHARS
    ? asked
    : CHUNK_HTML_CHARS;
}

/** The pages of a batch composed since the previous chunk was written. */
interface PageChunk {
  readonly pages: BuiltPage[];
  readonly paginatedOverviews: { path: string; slug: string }[];
  /** Pages of the batch taken into this chunk (a page with no placements included). */
  pageCount: number;
  /** Length of the HTML composed into it. */
  htmlChars: number;
}

function newPageChunk(): PageChunk {
  return { pages: [], paginatedOverviews: [], pageCount: 0, htmlChars: 0 };
}

export interface DeployTarget {
  readonly id: string;
  readonly name: string;
  readonly env: "dev" | "staging" | "production";
  readonly outDir: string;
  readonly baseUrl: string;
  readonly robotsDefault: "index" | "noindex";
  /**
   * v0.2.85 — per-target page emission style.
   *
   * 'directory'    → emit `<slug>/index.html`. The default.
   *                  GCS bucket-website mode serves /<slug>/ →
   *                  <slug>/index.html. /foo (no trailing slash)
   *                  301s to /foo/index.html, exposing `.html`
   *                  in the URL bar.
   * 'no-extension' → emit `<slug>` (no extension) with explicit
   *                  Content-Type: text/html. /foo → 200 page;
   *                  /foo/ and /foo/index.html don't exist → 404.
   *                  Canonical URLs become /foo (no trailing slash).
   *                  No redirects needed because there's nothing
   *                  to redirect away from.
   *
   * Optional with a 'directory' default so callers that haven't
   * been updated (tests, older subprocess invocations) keep the
   * pre-v0.2.85 behavior.
   */
  readonly pageUrlStyle?: "directory" | "no-extension";
}

export interface GenerateResult {
  /**
   * #1875 D2 — the check verdicts to store after the build, in a short
   * transaction of their own (`storeVerdicts`, check-verdicts.ts): never in
   * the build's. Not part of what the generator reports.
   */
  readonly verdicts: VerdictWrites;
  readonly pageCount: number;
  /** #1883 — the page batches it rendered, each in a transaction of its own. */
  readonly batches: number;
  readonly fileCount: number;
  readonly durationMs: number;
  /**
   * Where `durationMs` went, pass by pass, in build order. A Stage
   * reports them with its own steps (deploy_runs.phase_timings).
   */
  readonly phases: readonly PhaseTiming[];
  /** Absolute path to the build dir under builds/<runId>. */
  readonly buildDir: string;
  /** #1271 — the generator process's peak resident memory over the build, in MiB. */
  readonly peakRssMb: number;
  /** #1454 — the headers of this build's pages, also in its `_security-headers.json`. */
  readonly securityHeaders: SiteHeaderSet;
  /**
   * #1706 — the Owner's robots.txt rules this build was made with. Its run
   * records them (`deploy_runs.robots_rules`): the Publish live and the
   * rollback that ship it write the live robots.txt from them.
   */
  readonly robotsRules: RobotsRules;
  /**
   * Epic #724 — internal links whose target page exists but is not
   * published, so this build does not contain it. Per the #724 decision
   * a warning at Stage; the blocking check for Publish live / promote
   * consumes the same list (rollout F). Missing targets never get here:
   * they fail the build in the render gate.
   */
  readonly unpublishedLinkTargets: readonly UnpublishedLinkTarget[];
  /**
   * #1240 — links a staging build rendered into another language, because
   * the target has no version in the linking page's. The build is the truth
   * about its own files: Publish live refuses a Stage that has any. Always
   * empty outside staging (a production build refuses such a link).
   */
  readonly crossVariantLinks: readonly CrossVariantLink[];
  /**
   * #1257 — page lists cut at the query cap (50): the overview shows 50
   * of more matches. A warning at Stage; paginating the list fixes it.
   */
  readonly truncatedLists: readonly TruncatedListReport[];
  /**
   * #1604 — the content a staging build could not render (the first
   * `REPORTED_RENDER_FAILURES`, in build order). Its pages shipped with
   * the broken spot as the editor preview shows it; the run records these
   * and Publish live refuses the build. Always empty outside a full
   * staging build: every other build stops on a render failure.
   */
  readonly renderFailures: readonly RenderFailure[];
  /** How many render failures the build had in all (`renderFailures` lists the first). */
  readonly renderFailureCount: number;
  /**
   * #1843 — the content feed of this Stage: null when no plugin subscribes
   * to the staged pages or the build is no Stage; else whose handler failed.
   */
  readonly pageOutput: FeedStageFinish | null;
  /**
   * What the build changes live per page, its feed and its IndexNow key
   * (docs/dev/search-engine-feed.md). A Stage records it with the run; the
   * Publish live that ships the build makes it the live record.
   */
  readonly searchFeed: BuildSearchFeed;
  /**
   * Epic #1872 (#1878, #1881) — a Stage's build record: how the build was
   * planned and what the next Stage plans from (its rows are pending under
   * the run until `deploy.finish_trigger` makes them the record). Null for
   * every other build.
   */
  readonly record: BuildRecordSummary | null;
}

/** How a Stage's build was planned, and the record's state it leaves (see GenerateResult.record). */
export interface BuildRecordSummary {
  readonly targetId: string;
  readonly plan:
    | { readonly kind: "full"; readonly cause: string }
    | {
        readonly kind: "incremental";
        /** The pages the changes reach. */
        readonly rendered: number;
        /** Kept pages built again by the sample check (and found as recorded). */
        readonly sampled: number;
        readonly kept: number;
        readonly removed: number;
        readonly reasons: Readonly<Record<string, number>>;
      };
  /** The run whose record and files this build started from; null: none. */
  readonly baseRunId: string | null;
  readonly siteKey: SiteKey;
  readonly keyFacts: Readonly<Record<string, string>>;
  /** #1879 — the hash of each sitemap part this build shipped, by file. */
  readonly siteFiles: Readonly<Record<string, string>>;
  /** The highest changed-key mark the plan read: the Stage clears the keys up to it. */
  readonly throughSeq: string | null;
  /**
   * #1883 — the runs of this build (the stopped ones it continued, and
   * itself) and whether it builds every page: a Stage that ends leaves no
   * other page's row in a record built for every page.
   */
  readonly progress: { readonly runIds: readonly string[]; readonly fullBuild: boolean };
}

/** One page linking to a page this build does not ship. */
export interface UnpublishedLinkTarget {
  /** The page carrying the link. */
  readonly pageSlug: string;
  readonly pagePath: string;
  /** The page the link renders to (after the page-variant mapping) and its URL. */
  readonly targetPageId: string;
  readonly targetUrl: string;
}

/** One link rendered to a page in another language. */
export interface CrossVariantLink {
  /** The page carrying the link. */
  readonly pageId: string;
  readonly pagePath: string;
  /** The page the link renders to, its URL, and the language it lacks. */
  readonly targetPageId: string;
  readonly targetUrl: string;
  readonly variant: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * An id list as a SQL array literal. v0.2.80 — drizzle's bound-array
 * interpolation through bun-sql produced invalid SQL inside transactions
 * (`ANY(($1)::uuid[])` with a scalar parameter), so the ids are inlined;
 * each is checked to be a UUID first, so nothing else reaches the SQL.
 */
function uuidArrayLiteral(ids: ReadonlyArray<string>): string {
  for (const id of ids) {
    if (!UUID_RE.test(id)) throw new Error(`uuidArrayLiteral: not a UUID: ${id}`);
  }
  return `ARRAY[${ids.map((id) => `'${id}'`).join(",")}]`;
}

/** Optional progress callback so the parent process can show pagesDone/total. */
export type ProgressCallback = (progress: { pagesDone: number; pagesTotal: number }) => void;

/**
 * Maps a COMPOSED public path (`pages.current_path`, #390) to its
 * emitted file. "/" becomes `index.html`; "/de/pricing" becomes
 * `de/pricing/index.html` (directory style) or `de/pricing`
 * (no-extension) so static hosts serve clean URLs. Home stays at
 * `index.html` regardless of style — the bucket root must serve
 * something for `/`, and the page's canonical points at `/` so search
 * engines consolidate either way.
 */
export function pageOutputPath(
  currentPath: string,
  pageUrlStyle: "directory" | "no-extension" = "directory",
): string {
  const trimmed = trimSlashes(currentPath);
  if (trimmed.length === 0) return "index.html";
  for (const seg of trimmed.split("/")) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new Error(`static-generator: invalid page path "${currentPath}"`);
    }
  }
  return pageUrlStyle === "no-extension" ? trimmed : `${trimmed}/index.html`;
}

/**
 * #802 — the file a built page is written to: `404.html` for the
 * designated 404 page (whatever the URL style; see not-found-page.ts),
 * its composed path ({@link pageOutputPath}) otherwise.
 */
export function builtPageOutputPath(
  page: { readonly pageId: string; readonly currentPath: string },
  notFoundPageId: string | null,
  pageUrlStyle: "directory" | "no-extension" = "directory",
): string {
  if (notFoundPageId !== null && page.pageId === notFoundPageId) return NOT_FOUND_PAGE_FILE;
  return pageOutputPath(page.currentPath, pageUrlStyle);
}

/**
 * Migration run #9 R10 (issue #262) — a full-site staging/production
 * build that selects ZERO pages is not a servable site; every URL on
 * the target would 404. Run #9 hit exactly this: a migration creates
 * pages as drafts, staging filters to `status='published'`, and the
 * operator's first Stage "succeeded" with page_count=0 — success toast,
 * empty site. Per CLAUDE.md §2 (no fallbacks pre-1.0) this must fail
 * loudly with the next step, not ship an empty build.
 *
 * Scope: non-dev targets only. `dev` is an unfiltered debugging surface.
 *
 * @returns the error message to throw, or null when the build may
 *   proceed. Pure so the guard is unit-testable without a DB.
 */
export function zeroPageBuildError(args: {
  pageCount: number;
  env: DeployTarget["env"];
}): string | null {
  if (args.pageCount > 0 || args.env === "dev") return null;
  return (
    `static-generator: 0 published pages for env='${args.env}' — nothing to serve. ` +
    "Pages with status='draft' are live-edit-only and never ship to staging or production. " +
    "Publish the pages first (AI: `set_pages_status_many`; UI: the bulk publish action on /content/pages or the /edit status toggle), then re-run the deploy."
  );
}

/**
 * issue #302 (run #14 finding) — a full staging/production build where NO
 * page lands at the bucket root (`index.html`) ships a site whose `/`
 * 404s. The migration flow hit exactly this: the rebuilt homepage carried
 * a source-derived slug, `pageOutputPath` only roots the slugs "", "home"
 * and "index", and nothing failed — the operator found the 404 by hand.
 * Per CLAUDE.md §2 (no fallbacks pre-1.0) this fails loudly with the fix
 * spelled out instead of shipping an unservable root.
 *
 * Scope mirrors `zeroPageBuildError`: non-dev targets.
 *
 * @returns the error message to throw, or null when the build may proceed.
 *   Pure so the guard is unit-testable without a DB.
 */
export function missingRootPageError(args: {
  /** Every emitted page path (relative, e.g. "index.html", "about/index.html"). */
  outputPaths: readonly string[];
  /** Every built page's slug — any of them could claim the root. */
  rootEligibleSlugs: readonly string[];
  env: DeployTarget["env"];
}): string | null {
  if (args.env === "dev") return null;
  if (args.outputPaths.includes("index.html")) return null;
  if (args.rootEligibleSlugs.length === 0) return null;
  const sample = args.rootEligibleSlugs.slice(0, 10).join(", ");
  return (
    `static-generator: no page serves the site root '/' for env='${args.env}' — ` +
    `none of the ${args.outputPaths.length} published page(s) maps to index.html, so visitors hitting the bare domain get a 404. ` +
    "Designate the intended homepage and make sure it is published (AI: `set_home_page`, then `set_pages_status_many` if it is a draft; UI: the page's settings), then re-run the deploy. " +
    "Do not rename another page's slug to 'home' — that moves its URL. " +
    `Root-eligible slugs in this build: ${sample}${args.rootEligibleSlugs.length > 10 ? ", …" : ""}`
  );
}

/**
 * #1257 — a page file that other pages would need as a directory. In the
 * `no-extension` style a page IS a file (`guides`), so nothing can be
 * served below its URL: neither a nested page (`guides/intro`) nor a
 * paginated overview's follow-up page (`guides/page/2`). Writing both
 * fails with EISDIR halfway through the write pass; this names the pages
 * and the fix before any file is written.
 *
 * @returns the error message to throw, or null. Pure for tests.
 */
export function outputPathCollisionError(relPaths: readonly string[]): string | null {
  const registry = new OutputPathRegistry();
  for (const p of relPaths) registry.add(p);
  return registry.collisionError();
}

/**
 * #1271 — the output paths of a build, checked as they are added (page 1
 * paths up front, a paginated overview's follow-up paths per batch), so a
 * file that other pages need as a folder is named before anything is
 * written below it — without holding every path twice.
 */
export class OutputPathRegistry {
  readonly #files = new Set<string>();
  readonly #dirs = new Set<string>();
  readonly #hits = new Set<string>();

  /** Add one build-relative output path. */
  add(relPath: string): void {
    const segs = relPath.split("/");
    for (let i = 1; i < segs.length; i += 1) {
      const dir = segs.slice(0, i).join("/");
      if (this.#files.has(dir)) this.#hits.add(`${dir} (needed as a folder by ${relPath})`);
      this.#dirs.add(dir);
    }
    if (this.#dirs.has(relPath)) {
      // An earlier path sits below this one: name each such path once.
      this.#hits.add(`${relPath} (needed as a folder by another page)`);
    }
    this.#files.add(relPath);
  }

  /** The refusal for the collisions found so far, or null. */
  collisionError(): string | null {
    if (this.#hits.size === 0) return null;
    const listed = [...this.#hits].slice(0, 10).join(", ");
    return (
      `static-generator: ${this.#hits.size} page(s) are served as files but other pages sit below their URL: ${listed}. ` +
      "In the no-extension URL style a page cannot have nested pages or follow-up pages of a paginated list (<path>/page/<n>). " +
      "Next step: switch the deploy target to the directory URL style (Ops → Deploy), or move the nested pages / remove paginate from that page's list."
    );
  }

  /** Throw {@link collisionError} when there is one. */
  assertNone(): void {
    const e = this.collisionError();
    if (e !== null) throw new Error(e);
  }
}

/**
 * Renders the robots.txt body. `index` mode allows everything; `noindex`
 * blocks all crawlers — required for staging per CMS_REQUIREMENTS §6.
 */
export function buildRobotsTxt(robots: "index" | "noindex"): string {
  if (robots === "noindex") {
    return "User-agent: *\nDisallow: /\n";
  }
  return "User-agent: *\nAllow: /\n";
}

/**
 * True when a build's routing-manifest.json says (or, by omission,
 * implies) that its HTML carries the target env's `noindex` robots meta.
 * Builds from before the env-independent SEO pass baked staging's
 * `noindex` into every page and omit the `envNoindexInHtml: false`
 * flag; promoting one of those to an indexable target would ship
 * `noindex` on every production page, so promote refuses them
 * (see {@link envNoindexBuildError}).
 */
export function manifestBakesEnvNoindex(manifest: unknown): boolean {
  if (typeof manifest !== "object" || manifest === null) return true;
  return (manifest as { envNoindexInHtml?: unknown }).envNoindexInHtml !== false;
}

/**
 * The operator/AI-facing refusal every publisher's promote throws for a
 * source build whose pages carry the source env's `noindex` meta.
 */
export function envNoindexBuildError(sourceBuildId: string): Error {
  return new Error(
    `staged build ${sourceBuildId} was rendered with the staging target's noindex baked into every page, ` +
      "so publishing it would drop the live site out of search engines. " +
      "Next step: run Stage again (deploy.trigger on the staging target) and then Publish live — " +
      "a fresh staging build carries no environment-level noindex.",
  );
}

/**
 * #605 — the pages that still carry a section marker of a plugin data list
 * (`{{#name}}`, `{{^name}}`, `{{/name}}`), with the list names, sorted.
 *
 * @param listNames every data-list name a plugin declared, running or not.
 */
export function pluginMarkerHits<P extends { readonly pageSlug: string; readonly html: string }>(
  pages: ReadonlyArray<P>,
  listNames: ReadonlyArray<string>,
): { readonly page: P; readonly names: readonly string[] }[] {
  if (listNames.length === 0) return [];
  const names = new Set(listNames);
  const hits: { page: P; names: string[] }[] = [];
  for (const page of pages) {
    const found = new Set<string>();
    for (const m of page.html.matchAll(/\{\{\s*[#^/]\s*([A-Za-z0-9_.-]+)\s*\}\}/g)) {
      // A window of the list (`{{#name.after_10}}`) is the list's marker too.
      const name = m[1] === undefined ? undefined : sectionListName(m[1]);
      if (name !== undefined && names.has(name)) found.add(name);
    }
    if (found.size > 0) hits.push({ page, names: [...found].sort() });
  }
  return hits;
}

/**
 * #605 — throw when any page still carries a section marker of a plugin
 * data list (`{{#name}}`, `{{^name}}`, `{{/name}}`). Exported for tests.
 *
 * @param listNames every data-list name a plugin declared, running or not.
 */
export function assertNoPluginMarkers(
  pages: ReadonlyArray<{ readonly pageSlug: string; readonly html: string }>,
  listNames: ReadonlyArray<string>,
): void {
  const found = pluginMarkerHits(pages, listNames).map(
    (h) => `page "${h.page.pageSlug}": ${h.names.join(", ")}`,
  );
  if (found.length > 0) {
    throw new BuildRefusal(
      `static-generator: ${found.length} page(s) would ship raw plugin data-list markers — ${found.join("; ")}. ` +
        "The plugin that offers the list is not running for this build. Activate it again at /settings/plugins, or remove the module that iterates the list, then publish again.",
    );
  }
}

export async function generateSite(args: {
  tx: TransactionRunner;
  /**
   * #1883 — ends the current chunk's transaction and opens the next
   * (chunk-transactions.ts): the build calls it before its first page batch,
   * after each batch and after each chunk of kept pages. Without it the
   * build runs in `tx` alone.
   */
  chunkBoundary?: () => Promise<void>;
  /**
   * #1883 — asked after each chunk committed: true stops the build there
   * ({@link BuildStopped}); the next Stage continues it from its record.
   */
  shouldStop?: () => boolean;
  target: DeployTarget;
  /** Stable id (deploy_runs.id) used as the build directory name. */
  runId: string;
  /** Optional repo root so out_dir resolves against it; defaults to cwd. */
  repoRoot?: string;
  /**
   * Epic #1107 — the first-publication time this build renders for
   * published pages that were never live (ISO): the deploy run's
   * `started_at`, which Publish live then stores, so "latest news" and an
   * article's date in the shipped HTML match the stored value.
   */
  publishAt: string;
  /** Optional progress callback fired after each page is written. */
  onProgress?: ProgressCallback;
  /**
   * #1211 — fired right before the build is mirrored into `current/`
   * (only when `syncCurrent` is on): from then on the build is being
   * published and must not be stopped halfway.
   */
  onServing?: () => void;
  /**
   * #605 — every plugin answer the build needs. In the admin process the
   * local plugin host (`localBuildPluginServices`); in the generator
   * subprocess the admin's, reached over stdio (cli.ts). Required: a
   * build without the plugin host ships pages missing plugin output.
   */
  plugins: BuildPluginServices;
  /**
   * Mirror the finished build into `<outDir>/current/` (the directory the
   * self-hosted serving layer serves). Default true. #1003 — cloud
   * publishers pass false: they upload the build directory and nothing
   * reads `current/`.
   */
  syncCurrent?: boolean;
  /**
   * How many builds to keep under `<outDir>/builds/` (default
   * {@link DEFAULT_RETAINED_BUILDS}: self-hosted rolls back to them). #1211
   * — 0 prunes nothing here: a cloud publisher uploads the build and the
   * admin deletes it right after, so no build stays in the container's
   * `/tmp` (memory on Cloud Run), and pruning would race a parallel build.
   */
  retainBuilds?: number;
  /**
   * #1271 — how the build carries the media and fonts it references:
   * `link` (default) hard-links them into the build directory, which is
   * then the whole site (self-hosted serves it; tests read it); `reference`
   * leaves them in their stores and lists them in
   * `_caelo-asset-references.json` for an uploading publisher (Firebase,
   * GCS), so not one media byte passes through the build.
   */
  mediaDelivery?: MediaDelivery;
  /**
   * #1271 — where the served files go. Default: the build directory
   * ({@link DiskOutput}). An uploading publisher passes the stream to the
   * admin (`StreamOutput`, cli.ts): every file goes to the provider as it is
   * written, and since #1877 so does the build's description
   * (`BUILD_INTERNAL_FILES`): nothing is written locally, where on Cloud Run
   * the disk is memory.
   */
  output?: BuildOutput;
  /**
   * Epic #1872 (#1878, #1881) — a Stage of a target with a build record:
   * plan from the record and the changes since, build only what they reach,
   * keep every other page's files and write the record for the next Stage.
   * `force`: "Build everything again", with the reason a person or the AI
   * gave. Absent (production, dev, a test): build every page, no record.
   */
  record?: {
    readonly targetId: string;
    readonly force: string | null;
    /**
     * Review of #1927 — plan from changed keys up to this number, the
     * Stage's own drain: a key noted later names a change this build may
     * have read its data from before, so it waits for the next Stage.
     * Null: no drain mark (the build builds every page or is a test's).
     */
    readonly keysThrough?: string | null;
  };
}): Promise<GenerateResult> {
  const start = Date.now();
  // #2023 — the generator's own peak (not the admin's it was spawned from),
  // and, in the build-memory test's measuring mode, the live heap at every lap.
  const timer = PhaseTimer.withMemory({
    readings: GENERATOR_MEMORY,
    ...(measuresLiveHeap(process.env) ? { liveHeap: liveHeapBytes } : {}),
  });
  try {
    return await buildSite(args, start, timer);
  } finally {
    timer.close();
    // #1875 D2 — a build that stopped leaves no store installed.
    useVerdictStore(null);
  }
}

/** The body of {@link generateSite}. */
async function buildSite(
  args: Parameters<typeof generateSite>[0],
  start: number,
  timer: PhaseTimer,
): Promise<GenerateResult> {
  const { tx, target, runId } = args;
  if (!/^[a-zA-Z0-9_-]+$/.test(runId)) {
    throw new Error(`static-generator: invalid runId "${runId}"`);
  }
  const root = args.repoRoot ?? process.cwd();
  const outDir = resolve(root, target.outDir);
  const buildsDir = join(outDir, "builds");
  const buildDir = join(buildsDir, runId);
  const currentLink = join(outDir, "current");

  // #551 — read first: a missing site base URL or site language fails the
  // run before any file is written, not halfway through the page passes.
  const seoSettings = requireSiteLanguage(await readSeoSettings(tx));
  // #1706 — the Owner's robots.txt rules: in this build's robots.txt on an
  // indexable target, and carried with the build (its run) for the promote.
  const robotsRules = await readRobotsRules(tx);
  // The feed every page links (docs/dev/search-engine-feed.md).
  const feed = siteFeedLink(seoSettings.feedEnabled, seoSettings.siteBaseUrl);

  // Epic #1107 — lists of the whole build, loaded once: menus, page
  // queries and system sources resolve per page from this.
  const listData = await loadBuildListRenderData(tx, {
    env: target.env,
    plugins: args.plugins,
    publishAt: args.publishAt,
  });
  // #1604 — a Stage never stops on the site's content: a staging build
  // writes every page, with a spot it could not render as the editor
  // preview shows it, and reports the failures for the run to record
  // (Publish live refuses such a build). Every other build stops on one.
  const reportsRenderFailures = target.env === "staging";
  // v0.9.9 — Stage ≡ Production: both filter to status='published'.
  // Drafts are a live-edit-only concept (visible in /edit's iframe +
  // picker so the editor sees their WIP) and MUST NOT reach either
  // deployed environment. The editor flips status via the top-bar
  // toggle in /edit when a page is ready to ship.
  //
  // v0.9.8 briefly inverted this — staging rendered drafts so the
  // operator could "preview before publish". That broke the Stage ≡
  // Production invariant (deploy.promote symlinks staging's exact
  // build to production, so drafts would leak to prod). Reverted.
  //
  // `dev` keeps the no-filter shape because dev is a debugging
  // surface; it's never reachable from the editor's promote flow.
  const statusFilter = target.env === "dev" ? sql.raw("") : PUBLISHED_PAGES_FILTER;
  // #1271 — one lean row per page; each template's and layout's HTML is
  // loaded once (below), not repeated in every page's row.
  const pageRows = (await tx.execute(sql`
    SELECT p.id::text AS page_id,
           p.slug, p.current_path, p.title, p.status,
           t.id::text AS template_id,
           l.id::text AS layout_id
    FROM pages p
    JOIN templates t ON t.id = p.template_id
    JOIN layouts l   ON l.id = t.layout_id
    WHERE p.deleted_at IS NULL
      AND t.deleted_at IS NULL
      AND l.deleted_at IS NULL
      ${statusFilter}
      -- v0.9.0 — main-only. Branched-create entities (pages /
      -- templates / layouts tagged with chat_branch_id) are
      -- chat-scoped previews and MUST NOT ship to production or
      -- staging. The picker / chat.merge_to_main is the only path
      -- that promotes branched entities to main.
      AND p.chat_branch_id IS NULL
      AND t.chat_branch_id IS NULL
      AND l.chat_branch_id IS NULL
    ORDER BY p.slug ASC
  `)) as unknown as PageRow[];

  const zeroPageError = zeroPageBuildError({ pageCount: pageRows.length, env: target.env });
  if (zeroPageError !== null) throw new BuildRefusal(zeroPageError);

  // #802 — the designated 404 page ships as /404.html, not at its path.
  const notFoundPageId = await readNotFoundPageId(tx);
  const notFoundError = notFoundPageBuildError({
    notFoundPageId,
    builtPageIds: pageRows.map((p) => p.page_id),
    env: target.env,
  });
  if (notFoundError !== null) throw new BuildRefusal(notFoundError);
  // #1604 — the page a staging build's plugin-list failure names, by path.
  const pagePathOf = new Map(pageRows.map((p) => [p.page_id, p.current_path]));
  // #1647 — a Stage (a full staging build) delivers its page output to the
  // plugins that observe it; every other build delivers none.
  const pageOutput = reportsRenderFailures
    ? await PageOutputCollector.open({
        plugins: args.plugins,
        tx,
        runId,
        siteBaseUrl: seoSettings.siteBaseUrl,
        siteOrigins: [
          ...new Set([new URL(seoSettings.siteBaseUrl).origin, new URL(target.baseUrl).origin]),
        ],
        notFoundPageId,
        statusFilter,
        pages: pageRows.map((p) => ({ pageId: p.page_id, path: p.current_path })),
        // Read on the first page the feed reads, after the seo pass below.
        sitemapAlternates: (hosts) => seo.sitemapAlternates(hosts),
      })
    : null;
  const outputPathOf = (p: PageRow): string =>
    builtPageOutputPath(
      { pageId: p.page_id, currentPath: p.current_path },
      notFoundPageId,
      target.pageUrlStyle,
    );

  // #390 — the emitted path IS pages.current_path (home designation,
  // prefixes and slug formats are materialized there by the write ops),
  // so generator + canonical + sitemap agree by construction.

  // #590 — the one style every URL of this build follows: emitted file
  // paths, canonical, sitemap, and the page links plugins list.
  const pageUrlStyle = target.pageUrlStyle ?? "directory";

  // issue #302 — fail loudly when no page will land at the bucket root.
  const plannedPaths = pageRows.map(outputPathOf);
  const rootEligibleSlugs = pageRows.map((p) => p.slug);
  const rootError = missingRootPageError({
    outputPaths: plannedPaths,
    rootEligibleSlugs,
    env: target.env,
  });
  if (rootError !== null) throw new BuildRefusal(rootError);
  const templates = new Map<string, { html: string; css: string }>();
  const layouts = new Map<string, { slug: string; html: string; css: string }>();
  {
    const templateIds = [...new Set(pageRows.map((p) => p.template_id))];
    const layoutIds = [...new Set(pageRows.map((p) => p.layout_id))];
    const ids = (list: string[]) => sql.raw(uuidArrayLiteral(list));
    if (templateIds.length > 0) {
      const rows = (await tx.execute(sql`
        SELECT id::text AS id, html, css FROM templates WHERE id = ANY(${ids(templateIds)}::uuid[])
      `)) as unknown as { id: string; html: string; css: string }[];
      for (const r of rows) templates.set(r.id, { html: r.html, css: r.css });
    }
    if (layoutIds.length > 0) {
      const rows = (await tx.execute(sql`
        SELECT id::text AS id, slug, html, css FROM layouts WHERE id = ANY(${ids(layoutIds)}::uuid[])
      `)) as unknown as { id: string; slug: string; html: string; css: string }[];
      for (const r of rows) layouts.set(r.id, { slug: r.slug, html: r.html, css: r.css });
    }
  }
  // Review of #1972 — what dates the pages' content besides their batch's
  // modules and instances (content-times.ts).
  const siteContentTimes = await readSiteContentTimes(tx, {
    templates: [...templates.keys()],
    layouts: [...layouts.keys()],
  });
  /** The dates of the modules and instances the batch being written may render. */
  let batchContentTimes: ContentTimes = new Map();
  timer.lap("load-pages");

  // P6.7.6 — load layout modules once for the whole build, keyed by
  // layout_id. Per-page composition picks its layout's set — re-querying
  // per page would be wasteful and could surface rebuild-mid-deploy races
  // where some pages saw the old chrome and some the new.
  const layoutModRows = (await tx.execute(sql`
    SELECT lm.layout_id::text AS layout_id,
           lm.block_name AS block_name,
           lm.position   AS position,
           m.id::text    AS module_id,
           m.slug        AS slug,
           m.display_name AS display_name,
           m.html        AS html,
           m.css         AS css,
           m.js          AS js,
           m.fields::text AS fields,
           m.updated_at  AS updated_at
    FROM layout_modules lm JOIN modules m ON m.id = lm.module_id
    WHERE m.deleted_at IS NULL
      -- v0.9.0 — main-only; branched modules don't ship.
      AND m.chat_branch_id IS NULL
    ORDER BY lm.layout_id, lm.block_name ASC, lm.position ASC
  `)) as unknown as {
    layout_id: string;
    block_name: string;
    position: number;
    module_id: string;
    slug: string;
    display_name: string;
    html: string;
    css: string;
    js: string;
    fields: string | null;
    updated_at: string | Date;
  }[];
  const layoutModulesByLayout = new Map<string, Map<string, LayoutModule[]>>();
  // Review of #1972 — the chrome's modules date the pages that show them.
  const layoutModuleTimes: ContentTimes = new Map(
    layoutModRows.map((r) => [readKey.module(r.module_id), new Date(r.updated_at).getTime()]),
  );
  for (const r of layoutModRows) {
    let perLayout = layoutModulesByLayout.get(r.layout_id);
    if (!perLayout) {
      perLayout = new Map();
      layoutModulesByLayout.set(r.layout_id, perLayout);
    }
    const arr = perLayout.get(r.block_name) ?? [];
    arr.push({
      moduleId: r.module_id,
      slug: r.slug,
      displayName: r.display_name,
      html: r.html,
      css: r.css,
      js: r.js,
      fields: parseModuleFields(r.fields),
    });
    perLayout.set(r.block_name, arr);
  }

  // v0.11.0 — load the active theme once for the whole build. The
  // renderer emits <style data-source="theme"> from these tokens; the
  // four asset URLs feed the `{{theme_*_url}}` placeholders and the
  // composer's `<link rel="icon">` head tag.
  //
  // Asset URLs are built from the media SLUG (`/_caelo/media/<slug>`),
  // never the id: the media pass classifies a bare single-segment ref
  // as a slug, so an id-built `/_caelo/media/<uuid>` would be looked up
  // as a slug and fail the deploy as unresolved. Same join as the
  // preview's `loadActiveThemeForCompose`, so both surfaces emit the
  // same URL. A deleted asset (no live media row) drops the binding.
  const themeRows = (await tx.execute(sql`
    SELECT
      t.tokens                       AS tokens,
      t.logo_media_id::text          AS logo_media_id,
      la.slug                        AS logo_slug,
      la.mime                        AS logo_mime,
      t.logo_dark_media_id::text     AS logo_dark_media_id,
      lda.slug                       AS logo_dark_slug,
      lda.mime                       AS logo_dark_mime,
      t.favicon_media_id::text       AS favicon_media_id,
      fa.slug                        AS favicon_slug,
      fa.mime                        AS favicon_mime,
      EXISTS (
        SELECT 1 FROM media_variants fv
        WHERE fv.asset_id = fa.id AND fv.variant = ${FAVICON_VARIANT}
      )                              AS favicon_has_rendition,
      t.social_share_media_id::text  AS social_share_media_id,
      ssa.slug                       AS social_share_slug,
      ssa.mime                       AS social_share_mime
    FROM themes t
    LEFT JOIN media_assets la  ON la.id  = t.logo_media_id         AND la.deleted_at  IS NULL
    LEFT JOIN media_assets lda ON lda.id = t.logo_dark_media_id    AND lda.deleted_at IS NULL
    LEFT JOIN media_assets fa  ON fa.id  = t.favicon_media_id      AND fa.deleted_at  IS NULL
    LEFT JOIN media_assets ssa ON ssa.id = t.social_share_media_id AND ssa.deleted_at IS NULL
    WHERE t.is_active = true
    LIMIT 1
  `)) as unknown as Array<{
    tokens: unknown;
    logo_media_id: string | null;
    logo_slug: string | null;
    logo_mime: string | null;
    logo_dark_media_id: string | null;
    logo_dark_slug: string | null;
    logo_dark_mime: string | null;
    favicon_media_id: string | null;
    favicon_slug: string | null;
    favicon_mime: string | null;
    favicon_has_rendition: boolean;
    social_share_media_id: string | null;
    social_share_slug: string | null;
    social_share_mime: string | null;
  }>;
  let activeTheme: ComposeTheme | undefined;
  const tr = themeRows[0];
  if (tr) {
    const tokens = tr.tokens as ThemeDocument;
    const asset = (
      id: string | null,
      slug: string | null,
      mime: string | null,
    ): ComposeThemeAsset | null =>
      id === null || slug === null || mime === null
        ? null
        : { mediaId: id, url: buildMediaUrl(slug, "orig"), mime };
    activeTheme = {
      tokens,
      assets: {
        logo: asset(tr.logo_media_id, tr.logo_slug, tr.logo_mime),
        logoDark: asset(tr.logo_dark_media_id, tr.logo_dark_slug, tr.logo_dark_mime),
        favicon: faviconAsset(tr),
        socialShare: asset(tr.social_share_media_id, tr.social_share_slug, tr.social_share_mime),
      },
    };
  }

  // issue #150 — font pass. Resolve the theme's web fonts ONCE per
  // build (self-hosted: hotlinking fonts.googleapis.com is a GDPR
  // liability and a third-party request on the critical path), copy the
  // cached woff2 files into _assets/fonts/, and thread the @font-face
  // CSS + preload URLs into every page's compose input. An unresolvable
  // family fails the deploy loudly (CLAUDE.md §2) — the preview surface
  // already flagged it as `theme-font-unresolvable:<family>`, so a
  // deploy reaching this state is stale theme data, not a surprise.
  let themeFonts: ComposeFonts | undefined;
  let themeFontFiles: readonly { cachePath: string; relPath: string }[] = [];
  const fontsCacheDir = resolve(defaultFontsCacheDir(root));
  if (activeTheme !== undefined) {
    const themeTokens = activeTheme.tokens;
    const resolved = await resolveThemeFonts({
      readFont: fontReader(tx),
      tokens: activeTheme.tokens,
      loadFontUsage: () => loadSiteFontUsage(tx, themeTokens),
      cacheDir: fontsCacheDir,
      publicBasePath: "/_assets/fonts",
      // Pages a plugin assigns another locale still get every slice via
      // unicode-range; only the preload hint follows the site language.
      preloadLanguage: seoSettings.siteLanguage,
    });
    if (resolved.unresolved.length > 0) {
      throw new Error(
        `static-generator: ${resolved.unresolved.map(fontUnresolvableMarker).join(", ")} — ` +
          "the active theme names web fonts that could not be fetched, parsed or converted to WOFF2 " +
          "(FontDeliveryFailed:<slice>:<reason> names the slice that failed to derive from a registry face). " +
          "Fix the typography tokens (set_theme_tokens), re-import or replace the face in the font registry, " +
          "or restore access to the fonts source, then redeploy.",
      );
    }
    if (resolved.files.length > 0) {
      themeFonts = { css: resolved.css, preloads: resolved.preloads };
      themeFontFiles = resolved.files;
    }
  }

  timer.lap("load-site");
  let fileCount = 0;
  args.onProgress?.({ pagesDone: 0, pagesTotal: pageRows.length });

  // #1271 — the build holds no page beyond the chunk it is on, and no
  // media or font byte at all. Pages are loaded PAGE_BATCH at a time and
  // composed, rewritten and written a chunk at a time; what a later pass
  // needs from every page (the sitemap's entries, output paths, link
  // warnings) is kept as a small record per page. Media and fonts are referenced by their
  // stored digests (asset-references.ts): the publisher delivers them.
  const delivery: MediaDelivery = args.mediaDelivery ?? "link";
  const output = args.output ?? new DiskOutput(buildDir);
  if (!output.local && (delivery === "link" || args.syncCurrent !== false)) {
    throw new Error(
      'static-generator: a streamed build has no build directory to link media into or to mirror into current/ — pass mediaDelivery "reference" and syncCurrent false',
    );
  }
  // #1877 — a streamed build writes nothing here: not a page, not its
  // description (that goes over the stream too). On Cloud Run the disk is
  // memory.
  if (output.local) await mkdir(buildDir, { recursive: true });
  const mediaSettings = await readMediaSettings(tx);
  const mediaRoot = resolve(root, process.env.MEDIA_ROOT_DIR ?? "data/media");
  const media = new MediaPass({
    tx,
    buildDir,
    mediaRoot,
    settings: mediaSettings,
    delivery,
    // #1600 — a Stage ships a reference no asset or variant answers and
    // reports it (below); every other build refuses it.
    unresolved: reportsRenderFailures ? "report" : "refuse",
  });
  // issue #150 — the resolved woff2 files, as references (or links into the
  // build) under _assets/fonts/, so the @font-face URLs injected by the
  // composer resolve on the deployed site.
  const fontAssets = await publishFontFiles({
    files: themeFontFiles,
    fontsCacheDir,
    buildDir,
    delivery,
  });
  fileCount += fontAssets.length;
  const shippedFonts = new Set(themeFontFiles.map((f) => f.relPath));
  // Every served path the build wrote (the redirect plan checks against them).
  const servedPaths = new Set<string>();
  const writeBuildFile = async (
    relPath: string,
    content: string,
    contentType?: string,
    options: { readonly alwaysUpload?: true } = {},
  ): Promise<void> => {
    await output.write({ relPath, content, ...(contentType ? { contentType } : {}), ...options });
    servedPaths.add(relPath);
  };

  // Plugin list sources are resolved per batch (one call per contributing
  // plugin and batch). Names declared by installed-but-inactive plugins
  // come along so a module still iterating a switched-off plugin's source
  // emits the loud marker here exactly as it does in the editor preview.
  const dormantSources = await args.plugins.dormantListSourceNames();
  // #450 — withheld modules, resolved ONCE for the build. Asking per
  // page would be one plugin round-trip per page for a verdict that is
  // per MODULE; the module set is the same question every time.
  // The gate judges the content this build ships — module code plus
  // every main-line content instance — not a verdict a background scan
  // recorded before the latest edit.
  const deferredModules = await resolveDeferredModules(tx, args.plugins);
  const noLayoutModules = new Map<string, VariantComposeModule[]>();
  // Modules embedded in shared list entries (a mega menu's teaser): every
  // batch's nested-module load includes them.
  const listModuleRefs = collectListModuleRefs(listData);
  const linkIndex = await loadBuildLinkIndex(tx, target.env, pageUrlStyle, args.plugins);
  const listRenderOpts = { dormantPluginSources: dormantSources };
  const baseListContext = createListRenderContext(listData, listRenderOpts);
  const formatDate = makeDateFormatter(listData.siteLanguage);
  // #1900 — a body's digests. Fingerprint version 1 saw `{{page.updated_at}}`
  // as the page row's date, so a body that shows one is read that way once
  // more for it: a page whose live row is of version 1 stays unchanged.
  const bodyDigestsOf = (body: string, regionsShown: boolean): BodyDigests =>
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
    );
  // #1307 — the list-resolve overlays, asked per batch for what its pages
  // can show (never the whole site at once); none asked without variants
  // or without a contributing plugin.
  const listOverlays =
    renderVariants(listData.pageVariants).length > 0 &&
    (await args.plugins.hasListResolveContributors())
      ? new BuildListOverlays(args.plugins, listData, randomUUID())
      : null;
  const unpublishedLinkTargets: UnpublishedLinkTarget[] = [];
  const crossVariantLinks: CrossVariantLink[] = [];
  // #1257 — lists cut at the cap.
  const truncatedLists: TruncatedListReport[] = [];
  // Every page path of the build's env, for the follow-up collision check —
  // read once, when the first paginated overview is met.
  let allPagePaths: string[] | null = null;
  const outputPaths = new OutputPathRegistry();
  const renderFailures: RenderFailure[] = [];
  const contentTypeOverrides: Record<string, string> = {};

  // What production serves per page, to tell what this build changes
  // (docs/dev/search-engine-feed.md), the pages it no longer ships included.
  const contentStates = await ContentStates.load(tx, { publishAt: args.publishAt });
  // #449 / #1729 — plugin client assets: each plugin's reviewed files,
  // written under `_caelo/plugin/<slug>/` with the content hash in the
  // name and referenced from every page, and its build data (one call per
  // plugin for the whole build), embedded in every page as a data block.
  // The files are minified like the page's own CSS and JS (minify-pass.ts)
  // before anything uses them, so inlined CSS ships minified too and each
  // name hashes the bytes served.
  const builtAssets = await args.plugins.collectBuildAssets();
  const clientAssets = await Promise.all(
    builtAssets.flatMap((asset) => {
      if (asset.kind === "csp") return [];
      if (asset.kind === "data") return [Promise.resolve(asset)];
      const file = { ...asset, kind: asset.kind };
      return [minifyPluginAsset(file).then((content) => withAssetContent(file, content))];
    }),
  );
  // #1929 review — the build puts plugin scripts or data at each page's body end.
  const pluginScripts = clientAssets.some((a) => a.kind === "js" || a.kind === "data");
  // #1454 — what the build ships, for the CSP of its pages: the plugins'
  // sources now, every page's facts once all are known (SiteFiles).
  const csp = new CspScanner(seoSettings.siteBaseUrl);
  for (const asset of builtAssets) {
    if (asset.kind === "csp") csp.addPlugin(asset.pluginSlug, parsePluginCspSources(asset));
  }
  const pageScripts = new PageScripts(writeBuildFile);
  for (const asset of clientAssets) {
    if (asset.kind === "data") continue;
    await writeBuildFile(asset.relPath, asset.content);
    fileCount += 1;
  }
  const pluginListNames = await args.plugins.declaredListSourceNames();
  // Epic #1893 — declared sources: read with each batch from the plugins'
  // tables (page-data-pass.ts); null when no running plugin declares one.
  const declaredUses = await args.plugins.declaredPageSources();
  // #1880 — what composing a page's address reads of the URL plugins' rows,
  // for the pages that show another page's URL (a declared source's page
  // link, structured data naming a page): the template is asked of the
  // admin's plugin host once per build (a build plugin call is a
  // transaction), and only when some page shows another page's URL.
  let addressTemplate: Promise<AddressKeyTemplate> | null = null;
  const addressKeysOf = async (ids: Iterable<string>): Promise<Map<string, string[]>> => {
    const wanted = [...new Set(ids)];
    if (wanted.length === 0) return new Map();
    addressTemplate ??= args.plugins.addressKeyTemplate();
    const template = await addressTemplate;
    return new Map(wanted.map((id) => [id, addressKeysFrom(template, id)]));
  };
  const pageData: BuildPageData | null =
    declaredUses.length === 0
      ? null
      : {
          addressKeysOf,
          uses: declaredUses,
          view: { kind: "build", runId },
          pageUrls: buildPageUrls(tx, target.env, pageUrlStyle, notFoundPageId),
          publicUrls: buildPublicUrls(
            tx,
            target.env,
            { siteBaseUrl: seoSettings.siteBaseUrl, pageUrlStyle },
            (pages, urlContext) => args.plugins.resolvePublicPageUrls(pages, urlContext),
          ),
          everywhere: listTypeSourceNames(listData.listTypes.values()),
        };
  // A site source is cut the same on every page: reported once per build.
  const siteWideCuts = new Set<string>();
  // Epic #1893 — sections over data that changes between releases become
  // regions the plugin-data build re-renders (page-data-regions.ts).
  const regions =
    pageData === null ? null : new PageDataRegions(declaredUses, listData.siteLanguage);
  const minifyCache = new MinifyCache();
  // #1876 S3 — every module's code and fields, read once per build.
  const moduleDefinitions = new ModuleDefinitions();
  // #1875 D2 — the checks' clean verdicts of earlier builds (check-verdicts.ts).
  const verdicts = await BuildVerdicts.open(tx);

  // Epic #1872 (#1878, #1881) — a Stage of a target with a build record
  // plans what it builds: the pages the changes since the last Stage reach.
  // Every other page keeps its files; the record says what each showed.
  const recording = args.record !== undefined && target.env === "staging" ? args.record : null;
  let buildPlan: BuildPlan | null = null;
  let siteKey: SiteKey | null = null;
  let keyFacts: Record<string, string> = {};
  if (recording !== null) {
    siteKey = siteKeyOf({
      target: {
        env: target.env,
        pageUrlStyle,
        baseUrl: target.baseUrl,
        robots: target.robotsDefault,
      },
      settings: {
        seo: seoSettings,
        home: listData.homePageId,
        notFound: notFoundPageId,
        language: listData.siteLanguage,
        // The site's hosts the content feed hashes every page with.
        feedHosts: pageOutput?.hostsKey() ?? null,
      },
      theme: { theme: activeTheme ?? null, fonts: themeFonts ?? null },
      plugins: {
        assets: createHash("sha256").update(JSON.stringify(builtAssets)).digest("base64url"),
        lists: pluginListNames,
        dormant: dormantSources,
        overlays: listOverlays !== null,
        active: await loadActivePlugins(tx),
      },
      media: mediaSettings,
    });
    keyFacts = {
      ...keyFactsOf(deferredModules, pageOutput?.counts() ?? null),
      // #1880 — the shared lists' overlays, compared with the last build's.
      ...(listOverlays ? await listOverlays.listFacts(renderVariants(listData.pageVariants)) : {}),
    };
    buildPlan = await planBuild(tx, {
      targetId: recording.targetId,
      force: recording.force,
      keysThrough: recording.keysThrough ?? null,
      siteKey,
      faces: await loadFaces(tx, { listData, linkIndex, contentStates }),
      built: pageRows.map((p) => p.page_id),
      keyFacts,
      listData,
      mediaSlugs: linkIndex.mediaSlugs,
      // Epic #1893 — the imports this run stamped (or stamped undone)
      // change what the plugin's declared sources show, though no row of
      // them changed since the last Stage (docs/data-imports.md).
      runId,
      importKeysOf: async (id) => {
        const stamped = await stampedImportsOf(tx, id);
        return [
          ...(await stampedImportKeys(tx, id, declaredUses, stamped)),
          // #1880 — and in the tables the plugins' render points read,
          // which the admin's plugin host knows (asked only when there is one).
          ...(stamped.length === 0 ? [] : await args.plugins.stampedImportRenderKeys(stamped)),
        ];
      },
      canKeepFrom: async (runId) =>
        output.keep !== undefined && output.canKeepFrom !== undefined
          ? output.canKeepFrom(runId)
          : false,
    });
  }
  // #1883 — the stopped runs this build continues. Review of #1883 — a
  // build of every page starts a new lineage: nothing an earlier run of it
  // wrote is kept. (The bake and observer steps below add pages to an
  // incremental plan; they never make it a build of every page.)
  const lineage = buildPlan?.plan.kind === "full" ? null : (buildPlan?.continuing ?? null);
  // Review of #1883 — what the stopped runs it continues delivered to the
  // content feed is this build's (it keeps their pages without offering
  // them as new); what other unfinished Stages left is dropped. Only a
  // build the feed serves (a plugin subscribes) left or takes over any.
  // Second review of #1883 — before the observers are asked which kept
  // pages they need: they answer from what was delivered, and what a
  // stopped run delivered is delivered once it is this run's. The takeover
  // commits on its own, before this run's first chunk does: a run that
  // dies in between holds what it took over, no Stage continues it, and
  // the next Stage delivers those pages again (time, never a wrong page).
  if (pageOutput && recording !== null && buildPlan !== null) {
    await args.plugins.feedStageAdopt(runId, recording.targetId, [...(lineage?.adopted ?? [])]);
  }
  // #1881 — a kept page an observer needs (its rules or settings changed,
  // it failed, it never received the page) is built, so it gets the facts.
  if (pageOutput !== null && recording !== null && buildPlan?.plan.kind === "incremental") {
    const p = buildPlan.plan;
    const kept = new Set(pageRows.map((r) => r.page_id).filter((id) => !p.render.has(id)));
    const observed: string[] = [];
    for await (const chunk of keptOffers(tx, recording.targetId, kept))
      observed.push(...(await pageOutput.keptNeeds(chunk)));
    if (observed.length > 0)
      buildPlan = {
        ...buildPlan,
        plan: {
          ...p,
          render: new Set([...p.render, ...observed]),
          reasons: { ...p.reasons, observers: observed.length },
        },
      };
  }
  const plan = buildPlan?.plan ?? null;
  // #1883 — this run of the build, before it builds a page: should it
  // stop, the next Stage continues from it (its runs, its site key, the
  // mark and facts it planned with, the faces it saw change). A build of
  // every page begins a new build.
  const progressRuns = [...(lineage?.runIds ?? []), runId];
  const fullProgress = plan?.kind === "full" || (lineage?.fullBuild ?? false);
  // #2001 — whether the chunks keep the key rows (key-rows.ts): a build of
  // every page of a target that holds none (its first Stage, the first after
  // the update) leaves them to the Stage that ends it, which writes them in
  // page order, a chunk of pages per statement; its run says so, so a Stage
  // that continues it rebuilds them first.
  const keyRowsByChunk = buildPlan?.keyRowsByChunk ?? true;
  if (recording !== null && buildPlan !== null && plan !== null && siteKey !== null) {
    await writeProgress(tx, recording.targetId, {
      runIds: progressRuns,
      siteKey: siteKey.key,
      fullBuild: fullProgress,
      run: { runId, keysThrough: buildPlan.throughSeq, keyFacts, keyRows: keyRowsByChunk },
      faceChanges: buildPlan.faceChanges.map((c) => ({ ...c, runId })),
    });
  }
  // #1881 — the sample check: a few pages the plan keeps are built again
  // and must come out as their record says (build-record/sample.ts).
  const sample =
    plan?.kind === "incremental" && recording !== null
      ? await recordedOutputs(
          tx,
          recording.targetId,
          await (async () => {
            const kept = pageRows.filter((p) => !plan.render.has(p.page_id));
            const count = samplePagesOf(process.env);
            return stratifiedSample(
              kept.map((p) => ({
                id: p.page_id,
                template: p.template_id,
                pageType: listData.pages.get(p.page_id)?.pageTypeSlug ?? "",
              })),
              // One kept page per declared source among the strata: its
              // rows are core's to read, and the check proves its keys.
              count === 0
                ? []
                : await readerPages(
                    tx,
                    recording.targetId,
                    declaredUses.map((u) => readKey.pluginSource(u.pluginId, u.source.name)),
                    new Set(kept.map((p) => p.page_id)),
                  ),
              count,
            );
          })(),
        )
      : new Map<string, RecordedOutput>();
  const sampleMismatches: SampleMismatch[] = [];
  // SEO fill-once (CLAUDE.md §2), by reach (#1882): a Stage refuses a page it
  // builds without a meta description. A page it keeps had one when a Stage
  // last built it, and a page whose description changed since is built.
  if (recording !== null) {
    const missing = await pagesMissingMetaDescription(
      tx,
      plan?.kind === "incremental"
        ? pageRows
            .filter((p) => plan.render.has(p.page_id) || sample.has(p.page_id))
            .map((p) => p.page_id)
        : null,
    );
    if (missing.count > 0) throw new MissingMetaDescriptionRefusal(missing);
  }
  // The pages this build renders: all of them, but on an incremental Stage.
  const renderRows =
    plan?.kind === "incremental"
      ? pageRows.filter((p) => plan.render.has(p.page_id) || sample.has(p.page_id))
      : pageRows;
  const rowOf = new Map(pageRows.map((p) => [p.page_id, p]));
  /** #1883 — per build, the pages kept from it (the regions they carry, page-data-regions.ts). */
  const keptFrom = new Map<string, string[]>();
  const keptIds =
    plan?.kind === "incremental"
      ? new Set(
          pageRows
            .filter((p) => !plan.render.has(p.page_id) && !sample.has(p.page_id))
            .map((p) => p.page_id),
        )
      : new Set<string>();

  const seo = await prepareSeoPass({
    tx,
    plugins: args.plugins,
    addressKeysOf,
    media,
    pageIds: renderRows.map((p) => p.page_id),
    settings: seoSettings,
    pageUrlStyle,
    notFoundPageId,
    siteShareImageAssetId: tr?.social_share_media_id ?? null,
    contentStates,
    pageDates: {
      firstPublishedAt: (pageId) => listData.pages.get(pageId)?.firstPublishedAt ?? null,
      formatDate,
    },
    feed,
    ...(recording !== null && keptIds.size > 0
      ? {
          keptCrumbs: (ids: readonly string[]) =>
            loadKeptCrumbs(
              tx,
              recording.targetId,
              ids.filter((id) => keptIds.has(id)),
              (id) => listData.pages.get(id)?.shortTitle ?? null,
            ),
        }
      : {}),
  });
  // #1719 — on a Stage, the pages whose share image could not be published.
  renderFailures.push(...seo.renderFailures);
  timer.lap("load-content");

  // issue #302 / #1257 — a page file that other pages need as a folder:
  // named before any page is written (follow-up pages are added per batch).
  for (const p of pageRows) outputPaths.add(outputPathOf(p));
  outputPaths.assertNone();

  // #1879 — the site files are assembled from every built page's entries:
  // this build's for what it renders, the record's for what it keeps.
  const extraSitemaps = new ExtraSitemaps(seoSettings.siteName);
  const siteFiles = new SiteFiles(extraSitemaps);
  /** Per page this build renders: what its render read (a Stage's record). */
  const pageReads = new Map<string, RenderReads>();
  /**
   * The record rows not written yet. #1883 — they are written in the chunk
   * that built their pages (500 at a time, and at each chunk's end), so a
   * build that stops keeps the record of every page it wrote.
   */
  const pendingRows: RecordRow[] = [];
  /**
   * Review of #1883 — the rows of the chunk before, committed at the end of
   * this one: by then their files are recorded at the destination, while
   * this chunk's files upload on behind the build.
   */
  let heldRows: RecordRow[] = [];
  const recordWrite = {
    runId,
    targetId: recording?.targetId ?? "",
    // A build of every page (also one continued incrementally) stamps its
    // run on every row it writes: when it ends, only its runs' rows stay.
    fullBuild: fullProgress,
    keyRows: keyRowsByChunk,
    // #2001 — the pages the build writes: a group its chunks share is
    // stored when the whole build saves rows by it.
    pages: plan?.kind === "incremental" ? plan.render.size : pageRows.length,
  };
  const writeRows = async (rows: RecordRow[]): Promise<void> => {
    if (recording === null || rows.length === 0) return;
    await writeRecordRows(tx, recordWrite, rows);
    // Epic #1893 — the regions of the pages whose record commits now, with
    // them: a stopped build keeps what the next Stage carries from it.
    if (regions?.active)
      await regions.storePages(
        tx,
        runId,
        rows.filter((r) => r.removed !== true && r.built === true).map((r) => r.pageId),
      );
  };
  const recordRow = async (row: RecordRow): Promise<void> => {
    if (recording === null) return;
    pendingRows.push(row);
  };
  /** #1876 S3 — wait for the batch read in flight, if any (set once the reads exist). */
  let settleReads: () => Promise<void> = async () => {};
  /** Rendered pages whose record is committed: what a stopped build built. */
  let pagesCommitted = 0;
  let pagesRenderedAtLastEnd = 0;
  /**
   * #1883 — end the chunk: the files of the chunks before it recorded at
   * their destination (a provider slot checkpoints them), then the record
   * rows of the chunk before, then its transaction; then stop if asked. A
   * stopped build's record so never names a file its destination lacks, and
   * the upload never waits for the chunk that just ended (review of #1883).
   * The `final` end records every file and writes every row.
   */
  const chunkEnd = async (opts: { readonly final?: boolean } = {}): Promise<void> => {
    // #1876 S3 — the batch read in flight ends in this chunk's transaction
    // (its failure, which aborted the transaction, is the build's).
    await settleReads();
    if (recording !== null) {
      await output.flush();
      if ("checkpoint" in output) await output.checkpoint?.(opts.final === true);
    }
    if (opts.final) {
      await writeRows([...heldRows, ...pendingRows.splice(0)]);
      heldRows = [];
      pagesCommitted = pagesRendered;
    } else {
      await writeRows(heldRows);
      heldRows = pendingRows.splice(0);
      pagesCommitted = pagesRenderedAtLastEnd;
    }
    pagesRenderedAtLastEnd = pagesRendered;
    await args.chunkBoundary?.();
    if (args.shouldStop?.()) throw new BuildStopped(pagesCommitted, renderRows.length);
  };

  const parts = new Map<string, PartTiming>();
  let pagesDone = 0;
  /** Review of #1883 — the pages the plan renders that were rendered (a stop says N of M). */
  let pagesRendered = 0;
  /** #1883 — the page batches the build rendered (one transaction each). */
  let batches = 0;
  /** #1875 D2 — pages composed (a build of every page may prune stored verdicts). */
  let composedPages = 0;
  /**
   * #1875 — the variant a page's layout modules render for: the language its
   * list view (site texts, list overlays) and its link resolver read. Two
   * pages of one variant see the same of both.
   */
  const chromeVariant = (pageId: string): string =>
    JSON.stringify([
      listData.pageVariants?.get(pageId)?.variant ?? null,
      linkIndex.variantOf(pageId),
    ]);

  /**
   * Compose one page (a paginated overview: every page of it) into `chunk`.
   *
   * @param overlays the page's batch's list overlays: what its render
   *   refuses is noted against that batch's own answers (#1876 S3).
   */
  const composePage = (
    page: PageRow,
    loaded: LoadedBatch,
    listContext: ListRenderContext,
    overlays: BatchListOverlays | undefined,
    chunk: PageChunk,
    chromeRenders: ChromeRenders,
  ): void => {
    const { pages, paginatedOverviews } = chunk;
    const composeInput = loaded.composeInputs.get(page.page_id);
    if (!composeInput) return;
    composedPages += 1;
    const { blocks, layoutBlocks } = composeInput;
    const template = templates.get(page.template_id);
    const layout = layouts.get(page.layout_id);
    if (!template || !layout) {
      throw new Error(
        `static-generator: page slug=${page.slug}: its template or layout was not loaded`,
      );
    }
    // #1878 — a Stage's record: what this page's render reads, every
    // render of it (a paginated overview renders several) in one record.
    // Review of #1972 — every build keeps them for its pages' dates
    // (content-times.ts); only a Stage writes them to its record.
    const reads = new RenderReads();
    pageReads.set(page.page_id, reads);
    const nestedModules = recordingNested(loaded.nestedModules, reads);
    for (const key of frameKeys({
      pageId: page.page_id,
      templateId: page.template_id,
      layoutId: page.layout_id,
      group: listData.pageVariants?.get(page.page_id)?.group ?? null,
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
    for (const b of layoutBlocks) for (const m of b.modules) reads.key(readKey.module(m.moduleId));
    // Epic #1893 — the declared sources it shows, by the key their rows
    // were read by (plugin-host page-data/stage-keys.ts).
    for (const key of loaded.pageDataReads.get(page.page_id) ?? []) reads.key(key);
    // P6.7.6 — composer throws ComposeError on layout misconfiguration
    // (e.g. layout HTML missing the required `content` slot). Surface
    // it with the page slug so the deploy operator can locate the
    // offending row, rather than silently emitting a body-less page.
    const renderAt = (pagination?: PaginationRequest) => {
      const linkResolver = linkIndex.forPage(page.page_id, reads);
      const pluginSources = loaded.sources.get(page.page_id) ?? {};
      const pageRegions = regions?.active
        ? regions.forPage(page.page_id, pluginSources, loaded.pageDataKeys.get(page.page_id) ?? {})
        : null;
      const lists = listContext.forPage(page.page_id, {
        linkResolver,
        pluginSources,
        pageUrlStyle,
        ...(pagination ? { pagination } : {}),
        ...(pageRegions ? { sourceRegions: pageRegions.recorders } : {}),
        reads,
      });
      try {
        const composed = composePageWithLayout({
          templateHtml: template.html,
          templateCss: template.css,
          blocks,
          theme: activeTheme,
          fonts: themeFonts,
          layoutHtml: layout.html,
          layoutCss: layout.css,
          layoutBlocks,
          layoutSlug: layout.slug,
          lists,
          deferredModules,
          nestedModules,
          linkResolver,
          // Epic #1644 — the feed tells two placements of one design apart by
          // their content instance; the stamp is stripped before the write.
          stampContentInstances: pageOutput !== null,
          // S3 (#1876) — where the page's own body and each layout part
          // begin, for the feed; the marks are removed before the write.
          markParts: pageOutput !== null,
          // #1929 review — where the plugin scripts and data go (plugin-assets pass).
          markBodyEnd: true,
          // #1875 — the layout's header, footer and menus render once per
          // batch and variant where they read nothing of the page.
          chrome: { renders: chromeRenders, variant: chromeVariant(page.page_id) },
          reads,
        });
        // Epic #1893 — no marker but the build's own: neutralise, then put
        // the regions in. `contentHtml` feeds only the body digests, which
        // read no comment: it needs the regions where the page has any.
        const regionsShown = pageRegions?.rendered() === true;
        return {
          composed: {
            ...composed,
            html: pageRegions
              ? pageRegions.apply(composed.html)
              : neutraliseSourceMarkers(composed.html),
            contentHtml:
              pageRegions && regionsShown
                ? pageRegions.apply(composed.contentHtml)
                : composed.contentHtml,
          },
          regionsShown,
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
    // #1257 — a paginated overview renders every page of its sequence:
    // page 1 at its own path, page n at `<path>/page/<n>/`.
    const renders = renderEveryPage(renderAt);
    const pagination = renders[0]?.lists.pagination() ?? null;
    assertPaginationRenderable(page, pagination, notFoundPageId);
    if (renders.length > 1) paginatedOverviews.push({ path: page.current_path, slug: page.slug });

    const seenTargets = new Set<string>();
    const seenCrossVariant = new Set<string>();
    renders.forEach(({ composed, regionsShown, lists, linkResolver }, index) => {
      const n = index + 1;
      overlays?.noteIssues(lists.overlayIssues());
      pages.push({
        html: composed.html,
        pageId: page.page_id,
        pageSlug: page.slug,
        pageTitle: page.title,
        ...(pageOutput && n === 1 ? { composed: composedRefs(blocks, layoutBlocks) } : {}),
        // What the page itself shows, without the layout's chrome: page 1
        // stands for the page in the live record (docs/dev/search-engine-feed.md).
        bodyDigests:
          n === 1 ? bodyDigestsOf(stripContentInstances(composed.contentHtml), regionsShown) : null,
        hasSourceRegions: regionsShown,
        relPath:
          n === 1
            ? outputPathOf(page)
            : pageOutputPath(pagedPath(page.current_path, n), target.pageUrlStyle),
        breadcrumbTrail: lists.breadcrumbTrail(),
        // #1929 review — whether the plugin scripts and data may go where the
        // body ends: every part's end is read only when the build has any.
        bodyEndInContent: pluginScripts ? composed.bodyEndInContent() : true,
        markupLeftOpen: composed.markupLeftOpen,
        listedPages: lists.listedPages(),
        ...(n > 1 && pagination
          ? { followUp: { page: n, indexable: pagination.followUps === "index" } }
          : {}),
      });
      chunk.htmlChars += composed.html.length;
      // A module whose content could not render (a broken nested ref, a
      // malformed list item, …) would ship as a silently empty section.
      // Collected for every page of the build, then refused with all of
      // them named (assertNoRenderFailures).
      renderFailures.push(
        ...renderFailuresOf(
          {
            pageId: page.page_id,
            pageSlug: n === 1 ? page.slug : `${page.slug} (page ${n})`,
            pageTitle: page.title,
            pagePath: page.current_path,
            html: composed.html,
            moduleFailures: composed.moduleFailures,
            // #724 — a reference in the layout's own HTML that did not resolve.
            layoutLinkMarkers: linkMarkersOf(composed.missingSlots),
            // #1818 — what made the page refuse its plugin values, if anything.
            markupLeftOpen: composed.markupLeftOpen,
          },
          (pageId) => {
            const path = linkIndex.pathOf(pageId);
            return path === null
              ? null
              : { pageId, path, title: linkIndex.titleOf(pageId) ?? path };
          },
        ),
      );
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
        // The page the link renders to — the referenced page, or its
        // sibling in this page's variant (link-resolve point).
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

  /** Run every per-page pass over the chunk's pages and write them. */
  /** #1880 — the list-resolve plugins' declared reads, asked once a build. */
  let overlayUnitReads: ListOverlayUnitReads[] | null = null;
  const finishChunk = async (chunk: PageChunk): Promise<void> => {
    const { pages, paginatedOverviews } = chunk;
    pagesDone += chunk.pageCount;
    pagesRendered += chunk.pageCount;
    // A render failure anywhere fails the build: the remaining pages are
    // still composed, so the error names every failure, but nothing more
    // is written. A staging build writes on and reports them (#1604).
    if (renderFailures.length > 0 && !reportsRenderFailures) {
      args.onProgress?.({ pagesDone, pagesTotal: pageRows.length });
      return;
    }
    // #1257 — a page where an overview puts its follow-up pages.
    if (paginatedOverviews.length > 0) {
      allPagePaths ??= await loadAllPagePaths(tx, statusFilter);
      const collision = followUpCollisionError(paginatedOverviews, allPagePaths);
      if (collision !== null) throw new BuildRefusal(collision);
      for (const p of pages) if (p.followUp) outputPaths.add(p.relPath);
      outputPaths.assertNone();
    }

    await timer.measure(parts, "media", async () => {
      // A module may carry the editor preview's font URL (/_caelo/fonts/...),
      // which only the admin serves: point it at the shipped file, or fail.
      rewritePreviewFontUrls(pages, shippedFonts);
      // P7 — swap /_caelo/media/... URLs for the content-hashed /_assets/...
      // paths of the stored files (#667, #1271: by stored digest, no read).
      // #1600 — on a Stage, a reference nothing answers stays as written
      // (the preview's broken image) and becomes a render failure.
      const pageFailures = (await media.rewritePages(pages)).map((u) =>
        mediaRenderFailure(u, pagePathOf.get(u.page.pageId)),
      );
      renderFailures.push(...pageFailures);
      // Epic #1893 — the regions' templates get the rewrite their pages got
      // (page-data-regions.ts); a page that already showed a broken image
      // is not told twice.
      if (regions?.active) {
        const told = new Set(pageFailures.map((f) => `${f.pageId} ${f.reason}`));
        for (const u of await regions.rewriteTemplateMedia(media, pages)) {
          const failure = mediaRenderFailure(u, pagePathOf.get(u.page.pageId));
          if (!told.has(`${failure.pageId} ${failure.reason}`)) renderFailures.push(failure);
        }
      }
    });
    // P8 — SEO: per-page <head> meta + canonical + JSON-LD (env-independent
    // so promote can ship a staging build verbatim; staging's noindex lives
    // in robots.txt + the X-Robots-Tag header — see seo-pass.ts).
    // #1753 — what the batch's structured data could not carry as given.
    renderFailures.push(...(await timer.measure(parts, "seo", () => seo.apply(pages))));
    // docs/dev/search-engine-feed.md — the live comparison reads the final
    // page, plugin regions included. Review of #1972 — the images its own
    // HTML shows (the media pass just named them) date it too, as the rows
    // its render read do: an alt text edit moves its image's `updated_at`.
    const imagesOf = new Map<string, ReadKey[]>();
    for (const p of pages) {
      const keys = imagesOf.get(p.pageId) ?? [];
      for (const r of p.mediaRefs ?? []) {
        const asset = r.isSlug ? media.assetIdOf(r.ref) : r.ref;
        if (asset !== null) keys.push(readKey.media(asset));
      }
      imagesOf.set(p.pageId, keys);
    }
    seo.recordStates(pages, (pageId, ownRowsAt) =>
      contentTimeOf(
        ownRowsAt,
        [...(pageReads.get(pageId)?.keys() ?? []), ...(imagesOf.get(pageId) ?? [])],
        [siteContentTimes, layoutModuleTimes, batchContentTimes],
      ),
    );
    // #1879 — what each page gives the site files, now that it is dated.
    const seoEntries = await seo.entriesOf(pages);
    await timer.measure(parts, "plugin-assets", () => {
      // Runs after composition and the SEO pass, so a runtime that hydrates
      // a plugin's markup finds it already in the document.
      // #1929 review — at the composer's mark of the layout's own body end;
      // left out, as a render failure, where the page does not read as
      // plain content there.
      for (const p of pages) {
        const injected = injectPluginAssets(p.html, clientAssets, "linked", {
          mark: PAGE_BODY_END,
          inContent: p.bodyEndInContent,
        });
        p.html = injected.html;
        if (!injected.leftOut) continue;
        renderFailures.push({
          pageId: p.pageId,
          pageTitle: p.pageTitle,
          pagePath: pagePathOf.get(p.pageId) ?? `/${p.relPath}`,
          blockName: null,
          moduleSlug: null,
          field: null,
          reason: PLUGIN_ASSETS_LEFT_OUT,
          target: null,
          ...(p.markupLeftOpen.length > 0 ? { markupLeftOpen: p.markupLeftOpen } : {}),
          line: `page "${p.pageSlug}": the plugins' scripts and data were left out — a part of the page leaves markup open before the end of its body`,
        });
      }
      if (!reportsRenderFailures) assertNoRenderFailures(renderFailures);
      // #605 — a plugin list-source section that survived composition means
      // the page would ship raw `{{#source}}` markers to visitors. #1604 — a
      // staging build ships them as the preview shows them and reports
      // them with its render failures (Publish live refuses the build).
      if (reportsRenderFailures) {
        for (const hit of pluginMarkerHits(pages, pluginListNames)) {
          renderFailures.push(
            ...hit.names.map((name) => ({
              pageId: hit.page.pageId,
              pageTitle: hit.page.pageTitle,
              pagePath: pagePathOf.get(hit.page.pageId) ?? `/${hit.page.relPath}`,
              blockName: null,
              moduleSlug: null,
              field: null,
              reason: `plugin-list-unavailable:${name}`,
              target: null,
              line: `page "${hit.page.pageSlug}": plugin data list "${name}" — the plugin that offers it is not running`,
            })),
          );
        }
      } else {
        assertNoPluginMarkers(pages, pluginListNames);
      }
    });
    // issue #158 — minify the composer's inline CSS/JS last, after every
    // pass that still rewrites inside them (media URLs, plugin assets).
    // esbuild's service minifies in parallel across the cores.
    await timer.measure(parts, "minify", () => minifyPageAssets(pages, minifyCache));
    // #1454 — last: the scan reads what visitors get.
    await timer.measure(parts, "page-scripts", () => pageScripts.externalize(pages));
    // #1879 — per file, so a Stage that keeps a page merges its facts unread.
    const cspOf = new Map<BuiltPage, ReturnType<typeof pageCspFacts>>();
    await timer.measure(parts, "csp-scan", () => {
      for (const p of pages)
        cspOf.set(p, pageCspFacts(seoSettings.siteBaseUrl, p.html, `/${p.relPath}`));
    });
    const hashOf = new Map<BuiltPage, string>();
    await timer.measure(parts, "write", async () => {
      // v0.2.85 — per-key Content-Type sidecar: bare-slug pages
      // ('no-extension') cannot be typed from the extension.
      for (const p of pages) {
        if (target.pageUrlStyle === "no-extension" && !p.relPath.endsWith(".html")) {
          contentTypeOverrides[p.relPath] = "text/html; charset=utf-8";
        }
      }
      // #1271 — on an uploading publisher each file goes to the provider
      // as it is written (the stream output). #1877 — a write waits only
      // for room in the output's window of files in flight, never for the
      // destination: the next chunk composes while these upload.
      for (const p of pages) {
        // The feed's placement stamps and part marks never reach a published file.
        const content = pageOutput ? stripPageParts(stripContentInstances(p.html)) : p.html;
        // Review of #1952 (N5): a mark left over stops the build, loudly.
        if (pageOutput) assertNoPageParts(content, p.relPath);
        // #1878 — the record names each file by its bytes.
        if (recording !== null) hashOf.set(p, fileHash(content));
        await writeBuildFile(p.relPath, content, contentTypeOverrides[p.relPath]);
      }
    });
    fileCount += pages.length;
    if (pageOutput) {
      await timer.measure(parts, "page-output", () =>
        pageOutput.chunk(
          pages.map((p) => ({
            pageId: p.pageId,
            html: p.html,
            path: pagePathOf.get(p.pageId) ?? `/${p.relPath}`,
            title: p.pageTitle,
            breadcrumbTrail: p.breadcrumbTrail,
            composed: p.composed ?? [],
            followUp: p.followUp !== undefined,
          })),
        ),
      );
    }
    await timer.measure(parts, "record", async () => {
      const failuresOf = groupBy(renderFailures, (f) => f.pageId);
      // #1880 — what the plugins' declared render points read for these
      // pages (their own rows by key, the core data they declared).
      const pluginReadsOf =
        recording !== null && buildPlan
          ? await args.plugins.pluginPageReads([...new Set(pages.map((p) => p.pageId))])
          : {};
      overlayUnitReads ??=
        recording !== null && listOverlays ? await args.plugins.listOverlayUnitReads() : [];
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
          // #1879 — the media each file names, as its HTML wrote it (the
          // media pass noted them): a Stage that keeps the page publishes
          // them again without reading the page.
          // Epic #1893 — and the media its regions' templates name: a
          // re-render of a kept region may show them.
          media: uniqueRefs(
            [...files.flatMap((f) => f.mediaRefs ?? []), ...(regions?.mediaOf(pageId) ?? [])].map(
              (r) => ({ ref: r.ref, isSlug: r.isSlug, variant: r.variant }),
            ),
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
        siteFiles.add(pageId, entries, false);
        const reads = pageReads.get(pageId);
        if (recording !== null && reads && buildPlan) {
          for (const ref of entries.media) {
            if (ref.isSlug) reads.key(readKey.mediaSlug(ref.ref));
            const asset = ref.isSlug ? media.assetIdOf(ref.ref) : ref.ref;
            if (asset !== null) reads.key(readKey.media(asset));
          }
          // #1881, review of #1927 — what its head, JSON-LD and sitemap
          // entries read: every library image they name, published or not
          // (repairing one builds the page), its page type's SEO defaults,
          // and the pages and page types its structured data was handed.
          for (const key of seoEntry?.readKeys ?? []) reads.key(key);
          // Review of #1972 — a plugin's image the host refused as a
          // reference image leaves a stand-in, not the image: making it a
          // library image lifts the refusal, so the page reads that image,
          // which its refusal names (it fails Publish live till then).
          for (const f of failuresOf.get(pageId) ?? []) {
            const image = refusedReferenceImage(f.reason);
            if (image !== null) reads.key(readKey.media(image));
          }
          // Review of #1927 — what the page-output observers were told of
          // it beyond its row: the lists its terms come from.
          for (const key of pageOutput?.readsOf(pageId) ?? []) reads.key(key);
          // #1880 — what its plugins' declared render points read for it; a
          // list source's only when the page shows one of the plugin's sources.
          for (const read of pluginReadsOf[pageId] ?? []) {
            if (read.shows && !read.shows.some((n) => reads.has(readKey.listSource(n)))) continue;
            for (const key of read.keys) reads.key(key);
          }
          // #1880 — the list-resolve plugins' reads of the overlays it showed
          // of a content's local list or a plugin source (`overlayUnit:`);
          // #1970 — for a kind of unit whose overlay the plugin says what it
          // reads (a plugin source: its translations), only those.
          for (const key of reads.keys()) {
            if (!key.startsWith("overlayUnit:")) continue;
            const unit = key.slice("overlayUnit:".length);
            const kind = unit.slice(0, unit.indexOf("/")) as ListUnitKind;
            for (const u of overlayUnitReads ?? []) {
              for (const k of u.units?.[kind] ?? u.keys) reads.key(k);
              for (const a of u.address)
                reads.key(readKey.pluginRowUnit(u.pluginId, a.table, a.column, unit));
            }
          }
          // Review of #1927 — a news sitemap entry holds while the article
          // is in the news window, which the plugin reads off the clock: the
          // page is built at every Stage until its entry leaves the window.
          if (entries.news) reads.clock();
          const face = buildPlan.faces.get(pageId);
          if (!face) throw new Error(`static-generator: page ${pageId} has no face`);
          const recorded = sample.get(pageId);
          if (recorded) {
            const mismatch = compareSample(pageId, row.current_path, recorded, {
              files: files.map((f) => ({ path: f.relPath, hash: hashOf.get(f) ?? "" })),
              entries,
            });
            if (mismatch !== null) sampleMismatches.push(mismatch);
          }
          await recordRow({
            pageId,
            faceDigest: face.digest,
            linkDigest: face.linkDigest,
            setFace: setFaceOf(face.face),
            built: true,
            files: files.map((f) => ({ path: f.relPath, hash: hashOf.get(f) ?? "" })),
            deps: reads.keys(),
            pageSets: reads.pageSets().length > 0 ? reads.pageSets() : null,
            clock: reads.readsClock() || entries.state?.changedAt === contentStates.publishAt,
            entries,
            observed: pageOutput?.offerOf(pageId) ?? null,
          });
        }
      }
    });
    for (const p of pages) pageReads.delete(p.pageId);
    args.onProgress?.({ pagesDone, pagesTotal: pageRows.length });
    // #1271 — a full collection after each chunk. What the chunk held is
    // garbage now, but the engine grows its heap with the allocation rate,
    // so without this the resident peak grew with the site although the
    // live heap did not (1k → 10k pages: 189 → 381 MB; with it 129 → 170 MB).
    // It costs ~10 ms a chunk, run on every core by the collector. #2023 —
    // what it leaves is what the build keeps alive, recorded as the part's
    // `liveHeapMb` (the most after any chunk).
    await timer.collect(parts, "gc", liveHeapBytes);
  };

  /**
   * What each page of a loaded batch renders, for its list overlay scope:
   * its placed and chrome modules, the batch's nested modules (loaded for
   * the batch as a whole; a superset only costs a few rows), the template
   * and layout markup, and its stored content instances.
   */
  const overlayBatchPages = (batch: readonly PageRow[], loaded: LoadedBatch): OverlayBatchPage[] =>
    batch.flatMap((page) => {
      const input = loaded.composeInputs.get(page.page_id);
      if (!input) return [];
      const placed = [...input.blocks, ...input.layoutBlocks].flatMap((b) => b.modules);
      return [
        {
          pageId: page.page_id,
          modules: [
            ...placed.map((m) => ({ fields: m.fields ?? [], html: m.html })),
            ...loaded.nestedModules.modules,
          ],
          markup: [
            templates.get(page.template_id)?.html ?? "",
            layouts.get(page.layout_id)?.html ?? "",
          ],
          contentInstanceIds: [
            ...input.blocks.flatMap((b) =>
              b.modules.flatMap((m) => (m.contentInstanceId ? [m.contentInstanceId] : [])),
            ),
            ...loaded.nestedModules.contentInstanceIds,
          ],
        },
      ];
    });

  /**
   * #1876 S3 — read one batch: its placements, content variants and nested
   * modules in `readTx`, its plugin list sources and list overlays from the
   * admin. The one place a batch is read, so the transaction it reads in is
   * this argument's alone: the build passes its own (`tx`, the chunk's).
   * With one transaction per chunk (#1883) a read must not straddle a
   * chunk's commit: the chunk's end waits for the read in flight first
   * (`chunkEnd`), so a read runs whole in the chunk it started in.
   */
  const readBatch = async (
    readTx: TransactionRunner,
    batch: readonly PageRow[],
  ): Promise<{ loaded: LoadedBatch; overlays: BatchListOverlays | undefined }> => {
    const loaded = await loadBatch({
      tx: readTx,
      plugins: args.plugins,
      batch,
      layoutModulesByLayout,
      noLayoutModules,
      listModuleRefs,
      pageUrlStyle,
      siteBaseUrl: seoSettings.siteBaseUrl,
      pageData,
      modules: moduleDefinitions,
    });
    // #1307 — this batch's list overlays, held only while it renders.
    const overlays = listOverlays
      ? await listOverlays.forBatch(overlayBatchPages(batch, loaded))
      : undefined;
    return { loaded, overlays };
  };

  // #1876 S3 — each batch is read while the batch before it composes and
  // runs its passes (read-ahead.ts): the database and the admin answer
  // while this process composes. One batch ahead, so at most two batches
  // are in memory. #1883 — no transaction spans more than one batch: what
  // the build set up before it is in memory, and a batch's chunk ends after
  // the read of the next batch, which it started, has ended (chunkEnd).
  const pageBatches: (readonly PageRow[])[] = [];
  const pageBatch = pageBatchOf(process.env);
  const chunkHtmlChars = chunkHtmlCharsOf(process.env);
  for (let at = 0; at < renderRows.length; at += pageBatch)
    pageBatches.push(renderRows.slice(at, at + pageBatch));
  const reads = new ReadAhead<Awaited<ReturnType<typeof readBatch>>>();
  settleReads = () => reads.settle();
  await chunkEnd();
  const first = pageBatches[0];
  if (first) reads.start(() => readBatch(tx, first));
  for (const [b, batch] of pageBatches.entries()) {
    if (b > 0) await chunkEnd();
    batches += 1;
    // What the batch still waits for once the batch before it is written.
    const { loaded, overlays } = await timer.measure(parts, "load-batch", () => reads.take());
    batchContentTimes = loaded.contentTimes;
    const next = pageBatches[b + 1];
    if (next) reads.start(() => readBatch(tx, next));
    for (const cut of loaded.pageDataCut) {
      if (cut.siteWide) {
        if (siteWideCuts.has(`${cut.pluginSlug}/${cut.source}`)) continue;
        siteWideCuts.add(`${cut.pluginSlug}/${cut.source}`);
      }
      const page = batch.find((p) => p.page_id === cut.pageId);
      if (!page) continue;
      truncatedLists.push({
        pageSlug: page.slug,
        pagePath: page.current_path,
        field: cut.source,
        shown: cut.max,
        total: cut.max + 1,
        limit: cut.max,
        pluginSource: { plugin: cut.pluginSlug, source: cut.source },
      });
    }
    try {
      const listContext = overlays?.overlays
        ? createListRenderContext(withListOverlays(listData, overlays.overlays), listRenderOpts)
        : baseListContext;
      overlays?.noteIssues(listContext.overlayIssues);
      // The batch's pages go through the passes chunkHtmlChars of HTML at
      // a time (CHUNK_HTML_CHARS): a batch of large pages is several chunks.
      let chunk = newPageChunk();
      // #1875 — the layout modules' renders, kept for the batch: its list
      // context, nested modules and plugin answers are the batch's.
      const chromeRenders = new ChromeRenders();
      for (const page of batch) {
        chunk.pageCount += 1;
        await timer.measure(parts, "compose", () =>
          composePage(page, loaded, listContext, overlays, chunk, chromeRenders),
        );
        if (chunk.htmlChars >= chunkHtmlChars) {
          await finishChunk(chunk);
          chunk = newPageChunk();
        }
      }
      if (chunk.pageCount > 0) await finishChunk(chunk);
    } catch (e) {
      // A failed read aborts the shared transaction: this batch's next
      // statement fails on that abort, and the read's error is the cause.
      throw await reads.causeOf(e);
    }
  }
  await chunkEnd();
  timer.lapParts(parts, "batches");
  // #1881 — before a single file is kept: a sampled page that did not build
  // as its record says stops the Stage, and the admin builds every page.
  if (sampleMismatches.length > 0) throw new SampleMismatchError(sampleMismatches);
  // #1875 D2 — what to store after the build. Only a build that composed
  // every page of the site may prune the keys it did not use. An
  // incremental Stage (#1927) keeps pages it never composed, whose keys it
  // never asked for: it only adds, whatever it rendered.
  const verdictWrites = verdicts.finish(
    plan?.kind !== "incremental" && composedPages === pageRows.length,
  );

  // #1881 — the pages this Stage keeps: their files are taken over from the
  // last Stage's build, unread, and their entries from the record.
  if (recording !== null && plan?.kind === "incremental" && buildPlan?.base) {
    const baseRunId = buildPlan.base.runId;
    const keep = output.keep?.bind(output);
    if (!keep)
      throw new Error("static-generator: an incremental Stage needs an output that keeps files");
    const keptOverviews: { path: string; slug: string }[] = [];
    /** #1883 — the run whose files hold a script only an adopted page uses. */
    const scriptFrom = new Map<string, string>();
    for await (const chunk of keptPages(tx, recording.targetId, keptIds)) {
      await chunkEnd();
      // #1883 — a page a stopped run of this build wrote is kept from that
      // run's files; every other kept page from the build staging serves.
      const adopted = new Set(buildPlan.continuing?.adopted ?? []);
      for (const k of chunk) {
        const from = adopted.has(k.runId) ? k.runId : baseRunId;
        const ofRun = keptFrom.get(from) ?? [];
        ofRun.push(k.pageId);
        keptFrom.set(from, ofRun);
        // Review of #1927 — entries a Stage takes over unread must parse;
        // one that does not is a record this Caelo cannot read: the Stage
        // stops before it keeps more and builds every page.
        const entries = readPageEntries(k.entries);
        if (entries === null) throw new RecordUnreadableError(k.pageId);
        siteFiles.add(k.pageId, entries, true);
        if (adopted.has(k.runId))
          for (const script of entries.scripts)
            if (!scriptFrom.has(script)) scriptFrom.set(script, k.runId);
        if (entries.state) contentStates.keep(k.pageId, entries.state);
        if (entries.followUps && entries.followUps.length > 0) {
          keptOverviews.push({ path: entries.path, slug: entries.slug });
          for (const f of entries.followUps) outputPaths.add(f);
        }
      }
      await runBatched(
        chunk.flatMap((k) =>
          k.files.map((f) => ({ path: f.path, from: adopted.has(k.runId) ? k.runId : baseRunId })),
        ),
        KEEP_PARALLELISM,
        async (f: { readonly path: string; readonly from: string }) => {
          await keep(f.path, f.from);
          servedPaths.add(f.path);
          if (target.pageUrlStyle === "no-extension" && !f.path.endsWith(".html")) {
            contentTypeOverrides[f.path] = "text/html; charset=utf-8";
          }
        },
      );
      fileCount += chunk.reduce((n, k) => n + k.files.length, 0);
      pageOutput?.keep(chunk.map((k) => k.pageId));
      // A kept page is done: the deployments page counts it.
      pagesDone += chunk.length;
      args.onProgress?.({ pagesDone, pagesTotal: pageRows.length });
    }
    // #1257 — a kept overview's follow-up pages still need their folders.
    if (keptOverviews.length > 0) {
      allPagePaths ??= await loadAllPagePaths(tx, statusFilter);
      const collision = followUpCollisionError(keptOverviews, allPagePaths);
      if (collision !== null) throw new BuildRefusal(collision);
    }
    outputPaths.assertNone();
    // What the kept pages reference stays part of the build: their media
    // (every variant, as when they were rendered), share images and scripts.
    await media.retain([...siteFiles.keptMedia.values()]);
    for (const id of [...siteFiles.keptOgImages].sort()) {
      const og = await media.publishOgImage(id);
      if (og.kind !== "published") {
        throw new Error(
          `static-generator: the share image ${id} of a page this Stage keeps can no longer be published (${og.kind}). Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
        );
      }
    }
    for (const script of [...siteFiles.keptScripts].sort()) {
      if (pageScripts.wrote(script)) continue;
      await keep(script, scriptFrom.get(script) ?? baseRunId);
      servedPaths.add(script);
      fileCount += 1;
    }
  }
  timer.lap("kept-pages");

  // #1878 — the rest of the record: pages that are not built (their faces:
  // drafts are linked to) and pages that left it.
  if (recording !== null && buildPlan !== null) {
    const recordedIds = new Set(pageRows.map((p) => p.page_id));
    // #1883 — a build of every page, also one continued incrementally,
    // writes every page's row: when it ends, only its runs' rows stay.
    const full = fullProgress;
    for (const [pageId, face] of buildPlan.faces) {
      if (recordedIds.has(pageId)) continue;
      if (!full && !(plan?.kind === "incremental" && plan.changedFaces.has(pageId))) continue;
      await recordRow({
        pageId,
        faceDigest: face.digest,
        linkDigest: face.linkDigest,
        setFace: setFaceOf(face.face),
        built: false,
        deps: [],
        pageSets: null,
        clock: false,
      });
    }
    if (plan?.kind === "incremental") {
      for (const pageId of plan.changedFaces) {
        if (!buildPlan.faces.has(pageId)) await recordRow({ pageId, removed: true });
      }
    }
  }
  // Every file of a page is recorded at its destination, and every row is
  // written: the rest of the build writes site files, which no row names.
  if (recording !== null) await chunkEnd({ final: true });
  timer.lap("record");

  const pageOutputFinish = pageOutput ? await pageOutput.finish() : null;

  // The Stage's reports cover every built page: what it rendered now, and
  // what the pages it kept reported when they were rendered.
  const reports = siteFiles.reports();
  const reportedRenderFailures = reportsRenderFailures
    ? stagedRenderFailures(reports.failures)
    : null;
  if (reportedRenderFailures === null) assertNoRenderFailures(renderFailures);
  // A `list-resolve` overlay entry the resolver refused (unknown address,
  // structural change) is the plugin's fault, not the site's: the stored
  // value rendered instead, and the plugin's error channel says so
  // (plugin_errors → list_plugins / Settings → Plugins, #1008).
  const overlayReport = listOverlays?.issueReport();
  for (const i of overlayReport?.issues ?? []) {
    console.warn(
      `[static-generator] list overlay for variant "${i.variant}" refused at ${i.address}: ${i.reason}`,
    );
  }
  if (overlayReport && overlayReport.issues.length > 0) {
    await args.plugins.reportListOverlayIssues(overlayReport.sources, overlayReport.issues);
  }

  // sitemap.xml — written for every env (see seo-pass.ts): staging never
  // references it (no `Sitemap:` line in its robots.txt, `X-Robots-Tag:
  // noindex`), and promote ships it as-is. #567 — the Owner's toggle gates
  // it; robots.txt follows `sitemapEmitted`.
  const sitemapEmitted =
    pageRows.length > 0 && seoSettings.sitemapEnabled && seoSettings.siteBaseUrl.length > 0;
  // #1879 — an index and parts by page-id bucket; a part whose bytes the
  // last Stage shipped is kept, so a one-page change writes its part and
  // the index.
  const sitemapHashes: Record<string, string> = {};
  if (sitemapEmitted) {
    const sitemap = siteFiles.sitemapFiles(seoSettings.siteBaseUrl, sitemapPartUrlsOf(process.env));
    const base = plan?.kind === "incremental" ? buildPlan?.base : null;
    for (const [file, xml] of sitemap.parts) {
      if (servedPaths.has(file))
        throw new BuildRefusal(
          `static-generator: a page is published at /${file}, where a part of the site's sitemap belongs. Give the page another URL, then Stage again.`,
        );
      const hash = fileHash(xml);
      sitemapHashes[file] = hash;
      if (base && base.siteFiles[file] === hash && output.keep) {
        await output.keep(file, base.runId);
        servedPaths.add(file);
      } else {
        await writeBuildFile(file, xml);
      }
      fileCount += 1;
    }
    await writeBuildFile(SITEMAP_INDEX_FILE, sitemap.index);
    fileCount += 1;
  }
  // #1761 — the news and video sitemaps, listed in robots.txt below. Gated
  // with sitemap.xml: robots.txt lists them next to it.
  const extraSitemapFiles: string[] = [];
  if (sitemapEmitted) {
    const base = plan?.kind === "incremental" ? buildPlan?.base : null;
    const extra = await extraSitemaps.write(
      async (file, xml) => {
        if (servedPaths.has(file))
          throw new BuildRefusal(
            `static-generator: a page is published at /${file}, where a part of the site's sitemap belongs. Give the page another URL, then Stage again.`,
          );
        // A part the last Stage shipped with the same bytes is kept.
        if (base && base.siteFiles[file] === fileHash(xml) && output.keep) {
          await output.keep(file, base.runId);
          servedPaths.add(file);
        } else await writeBuildFile(file, xml);
      },
      { partUrls: sitemapPartUrlsOf(process.env), hash: fileHash },
    );
    Object.assign(sitemapHashes, extra.hashes);
    extraSitemapFiles.push(...extra.files);
  }
  fileCount += extraSitemapFiles.length;
  // docs/dev/search-engine-feed.md — what this build changes live, the feed
  // of the latest changes, and the IndexNow key file. The run that ships the
  // build to production records the changes and announces them.
  const states = contentStates.finish();
  /** A search file the build writes at the root; refused when a page already ships there. */
  const writeSearchFile = async (relPath: string, body: string, contentType: string) => {
    if (servedPaths.has(relPath)) {
      const [file, off] =
        relPath === FEED_FILE
          ? ["feed", "the feed off under Settings → SEO"]
          : relPath === LLMS_TXT_FILE
            ? ["llms.txt", "llms.txt off in the seo plugin's settings (update_plugin_config)"]
            : ["IndexNow key file", "the IndexNow submissions off under Settings → SEO"];
      throw new BuildRefusal(
        `static-generator: a page is published at /${relPath}, where the site's ${file} belongs. Give the page another URL, or turn ${off}, then Stage again.`,
      );
    }
    contentTypeOverrides[relPath] = contentType;
    await writeBuildFile(relPath, body, contentType);
    fileCount += 1;
  };
  if (feed !== null) {
    await writeSearchFile(
      FEED_FILE,
      renderAtomFeed({
        feedUrl: feed.url,
        siteUrl: `${trimSlashes(seoSettings.siteBaseUrl)}/`,
        title: feed.title,
        language: seoSettings.siteLanguage,
        hubUrl: WEBSUB_HUB_URL,
        entries: states.feed,
        updated: states.feedUpdated,
      }),
      FEED_CONTENT_TYPE,
    );
  }
  const indexNowKey = seoSettings.indexNowEnabled ? seoSettings.indexNowKey : null;
  if (indexNowKey !== null) {
    await writeSearchFile(indexNowKeyFile(indexNowKey), indexNowKey, "text/plain; charset=utf-8");
  }
  // #1763 — /llms.txt, when a plugin switches it on (off by default).
  if ((await args.plugins.resolveAgentFiles()).llmsTxt) {
    await writeSearchFile(
      LLMS_TXT_FILE,
      await buildLlmsTxt(tx, siteFiles.llmsPages(), {
        siteBaseUrl: seoSettings.siteBaseUrl,
        sitemap: sitemapEmitted,
      }),
      LLMS_TXT_CONTENT_TYPE,
    );
  }
  // cdn_manifest.json is always written.
  await media.finish(writeBuildFile);
  fileCount += 1;
  timer.lap("finish-pages");

  await writeBuildFile(
    "robots.txt",
    buildRobotsTxtWithSitemap(
      target.robotsDefault,
      seoSettings.siteBaseUrl,
      { sitemap: sitemapEmitted, feed: feed !== null, extraSitemaps: extraSitemapFiles },
      robotsRules,
    ),
  );
  fileCount += 1;

  // #1461 — the site's static data files, last among the served files so
  // they are checked against everything the build wrote.
  const staticFiles = await loadStaticFiles(tx);
  assertStaticFilesFit(staticFiles, {
    pagePaths: await loadAllPagePaths(tx, statusFilter),
    redirectFromPaths: (
      (await tx.execute(sql`
        SELECT from_path FROM redirects WHERE from_path = ANY(${textArray(
          staticFiles.flatMap((f) => [f.path, `${f.path}/`]),
        )})
      `)) as unknown as { from_path: string }[]
    ).map((r) => r.from_path),
    servedPaths,
  });
  for (const file of staticFiles) {
    const relPath = file.path.slice(1);
    contentTypeOverrides[relPath] = staticFileContentTypeHeader(file.content_type);
    await writeBuildFile(relPath, file.body, contentTypeOverrides[relPath], { alwaysUpload: true });
  }
  fileCount += staticFiles.length;
  const staticFileEntries = staticFiles.map((f) => ({
    path: f.path.slice(1),
    contentType: staticFileContentTypeHeader(f.content_type),
  }));
  await writeBuildFile(STATIC_FILES_MANIFEST_FILE, formatStaticFilesManifest(staticFileEntries));
  fileCount += 1;

  // Epic #1893 — the regions' templates stay with the run (page-data-regions.ts);
  // a kept page's regions are its base build's, carried into this run.
  if (regions?.active) {
    const baseRunId = plan?.kind === "incremental" ? buildPlan?.base?.runId : undefined;
    await regions.store(tx, {
      runId,
      ...(baseRunId !== undefined ? { keep: { baseRunId, from: keptFrom } } : {}),
    });
  }

  const manifest = {
    target: target.name,
    env: target.env,
    runId,
    builtAt: new Date().toISOString(),
    pageCount: pageRows.length,
    // #1495 — with each page's `url`: what a plugin-data build links, so a
    // later tick never takes an origin or a path from cms_admin.
    siteBaseUrl: seoSettings.siteBaseUrl,
    // #1155 — `pageId` lets a plugin-data build find a page's file in the
    // build that is live, without reading the (possibly unpublished)
    // current page paths from cms_admin.
    // #1879 — from every built page's entry: rendered now or kept. #1257 —
    // `followUpOutputPaths`: the files of pages 2… of a paginated overview.
    pages: siteFiles.routingPages(),
    // #802 — the error page every provider serves for unknown URLs, or
    // null when none is designated (the host's generic page answers).
    notFoundPage:
      notFoundPageId !== null && pageRows.some((p) => p.page_id === notFoundPageId)
        ? NOT_FOUND_PAGE_FILE
        : null,
    // Promote guard — see manifestBakesEnvNoindex.
    envNoindexInHtml: false,
  };
  await writeBuildFile("routing-manifest.json", JSON.stringify(manifest, null, 2));
  fileCount += 1;

  // #587 — the redirects table, served at the edge on every provider
  // (redirects-pass.ts writes the files once the build is complete).
  const redirectRows = (await tx.execute(sql`
    SELECT from_path, to_path, status_code FROM redirects
    ORDER BY from_path
  `)) as unknown as { from_path: string; to_path: string; status_code: number }[];
  // #657 — every format below writes `to_path` verbatim into a Location
  // header. A row stored before the op-level target validation existed
  // (`//host`, `/https://…`) would ship as an open redirect or a broken
  // 301, so the build fails loudly and names the rows instead. An approved
  // external address (#1358) passes.
  const unsafeTargets = redirectRows.flatMap((r) => {
    const issue = servableRedirectTargetIssue(r.to_path);
    return issue ? [`${r.from_path} → ${issue}`] : [];
  });
  if (unsafeTargets.length > 0) {
    throw new BuildRefusal(
      `static-generator: ${unsafeTargets.length} redirect(s) have an unsafe target; fix each with redirects.create_many (upsert: true, a same-site toPath) or delete it with redirects.delete_many, then rebuild:\n  ${unsafeTargets.join("\n  ")}`,
    );
  }
  // v0.2.85 — emit the content-type sidecar even when empty so
  // the publisher can rely on its presence to determine the
  // pageUrlStyle indirectly. Skipped from `_redirects` collisions
  // because the sidecar key is `_content-types.json` (extension
  // makes the inference unambiguous + the file itself is JSON).
  // Review of #1927 — by path: the pages an incremental Stage kept come
  // after the ones it built, and the file must be a full build's byte for byte.
  await writeBuildFile(
    "_content-types.json",
    JSON.stringify(
      Object.fromEntries(
        Object.entries(contentTypeOverrides).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      ),
      null,
      2,
    ),
  );
  fileCount += 1;

  fileCount += pageScripts.fileCount;
  // #1454 — every page is scanned now. `alwaysUpload`: a publisher's
  // promote reads it from the build, also when it equals the live file.
  siteFiles.mergeCsp(csp);
  const securityHeaders = composeSiteHeaders(await readSiteSecurityPolicy(tx), csp.facts());
  const securityHeadersJson = JSON.stringify(securityHeaders, null, 2);
  await writeBuildFile(SECURITY_HEADERS_BUILD_FILE, securityHeadersJson, undefined, {
    alwaysUpload: true,
  });
  fileCount += 1;

  const assets = [...media.assets(), ...fontAssets];
  for (const file of redirectFiles({
    rows: redirectRows.map((r) => ({
      fromPath: r.from_path,
      toPath: r.to_path,
      statusCode: r.status_code,
    })),
    pageUrlStyle,
    // Every file the build serves: what it wrote and what it references.
    servedFiles: new Set([...servedPaths, ...assets.map((a) => a.path)]),
    staticFiles: staticFileEntries,
    securityHeaders,
  })) {
    await writeBuildFile(file.name, file.content);
    fileCount += 1;
  }

  // #1271 — the build's description: what the publisher delivers from the
  // stores. Through the output like every file (never served: it is one of
  // BUILD_INTERNAL_FILES), so a streamed build writes nothing locally.
  await output.write({
    relPath: ASSET_REFERENCES_FILE,
    content: serializeAssetReferences({ version: 1, mediaRoot, fontsCacheDir, assets }),
  });
  timer.lap("manifests");
  // #1877 — every file at its destination: on disk, or taken by the
  // publisher's upload. Its time is how far the destination trailed the
  // last page composed.
  await output.flush();
  timer.lap("flush");
  // Atomic-ish swap. `current/` is a regular directory (not a symlink)
  // because Docker Desktop / VirtioFS bind mounts on macOS don't follow
  // symlinks reliably across the host/container boundary. We sync the
  // build dir's contents into `current/` in place — same files, same
  // dirs, the bind mount stays valid because the directory inode never
  // changes. The `builds/<runId>/` archive stays for content-addressed
  // history and for `deploy.rollback` to copy back when invoked.
  if (args.syncCurrent !== false) {
    // #1211 — from here the build is being published: the caller may no
    // longer stop it (cli.ts serving-guard.ts).
    args.onServing?.();
    await mkdir(currentLink, { recursive: true });
    // #1877 — by the files the build wrote and linked, without walking it.
    await syncContents(buildDir, currentLink, [...servedPaths, ...assets.map((a) => a.path)]);
    timer.lap("sync-current");
  }

  // Best-effort old-build retention: keep the most recent ones, remove the
  // rest. Failures are swallowed because they don't affect the live
  // serving target (which is `current/`).
  const retainBuilds = args.retainBuilds ?? DEFAULT_RETAINED_BUILDS;
  if (retainBuilds > 0) {
    await pruneOldBuilds(
      buildsDir,
      new Set([runId, ...(buildPlan?.base ? [buildPlan.base.runId] : [])]),
      retainBuilds,
    );
    timer.lap("prune");
  }

  return {
    verdicts: verdictWrites,
    pageCount: pageRows.length,
    batches,
    fileCount,
    durationMs: Date.now() - start,
    phases: timer.phases(),
    buildDir,
    // #2023 — the generator's own peak (process-memory.ts).
    peakRssMb: Math.round(peakRssBytes() / 1048576),
    unpublishedLinkTargets: reports.unpublishedLinkTargets,
    crossVariantLinks: reports.crossVariantLinks,
    truncatedLists: reports.truncatedLists,
    renderFailures: reportedRenderFailures?.failures ?? [],
    renderFailureCount: reportedRenderFailures?.total ?? 0,
    pageOutput: pageOutputFinish,
    securityHeaders,
    robotsRules,
    searchFeed: {
      base: states.base,
      changes: states.changes,
      feedUrl: feed?.url ?? null,
      indexNowKey,
    },
    record:
      recording !== null && buildPlan !== null && siteKey !== null
        ? {
            targetId: recording.targetId,
            plan:
              buildPlan.plan.kind === "full"
                ? { kind: "full", cause: buildPlan.plan.cause }
                : {
                    kind: "incremental",
                    rendered: renderRows.length - sample.size,
                    sampled: sample.size,
                    kept: keptIds.size,
                    removed: buildPlan.plan.remove.size,
                    reasons: buildPlan.plan.reasons,
                  },
            baseRunId: buildPlan.base?.runId ?? null,
            siteKey,
            keyFacts,
            siteFiles: sitemapHashes,
            throughSeq: buildPlan.throughSeq,
            progress: { runIds: progressRuns, fullBuild: fullProgress },
          }
        : null,
  };
}

/** The content hash a page file's record entry carries (`stage_page_records.files`). */
function fileHash(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("base64url").slice(0, 32);
}

/** `items` grouped by `key`, in first-seen order. */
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

/** `{ [name]: values }` when there are values, else nothing (entries stay small). */
function nonEmpty<K extends string, T>(
  name: K,
  values: readonly T[] | undefined,
): { [P in K]?: readonly T[] } {
  return values && values.length > 0 ? ({ [name]: values } as { [P in K]: readonly T[] }) : {};
}

/** The CSP facts of a file that adds nothing. */
function emptyCsp(): ReturnType<typeof pageCspFacts> {
  return { o: {}, obj: [], h: [], ob: [], b: [] };
}

/**
 * #1878 — the batch's nested modules as one page's render reads them: every
 * module and content instance it looks up lands in the page's record.
 */
function recordingNested(
  nested: LoadedBatch["nestedModules"],
  reads: RenderReads,
): LoadedBatch["nestedModules"] {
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

/**
 * #1878 — what of the plugins reaches every page: which are active, at
 * which version and approved release. Part of the site key.
 */
async function loadActivePlugins(tx: TransactionRunner): Promise<unknown[]> {
  return (await tx.execute(sql`
    SELECT slug, version, approved_manifest_digest
    FROM plugins WHERE status = 'active' ORDER BY slug
  `)) as unknown as unknown[];
}

/**
 * #1881 — the breadcrumb entries of built pages a Stage keeps: their short
 * title, and the public URL the record holds for them.
 */
async function loadKeptCrumbs(
  tx: TransactionRunner,
  targetId: string,
  pageIds: readonly string[],
  shortTitleOf: (pageId: string) => string | null,
): Promise<Map<string, { name: string; url: string }>> {
  if (pageIds.length === 0) return new Map();
  const rows = (await tx.execute(sql`
    SELECT page_id::text AS page_id, entries->>'url' AS url FROM stage_page_records
    WHERE target_id = ${targetId}::uuid AND built
      AND page_id = ANY(${uuidArray(pageIds)})
  `)) as unknown as { page_id: string; url: string | null }[];
  const out = new Map<string, { name: string; url: string }>();
  for (const r of rows) {
    const name = shortTitleOf(r.page_id);
    if (r.url !== null && name !== null) out.set(r.page_id, { name, url: r.url });
  }
  return out;
}

/** #1454 — a plugin's `csp-sources.json`, checked: it widens the site's CSP. */
function parsePluginCspSources(asset: {
  readonly pluginSlug: string;
  readonly content: string;
}): PluginCspSources {
  let json: unknown;
  try {
    json = JSON.parse(asset.content);
  } catch {
    json = null;
  }
  const parsed = pluginCspSourcesSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `static-generator: plugin "${asset.pluginSlug}" declares CSP sources that are not valid, so the site's CSP cannot name what its client files reach. The plugin's code has to be fixed (a plugin release): ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

/** #1454 — the Owner's stored policy (a stored default, migration 0639; no fallback here). */
async function readSiteSecurityPolicy(tx: TransactionRunner): Promise<SiteSecurityPolicy> {
  const rows = (await tx.execute(sql`
    SELECT security_headers FROM site_settings WHERE id = 1
  `)) as unknown as { security_headers: unknown }[];
  const parsed = siteSecurityPolicySchema.safeParse(rows[0]?.security_headers);
  if (!parsed.success) {
    throw new Error(
      `static-generator: site_settings.security_headers is missing or not valid (${parsed.error.message}). Run the migrations, or set the policy again under Settings → Security headers, then rebuild.`,
    );
  }
  return parsed.data;
}

/** #1461 — one row of `static_files` as the build ships it. */
interface StaticFileRow {
  readonly path: string;
  readonly content_type: StaticFileContentType;
  readonly body: string;
}

/** #1461 — the site's static files. The table is capped, so this stays small. */
async function loadStaticFiles(tx: TransactionRunner): Promise<StaticFileRow[]> {
  return (await tx.execute(sql`
    SELECT path, content_type, body FROM static_files WHERE deleted_at IS NULL ORDER BY path
  `)) as unknown as StaticFileRow[];
}

/**
 * #1461 — refuse a build in which a static file and something else want the
 * same URL. The write ops check what they can see, but a page can reach the
 * path later: a slug change, a merge from another chat's branch, a page
 * below an extension-less file, a plugin's URL. Writing on would overwrite a
 * page or serve a broken tree, so the build stops and names the way out.
 *
 * @throws with the next step when a file collides.
 */
export function assertStaticFilesFit(
  files: readonly { readonly path: string }[],
  site: {
    readonly pagePaths: readonly string[];
    readonly redirectFromPaths: readonly string[];
    readonly servedPaths: ReadonlySet<string>;
  },
): void {
  const problems = files.flatMap(({ path }) => {
    const rel = path.slice(1);
    const taken = [...site.servedPaths].some(
      (s) => s === rel || s.startsWith(`${rel}/`) || rel.startsWith(`${s}/`),
    );
    return [
      ...staticFileCollisions(path, {
        pagePaths: site.pagePaths,
        redirectFromPaths: site.redirectFromPaths,
        filePaths: files.map((f) => f.path),
      }),
      ...(taken ? [`the build already writes a file at ${path}, or a folder there`] : []),
    ];
  });
  if (problems.length > 0) {
    throw new BuildRefusal(
      `static-generator: ${problems.length} static file conflict(s): ${[...new Set(problems)].join("; ")}. ` +
        "Next step: change the page's address (AI tool: update_pages_many), delete the redirect (bulk_delete_redirects), or remove or move the file (propose_delete_static_files, Settings → Static files), then Stage again.",
    );
  }
}

/** #1257 — every page path of the build's env (the follow-up collision check). */
async function loadAllPagePaths(
  tx: TransactionRunner,
  statusFilter: ReturnType<typeof sql.raw>,
): Promise<string[]> {
  const rows = (await tx.execute(sql`
    SELECT p.current_path FROM pages p
    WHERE p.deleted_at IS NULL AND p.chat_branch_id IS NULL ${statusFilter}
  `)) as unknown as { current_path: string }[];
  return rows.map((r) => r.current_path);
}

/** One rendered page file of a batch, as every per-page pass rewrites it. */
interface BuiltPage {
  html: string;
  /** Identity for every per-page pass (slugs repeat across parents). */
  pageId: string;
  pageSlug: string;
  pageTitle: string;
  relPath: string;
  /** The digests of what the page's own body shows (page 1 only; see SeoPagesContext). */
  bodyDigests: BodyDigests | null;
  /** Epic #1893 — whether the page carries a page-data region (SeoPagesContext). */
  hasSourceRegions?: boolean;
  /** #1142 — the trail the page's breadcrumbs showed, for the BreadcrumbList JSON-LD. */
  breadcrumbTrail: readonly string[] | null;
  /** #1759 — the pages its page queries showed, for an overview's ItemList. */
  listedPages: readonly string[];
  /** #1257 — page `n` ≥ 2 of a paginated overview, and whether it may be indexed. */
  followUp?: { page: number; indexable: boolean };
  /** #1647 — the modules the composition placed, with their zone (page 1 only). */
  composed?: ComposedModuleRef[];
  /** #1929 review — the page reads as plain content where its body ends (the plugin scripts go there). */
  bodyEndInContent: boolean;
  /** #1818 — the parts that do not end in content, named when the scripts are left out. */
  markupLeftOpen: readonly MarkupLeftOpen[];
  /** #1879 — the page-script files it references (set by the page-scripts pass). */
  scripts?: string[];
  /** #1879 — the media its HTML names (set by the media pass). */
  mediaRefs?: MediaRef[];
}

/** Builds a self-hosted target keeps under `builds/` for rollback. */
export const DEFAULT_RETAINED_BUILDS = 5;

async function pruneOldBuilds(
  buildsDir: string,
  keep: ReadonlySet<string>,
  retain: number,
): Promise<void> {
  try {
    const entries = await readdir(buildsDir, { withFileTypes: true });
    const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    if (dirs.length <= retain) return;
    // Review of #1927 — the most recent `retain` by modification time (run
    // ids are random UUIDs, no order), and never a build in `keep`: this
    // run's, and the one the build record keeps files from.
    const dated = await Promise.all(
      dirs.map(async (name) => ({ name, at: (await stat(join(buildsDir, name))).mtimeMs })),
    );
    const sorted = dated.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : 1));
    const toDrop = sorted.slice(0, sorted.length - retain);
    for (const { name } of toDrop) {
      if (keep.has(name)) continue;
      await rm(join(buildsDir, name), { recursive: true, force: true }).catch(() => {});
    }
  } catch {
    // Builds dir doesn't exist yet, nothing to prune.
  }
}

/**
 * The bound favicon as the `<link rel="icon">` links it: a raster favicon
 * ships its small PNG rendition (`FAVICON_VARIANT`), ICO/SVG their own
 * bytes. `themes.set_asset` creates the rendition when the favicon is
 * bound, and `deploy.trigger` creates it (`themes.ensure_favicon_rendition`)
 * before the generator starts for a favicon bound before that rule. A
 * rendition still missing here means the build was started outside that
 * path: fail loudly instead of shipping the multi-MB original (CLAUDE.md
 * §2 — that original cost the page its LCP).
 */
export function faviconAsset(row: {
  favicon_media_id: string | null;
  favicon_slug: string | null;
  favicon_mime: string | null;
  favicon_has_rendition: boolean;
}): ComposeThemeAsset | null {
  if (row.favicon_media_id === null || row.favicon_slug === null || row.favicon_mime === null) {
    return null;
  }
  if (isRasterImageMime(row.favicon_mime) && !row.favicon_has_rendition) {
    throw new Error(
      `static-generator: the theme favicon (media ${row.favicon_slug}, ${row.favicon_mime}) has no ${FAVICON_VARIANT} rendition, ` +
        "so the page would link the full-size original as its icon (a large download on every page load). " +
        "Stage creates it before the build (themes.ensure_favicon_rendition); this build was started without that step. " +
        `Next step: Stage again, or bind the favicon again (AI tool: set_theme_asset with slot "favicon" and mediaId ${row.favicon_media_id}).`,
    );
  }
  return {
    mediaId: row.favicon_media_id,
    ...themeFaviconRendition(row.favicon_slug, row.favicon_mime),
  };
}

/** #1647 — the modules of one page's composition with their zone, each once. */
function composedRefs(
  blocks: readonly {
    readonly modules: readonly { readonly moduleId: string; readonly contentInstanceId?: string }[];
  }[],
  layoutBlocks: readonly {
    readonly modules: readonly { readonly moduleId: string; readonly contentInstanceId?: string }[];
  }[],
): ComposedModuleRef[] {
  // One entry per placement (module and content instance): one design
  // placed with two instances is two blocks to a feed subscriber.
  const out = new Map<string, ComposedModuleRef>();
  const add = (
    m: { readonly moduleId: string; readonly contentInstanceId?: string },
    zone: "layout" | "page",
  ) => {
    const instance = m.contentInstanceId ?? null;
    const key = placementKey(m.moduleId, instance);
    if (!out.has(key)) out.set(key, { moduleId: m.moduleId, zone, contentInstanceId: instance });
  };
  for (const b of layoutBlocks) for (const m of b.modules) add(m, "layout");
  for (const b of blocks) for (const m of b.modules) add(m, "page");
  return [...out.values()];
}
