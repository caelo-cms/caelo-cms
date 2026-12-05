// SPDX-License-Identifier: MPL-2.0

/**
 * #605 — every plugin answer a static build needs, behind one interface.
 *
 * The plugin host lives in the admin process: loaded plugins, their data
 * list declarations, head contributions, staticRender, client assets. A
 * real deploy runs the static generator as a SUBPROCESS (process
 * isolation, apps/static-generator/src/cli.ts) where none of that exists;
 * before #605 the subprocess consulted its own, empty registries, so every
 * published page silently lacked plugin output — raw `{{#…}}` data-list
 * markers, no hreflang, no language switcher, no consent runtime, no
 * withheld embeds.
 *
 * The generator therefore never calls a plugin-host resolver directly; it
 * calls a `BuildPluginServices`:
 *
 *   - in the admin process (the editor preview, in-process tests) the
 *     LOCAL services call the plugin-host resolvers;
 *   - in the generator subprocess the REMOTE services forward each call
 *     over the generator's stdio to the admin, which answers it with the
 *     same local services (`serveBuildPluginCall`).
 *
 * Both paths end in the same resolver function with the same arguments,
 * so preview and published output agree by construction. Every call is a
 * main-line render (MAIN_RENDER): builds never render a chat branch.
 */

import type { ListResolveScope } from "@caelo-cms/plugin-sdk";
import type { ListOverlayIssue, LiveBuildUrls, PageUrlStyle } from "@caelo-cms/shared";
import { resolveAgentFiles, type SiteAgentFiles } from "./agent-files.js";
import { collectBuildAssets, type PluginClientAsset } from "./client-assets.js";
import {
  type DeliveredPage,
  type FeedStageFinish,
  feedStageAdopt,
  feedStageDeliver,
  feedStageFinish,
  feedStageNeeds,
  hasStageFeedSubscribers,
  type OfferedPage,
} from "./content-feed/stage.js";
import {
  hasContentVariantContributors,
  type ResolvedContentVariants,
  resolveContentVariants,
} from "./content-variants.js";
import {
  hasDeferralContributors,
  type ResolvedDeferrals,
  resolveModuleDeferrals,
} from "./deferrals.js";
import {
  hostInfra,
  hostSystemActorId,
  isPluginDisabled,
  loadedPlugins,
  MAIN_RENDER,
  type RenderScope,
  renderInvocation,
  runPluginMetaSignature,
  runPluginMetaSignatureBatch,
  runPluginStaticRender,
} from "./dispatch.js";
import { type CollectedContributions, collectContributions } from "./head-composition.js";
import {
  hasLinkResolveContributors,
  type ResolvedLinkVariants,
  resolveLinkVariants,
} from "./link-resolve.js";
import {
  hasListResolveContributors,
  type ResolvedListOverlays,
  reportListOverlayIssues,
  resolveListOverlays,
} from "./list-resolve.js";
import {
  dormantListSourceNames,
  type ResolvedListSources,
  resolveListSources,
} from "./list-source-resolution.js";
import { pluginListSourcesRegistry } from "./list-sources.js";
import { type PublicUrlContext, type PublicUrlPage, resolvePublicPageUrls } from "./public-urls.js";
import type { PluginRenderReads } from "./render-reads.js";
import { recordPluginError } from "./runtime-health.js";
import { type ResolvedShareImages, resolveShareImages } from "./share-images.js";
import {
  type CollectedSitemapEntries,
  collectSitemapEntries,
  hasSitemapEntriesContributors,
} from "./sitemap-entries.js";
import {
  type CollectedStructuredData,
  collectStructuredData,
  hasStructuredDataContributors,
  type StructuredDataInput,
} from "./structured-data.js";

type ContentVariantPages = Parameters<typeof resolveContentVariants>[0];
type DeferralCandidates = Parameters<typeof resolveModuleDeferrals>[0];

/** A plugin whose `staticRender` fills `data-caelo-plugin` placeholders. */
export interface StaticRenderPlugin {
  readonly id: string;
  readonly slug: string;
  readonly version: string;
  /**
   * Review of #1927 — the plugin bakes data the change journal does not
   * see (visitor rows, stamped imports; `bakedData`): a page carrying its
   * region is built at every Stage.
   */
  readonly bakesData: boolean;
}

