// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the coordinator's cross-page steps:
 * everything of a build that no single page owns
 * (`docs/dev/stage-pipeline.md`, step 7).
 *
 * The shards render pages; each page's entries say what it gives the site
 * files (`build-record/entries.ts`). This folds those entries by segment
 * (`build-record/segments.ts`) into the sitemap, the feed, robots.txt, the
 * routing manifest, the redirects and headers files, the CDN manifest and
 * the asset references, and keeps the files of kept pages.
 *
 * Two ways, with the same files:
 *
 * - every built page is handed in (a build without a record, one that
 *   renders most pages, one whose output does not start from the served
 *   build): every segment is folded;
 * - a Stage that starts from the served build hands in the pages of the
 *   segments it renders or removes pages of, and gives the served build's
 *   summary of every other segment ({@link KeptSegments}). What a site file
 *   needs of those segments comes from their summaries; a segment whose
 *   pages a file needs one by one (a sitemap part it shares with a segment
 *   that changed, a feed head that ran out) is read and folded too. The
 *   routing manifest is the served build's, with the pages of the folded
 *   segments put in anew.
 *
 * It runs in the admin, with the database: the static files, the
 * redirects and the security policy are read here, never in a shard.
 */

import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type TransactionRunner, textArray } from "@caelo-cms/query-api";
import {
  type BuildSearchFeed,
  composeSiteHeaders,
  FEED_CONTENT_TYPE,
  FEED_ENTRY_LIMIT,
  FEED_FILE,
  formatStaticFilesManifest,
  indexNowKeyFile,
  type PhaseTiming,
  type RobotsRules,
  runBatched,
  SECURITY_HEADERS_BUILD_FILE,
  type SiteHeaderSet,
  STATIC_FILES_MANIFEST_FILE,
  servableRedirectTargetIssue,
  staticFileContentTypeHeader,
  trimSlashes,
  WEBSUB_HUB_URL,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { ASSET_REFERENCES_FILE, serializeAssetReferences } from "../asset-references.js";
import { renderAtomFeed } from "../atom-feed.js";
import type { BuildOutput } from "../build-output.js";
import type { PageEntries, PageMediaRef } from "../build-record/entries.js";
import { mergeSegmentFeeds, type SegmentFeed } from "../build-record/segment-feed.js";
import {
  type FeedCandidate,
  mediaKeyOf,
  mergeByPath,
  pageSegmentOf,
  SegmentFold,
  type SegmentSummary,
} from "../build-record/segments.js";
import { type RoutingPage, sitemapPartXml } from "../build-record/site-files.js";
import { BuildRefusal } from "../build-refusal.js";
import type { ContentStatesResult, RecordedState } from "../content-states.js";
import { publishFontFiles } from "../font-assets.js";
import {
  assertStaticFilesFit,
  type CrossVariantLink,
  DEFAULT_RETAINED_BUILDS,
  loadStaticFiles,
  OutputPathRegistry,
  pruneOldBuilds,
  readSiteSecurityPolicy,
  type UnpublishedLinkTarget,
} from "../generate.js";
import { type MediaDelivery, MediaPass } from "../media-pass.js";
import { type RenderFailure, stagedRenderFailures } from "../nested-modules-pass.js";
import { NOT_FOUND_PAGE_FILE } from "../not-found-page.js";
import { followUpCollisionError, type TruncatedListReport } from "../pagination-pass.js";
import { redirectFiles } from "../redirects-pass.js";
import { CspScanner } from "../security-headers-pass.js";
import { buildRobotsTxtWithSitemap } from "../seo-pass.js";
import {
  SITEMAP_INDEX_FILE,
  type SitemapPartRef,
  type SitemapSplit,
  sitemapIndexXml,
  sitemapPartUrlsOf,
  sitemapSplitFor,
} from "../sitemap-index.js";
import { syncContents } from "../sync-contents.js";
import { fileHash } from "./render-chunk.js";
import { type SiteContext, tableMediaSource } from "./site-context.js";
import type { SiteInputs } from "./site-inputs.js";
import {
  partOfSegment,
  routingFilesOf,
  routingPagesOf,
  sortRoutingPages,
} from "./site-segments.js";

/** Files taken over from an earlier build at once (a link each, or a copy in the provider). */
const KEEP_PARALLELISM = 32;

/** The split of the sitemap parts among `files`; null when there is none. */
function splitOfParts(files: readonly string[]): SitemapSplit | null {
  for (const file of files) {
    const m = /^sitemap-pages(?:-([0-9a-f]{1,2}))?\.xml$/.exec(file);
    if (m) return (m[1]?.length ?? 0) as SitemapSplit;
  }
  return null;
}

/** One built page as the assembly takes it. */
export interface AssemblyPage {
  readonly pageId: string;
  readonly entries: PageEntries;
  /**
   * The run whose build holds its files when this run keeps them; null
   * when this run rendered it (its files were written from a pack).
   */
  readonly keptFrom: string | null;
}

/**
 * A build's shared assets by served path, as the Stage that starts from
 * the build needs them to tell what is gone.
 */
export interface BuildAssets {
  /** Page scripts: files of the build like any page's, written from a pack. */
  readonly scripts: readonly string[];
  /**
   * Media and fonts: not written by the build but delivered from their
   * stores by the asset references (linked into a local build directory,
   * copied by a publisher). A publisher takes them from that list alone.
   */
  readonly delivered: readonly string[];
}

/**
 * The segments a Stage that starts from the served build does not hand in
 * page by page (see the file comment).
 */
export interface KeptSegments {
  /**
   * The segments whose every built page is handed in: the ones the Stage
   * renders or removes pages of (one may have no page left).
   */
  readonly touched: ReadonlySet<string>;
  /** The served build's summary of every segment that has a built page. */
  readonly summaries: ReadonlyMap<string, SegmentSummary>;
  /** The built pages of a segment as the served build has them, to fold it. */
  load(
    segment: string,
  ): Promise<readonly { readonly pageId: string; readonly entries: PageEntries }[]>;
  /** The served build's `routing-manifest.json`. */
  readRoutingManifest(): Promise<string>;
}

/** What the assembly reports of the build. */
export interface AssembledSite {
  /** Files the assembly wrote, kept and referenced, beyond the rendered pages' own. */
  readonly fileCount: number;
  readonly securityHeaders: SiteHeaderSet;
  readonly robotsRules: RobotsRules;
  readonly searchFeed: BuildSearchFeed;
  /**
   * The hash of each site-level file the assembly wrote or left as the
   * base had it, by path (the next Stage writes none whose bytes it would
   * write again, and removes one it no longer has).
   */
  readonly siteFiles: Readonly<Record<string, string>>;
  /** The build's shared assets by path ({@link BuildAssets}). */
  readonly assets: BuildAssets;
  /**
   * Every file of a local build directory, by path: the pages' files, the
   * scripts, the site-level files and the media and fonts linked into it.
   * The build's own description is among them. A publisher that serves
   * the directory takes this list and does not walk a directory of every
   * page. Null for an output without a directory.
   */
  readonly files: readonly string[] | null;
  readonly unpublishedLinkTargets: readonly UnpublishedLinkTarget[];
  readonly crossVariantLinks: readonly CrossVariantLink[];
  readonly truncatedLists: readonly TruncatedListReport[];
  readonly renderFailures: readonly RenderFailure[];
  readonly renderFailureCount: number;
  /**
   * Every segment's summary as this build has it, by segment: the next
   * Stage's {@link KeptSegments.summaries}.
   */
  readonly summaries: Readonly<Record<string, SegmentSummary>>;
  /** The segments the assembly folded beyond the ones handed in (it read them). */
  readonly folded: readonly string[];
  /**
   * Where {@link SiteAssembly.finish} spent its time, part by part
   * (`site-files.<part>`): each of them grows with the site, and a Stage
   * of one page pays every one.
   */
  readonly phases: readonly PhaseTiming[];
}

/** What an assembly is given beside the pages. */
export interface AssemblyArgs {
  readonly runId: string;
  readonly root: string;
  /** The target's `out_dir`, relative to `root`. */
  readonly outDir: string;
  readonly inputs: SiteInputs;
  readonly ctx: SiteContext;
  readonly output: BuildOutput;
  readonly delivery: MediaDelivery;
  /**
   * The build staging serves, when this run keeps from it: its run, the
   * hash of every site-level file it shipped and its shared assets.
   *
   * `linked`: the output started from that build
   * (`BuildOutput.startFrom`), so every file of it is part of this build
   * until it is written or removed. The assembly then hands over only the
   * site files whose bytes changed and removes what the base had and this
   * build has not; without it, every kept file is taken over by a `keep`.
   */
  readonly base: {
    readonly runId: string;
    readonly siteFiles: Readonly<Record<string, string>>;
    readonly assets: BuildAssets;
    readonly linked: boolean;
  } | null;
  /**
   * The segments handed in by summary ({@link KeptSegments}); null: every
   * built page is handed in. Only with a linked base.
   */
  readonly segments: KeptSegments | null;
  /** Mirror the build into `<outDir>/current/` (a publisher that serves it). */
  readonly syncCurrent: boolean;
  readonly retainBuilds?: number;
  /** Fired right before the build is mirrored into `current/`. */
  readonly onServing?: () => void;
}

/** Strings shorter than this are not worth a lookup: their copies cost little. */
const SHARED_STRING_MIN = 16;

/**
 * Issue #2053 — `value` with each string it repeats kept once, in place
 * (`value` is the caller's own parse). JSON gives every occurrence of a
 * string a copy of its own, and a page's state repeats its id, URL,
 * fingerprint, title, summary and dates in the change it carries: about
 * 500 bytes a page the assembly keeps until the site files are written.
 * `seed` are strings kept elsewhere already (the page's id, its URL in the
 * routing manifest): an equal string becomes one of them.
 */
function keepStringsOnce(value: object, seed: readonly string[]): void {
  const seen = new Map<string, string>();
  for (const s of seed) if (s.length >= SHARED_STRING_MIN) seen.set(s, s);
  const once = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (v.length < SHARED_STRING_MIN) return v;
      const first = seen.get(v);
      if (first !== undefined) return first;
      seen.set(v, v);
      return v;
    }
    if (v !== null && typeof v === "object") {
      const o = v as Record<string, unknown>;
      for (const key of Object.keys(o)) o[key] = once(o[key]);
    }
    return v;
  };
  once(value);
}

