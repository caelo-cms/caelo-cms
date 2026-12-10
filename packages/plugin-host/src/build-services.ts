// SPDX-License-Identifier: MPL-2.0

/**
 * #605 — every plugin answer a static build needs, behind one interface.
 *
 * The plugin host lives in the admin process: loaded plugins, their data
 * list declarations, head contributions, client assets. A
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
import { joinHeldTransaction } from "@caelo-cms/query-api";
import type { ListOverlayIssue } from "@caelo-cms/shared";
import { resolveAgentFiles, type SiteAgentFiles } from "./agent-files.js";
import { collectBuildAssets, type PluginClientAsset } from "./client-assets.js";
import {
  type DeliveredChromePart,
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
import { hostInfra, hostSystemActorId, MAIN_RENDER, type RenderScope } from "./dispatch.js";
import { type CollectedContributions, collectContributions } from "./head-composition.js";
import {
  hasLinkResolveContributors,
  type ResolvedLinkVariants,
  resolveLinkVariants,
} from "./link-resolve.js";
import {
  hasListResolveContributors,
  listResolveContributors,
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
import type { DeclaredSourceUse } from "./page-data/declarations.js";
import { pageDataUses } from "./page-data/registry.js";
import { type PublicUrlContext, type PublicUrlPage, resolvePublicPageUrls } from "./public-urls.js";
import {
  type AddressKeyTemplate,
  addressKeyTemplate,
  type ListOverlayUnitReads,
  listOverlayUnitReads,
} from "./render-own-rows.js";
import { type StampedImport, stampedImportRenderKeys } from "./render-read-changes.js";
import type { PluginPageRead, PluginRenderReads } from "./render-reads.js";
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
  /**
   * Epic #1893 — every running plugin's declared list sources with their
   * configuration answers: the build reads them from the plugin's tables
   * in its own transaction (`page-data-pass.ts`), no plugin code runs.
   */
  declaredPageSources(): Promise<DeclaredSourceUse[]>;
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
  /** #1763 — the files for agents the build writes (`/llms.txt`), as plugins switch them. */
  resolveAgentFiles(): Promise<SiteAgentFiles>;
  /**
   * #1880 — what the declared render points read for each of `pageIds`
   * (render-own-rows.ts), handed over once: the build adds the keys to the
   * pages' records. Empty outside a Stage that records.
   */
  pluginPageReads(pageIds: string[]): Promise<Record<string, PluginPageRead[]>>;
  /**
   * #1880 — per list-resolve plugin that declares its reads, what its
   * overlay of a content's local list or a plugin source depends on
   * (render-own-rows.ts `listOverlayUnitReads`).
   */
  listOverlayUnitReads(): Promise<ListOverlayUnitReads[]>;
  /**
   * #1880 — what composing any page's address reads of the URL plugins'
   * own rows, the page left out (render-own-rows.ts `AddressKeyTemplate`):
   * a page that shows another page's public URL (structured data naming
   * it) records them, filled in with `addressKeysFrom`. Asked once per
   * build: every call is a transaction.
   */
  addressKeyTemplate(): Promise<AddressKeyTemplate>;
  /**
   * #1880 — what the imports this run stamped (or stamped undone) name in
   * the tables render points declare (render-read-changes.ts
   * `stampedImportRenderKeys`). Asked only when the run stamped one.
   */
  stampedImportRenderKeys(imports: StampedImport[]): Promise<string[]>;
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
  /**
   * #1843 — the facts of those pages: kept in the store and delivered to
   * the plugins. S3 (#1876): each page's own facts, and the chrome parts
   * the pages name (each once per delivery).
   */
  feedStageDeliver(
    runId: string,
    pages: DeliveredPage[],
    parts: DeliveredChromePart[],
  ): Promise<void>;
  /** #1843 — the end of the build: every built page and the placement counts. */
  feedStageFinish(
    runId: string,
    builtPageIds: string[],
    moduleCounts: [string, number][],
  ): Promise<FeedStageFinish>;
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
        // The build reads declared sources itself (page-batch.ts).
        "skip",
      ),
    dormantListSourceNames: async () => dormantListSourceNames(),
    declaredListSourceNames: async () => pluginListSourcesRegistry.catalogue().map((c) => c.name),
    declaredPageSources: () => pageDataUses(base),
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
    resolveAgentFiles: () => resolveAgentFiles(),
    pluginPageReads: async (pageIds) => reads?.takePages(pageIds) ?? {},
    addressKeyTemplate: async () => addressKeyTemplate(),
    stampedImportRenderKeys: (imports) =>
      joinHeldTransaction(() =>
        hostInfra().adapter.withAdminTransaction(
          { actorId: hostSystemActorId(), actorKind: "system", requestId: "stage-import-keys" },
          (tx) => stampedImportRenderKeys(tx, imports),
          { holder: "stage.import-render-keys" },
        ),
      ),
    listOverlayUnitReads: async () =>
      listResolveContributors().flatMap((lp) => {
        const r = listOverlayUnitReads(lp);
        return r === null ? [] : [r];
      }),
    hasFeedSubscribers: async () => hasStageFeedSubscribers(),
    feedStageAdopt: (runId, targetId, from) => feedStageAdopt(runId, targetId, from),
    feedStageNeeds: (runId, pages, publishedPageCount) =>
      feedStageNeeds(runId, pages, publishedPageCount),
    feedStageDeliver: (runId, pages, parts) => feedStageDeliver(runId, pages, parts),
    feedStageFinish: (runId, builtPageIds, moduleCounts) =>
      feedStageFinish(runId, builtPageIds, moduleCounts),
  };
}

/** The plugin host of THIS process — the admin's, where plugins run. */
export const localBuildPluginServices: BuildPluginServices = localServices(MAIN_RENDER);

/**
 * The render scope of one build's plugin calls: main, the run's id as the
 * pass id (`invocation.buildPassId`), and the imported rows that run
 * carries (`invocation.importView`, docs/data-imports.md), so a plugin's
 * code reading its own tables in a build shows what the declared sources'
 * reader shows: never an import a later Stage stamped, never one only the
 * editors' draft holds.
 */
export function buildRenderScope(runId: string): RenderScope {
  return { ...MAIN_RENDER, buildPassId: runId, importView: { kind: "build", runId } };
}

/**
 * #1843 — the plugin host of this process for ONE build, the run `runId`:
 * every render point then carries the run's id as `invocation.buildPassId`,
 * so a plugin reads what does not depend on the page batch once per build
 * and shares what several points need of the same pages ({@link
 * buildRenderScope}). Without it each point of each batch asked alone.
 * The admin answers a generator subprocess with these
 * (generator-subprocess.ts).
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
  runId: string,
  reads?: PluginRenderReads,
): BuildPluginServices {
  return localServices(buildRenderScope(runId), reads);
}

/** The method names a build may call — the RPC's whole surface. */
export const BUILD_PLUGIN_METHODS = [
  "resolveListSources",
  "dormantListSourceNames",
  "declaredListSourceNames",
  "declaredPageSources",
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
  "resolveAgentFiles",
  "pluginPageReads",
  "listOverlayUnitReads",
  "addressKeyTemplate",
  "stampedImportRenderKeys",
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