/** The plugin answers a static build consumes. All main-line renders. */
export interface BuildPluginServices {
  /**
   * Plugin list-source entries per page (epic #1107). `urlContext` is the
   * build's origin and URL style: a source that links pages (the language
   * switcher) links them on the origin the build serves (#650).
   */
  resolveListSources(pageIds: string[], urlContext: PublicUrlContext): Promise<ResolvedListSources>;
  /** Declared list-source names whose plugin is not running (name → plugin). */
  dormantListSourceNames(): Promise<Record<string, string>>;
  /** Every declared list-source name, running or not. */
  declaredListSourceNames(): Promise<string[]>;
  hasListResolveContributors(): Promise<boolean>;
  /**
   * The list-resolve point's overlays for these variants (epic #1107),
   * for what one page batch can show (#1307): a build never asks for the
   * whole site. Every call of one build carries the same `passId`, so a
   * plugin reads what does not depend on the scope once per build
   * (`RenderScope.buildPassId`).
   */
  resolveListOverlays(
    variants: string[],
    scope: ListResolveScope,
    passId: string,
  ): Promise<ResolvedListOverlays>;
  /** Hand refused overlay entries to the plugins' error channel. */
  reportListOverlayIssues(
    resolved: ResolvedListOverlays,
    issues: ListOverlayIssue[],
  ): Promise<void>;
  /** #1271 — whether any running plugin withholds modules (else no candidates are sent). */
  hasDeferralContributors(): Promise<boolean>;
  resolveModuleDeferrals(modules: DeferralCandidates): Promise<ResolvedDeferrals>;
  hasContentVariantContributors(): Promise<boolean>;
  resolveContentVariants(pages: ContentVariantPages): Promise<ResolvedContentVariants>;
  hasLinkResolveContributors(): Promise<boolean>;
  /** The link-resolve point's page-variant partition (#724, rollout D). */
  resolveLinkVariants(pageIds: string[]): Promise<ResolvedLinkVariants>;
  collectContributions(
    pageIds: string[],
    urlContext: PublicUrlContext,
  ): Promise<CollectedContributions>;
  /** #1452 — plugin default share images of pages without their own. */
  resolveShareImages(pageIds: string[]): Promise<ResolvedShareImages>;
  /** #1753 — whether any running plugin adds structured data (else the build sends no page records). */
  hasStructuredDataContributors(): Promise<boolean>;
  /** #1753 — the plugins' checked parts of these pages' JSON-LD graphs. */
  collectStructuredData(
    input: StructuredDataInput,
    urlContext: PublicUrlContext,
  ): Promise<CollectedStructuredData>;
  /** #1761 — whether any running plugin adds news or video sitemap entries. */
  hasSitemapEntriesContributors(): Promise<boolean>;
  /** #1761 — the plugins' checked news and video sitemap entries of these pages. */
  collectSitemapEntries(
    input: StructuredDataInput,
    urlContext: PublicUrlContext,
  ): Promise<CollectedSitemapEntries>;
  resolvePublicPageUrls(
    pages: PublicUrlPage[],
    urlContext: PublicUrlContext,
  ): Promise<Map<string, string>>;
  collectBuildAssets(): Promise<PluginClientAsset[]>;
  staticRenderPlugins(): Promise<StaticRenderPlugin[]>;
  /** `runId`: the build's run, whose imported rows the signature covers (docs/data-imports.md). */
  metaSignatureBatch(
    pluginSlug: string,
    pageIds: string[],
    runId: string,
  ): Promise<ReadonlyMap<string, string>>;
  metaSignature(pluginSlug: string, pageId: string, runId: string): Promise<string>;
  /**
   * One placeholder's markup, its page links on the build's origin (#650),
   * its dates and numbers in the page's language (#1511).
   */
  staticRender(pluginSlug: string, pageId: string, context: StaticRenderContext): Promise<string>;
  /** #1763 — the files for agents the build writes (`/llms.txt`), as plugins switch them. */
  resolveAgentFiles(): Promise<SiteAgentFiles>;
  /** #1843 — whether any active plugin subscribes to the staged pages (else the build reads none). */
  hasFeedSubscribers(): Promise<boolean>;
  /**
   * Review of #1883 — the build continues the stopped runs `from`: it takes
   * over what they delivered (and drops what other unfinished Stages of the
   * target left pending). Once, before the first offer.
   */
  feedStageAdopt(runId: string, targetId: string, from: string[]): Promise<void>;
  /** #1843 — which offered pages the build must read: the store lacks them, or a plugin needs them. */
  feedStageNeeds(
    runId: string,
    pages: OfferedPage[],
    publishedPageCount: number,
  ): Promise<string[]>;
  /** #1843 — the facts of those pages: kept in the store and delivered to the plugins. */
  feedStageDeliver(runId: string, pages: DeliveredPage[]): Promise<void>;
  /** #1843 — the end of the build: every built page and the placement counts. */
  feedStageFinish(
    runId: string,
    builtPageIds: string[],
    moduleCounts: [string, number][],
  ): Promise<FeedStageFinish>;
}

