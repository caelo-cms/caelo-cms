// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — the coordinator's cross-page steps:
 * everything of a build that no single page owns
 * (`docs/dev/stage-pipeline.md`, step 7).
 *
 * The shards render pages; each page's entries say what it gives the site
 * files (`build-record/entries.ts`). This assembles those entries for every
 * built page, the ones this run rendered and the ones it keeps, into the
 * sitemap, the feed, robots.txt, the routing manifest, the redirects and
 * headers files, the CDN manifest and the asset references, and keeps the
 * files of kept pages. It is the generator's own assembly
 * (`build-record/site-files.ts`, and the end of generate.ts): a build that
 * keeps every page from entries is what an incremental Stage already was.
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
import type { PageEntries } from "../build-record/entries.js";
import { SiteFiles } from "../build-record/site-files.js";
import { BuildRefusal } from "../build-refusal.js";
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
import { SITEMAP_INDEX_FILE, sitemapPartUrlsOf } from "../sitemap-index.js";
import { ExtraSitemaps } from "../structured-data-pass.js";
import { syncContents } from "../sync-contents.js";
import { fileHash } from "./render-chunk.js";
import { type SiteContext, tableMediaSource } from "./site-context.js";
import type { SiteInputs } from "./site-inputs.js";

/** Files taken over from an earlier build at once (a link each, or a copy in the provider). */
const KEEP_PARALLELISM = 32;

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
  /** Mirror the build into `<outDir>/current/` (a publisher that serves it). */
  readonly syncCurrent: boolean;
  readonly retainBuilds?: number;
  /** Fired right before the build is mirrored into `current/`. */
  readonly onServing?: () => void;
}

/**
 * The site files of one build, assembled from every built page's entries:
 * {@link add} each page as its pack arrives (or as it is kept), then
 * {@link finish} once. It holds a small record per page, never the entries.
 */
export class SiteAssembly {
  readonly #args: AssemblyArgs;
  readonly #extraSitemaps: ExtraSitemaps;
  readonly #siteFiles: SiteFiles;
  readonly #outputPaths = new OutputPathRegistry();
  readonly #overviews: { path: string; slug: string }[] = [];
  readonly #keeps: { path: string; from: string }[] = [];
  /** The run whose files hold a script only a kept page uses. */
  readonly #scriptFrom = new Map<string, string>();
  readonly #servedPaths = new Set<string>();
  readonly #contentTypeOverrides: Record<string, string> = {};
  #pageCount = 0;

  constructor(args: AssemblyArgs) {
    this.#args = args;
    this.#extraSitemaps = new ExtraSitemaps(args.inputs.site.seoSettings.siteName);
    this.#siteFiles = new SiteFiles(this.#extraSitemaps);
  }

  /** A served path this run wrote from a pack (a rendered page's file, a page script). */
  wrote(relPath: string): void {
    this.#servedPaths.add(relPath);
  }