/**
 * The site files of one build, assembled from the built pages' entries
 * folded by segment: {@link add} each page as its pack arrives (or as it
 * is kept), then {@link finish} once. It holds a small record per page,
 * never the entries.
 */
export class SiteAssembly {
  readonly #args: AssemblyArgs;
  readonly #folds = new Map<string, SegmentFold>();
  readonly #routing: RoutingPage[] = [];
  readonly #keeps: { path: string; from: string }[] = [];
  /** The run whose files hold a script only a kept page uses. */
  readonly #scriptFrom = new Map<string, string>();
  readonly #servedPaths = new Set<string>();
  /** Files of the pages this run rendered: page 1 and the follow-ups. */
  #renderedFiles = 0;

  constructor(args: AssemblyArgs) {
    if (args.segments !== null && args.base?.linked !== true) {
      throw new Error("static-generator: an assembly by segment starts from the served build");
    }
    this.#args = args;
    for (const segment of args.segments?.touched ?? []) this.#fold(segment);
  }

  /** A served path this run wrote from a pack (a rendered page's file, a page script). */
  wrote(relPath: string): void {
    this.#servedPaths.add(relPath);
  }

  /**
   * Files of a page this run rendered whose segment is handed in by its
   * summary (a page the sample check built again): they are written, and
   * the page is not taken.
   */
  renderedAside(files: number): void {
    if (this.#args.segments === null) {
      throw new Error("static-generator: only an assembly by segment takes a page aside");
    }
    this.#renderedFiles += files;
  }