/** What one `staticRender` of a build renders for: the origin, URL style and page language. */
export interface StaticRenderContext extends PublicUrlContext {
  /** The page's document language, as its `<html lang>` carries it. */
  readonly lang: string;
  /** The build's run: the render shows the imported rows it carries (docs/data-imports.md). */
  readonly runId: string;
}

/**
 * A build's bake renders: main, and the imported rows the build of `runId`
 * carries (docs/data-imports.md), never the editors' draft imports and
 * never those a later Stage stamped while this build still renders.
 */
function buildRender(base: RenderScope, runId: string): RenderScope {
  return { ...base, importView: { kind: "build", runId } };
}

/**
 * The plugin host of this process as a build's services, its render
 * points under `base`: main, and for one build its pass id
 * ({@link localBuildPluginServicesFor}). With `reads`, the per-page render
 * points note what they read (render-reads.ts).
 */
function localServices(base: RenderScope, reads?: PluginRenderReads): BuildPluginServices {
  const main: RenderScope = reads ? { ...base, reads } : base;
  return {
    resolveListSources: (pageIds, urlContext) =>
      resolveListSources(
        pageIds,
        { ...main, siteBaseUrl: urlContext.siteBaseUrl },
        urlContext.pageUrlStyle,
      ),
    dormantListSourceNames: async () => dormantListSourceNames(),
    declaredListSourceNames: async () => pluginListSourcesRegistry.catalogue().map((c) => c.name),
    hasListResolveContributors: async () => hasListResolveContributors(),
    // The build's pass (#1307), as its marker and never as a `renderId`: a
    // render with one has the preview's time budget. Build-scoped services
    // carry the build's own id; the plain ones take the caller's.
    resolveListOverlays: (variants, scope, passId) =>
      resolveListOverlays(variants, { ...main, buildPassId: base.buildPassId ?? passId }, scope),
    reportListOverlayIssues: (resolved, issues) => reportListOverlayIssues(resolved, issues),
    hasDeferralContributors: async () => hasDeferralContributors(),
    resolveModuleDeferrals: (modules) => resolveModuleDeferrals(modules, base),
    hasContentVariantContributors: async () => hasContentVariantContributors(),
    resolveContentVariants: (pages) => resolveContentVariants(pages, main),
    hasLinkResolveContributors: async () => hasLinkResolveContributors(),
    resolveLinkVariants: (pageIds) => resolveLinkVariants(pageIds, base),
    collectContributions: (pageIds, urlContext) =>
      collectContributions(pageIds, { ...main, ...urlContext }),
    resolveShareImages: (pageIds) => resolveShareImages(pageIds, main),
    hasStructuredDataContributors: async () => hasStructuredDataContributors(),
    collectStructuredData: (input, urlContext) =>
      collectStructuredData(input, { ...main, ...urlContext }),
    hasSitemapEntriesContributors: async () => hasSitemapEntriesContributors(),
    collectSitemapEntries: (input, urlContext) =>
      collectSitemapEntries(input, { ...main, ...urlContext }),
    resolvePublicPageUrls: (pages, urlContext) => resolvePublicPageUrls(pages, urlContext, main),
    collectBuildAssets: () => collectBuildAssets(base),
    staticRenderPlugins: async () =>
      loadedPlugins
        .all()
        // A hot-disabled plugin stays loaded until restart; it must not
        // keep rendering into published pages.
        .filter((lp) => !isPluginDisabled(lp.slug))
        .filter((lp) => lp.tier === 1 && typeof lp.definition.staticRender === "function")
        .map((lp) => ({
          id: lp.pluginId,
          slug: lp.slug,
          version: lp.version,
          bakesData: lp.definition.bakedData !== undefined,
        })),
    metaSignatureBatch: (pluginSlug, pageIds, runId) =>
      runPluginMetaSignatureBatch({
        invocation: renderInvocation(buildRender(base, runId)),
        pluginSlug,
        pageIds,
      }),
    metaSignature: (pluginSlug, pageId, runId) =>
      runPluginMetaSignature({
        invocation: renderInvocation(buildRender(base, runId)),
        pluginSlug,
        pageId,
      }),
    staticRender: async (pluginSlug, pageId, context) =>
      (await runPluginStaticRender({
        invocation: renderInvocation({
          ...buildRender(base, context.runId),
          // Review of #1927 — a region of baked data follows its signature,
          // which a Stage compares page by page (static-generator
          // bake-keys.ts): what its render reads reaches only the pages
          // whose signature moved, not every page the plugin answered for.
          ...(reads && loadedPlugins.bySlug(pluginSlug)?.definition.bakedData === undefined
            ? { reads }
            : {}),
          siteBaseUrl: context.siteBaseUrl,
        }),
        pluginSlug,
        pageId,
        pageUrlStyle: context.pageUrlStyle,
        lang: context.lang,
      })) ?? "",
    resolveAgentFiles: () => resolveAgentFiles(),
    hasFeedSubscribers: async () => hasStageFeedSubscribers(),
    feedStageAdopt: (runId, targetId, from) => feedStageAdopt(runId, targetId, from),
    feedStageNeeds: (runId, pages, publishedPageCount) =>
      feedStageNeeds(runId, pages, publishedPageCount),
    feedStageDeliver: (runId, pages) => feedStageDeliver(runId, pages),
    feedStageFinish: (runId, builtPageIds, moduleCounts) =>
      feedStageFinish(runId, builtPageIds, moduleCounts),
  };
}

