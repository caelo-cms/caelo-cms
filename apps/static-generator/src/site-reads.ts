// SPDX-License-Identifier: MPL-2.0

/**
 * What a build reads of the site before its first page: the pages it
 * ships, their templates and layouts, the layouts' modules and the active
 * theme. One place for the statements, so the generator that reads the
 * database itself (generate.ts) and the Stage pipeline's coordinator, which
 * reads for its shards (`pipeline/site-inputs.ts`, epic #1872), render from
 * the same rows.
 */

import type { TransactionRunner } from "@caelo-cms/query-api";
import {
  buildMediaUrl,
  type ComposeTheme,
  type ComposeThemeAsset,
  FAVICON_VARIANT,
  isRasterImageMime,
  type ReadKey,
  readKey,
  type ThemeDocument,
  themeFaviconRendition,
} from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";
import type { ContentTimes } from "./content-times.js";
import { type LayoutModule, type PageRow, parseModuleFields } from "./page-batch.js";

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

/**
 * The pages a build ships: one lean row per page (#1271), main line only,
 * in slug order. `statusFilter` narrows them to the published ones on
 * every target but `dev`.
 */
export async function readBuildPageRows(
  tx: TransactionRunner,
  statusFilter: SQL,
): Promise<PageRow[]> {
  return (await tx.execute(sql`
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
}

/** A template's markup, by id. */
export type BuildTemplates = Map<string, { html: string; css: string }>;
/** A layout's slug and markup, by id. */
export type BuildLayouts = Map<string, { slug: string; html: string; css: string }>;

/** The markup of the templates and layouts `pageRows` name, each read once. */
export async function readTemplatesAndLayouts(
  tx: TransactionRunner,
  pageRows: readonly Pick<PageRow, "template_id" | "layout_id">[],
): Promise<{ templates: BuildTemplates; layouts: BuildLayouts }> {
  const templates: BuildTemplates = new Map();
  const layouts: BuildLayouts = new Map();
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
  return { templates, layouts };
}

/** One module a layout places, with its code. */
export interface LayoutModuleRow {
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
}

/** Every layout's modules, main line only, in block and position order. */
export async function readLayoutModuleRows(tx: TransactionRunner): Promise<LayoutModuleRow[]> {
  return (await tx.execute(sql`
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
  `)) as unknown as LayoutModuleRow[];
}

/**
 * The layouts' modules by layout and block, as the composer takes them,
 * and the dates of those modules (review of #1972: the chrome's modules
 * date the pages that show them, content-times.ts).
 */
export function layoutModulesOf(rows: readonly LayoutModuleRow[]): {
  layoutModulesByLayout: Map<string, Map<string, LayoutModule[]>>;
  layoutModuleTimes: ContentTimes;
} {
  const layoutModulesByLayout = new Map<string, Map<string, LayoutModule[]>>();
  const layoutModuleTimes: ContentTimes = new Map<ReadKey, number>(
    rows.map((r) => [readKey.module(r.module_id), new Date(r.updated_at).getTime()]),
  );
  for (const r of rows) {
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
  return { layoutModulesByLayout, layoutModuleTimes };
}

/** The active theme's row with its bound assets. */
export interface ActiveThemeRow {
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
}

/**
 * The active theme, or undefined when the site has none.
 *
 * Asset URLs are built from the media SLUG (`/_caelo/media/<slug>`),
 * never the id: the media pass classifies a bare single-segment ref
 * as a slug, so an id-built `/_caelo/media/<uuid>` would be looked up
 * as a slug and fail the deploy as unresolved. Same join as the
 * preview's `loadActiveThemeForCompose`, so both surfaces emit the
 * same URL. A deleted asset (no live media row) drops the binding.
 */
export async function readActiveThemeRow(
  tx: TransactionRunner,
): Promise<ActiveThemeRow | undefined> {
  const rows = (await tx.execute(sql`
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
  `)) as unknown as ActiveThemeRow[];
  return rows[0];
}

/** The theme the composer renders with, from its row. */
export function composeThemeOf(tr: ActiveThemeRow): ComposeTheme {
  const asset = (
    id: string | null,
    slug: string | null,
    mime: string | null,
  ): ComposeThemeAsset | null =>
    id === null || slug === null || mime === null
      ? null
      : { mediaId: id, url: buildMediaUrl(slug, "orig"), mime };
  return {
    tokens: tr.tokens as ThemeDocument,
    assets: {
      logo: asset(tr.logo_media_id, tr.logo_slug, tr.logo_mime),
      logoDark: asset(tr.logo_dark_media_id, tr.logo_dark_slug, tr.logo_dark_mime),
      favicon: faviconAsset(tr),
      socialShare: asset(tr.social_share_media_id, tr.social_share_slug, tr.social_share_mime),
    },
  };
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
