// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 (the Stage pipeline) — what the coordinator reads of the site
 * for one run, once: the bundle every shard renders from
 * (`docs/dev/stage-pipeline.md`, section 5).
 *
 * The statements are the generator's own (site-reads.ts, list-data.ts,
 * content-times.ts, content-states.ts): the pipeline reads the same rows
 * and only moves where they are read. A shard builds its render context
 * from these segments alone (`site-context.ts`); it has no database.
 *
 * Three tables grow with the site and are segments of their own:
 * `pages` (every live main-line page's face: the valid-targets table),
 * `media` (every live asset with its variants) and the check verdicts.
 * Everything else is small and rides in `site`.
 */

import { fontReader } from "@caelo-cms/font-service";
import type { BuildPluginServices } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import {
  type ComposeFonts,
  collectListModuleRefs,
  fontUnresolvableMarker,
  type PageUrlStyle,
  type RobotsRules,
  type SiteSeoSettings,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { readVerdictRuns, type VerdictRun } from "../check-verdicts.js";
import { ContentStates, type LiveState } from "../content-states.js";
import { readSiteContentTimes } from "../content-times.js";
import { loadSiteFontUsage } from "../font-usage-sources.js";
import { defaultFontsCacheDir, resolveThemeFonts } from "../fonts-resolver.js";
import type { DeployTarget } from "../generate.js";
import {
  assembleListRenderDataFrom,
  type ListRenderBase,
  type ListRenderSources,
  type ListSourcePage,
  type LoadedListRenderData,
  readBuildListSources,
} from "../list-data.js";
import { readMediaSettings } from "../media-pass.js";
import { type ModuleDefinition, ModuleDefinitions } from "../module-definitions.js";
import { loadNestedModules } from "../nested-modules-pass.js";
import { readNotFoundPageId } from "../not-found-page.js";
import { type PageRow, parseModuleFields } from "../page-batch.js";
import { PUBLISHED_PAGES_FILTER } from "../page-output.js";
import { readRobotsRules, readSeoSettings, requireSiteLanguage } from "../seo-pass.js";
import {
  type ActiveThemeRow,
  type LayoutModuleRow,
  readActiveThemeRow,
  readBuildPageRows,
  readLayoutModuleRows,
  readTemplatesAndLayouts,
} from "../site-reads.js";
import type { PageTypeSeo } from "./content.js";
import type { ChunkInstance } from "./content-format.js";
import type { ModuleDefinitionRow } from "./formats.js";

/** One live main-line page as every render may read it (drafts too): the valid-targets table's row. */
export interface PageFaceRow extends ListSourcePage {
  /** `pages.current_path`. */
  readonly path: string;
  readonly status: "draft" | "published";
  /** Its `pages_seo` row's summary and share image; null when it has no row. */
  readonly seo: { readonly md: string; readonly og: string | null } | null;
  /** `pages_seo.canonical_url` (null: none set). */
  readonly canonical: string | null;
  readonly noindex: boolean;
  /** What the live record holds of it; null: never live. */
  readonly live: LiveState | null;
}

/** One variant of an asset as the media table carries it. */
export interface MediaVariant {
  readonly variant: string;
  readonly format: string;
  readonly width: number | null;
  readonly storageKey: string;
  readonly size: number;
  readonly sha: string | null;
  readonly gzipSha: string | null;
  readonly gzipSize: number | null;
  readonly profile: string | null;
}

/** One live media asset with its variants. */
export interface MediaRow {
  readonly id: string;
  readonly slug: string;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly originalName: string;
  readonly sourceKind: string | null;
  readonly sourceDetail: string | null;
  readonly usageCount: number;
  readonly visibility: "library" | "reference";
  readonly variants: readonly MediaVariant[];
}

/** The target a run builds for, as the shards need it. */
export interface SegmentTarget {
  readonly id: string;
  readonly name: string;
  readonly env: "dev" | "staging" | "production";
  readonly baseUrl: string;
  readonly robotsDefault: "index" | "noindex";
  readonly pageUrlStyle: PageUrlStyle;
}

/** The `site` segment: everything a render needs that does not grow with the site. */
export interface SiteSegment {
  readonly v: 1;
  readonly runId: string;
  readonly target: SegmentTarget;
  /** The run's start (`deploy_runs.started_at`), ISO. */
  readonly publishAt: string;
  readonly seoSettings: SiteSeoSettings;
  readonly notFoundPageId: string | null;
  /** `site_defaults.site_language` and `.home_page_id` as the list data reads them. */
  readonly siteLanguage: string | null;
  readonly homePageId: string | null;
  readonly listTypes: ListRenderSources["listTypes"];
  readonly lists: ListRenderSources["lists"];
  readonly pageTypes: ListRenderSources["pageTypes"];
  /**
   * What each page type adds to a page's SEO row (`readSeoBundleRows`), by
   * page type id: a content object never holds it (`content.ts`). Every
   * row a page may name, deleted ones too, as the SEO read joins them.
   */
  readonly pageTypeSeo: Readonly<Record<string, PageTypeSeo>>;
  readonly templates: readonly (readonly [string, { html: string; css: string }])[];
  readonly layouts: readonly (readonly [string, { slug: string; html: string; css: string }])[];
  readonly layoutModules: readonly LayoutModuleRow[];
  readonly theme: ActiveThemeRow | null;
  /** The theme's resolved fonts: their CSS, preloads and the files shipped under `_assets/fonts/`. */
  readonly fonts: (ComposeFonts & { readonly shipped: readonly string[] }) | null;
  /** Every live main-line module's definition at the version the bundle was read at. */
  readonly modules: readonly ModuleDefinitionRow[];
  /** The content instances the layouts' modules and shared list entries embed, with what they nest. */
  readonly listInstances: Readonly<Record<string, ChunkInstance>>;
  /** The dates of the site's rows by read key (content-times.ts), in milliseconds. */
  readonly contentTimes: readonly (readonly [string, number])[];
  /** Plugin list sources of installed plugins that are not active, by name. */
  readonly dormantSources: Readonly<Record<string, string>>;
  /** Every list source name a plugin declares, running or not. */
  readonly pluginListNames: readonly string[];
  /** The live record's head (null while it is empty) and when its newest run began. */
  readonly live: { readonly base: number | null; readonly latestLiveAt: string | null };
}

/** What one run's bundle is made of, and what only the coordinator keeps of the read. */
export interface SiteInputs {
  readonly site: SiteSegment;
  readonly pages: readonly PageFaceRow[];
  readonly media: readonly MediaRow[];
  readonly verdicts: readonly VerdictRun[];
  /** What the coordinator needs beyond the bundle: nothing here is shipped. */
  readonly host: {
    /** The pages the build ships (published, main line), in slug order. */
    readonly pageRows: readonly PageRow[];
    readonly robotsRules: RobotsRules;
    readonly listData: LoadedListRenderData;
    readonly contentStates: ContentStates;
    readonly moduleDefinitions: ModuleDefinitions;
    readonly mediaSettings: { readonly cdnEnabled: boolean; readonly threshold: number };
    readonly fontsCacheDir: string;
    readonly themeFontFiles: readonly { readonly cachePath: string; readonly relPath: string }[];
  };
}

/** Assets one statement of the media table's read covers. */
const MEDIA_PAGE = 2000;

const iso = (v: string | Date): string => (v instanceof Date ? v : new Date(v)).toISOString();

/** A module definition as a segment carries it. */
export function moduleRowOf(def: ModuleDefinition): ModuleDefinitionRow {
  return {
    id: def.moduleId,
    version: def.version,
    slug: def.slug,
    displayName: def.displayName,
    html: def.html,
    css: def.css,
    js: def.js,
    fields: def.fieldsJson,
    updatedAt: def.updatedAt,
  };
}

/**
 * Every live asset with its variants, a page of assets per statement pair
 * (keyset by id), so no statement grows with the library.
 */
export async function readMediaTable(tx: TransactionRunner): Promise<MediaRow[]> {
  const out: MediaRow[] = [];
  let after = "00000000-0000-0000-0000-000000000000";
  for (;;) {
    const assets = (await tx.execute(sql`
      SELECT ma.id::text AS id, ma.slug, ma.alt, ma.width, ma.height, ma.original_name,
             ma.source_kind, ma.source_detail, ma.usage_count, ma.visibility
      FROM media_assets ma
      WHERE ma.deleted_at IS NULL AND ma.id > ${after}::uuid
      -- By the column, not by the text the select list names "id" (#1995).
      ORDER BY ma.id
      LIMIT ${MEDIA_PAGE}
    `)) as unknown as {
      id: string;
      slug: string;
      alt: string;
      width: number | null;
      height: number | null;
      original_name: string;
      source_kind: string | null;
      source_detail: string | null;
      usage_count: number;
      visibility: "library" | "reference";
    }[];
    if (assets.length === 0) break;
    const last = assets[assets.length - 1] as { id: string };
    const variants = (await tx.execute(sql`
      SELECT mv.asset_id::text AS asset_id, mv.variant, mv.format, mv.width, mv.storage_key,
             mv.size_bytes, mv.content_sha256, mv.gzip_sha256, mv.gzip_size, mv.digest_profile
      FROM media_variants mv
      WHERE mv.asset_id > ${after}::uuid AND mv.asset_id <= ${last.id}::uuid
      ORDER BY mv.asset_id, mv.variant
    `)) as unknown as {
      asset_id: string;
      variant: string;
      format: string;
      width: number | null;
      storage_key: string;
      size_bytes: number | string;
      content_sha256: string | null;
      gzip_sha256: string | null;
      gzip_size: number | string | null;
      digest_profile: string | null;
    }[];
    const byAsset = new Map<string, MediaVariant[]>();
    for (const v of variants) {
      const list = byAsset.get(v.asset_id) ?? [];
      list.push({
        variant: v.variant,
        format: v.format,
        width: v.width,
        storageKey: v.storage_key,
        size: Number(v.size_bytes),
        sha: v.content_sha256,
        gzipSha: v.gzip_sha256,
        gzipSize: v.gzip_size === null ? null : Number(v.gzip_size),
        profile: v.digest_profile,
      });
      byAsset.set(v.asset_id, list);
    }
    for (const a of assets) {
      out.push({
        id: a.id,
        slug: a.slug,
        alt: a.alt,
        width: a.width,
        height: a.height,
        originalName: a.original_name,
        sourceKind: a.source_kind,
        sourceDetail: a.source_detail,
        usageCount: a.usage_count,
        visibility: a.visibility,
        variants: byAsset.get(a.id) ?? [],
      });
    }
    if (assets.length < MEDIA_PAGE) break;
    after = last.id;
  }
  return out;
}

/** The list render base (`list-data.ts`) from the bundle's tables. */
export function listRenderBaseOf(
  pages: readonly PageFaceRow[],
  media: readonly MediaRow[],
  site: Pick<SiteSegment, "siteLanguage" | "homePageId">,
): ListRenderBase {
  return {
    seo: pages.flatMap((p) =>
      p.seo === null ? [] : [{ page_id: p.id, meta_description: p.seo.md, og_image: p.seo.og }],
    ),
    media: media.map((m) => ({ id: m.id, alt: m.alt, width: m.width, height: m.height })),
    siteLanguage: site.siteLanguage,
    homePageId: site.homePageId,
  };
}

/** The list render sources (`list-data.ts`) from the bundle. */
export function listRenderSourcesOf(
  site: Pick<SiteSegment, "listTypes" | "lists" | "pageTypes">,
  pages: readonly PageFaceRow[],
): ListRenderSources {
  return {
    listTypes: site.listTypes,
    lists: site.lists,
    pageTypes: site.pageTypes,
    pages,
    languageUnset: "refuse",
  };
}

/**
 * Read one run's bundle and what the coordinator keeps beside it.
 *
 * @param args.plugins the admin's plugin host. A pipeline run has no active
 *   plugin, so it is asked only for the names of sources that installed,
 *   inactive plugins declare.
 * @param args.root where `data/fonts` and the media store resolve from (the
 *   repo root of a self-hosted install; the working directory otherwise).
 */
export async function readSiteInputs(
  tx: TransactionRunner,
  args: {
    readonly runId: string;
    readonly target: DeployTarget;
    readonly publishAt: string;
    readonly plugins: BuildPluginServices;
    readonly root: string;
  },
): Promise<SiteInputs> {
  const { target } = args;
  if (target.env !== "staging") {
    throw new Error(`the Stage pipeline builds staging targets only, not "${target.env}"`);
  }
  const seoSettings = requireSiteLanguage(await readSeoSettings(tx));
  const robotsRules = await readRobotsRules(tx);
  const sources = await readBuildListSources(tx, {
    env: target.env,
    plugins: args.plugins,
    publishAt: args.publishAt,
  });
  if (sources.pageVariants !== undefined) {
    throw new Error(
      "the Stage pipeline was started while a plugin partitions the site's pages by language; with a plugin active the generator builds (a Caelo bug)",
    );
  }
  // The pages' own SEO rows: the summary and share image list data shows,
  // the canonical override and noindex of their faces.
  const seoRows = (await tx.execute(sql`
    SELECT page_id::text AS page_id, meta_description, og_image_asset_id::text AS og_image,
           canonical_url, noindex
    FROM pages_seo
  `)) as unknown as {
    page_id: string;
    meta_description: string;
    og_image: string | null;
    canonical_url: string | null;
    noindex: boolean;
  }[];
  const seoOf = new Map(seoRows.map((r) => [r.page_id, r]));
  const paths = new Map(
    (
      (await tx.execute(sql`
        SELECT id::text AS id, current_path AS path, status
        FROM pages
        WHERE deleted_at IS NULL AND chat_branch_id IS NULL
      `)) as unknown as { id: string; path: string; status: "draft" | "published" }[]
    ).map((r) => [r.id, r]),
  );
  const defaults = (await tx.execute(sql`
    SELECT site_language, home_page_id::text AS home_page_id FROM site_defaults WHERE id = 1
  `)) as unknown as { site_language: string | null; home_page_id: string | null }[];
  const contentStates = await ContentStates.load(tx, { publishAt: args.publishAt });
  const record = contentStates.liveRecord();

  const pages: PageFaceRow[] = sources.pages.map((p) => {
    const at = paths.get(p.id);
    if (at === undefined) {
      throw new Error(
        `the Stage pipeline read page ${p.id} for its lists but not its address; both read the main line's live pages`,
      );
    }
    const seo = seoOf.get(p.id);
    return {
      ...p,
      path: at.path,
      status: at.status,
      seo: seo ? { md: seo.meta_description, og: seo.og_image } : null,
      canonical: seo?.canonical_url ? seo.canonical_url : null,
      noindex: seo?.noindex === true,
      live: record.live.get(p.id) ?? null,
    };
  });
  pages.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const media = await readMediaTable(tx);
  const statusFilter = PUBLISHED_PAGES_FILTER;
  const pageRows = await readBuildPageRows(tx, statusFilter);
  const notFoundPageId = await readNotFoundPageId(tx);
  const { templates, layouts } = await readTemplatesAndLayouts(tx, pageRows);
  const contentTimes = await readSiteContentTimes(tx, {
    templates: [...templates.keys()],
    layouts: [...layouts.keys()],
  });
  const layoutModules = await readLayoutModuleRows(tx);
  const theme = (await readActiveThemeRow(tx)) ?? null;

  const site0 = {
    siteLanguage: defaults[0]?.site_language ?? null,
    homePageId: defaults[0]?.home_page_id ?? null,
    listTypes: sources.listTypes,
    lists: sources.lists,
    pageTypes: sources.pageTypes,
  };
  const listData = assembleListRenderDataFrom(
    listRenderSourcesOf(site0, pages),
    listRenderBaseOf(pages, media, site0),
  );

  // The theme's web fonts, resolved once per run (issue #150): the shards
  // get their CSS and preloads, the coordinator publishes the files.
  const fontsCacheDir = defaultFontsCacheDir(args.root);
  let fonts: SiteSegment["fonts"] = null;
  let themeFontFiles: readonly { cachePath: string; relPath: string }[] = [];
  if (theme !== null) {
    const tokens = theme.tokens as Parameters<typeof resolveThemeFonts>[0]["tokens"];
    const resolved = await resolveThemeFonts({
      readFont: fontReader(tx),
      tokens,
      loadFontUsage: () => loadSiteFontUsage(tx, tokens),
      cacheDir: fontsCacheDir,
      publicBasePath: "/_assets/fonts",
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
      fonts = {
        css: resolved.css,
        preloads: resolved.preloads,
        shipped: resolved.files.map((f) => f.relPath),
      };
      themeFontFiles = resolved.files;
    }
  }

  const moduleDefinitions = new ModuleDefinitions();
  const allModules = await moduleDefinitions.all(tx);
  const modules = allModules.map(moduleRowOf);
  // The instances the layouts' modules and shared list entries embed (a
  // mega menu's teaser), and the ones a module's field default lists, with
  // what they nest: no row of a page names them, so a page's kept content
  // never holds them and every chunk finds them here.
  const listNested = await loadNestedModules(
    tx,
    moduleDefinitions,
    [
      // A layout's modules render with their field defaults, which may nest too.
      ...layoutModules.map((r) => ({ fields: parseModuleFields(r.fields) ?? [] })),
      ...allModules.map((m) => ({ fields: m.fields ?? [] })),
    ],
    collectListModuleRefs(listData),
  );
  const listInstances: Record<string, ChunkInstance> = {};
  for (const id of listNested.contentInstanceIds) {
    const instance = listNested.getContentInstance(id);
    const at = listNested.contentTimes.get(`instance:${id}`);
    if (instance === null || at === undefined) continue;
    listInstances[id] = {
      m: instance.moduleId,
      u: new Date(at).toISOString(),
      v: instance.values as Record<string, unknown>,
    };
  }

  const pageTypeSeo: Record<string, PageTypeSeo> = {};
  for (const r of (await tx.execute(sql`
    SELECT pt.id::text AS id, (pt.definition->'seo')::text AS seo, pt.updated_at
    FROM page_types pt
    ORDER BY pt.id
  `)) as unknown as { id: string; seo: string | null; updated_at: string | Date }[]) {
    pageTypeSeo[r.id] = {
      seo: r.seo === null ? null : (JSON.parse(r.seo) as unknown),
      updatedAt: new Date(r.updated_at).getTime(),
    };
  }

  const mediaSettings = await readMediaSettings(tx);
  const verdicts = await readVerdictRuns(tx);
  const dormantSources = await args.plugins.dormantListSourceNames();
  const pluginListNames = await args.plugins.declaredListSourceNames();

  return {
    site: {
      v: 1,
      runId: args.runId,
      target: {
        id: target.id,
        name: target.name,
        env: target.env,
        baseUrl: target.baseUrl,
        robotsDefault: target.robotsDefault,
        pageUrlStyle: target.pageUrlStyle ?? "directory",
      },
      publishAt: iso(args.publishAt),
      seoSettings,
      notFoundPageId,
      ...site0,
      templates: [...templates],
      layouts: [...layouts],
      layoutModules: layoutModules.map((r) => ({ ...r, updated_at: iso(r.updated_at) })),
      theme,
      fonts,
      modules,
      listInstances,
      pageTypeSeo,
      contentTimes: [...contentTimes],
      dormantSources,
      pluginListNames,
      live: { base: record.base, latestLiveAt: record.latestLiveAt },
    },
    pages,
    media,
    verdicts,
    host: {
      pageRows,
      robotsRules,
      listData,
      contentStates,
      moduleDefinitions,
      mediaSettings,
      fontsCacheDir,
      themeFontFiles,
    },
  };
}