/** The plugin host of THIS process — the admin's, where plugins run. */
export const localBuildPluginServices: BuildPluginServices = localServices(MAIN_RENDER);

/**
 * #1843 — the plugin host of this process for ONE build: every render
 * point then carries `passId` as `invocation.buildPassId`, so a plugin
 * reads what does not depend on the page batch once per build and shares
 * what several points need of the same pages. Without it each point of
 * each batch asked alone. The admin answers a generator subprocess with
 * these (generator-subprocess.ts), by the run's id.
 *
 * Epic #1872 (#1878): with `reads`, every per-page render call (the answers
 * that become part of single pages) notes what the plugin read
 * (render-reads.ts); a Stage passes one and keeps it with its build record.
 *
 * A function beside the services, not a method on them: services are
 * passed around as copies with single methods replaced (tests, wrappers),
 * and a method that returned fresh services would drop the replacements.
 */
export function localBuildPluginServicesFor(
  passId: string,
  reads?: PluginRenderReads,
): BuildPluginServices {
  return localServices({ ...MAIN_RENDER, buildPassId: passId }, reads);
}

/**
 * #1495 — re-render one bake region for a plugin-data build, on what the
 * live build was published with. Not a {@link BuildPluginServices} method:
 * the generator renders main for a human's release, this renders into the
 * release that is live, so the two must not share a URL source.
 *
 * @returns the region's markup, or null when it asked for a page the live
 *   build does not ship: the region stays as published. An unrelated error
 *   thrown after such a refusal goes to `plugin_errors` (plugin health,
 *   #1008) rather than stopping the tick for every other plugin; any other
 *   render failure throws.
 */
export async function renderPluginOnLiveBuild(
  pluginSlug: string,
  pageId: string,
  live: {
    readonly pageUrlStyle: PageUrlStyle;
    /** The origin the live build recorded; null for a build that recorded none. */
    readonly siteBaseUrl: string | null;
    readonly liveUrls: LiveBuildUrls;
    /** The `<html lang>` of the live page the region sits in (#1511). */
    readonly lang: string;
  },
): Promise<string | null> {
  const onLive: RenderScope = { ...MAIN_RENDER, importView: { kind: "live" } };
  const scope = live.siteBaseUrl ? { ...onLive, siteBaseUrl: live.siteBaseUrl } : onLive;
  let html = "";
  try {
    html =
      (await runPluginStaticRender({
        invocation: renderInvocation(scope),
        pluginSlug,
        pageId,
        pageUrlStyle: live.pageUrlStyle,
        lang: live.lang,
        liveUrls: live.liveUrls,
      })) ?? "";
  } catch (e) {
    if (live.liveUrls.unknownPageIds.size === 0) throw e;
    if (!(e instanceof Error && live.liveUrls.refusals.has(e))) {
      await recordPluginError({
        infra: hostInfra(),
        systemActorId: hostSystemActorId(),
        slug: pluginSlug,
        pluginId: loadedPlugins.bySlug(pluginSlug)?.pluginId ?? null,
        phase: "render",
        error: e,
      });
    }
  }
  return live.liveUrls.unknownPageIds.size > 0 ? null : html;
}