  /** The fold of a segment, made on first use. */
  #fold(segment: string): SegmentFold {
    let fold = this.#folds.get(segment);
    if (fold === undefined) {
      fold = new SegmentFold(this.#args.inputs.site.seoSettings.siteBaseUrl);
      this.#folds.set(segment, fold);
    }
    return fold;
  }

  /**
   * Take one built page: rendered by this run, or kept. With
   * {@link AssemblyArgs.segments}, every built page of a segment it
   * renders or removes a page of.
   */
  add(page: AssemblyPage): void {
    const { entries } = page;
    // #2053 — the state is kept to the end (the feed, the changes, the live
    // record): one copy of each string it repeats.
    if (entries.state) keepStringsOnce(entries.state, [page.pageId, entries.url]);
    this.#fold(pageSegmentOf(page.pageId)).add(page.pageId, entries);
    if (entries.state) this.#args.inputs.host.contentStates.keep(page.pageId, entries.state);
    this.#routing.push({
      pageId: page.pageId,
      slug: entries.slug,
      path: entries.path,
      url: entries.url,
      outputPath: entries.outputPath,
      ...(entries.followUps && entries.followUps.length > 0
        ? { followUpOutputPaths: entries.followUps }
        : {}),
    });
    const files = [entries.outputPath, ...(entries.followUps ?? [])];
    if (page.keptFrom === null) {
      this.#renderedFiles += files.length;
      return;
    }
    for (const path of files) this.#keeps.push({ path, from: page.keptFrom });
    for (const script of entries.scripts) {
      if (!this.#scriptFrom.has(script)) this.#scriptFrom.set(script, page.keptFrom);
    }
  }

  /**
   * Fold the segments the files need page by page that were handed in by
   * summary, and rank the feed: see the file comment.
   */
  async #foldWhatTheFilesNeed(sitemapEmitted: boolean): Promise<{
    readonly feed: Map<string, SegmentFeed>;
    readonly states: ContentStatesResult;
    readonly folded: string[];
    /** The sitemap parts to write; null: every part. The others are the served build's. */
    readonly parts: ReadonlySet<string> | null;
  }> {
    const kept = this.#args.segments;
    const contentStates = this.#args.inputs.host.contentStates;
    const folded: string[] = [];
    const load = async (segment: string): Promise<void> => {
      if (kept === null || this.#folds.has(segment)) return;
      const runId = this.#args.base?.runId as string;
      for (const p of await kept.load(segment)) {
        this.add({ pageId: p.pageId, entries: p.entries, keptFrom: runId });
      }
      this.#fold(segment);
      folded.push(segment);
    };
    const recorded = contentStates.recordedStates();
    const candidatesOf = (fold: SegmentFold): FeedCandidate[] =>
      fold.stated.map((id) => contentStates.candidateOf(recorded.get(id) as RecordedState));
    const limit = FEED_ENTRY_LIMIT;
    if (kept === null) {
      const states = contentStates.finish();
      const merged = mergeSegmentFeeds({
        full: new Map([...this.#folds].map(([seg, fold]) => [seg, candidatesOf(fold)])),
        heads: new Map(),
        publishAt: contentStates.publishAt,
        shipsAt: contentStates.shipsAt(),
        limit,
      });
      if ("need" in merged)
        throw new Error("static-generator: the feed of every page needs no head");
      // The feed ranked by segment is the feed of every page, or the
      // heads the next Stage ranks from are wrong: a Caelo bug, said loudly.
      const bySegment = merged.entries.map((e) => e.pageId).join();
      if (bySegment !== states.feed.map((e) => e.pageId).join()) {
        throw new Error(
          "static-generator: the feed ranked by segment is not the feed of every page (a Caelo bug)",
        );
      }
      return { feed: merged.heads, states, folded, parts: null };
    }
    // The sitemap parts this Stage writes need every page of theirs.
    let parts: Set<string> | null = new Set();
    const touched = [...this.#folds.keys()];
    const urlsOf = (segment: string): number =>
      this.#folds.get(segment)?.urls ?? kept.summaries.get(segment)?.urls ?? 0;
    const segments = new Set([...kept.summaries.keys(), ...touched]);
    if (sitemapEmitted) {
      const partUrls = sitemapPartUrlsOf(process.env);
      const split = sitemapSplitFor(
        [...segments].reduce((n, seg) => n + urlsOf(seg), 0),
        partUrls,
      );
      // The split the served build wrote its parts at, by their names.
      const baseSplit = splitOfParts(Object.keys(this.#args.base?.siteFiles ?? {}));
      // Across a size every part is written anew; else the parts of the
      // segments that changed.
      parts = split !== baseSplit ? null : new Set(touched.map((seg) => partOfSegment(seg, split)));
      for (const segment of [...segments].sort()) {
        if (parts === null || parts.has(partOfSegment(segment, split))) await load(segment);
      }
    }
    // The feed: a segment whose head ran out is read too.
    for (;;) {
      const merged = mergeSegmentFeeds({
        full: new Map([...this.#folds].map(([seg, fold]) => [seg, candidatesOf(fold)])),
        heads: new Map(
          [...kept.summaries]
            .filter(([seg]) => !this.#folds.has(seg))
            .map(([seg, s]) => [seg, { feed: s.feed, sentinel: s.feedSentinel, more: s.feedMore }]),
        ),
        publishAt: contentStates.publishAt,
        shipsAt: contentStates.shipsAt(),
        limit,
      });
      if ("need" in merged) {
        for (const segment of merged.need) await load(segment);
        continue;
      }
      const stateless = new Set<string>();
      let changedElsewhere = 0;
      for (const [seg, s] of kept.summaries) {
        if (this.#folds.has(seg)) continue;
        for (const id of s.stateless) stateless.add(id);
        changedElsewhere += s.changed;
      }
      const built = new Set(this.#args.inputs.host.pageRows.map((p) => p.page_id));
      const states = contentStates.finishBySegment({
        shown: (pageId) => built.has(pageId) && !stateless.has(pageId),
        feed: merged.entries.map(({ liveAt: _, ...entry }) => entry),
        changedElsewhere,
      });
      return { feed: merged.heads, states, folded, parts };
    }
  }

  /**
   * Write the site files, keep the kept pages' files and close the build.
   *
   * @param tx the coordinator's transaction: the static files, the
   *   redirects and the security policy are read here.
   */
  async finish(tx: TransactionRunner): Promise<AssembledSite> {
    const args = this.#args;
    const { runId, inputs, ctx, output } = args;
    const { site } = inputs;
    const target = site.target;
    const seoSettings = site.seoSettings;
    const pageUrlStyle = target.pageUrlStyle;
    const outDir = resolve(args.root, args.outDir);
    const buildsDir = join(outDir, "builds");
    const buildDir = join(buildsDir, runId);
    const mediaRoot = resolve(args.root, process.env.MEDIA_ROOT_DIR ?? "data/media");
    let fileCount = 0;
    // The parts of the assembly, timed: wall and this process's CPU.
    const phases: PhaseTiming[] = [];
    let lapAt = performance.now();
    let lapCpu = process.cpuUsage();
    const lap = (part: string): void => {
      const cpu = process.cpuUsage(lapCpu);
      phases.push({
        phase: `site-files.${part}`,
        ms: Math.round(performance.now() - lapAt),
        cpuMs: Math.round((cpu.user + cpu.system) / 1000),
      });
      lapAt = performance.now();
      lapCpu = process.cpuUsage();
    };
    const servedPaths = this.#servedPaths;
    const contentTypeOverrides: Record<string, string> = {};
    const pageCount = inputs.host.pageRows.length;
    const linked = args.base?.linked === true;
    const kept = args.segments;
    const sitemapEmitted =
      pageCount > 0 && seoSettings.sitemapEnabled && seoSettings.siteBaseUrl.length > 0;

    // The segments the files need page by page, and the feed.
    const folding = await this.#foldWhatTheFilesNeed(sitemapEmitted);
    const states = folding.states;
    /** Every segment's summary as this build has it. */
    const summaries = new Map<string, SegmentSummary>();
    for (const [segment, fold] of this.#folds) {
      // A segment whose last page left the build has no summary.
      if (fold.pages === 0) continue;
      const head = folding.feed.get(segment) ?? { feed: [], sentinel: null, more: false };
      summaries.set(segment, fold.summary(head));
    }
    for (const [segment, summary] of kept?.summaries ?? []) {
      if (this.#folds.has(segment)) continue;
      const head = folding.feed.get(segment);
      if (head === undefined)
        throw new Error(`static-generator: segment ${segment} has no feed head`);
      summaries.set(segment, {
        ...summary,
        feed: head.feed,
        feedSentinel: head.sentinel,
        feedMore: head.more,
      });
    }
    const ordered = [...summaries.keys()].sort();
    lap("fold-segments");

    // The routing manifest's pages: every built page, the served build's
    // for a segment handed in by summary.
    const routing = sortRoutingPages(
      kept === null
        ? [...this.#routing]
        : [
            ...routingPagesOf(await kept.readRoutingManifest()).filter(
              (p) => !this.#folds.has(pageSegmentOf(p.pageId)),
            ),
            ...this.#routing,
          ],
    );
    if (routing.length !== pageCount) {
      throw new Error(
        `static-generator: the routing manifest holds ${routing.length} pages and the build ${pageCount} (a Caelo bug)`,
      );
    }
    const pageFiles = routingFilesOf(routing);
    const outputPaths = new OutputPathRegistry();
    for (const f of pageFiles) {
      outputPaths.add(f);
      if (pageUrlStyle === "no-extension" && !f.endsWith(".html")) {
        contentTypeOverrides[f] = "text/html; charset=utf-8";
      }
    }
    lap("routing");

    /** Every site-level file of this build, by path: its hash. */
    const siteHashes: Record<string, string> = {};
    const writeBuildFile = async (
      relPath: string,
      content: string,
      contentType?: string,
      options: { readonly alwaysUpload?: true } = {},
    ): Promise<void> => {
      // A site-level file is the site's: a page's file never stands in for
      // it. Pages' paths come from the plan (pack-check.ts), so only a page
      // published at such a path gets here, and the Stage says so.
      if (outputPaths.has(relPath)) {
        throw new BuildRefusal(
          `static-generator: a page is published at /${relPath}, where the site's own ${relPath} belongs. Give the page another URL, then Stage again.`,
        );
      }
      const hash = fileHash(content);
      siteHashes[relPath] = hash;
      servedPaths.add(relPath);
      // On a build that started from the served one, a file whose bytes
      // the base holds is there already.
      if (linked && args.base?.siteFiles[relPath] === hash && !options.alwaysUpload) return;
      await output.write({ relPath, content, ...(contentType ? { contentType } : {}), ...options });
    };

    // issue #302 / #1257 — a page file that other pages need as a folder.
    outputPaths.assertNone();
    const overviews = routing
      .filter((p) => (p.followUpOutputPaths?.length ?? 0) > 0)
      .map((p) => ({ path: p.path, slug: p.slug }));
    if (overviews.length > 0) {
      const collision = followUpCollisionError(
        overviews,
        ctx.pages.filter((p) => p.published).map((p) => p.path),
      );
      if (collision !== null) throw new BuildRefusal(collision);
    }
    if (linked) {
      // The kept pages' files are the base's: nothing to hand over.
      for (const f of pageFiles) servedPaths.add(f);
      fileCount += pageFiles.length - this.#renderedFiles;
    } else if (this.#keeps.length > 0) {
      const keep = output.keep?.bind(output);
      if (!keep) {
        throw new Error("static-generator: an incremental Stage needs an output that keeps files");
      }
      await runBatched(this.#keeps, KEEP_PARALLELISM, async (f: { path: string; from: string }) => {
        await keep(f.path, f.from);
        servedPaths.add(f.path);
      });
      fileCount += this.#keeps.length;
    }
    lap("keep-pages");

    // What the pages reference stays part of the build: their media (every
    // variant), share images and scripts.
    const mediaRefs = new Map<string, PageMediaRef>();
    const ogImages = new Set<string>();
    const scripts = new Set<string>();
    for (const segment of ordered) {
      const s = summaries.get(segment) as SegmentSummary;
      for (const m of s.media) mediaRefs.set(mediaKeyOf(m), m);
      for (const id of s.og) ogImages.add(id);
      for (const script of s.scripts) scripts.add(script);
    }
    const media = new MediaPass({
      source: tableMediaSource(inputs.media).source,
      buildDir,
      mediaRoot,
      settings: inputs.host.mediaSettings,
      delivery: args.delivery,
      unresolved: "report",
    });
    if (output.local) await mkdir(buildDir, { recursive: true });
    const fontAssets = await publishFontFiles({
      files: inputs.host.themeFontFiles,
      fontsCacheDir: inputs.host.fontsCacheDir,
      buildDir,
      delivery: args.delivery,
    });
    fileCount += fontAssets.length;
    await media.retain([...mediaRefs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, m]) => m));
    for (const id of [...ogImages].sort()) {
      const og = await media.publishOgImage(id);
      if (og.kind !== "published") {
        throw new Error(
          `static-generator: the share image ${id} of a built page can no longer be published (${og.kind}). Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
        );
      }
    }
    for (const script of [...scripts].sort()) {
      if (servedPaths.has(script)) continue;
      if (linked) {
        // A script only kept pages use was served by the base.
        servedPaths.add(script);
        fileCount += 1;
        continue;
      }
      const from = this.#scriptFrom.get(script) ?? args.base?.runId;
      const keep = output.keep?.bind(output);
      if (from === undefined || !keep) {
        throw new Error(
          `static-generator: page script ${script} is named by a built page and was neither written nor can be kept (a Caelo bug)`,
        );
      }
      await keep(script, from);
      servedPaths.add(script);
      fileCount += 1;
    }

    lap("media-fonts-scripts");

    // The Stage's reports cover every built page.
    const reportOf = <T>(pick: (s: SegmentSummary) => readonly { path: string; v: unknown }[]) =>
      mergeByPath(ordered.map((seg) => pick(summaries.get(seg) as SegmentSummary))).map(
        (r) => r.v as T,
      );
    const reports = {
      failures: reportOf<RenderFailure>((s) => s.reports.failures),
      unpublishedLinkTargets: reportOf<UnpublishedLinkTarget>((s) => s.reports.unpublishedLinks),
      crossVariantLinks: reportOf<CrossVariantLink>((s) => s.reports.crossVariantLinks),
      truncatedLists: reportOf<TruncatedListReport>((s) => s.reports.truncatedLists),
    };
    const reportedRenderFailures = stagedRenderFailures(reports.failures);

    const sitemapPartRefused = (file: string): BuildRefusal =>
      new BuildRefusal(
        `static-generator: a page is published at /${file}, where a part of the site's sitemap belongs. Give the page another URL, then Stage again.`,
      );
    if (sitemapEmitted) {
      const partUrls = sitemapPartUrlsOf(process.env);
      const split = sitemapSplitFor(
        ordered.reduce((n, seg) => n + (summaries.get(seg) as SegmentSummary).urls, 0),
        partUrls,
      );
      const bySegments = new Map<string, string[]>();
      for (const seg of ordered) {
        if ((summaries.get(seg) as SegmentSummary).urls === 0) continue;
        const file = partOfSegment(seg, split);
        bySegments.set(file, [...(bySegments.get(file) ?? []), seg]);
      }
      const refs: SitemapPartRef[] = [];
      for (const [file, segs] of [...bySegments].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (outputPaths.has(file) || servedPaths.has(file)) throw sitemapPartRefused(file);
        let lastmod: string | null = null;
        for (const seg of segs) {
          const at = (summaries.get(seg) as SegmentSummary).lastmod;
          if (at !== null && (lastmod === null || at > lastmod)) lastmod = at;
        }
        refs.push({ file, lastmod });
        fileCount += 1;
        // A part without a segment that changed is the served build's.
        if (folding.parts !== null && !folding.parts.has(file)) {
          const hash = args.base?.siteFiles[file];
          if (hash === undefined) {
            throw new Error(
              `static-generator: the sitemap part ${file} of the served build is not in its record (a Caelo bug)`,
            );
          }
          siteHashes[file] = hash;
          servedPaths.add(file);
          continue;
        }
        const pages = segs.flatMap((seg) => {
          const fold = this.#folds.get(seg);
          if (fold === undefined) {
            throw new Error(
              `static-generator: the sitemap part ${file} needs segment ${seg}, which was not read (a Caelo bug)`,
            );
          }
          return fold.sitemap;
        });
        const xml = sitemapPartXml(pages).xml;
        const hash = fileHash(xml);
        if (!linked && args.base && args.base.siteFiles[file] === hash && output.keep) {
          await output.keep(file, args.base.runId);
          servedPaths.add(file);
          siteHashes[file] = hash;
        } else {
          await writeBuildFile(file, xml);
        }
      }
      await writeBuildFile(SITEMAP_INDEX_FILE, sitemapIndexXml(seoSettings.siteBaseUrl, refs));
      fileCount += 1;
    }
    lap("sitemap");

    // docs/dev/search-engine-feed.md — what this build changes live, the feed
    // of the latest changes, and the IndexNow key file.
    const writeSearchFile = async (relPath: string, body: string, contentType: string) => {
      if (servedPaths.has(relPath)) {
        const [file, off] =
          relPath === FEED_FILE
            ? ["feed", "the feed off under Settings → SEO"]
            : ["IndexNow key file", "the IndexNow submissions off under Settings → SEO"];
        throw new BuildRefusal(
          `static-generator: a page is published at /${relPath}, where the site's ${file} belongs. Give the page another URL, or turn ${off}, then Stage again.`,
        );
      }
      contentTypeOverrides[relPath] = contentType;
      await writeBuildFile(relPath, body, contentType);
      fileCount += 1;
    };
    const feed = ctx.feed;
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
    lap("feed-and-changes");
    // cdn_manifest.json is always written.
    await media.finish(writeBuildFile);
    fileCount += 1;

    await writeBuildFile(
      "robots.txt",
      buildRobotsTxtWithSitemap(
        target.robotsDefault,
        seoSettings.siteBaseUrl,
        // No news or video sitemap: only a plugin contributes their entries.
        { sitemap: sitemapEmitted, feed: feed !== null, extraSitemaps: [] },
        inputs.host.robotsRules,
      ),
    );
    fileCount += 1;

    // #1461 — the site's static data files, last among the served files so
    // they are checked against everything the build wrote.
    const staticFiles = await loadStaticFiles(tx);
    assertStaticFilesFit(staticFiles, {
      pagePaths: ctx.pages.filter((p) => p.published).map((p) => p.path),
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
      await writeBuildFile(relPath, file.body, contentTypeOverrides[relPath], {
        alwaysUpload: true,
      });
    }
    fileCount += staticFiles.length;
    const staticFileEntries = staticFiles.map((f) => ({
      path: f.path.slice(1),
      contentType: staticFileContentTypeHeader(f.content_type),
    }));
    await writeBuildFile(STATIC_FILES_MANIFEST_FILE, formatStaticFilesManifest(staticFileEntries));
    fileCount += 1;

    lap("manifests-static-files");
    const builtIds = new Set(inputs.host.pageRows.map((p) => p.page_id));
    const manifest = {
      target: target.name,
      env: target.env,
      runId,
      builtAt: new Date().toISOString(),
      pageCount,
      siteBaseUrl: seoSettings.siteBaseUrl,
      pages: routing,
      notFoundPage:
        site.notFoundPageId !== null && builtIds.has(site.notFoundPageId)
          ? NOT_FOUND_PAGE_FILE
          : null,
      // Promote guard — see manifestBakesEnvNoindex.
      envNoindexInHtml: false,
    };
    await writeBuildFile("routing-manifest.json", JSON.stringify(manifest, null, 2));
    fileCount += 1;
    lap("routing-manifest");

    // #587 — the redirects table, served at the edge on every provider.
    const redirectRows = (await tx.execute(sql`
      SELECT from_path, to_path, status_code FROM redirects
      ORDER BY from_path
    `)) as unknown as { from_path: string; to_path: string; status_code: number }[];
    const unsafeTargets = redirectRows.flatMap((r) => {
      const issue = servableRedirectTargetIssue(r.to_path);
      return issue ? [`${r.from_path} → ${issue}`] : [];
    });
    if (unsafeTargets.length > 0) {
      throw new BuildRefusal(
        `static-generator: ${unsafeTargets.length} redirect(s) have an unsafe target; fix each with redirects.create_many (upsert: true, a same-site toPath) or delete it with redirects.delete_many, then rebuild:\n  ${unsafeTargets.join("\n  ")}`,
      );
    }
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

    // #1454 — every page's facts, by segment.
    const csp = new CspScanner(seoSettings.siteBaseUrl);
    for (const segment of ordered) csp.mergePartial((summaries.get(segment) as SegmentSummary).csp);
    const securityHeaders = composeSiteHeaders(await readSiteSecurityPolicy(tx), csp.facts());
    await writeBuildFile(
      SECURITY_HEADERS_BUILD_FILE,
      JSON.stringify(securityHeaders, null, 2),
      undefined,
      { alwaysUpload: true },
    );
    fileCount += 1;

    const assets = [...media.assets(), ...fontAssets];
    for (const file of redirectFiles({
      rows: redirectRows.map((r) => ({
        fromPath: r.from_path,
        toPath: r.to_path,
        statusCode: r.status_code,
      })),
      pageUrlStyle,
      servedFiles: new Set([...servedPaths, ...assets.map((a) => a.path)]),
      staticFiles: staticFileEntries,
      securityHeaders,
    })) {
      await writeBuildFile(file.name, file.content);
      fileCount += 1;
    }

    // #1271 — the build's description: what the publisher delivers from the stores.
    // Written on every build, never skipped as "the base holds the same
    // bytes": an upload that starts from the served build refuses a build
    // that sent no asset references.
    await output.write({
      relPath: ASSET_REFERENCES_FILE,
      content: serializeAssetReferences({
        version: 1,
        mediaRoot,
        fontsCacheDir: inputs.host.fontsCacheDir,
        assets,
      }),
    });
    // The build's shared assets, for the Stage that starts from this build.
    const assetPaths: BuildAssets = {
      scripts: [...scripts].sort(),
      delivered: [...new Set(assets.map((a) => a.path))].sort(),
    };
    if (linked && args.base) {
      // What the base had and this build has not: the output cannot tell.
      const remove = output.remove?.bind(output);
      if (!remove) {
        throw new Error("static-generator: an output that starts from a build must remove files");
      }
      const scriptSet = new Set(assetPaths.scripts);
      const gone = [
        ...Object.keys(args.base.siteFiles).filter((path) => !Object.hasOwn(siteHashes, path)),
        ...args.base.assets.scripts.filter((path) => !scriptSet.has(path)),
      ];
      // A path this build serves in another role stays.
      for (const path of gone) if (!servedPaths.has(path)) await remove(path);
      // Media and fonts are no files of the output's: a publisher delivers
      // exactly what the asset references name. In a local build directory
      // they are links the passes made, and the base's are there too.
      if (output.local) {
        const delivered = new Set(assetPaths.delivered);
        const before = new Set(args.base.assets.delivered);
        const goneAssets = args.base.assets.delivered.filter((path) => !delivered.has(path));
        for (const path of goneAssets) await rm(join(buildDir, path), { force: true });
        // The output did not see these links come and go: its account of
        // what this build changed against the base needs them.
        output.noteChanged?.([
          ...goneAssets,
          ...assetPaths.delivered.filter((path) => !before.has(path)),
        ]);
      }
    }
    lap("headers-redirects-assets");
    await output.flush();
    // Every file is written, kept or removed: the build is whole.
    await output.complete?.();
    lap("flush");
    if (args.syncCurrent) {
      args.onServing?.();
      const currentLink = join(outDir, "current");
      await mkdir(currentLink, { recursive: true });
      await syncContents(buildDir, currentLink, [...servedPaths, ...assets.map((a) => a.path)]);
      // Only where a serving layer reads `current/` (a development checkout
      // without a staging gateway): no install with one, and no cloud, pays it.
      lap("mirror-into-current");
    }
    const retainBuilds = args.retainBuilds ?? DEFAULT_RETAINED_BUILDS;
    if (retainBuilds > 0) {
      await pruneOldBuilds(
        buildsDir,
        new Set([runId, ...(args.base ? [args.base.runId] : [])]),
        retainBuilds,
      );
    }
    lap("prune-builds");

    return {
      fileCount,
      securityHeaders,
      robotsRules: inputs.host.robotsRules,
      searchFeed: {
        base: states.base,
        changes: states.changes,
        feedUrl: feed?.url ?? null,
        indexNowKey,
      },
      siteFiles: siteHashes,
      assets: assetPaths,
      files: output.local
        ? [
            ...new Set([
              ...servedPaths,
              ASSET_REFERENCES_FILE,
              // Linked into the directory; a referencing build has none there.
              ...(args.delivery === "link" ? assetPaths.delivered : []),
            ]),
          ]
        : null,
      unpublishedLinkTargets: reports.unpublishedLinkTargets,
      crossVariantLinks: reports.crossVariantLinks,
      truncatedLists: reports.truncatedLists,
      renderFailures: reportedRenderFailures.failures,
      renderFailureCount: reportedRenderFailures.total,
      summaries: Object.fromEntries(
        ordered.map((seg) => [seg, summaries.get(seg) as SegmentSummary]),
      ),
      folded: folding.folded,
      phases,
    };
  }
}