  /** Take one built page: rendered by this run, or kept. */
  add(page: AssemblyPage): void {
    const { entries } = page;
    const pageUrlStyle = this.#args.inputs.site.target.pageUrlStyle;
    const noteContentType = (path: string): void => {
      if (pageUrlStyle === "no-extension" && !path.endsWith(".html")) {
        this.#contentTypeOverrides[path] = "text/html; charset=utf-8";
      }
    };
    this.#pageCount += 1;
    // Media, share images and scripts are published from the entries for
    // every page alike: a shard names them, the coordinator delivers them.
    this.#siteFiles.add(page.pageId, entries, true);
    if (entries.state) this.#args.inputs.host.contentStates.keep(page.pageId, entries.state);
    this.#outputPaths.add(entries.outputPath);
    noteContentType(entries.outputPath);
    for (const f of entries.followUps ?? []) {
      this.#outputPaths.add(f);
      noteContentType(f);
    }
    if (entries.followUps && entries.followUps.length > 0) {
      this.#overviews.push({ path: entries.path, slug: entries.slug });
    }
    if (page.keptFrom !== null) {
      for (const path of [entries.outputPath, ...(entries.followUps ?? [])]) {
        this.#keeps.push({ path, from: page.keptFrom });
      }
      for (const script of entries.scripts) {
        if (!this.#scriptFrom.has(script)) this.#scriptFrom.set(script, page.keptFrom);
      }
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
    const contentTypeOverrides = this.#contentTypeOverrides;
    const siteFiles = this.#siteFiles;
    const extraSitemaps = this.#extraSitemaps;
    const contentStates = inputs.host.contentStates;
    const outputPaths = this.#outputPaths;
    const overviews = this.#overviews;
    const keeps = this.#keeps;
    const scriptFrom = this.#scriptFrom;
    const pageCount = this.#pageCount;
    const linked = args.base?.linked === true;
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
    if (overviews.length > 0) {
      const collision = followUpCollisionError(
        overviews,
        ctx.pages.filter((p) => p.published).map((p) => p.path),
      );
      if (collision !== null) throw new BuildRefusal(collision);
    }
    if (linked) {
      // The kept pages' files are the base's: nothing to hand over.
      for (const f of keeps) servedPaths.add(f.path);
      fileCount += keeps.length;
    } else if (keeps.length > 0) {
      const keep = output.keep?.bind(output);
      if (!keep) {
        throw new Error("static-generator: an incremental Stage needs an output that keeps files");
      }
      await runBatched(keeps, KEEP_PARALLELISM, async (f: { path: string; from: string }) => {
        await keep(f.path, f.from);
        servedPaths.add(f.path);
      });
      fileCount += keeps.length;
    }
    lap("keep-pages");

    // What the pages reference stays part of the build: their media (every
    // variant), share images and scripts.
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
    await media.retain([...siteFiles.keptMedia.values()]);
    for (const id of [...siteFiles.keptOgImages].sort()) {
      const og = await media.publishOgImage(id);
      if (og.kind !== "published") {
        throw new Error(
          `static-generator: the share image ${id} of a built page can no longer be published (${og.kind}). Next step: Stage again with "Build everything again" (AI: stage_changes with rebuildAll).`,
        );
      }
    }
    for (const script of [...siteFiles.keptScripts].sort()) {
      if (servedPaths.has(script)) continue;
      if (linked) {
        // A script only kept pages use was served by the base.
        servedPaths.add(script);
        fileCount += 1;
        continue;
      }
      const from = scriptFrom.get(script) ?? args.base?.runId;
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
    const reports = siteFiles.reports();
    const reportedRenderFailures = stagedRenderFailures(reports.failures);

    const sitemapEmitted =
      pageCount > 0 && seoSettings.sitemapEnabled && seoSettings.siteBaseUrl.length > 0;
    const sitemapPartRefused = (file: string): BuildRefusal =>
      new BuildRefusal(
        `static-generator: a page is published at /${file}, where a part of the site's sitemap belongs. Give the page another URL, then Stage again.`,
      );
    if (sitemapEmitted) {
      const sitemap = siteFiles.sitemapFiles(
        seoSettings.siteBaseUrl,
        sitemapPartUrlsOf(process.env),
      );
      for (const [file, xml] of sitemap.parts) {
        if (servedPaths.has(file)) throw sitemapPartRefused(file);
        const hash = fileHash(xml);
        if (!linked && args.base && args.base.siteFiles[file] === hash && output.keep) {
          await output.keep(file, args.base.runId);
          servedPaths.add(file);
          siteHashes[file] = hash;
        } else {
          await writeBuildFile(file, xml);
        }
        fileCount += 1;
      }
      await writeBuildFile(SITEMAP_INDEX_FILE, sitemap.index);
      fileCount += 1;
    }
    const extraSitemapFiles: string[] = [];
    if (sitemapEmitted) {
      const extra = await extraSitemaps.write(
        async (file, xml) => {
          if (servedPaths.has(file)) throw sitemapPartRefused(file);
          const hash = fileHash(xml);
          if (!linked && args.base && args.base.siteFiles[file] === hash && output.keep) {
            await output.keep(file, args.base.runId);
            servedPaths.add(file);
            siteHashes[file] = hash;
          } else await writeBuildFile(file, xml);
        },
        { partUrls: sitemapPartUrlsOf(process.env), hash: fileHash },
      );
      extraSitemapFiles.push(...extra.files);
    }
    fileCount += extraSitemapFiles.length;
    lap("sitemap");

    // docs/dev/search-engine-feed.md — what this build changes live, the feed
    // of the latest changes, and the IndexNow key file.
    const states = contentStates.finish();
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
        { sitemap: sitemapEmitted, feed: feed !== null, extraSitemaps: extraSitemapFiles },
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
      pageCount: inputs.host.pageRows.length,
      siteBaseUrl: seoSettings.siteBaseUrl,
      pages: siteFiles.routingPages(),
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

    // #1454 — every page is scanned now.
    const csp = new CspScanner(seoSettings.siteBaseUrl);
    siteFiles.mergeCsp(csp);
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
      scripts: [...siteFiles.keptScripts].sort(),
      delivered: [...new Set(assets.map((a) => a.path))].sort(),
    };
    if (linked && args.base) {
      // What the base had and this build has not: the output cannot tell.
      const remove = output.remove?.bind(output);
      if (!remove) {
        throw new Error("static-generator: an output that starts from a build must remove files");
      }
      const scripts = new Set(assetPaths.scripts);
      const gone = [
        ...Object.keys(args.base.siteFiles).filter((path) => !Object.hasOwn(siteHashes, path)),
        ...args.base.assets.scripts.filter((path) => !scripts.has(path)),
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
      phases,
    };
  }
}