/** The method names a build may call — the RPC's whole surface. */
export const BUILD_PLUGIN_METHODS = [
  "resolveListSources",
  "dormantListSourceNames",
  "declaredListSourceNames",
  "hasListResolveContributors",
  "resolveListOverlays",
  "reportListOverlayIssues",
  "hasDeferralContributors",
  "resolveModuleDeferrals",
  "hasContentVariantContributors",
  "resolveContentVariants",
  "hasLinkResolveContributors",
  "resolveLinkVariants",
  "collectContributions",
  "resolveShareImages",
  "hasStructuredDataContributors",
  "collectStructuredData",
  "hasSitemapEntriesContributors",
  "collectSitemapEntries",
  "resolvePublicPageUrls",
  "collectBuildAssets",
  "staticRenderPlugins",
  "metaSignatureBatch",
  "metaSignature",
  "staticRender",
  "resolveAgentFiles",
  "hasFeedSubscribers",
  "feedStageAdopt",
  "feedStageNeeds",
  "feedStageDeliver",
  "feedStageFinish",
] as const satisfies ReadonlyArray<keyof BuildPluginServices>;

export type BuildPluginMethod = (typeof BUILD_PLUGIN_METHODS)[number];

export function isBuildPluginMethod(name: unknown): name is BuildPluginMethod {
  return typeof name === "string" && (BUILD_PLUGIN_METHODS as readonly string[]).includes(name);
}

// JSON cannot carry a Map; several answers are Maps (keyed by page id).
// Encode them as tagged entry lists so the subprocess gets the same shape.
// Payloads carry arbitrary module/plugin content, so an ordinary object
// that happens to use a tag key is escaped too: every object whose keys
// include a tag travels as ESC_TAG entries and comes back unchanged.
const MAP_TAG = "__caeloMap";
const ESC_TAG = "__caeloObject";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Map);
}

/** JSON text for an RPC payload, Maps included. */
export function encodeBuildPayload(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Map) return { [MAP_TAG]: [...v.entries()] };
    if (isPlainObject(v) && (MAP_TAG in v || ESC_TAG in v)) {
      return { [ESC_TAG]: Object.entries(v) };
    }
    return v;
  });
}

/** Inverse of `encodeBuildPayload`. */
export function decodeBuildPayload(text: string): unknown {
  return JSON.parse(text, (_key, v: unknown) => {
    // Only the exact envelopes the encoder writes: one key, an entry list.
    if (!isPlainObject(v)) return v;
    const keys = Object.keys(v);
    if (keys.length !== 1 || !Array.isArray(v[keys[0] as string])) return v;
    if (keys[0] === MAP_TAG) return new Map(v[MAP_TAG] as [unknown, unknown][]);
    if (keys[0] === ESC_TAG) return Object.fromEntries(v[ESC_TAG] as [string, unknown][]);
    return v;
  });
}

/**
 * Answer one call from a generator subprocess with this process's plugin
 * host. The method name is checked against `BUILD_PLUGIN_METHODS`; the
 * arguments come from our own generator, built from the same database.
 */
export async function serveBuildPluginCall(
  method: unknown,
  args: unknown,
  services: BuildPluginServices = localBuildPluginServices,
): Promise<unknown> {
  if (!isBuildPluginMethod(method)) {
    throw new Error(`build plugin call: unknown method ${JSON.stringify(method)}`);
  }
  if (!Array.isArray(args)) {
    throw new Error(`build plugin call ${method}: arguments must be an array`);
  }
  const fn = services[method] as (...a: unknown[]) => Promise<unknown>;
  return await fn(...args);
}

/**
 * Services that forward every call through `call` — the generator
 * subprocess's side of the RPC (cli.ts wires `call` to its stdio).
 */
export function remoteBuildPluginServices(
  call: (method: BuildPluginMethod, args: unknown[]) => Promise<unknown>,
): BuildPluginServices {
  const out: Partial<Record<BuildPluginMethod, (...a: unknown[]) => Promise<unknown>>> = {};
  for (const method of BUILD_PLUGIN_METHODS) {
    out[method] = (...args: unknown[]) => call(method, args);
  }
  return out as unknown as BuildPluginServices;
}
