// SPDX-License-Identifier: MPL-2.0

/**
 * P13 — static plugin render pass.
 *
 * For every active Tier-1 plugin whose definition declares a
 * `staticRender(ctx, {pageId, pageUrlStyle, lang}) => string`, this pass:
 *   1. Computes a cache key (plugin version, URL style, origin, the page's
 *      `<html lang>` and the plugin's data signature).
 *   2. Skips render when the existing `static_bakes` row matches.
 *   3. On miss / on bust: calls the plugin via `runPluginStaticRender`
 *      and writes the row.
 *   4. Splices the rendered HTML into a stable
 *      `<div data-caelo-plugin="<slug>" data-page-id="<id>"
 *           data-baked-at="<iso>">` placeholder, wrapped in the bake
 *      markers a plugin-data build re-renders between (bake-regions.ts,
 *      #1155).
 *
 * Pages without the placeholder for a given plugin emit no HTML for it
 * (matches "you didn't put the widget on this page, so we don't render
 * it" UX).
 *
 * The bake cache is read and written over the build's own transaction
 * (#1220): one bulk read of every row the pass can hit before it renders,
 * and the fresh bakes upserted in one sorted statement at the end of the
 * build (`BakeStore`, #1271: the pass runs per page batch). It used to open two
 * transactions per page and plugin from inside the build's transaction —
 * tens of thousands of nested checkouts of the same pool on a large site,
 * the deadlock class the pool guard refuses (query-api pool-guard.ts).
 * The renders themselves are calls back into the admin's plugin host
 * (cli.ts), which hold nothing of this transaction.
 */

import { createHash } from "node:crypto";
import type { BuildPluginServices } from "@caelo-cms/plugin-host";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { type PageUrlStyle, readDocumentLanguage } from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import { bakeRegion, neutralizeBakeMarkers } from "./bake-regions.js";

/**
 * Rows per bulk statement of the bake cache. Bounds one statement's
 * parameter size (rendered HTML travels in it) on a site with many pages.
 */
const BAKE_BATCH = 500;

export interface BakeTarget {
  readonly pageId: string;
  readonly slug: string;
}

export interface BakedPage {
  html: string;
  pageId: string;
  pageSlug: string;
  pageTitle: string;
  relPath: string;
}

export interface PluginPassResult {
  readonly bakedCount: number;
  readonly skippedCount: number;
  /**
   * Review of #1927 — per page, the plugins whose region it carries, and
   * for each that bakes data the change journal does not see, the digest
   * of the signature its region was baked under ({@link bakeSignatureDigest}).
   */
  readonly placed: ReadonlyMap<string, PlacedRegions>;
}

/** The regions one page carries (see {@link PluginPassResult.placed}). */
export interface PlacedRegions {
  readonly pluginIds: string[];
  readonly bakes: Record<string, string>;
}

/**
 * The digest of a plugin's bake signature (`metaSignature`) a page's record
 * keeps: the region's content follows the signature (the bake cache reuses
 * a region whose signature did not move), and the digest keeps the record
 * small whatever a plugin's signature holds.
 */
export function bakeSignatureDigest(signature: string): string {
  return createHash("sha256").update(signature).digest("base64url").slice(0, 24);
}

interface BakeRow {
  plugin_id: string;
  page_id: string;
  cache_key: string;
  rendered_html: string;
  baked_at: string | Date;
}

/** A fresh bake the pass writes back once every page is rendered. */
interface FreshBake {
  readonly plugin_id: string;
  readonly page_id: string;
  readonly baked_at: string;
  readonly cache_key: string;
  readonly rendered_html: string;
}

const bakeKey = (pluginId: string, pageId: string): string => `${pluginId}:${pageId}`;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** A JSON value bound as one jsonb parameter (parsed by Postgres, not stored as a string). */
function jsonb(value: unknown): ReturnType<typeof sql> {
  return sql`(${JSON.stringify(value)}::text)::jsonb`;
}

/**
 * Every cached bake of the placed (plugin, page) pairs, keyed by
 * {@link bakeKey}, read in a few bulk statements.
 */
async function loadBakes(
  tx: TransactionRunner,
  placed: ReadonlyArray<{ readonly pluginId: string; readonly pageIds: readonly string[] }>,
): Promise<Map<string, BakeRow>> {
  const out = new Map<string, BakeRow>();
  for (const { pluginId, pageIds } of placed) {
    for (const ids of chunks(pageIds, BAKE_BATCH)) {
      const rows = (await tx.execute(sql`
        SELECT plugin_id::text AS plugin_id, page_id::text AS page_id,
               cache_key, rendered_html, baked_at
        FROM static_bakes
        WHERE plugin_id = ${pluginId}::uuid
          AND page_id IN (SELECT jsonb_array_elements_text(${jsonb(ids)})::uuid)
      `)) as unknown as BakeRow[];
      for (const row of rows) out.set(bakeKey(row.plugin_id, row.page_id), row);
    }
  }
  return out;
}

/**
 * The fresh bakes of one build. #1271 — the build renders page batch by
 * page batch, but the `static_bakes` rows it upserts stay locked until it
 * commits, so they must still be written in ONE build-wide order: two
 * builds at once (a Stage and an Owner's production build) then wait for
 * each other instead of deadlocking. Each batch's bakes go to a temporary
 * table of the build's transaction (no lock on `static_bakes`, nothing held
 * in memory); {@link BakeStore.flush} upserts them all at the end, sorted.
 */
export class BakeStore {
  #created = false;

  /** Park one batch's fresh bakes in the build's temporary table. */
  async add(tx: TransactionRunner, bakes: readonly FreshBake[]): Promise<void> {
    if (bakes.length === 0) return;
    if (!this.#created) {
      await tx.execute(sql`
        CREATE TEMPORARY TABLE caelo_fresh_bakes (
          plugin_id uuid NOT NULL, page_id uuid NOT NULL, baked_at timestamptz NOT NULL,
          cache_key text NOT NULL, rendered_html text NOT NULL
        ) ON COMMIT DROP
      `);
      this.#created = true;
    }
    for (const batch of chunks(bakes, BAKE_BATCH)) {
      await tx.execute(sql`
        INSERT INTO caelo_fresh_bakes (plugin_id, page_id, baked_at, cache_key, rendered_html)
        SELECT b.plugin_id, b.page_id, b.baked_at, b.cache_key, b.rendered_html
        FROM jsonb_to_recordset(${jsonb(batch)})
          AS b(plugin_id uuid, page_id uuid, baked_at timestamptz, cache_key text, rendered_html text)
      `);
    }
  }

  /** Upsert every parked bake into `static_bakes`, in one fixed order. */
  async flush(tx: TransactionRunner): Promise<void> {
    if (!this.#created) return;
    await tx.execute(sql`
      INSERT INTO static_bakes (plugin_id, page_id, baked_at, cache_key, rendered_html)
      SELECT plugin_id, page_id, baked_at, cache_key, rendered_html
      FROM caelo_fresh_bakes
      ORDER BY plugin_id, page_id
      ON CONFLICT (plugin_id, page_id) DO UPDATE SET
        baked_at = EXCLUDED.baked_at,
        cache_key = EXCLUDED.cache_key,
        rendered_html = EXCLUDED.rendered_html
    `);
    await tx.execute(sql`DROP TABLE caelo_fresh_bakes`);
    this.#created = false;
  }
}

function escapeForRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Does this page carry the plugin's placeholder for itself? */
function hasPlaceholder(html: string, slug: string, pageId: string): boolean {
  return placeholderRegex(slug, pageId).test(html);
}

function placeholderRegex(slug: string, pageId: string): RegExp {
  return new RegExp(
    `<div\\s+data-caelo-plugin="${escapeForRegex(slug)}"[^>]*data-page-id="${escapeForRegex(pageId)}"[^>]*>(?:[\\s\\S]*?)<\\/div>`,
    "g",
  );
}

export async function runPluginRenderPass(args: {
  /** The build's transaction: the bake cache is read and written over it. */
  tx: TransactionRunner;
  /** #605 — the plugin host rendering the placeholders. */
  plugins: BuildPluginServices;
  pages: BakedPage[];
  /** Keyed by page id. */
  bakeTargets: ReadonlyMap<string, BakeTarget>;
  /** The target's page URL style, handed to every `staticRender`. */
  pageUrlStyle: PageUrlStyle;
  /**
   * #650 — the origin the build renders for, handed to every
   * `staticRender`: a Stage with its own staging host links its pages
   * there, so it is part of the bake key too.
   */
  siteBaseUrl: string;
  /** Where fresh bakes wait for the build-wide sorted upsert (#1271). */
  bakes: BakeStore;
  /** The build's run: plugins render the imported rows it carries (docs/data-imports.md). */
  runId: string;
}): Promise<PluginPassResult> {
  const { tx, plugins, pages, bakeTargets, pageUrlStyle, siteBaseUrl, runId } = args;

  // #1155 — a bake marker in the page itself (module HTML anyone wrote)
  // must never open or close a region a plugin-data build rewrites.
  for (const page of pages) page.html = neutralizeBakeMarkers(page.html);

  const activePlugins = await plugins.staticRenderPlugins();
  if (activePlugins.length === 0) return { bakedCount: 0, skippedCount: 0, placed: new Map() };

  // P13 perf-pass — pre-resolve metaSignatures in one batch when the
  // plugin exposes metaSignatureBatch. Saves N DB roundtrips on large
  // sites. Cache shape: Map<pluginSlug, Map<pageId, sig>>.
  //
  // Only pages that carry the plugin's placeholder are asked about: a
  // page without the widget renders nothing for it, so a failure there
  // must not be able to stop the build.
  const placedPages = new Map<string, string[]>();
  for (const plugin of activePlugins) {
    const ids: string[] = [];
    for (const page of pages) {
      const target = bakeTargets.get(page.pageId);
      // A paginated overview's follow-up pages share its id (#1257): ask once.
      if (
        target &&
        !ids.includes(target.pageId) &&
        hasPlaceholder(page.html, plugin.slug, target.pageId)
      ) {
        ids.push(target.pageId);
      }
    }
    placedPages.set(plugin.slug, ids);
  }
  const batchedSigs = new Map<string, ReadonlyMap<string, string>>();
  for (const plugin of activePlugins) {
    const allPageIds = placedPages.get(plugin.slug) ?? [];
    if (allPageIds.length === 0) continue;
    // Empty for a plugin without the batch variant (per-page below).
    // A plugin that declares it and throws stops the build: a wrong
    // cache key would ship a stale bake as if it were current.
    const m = await plugins.metaSignatureBatch(plugin.slug, allPageIds, runId);
    if (m.size > 0) batchedSigs.set(plugin.slug, m);
  }

  const cache = await loadBakes(
    tx,
    activePlugins.map((p) => ({ pluginId: p.id, pageIds: placedPages.get(p.slug) ?? [] })),
  );
  const fresh: FreshBake[] = [];

  let bakedCount = 0;
  let skippedCount = 0;
  // (plugin, page) → its region, so the follow-up pages of a paginated
  // overview (#1257) splice the same bake instead of rendering again.
  const regions = new Map<string, string>();
  // (plugin, page) → the digest of the bake signature its region carries.
  const signatures = new Map<string, string>();

  for (const page of pages) {
    const target = bakeTargets.get(page.pageId);
    if (!target) continue;
    for (const plugin of activePlugins) {
      if (!(placedPages.get(plugin.slug) ?? []).includes(target.pageId)) continue;
      // #1511 — the page's language (set by the SEO pass before this one)
      // is what the plugin formats its dates and numbers in. A paginated
      // overview's follow-up pages share the page and its language.
      const lang = readDocumentLanguage(page.html);
      if (lang === null) {
        throw new Error(
          `static-generator: page ${target.pageId} has no <html lang> when plugin "${plugin.slug}" renders into it; the SEO pass sets it from the site language (set_site_identity) or a plugin's per-page language`,
        );
      }
      const regionKey = bakeKey(plugin.id, target.pageId);
      const done = regions.get(regionKey);
      if (done !== undefined) {
        page.html = page.html.replace(placeholderRegex(plugin.slug, target.pageId), () => done);
        continue;
      }
      // P13 audit fix #4 — the plugin's own data signature IS the
      // cache key (plus plugin version): plugin render output depends
      // on plugin data + pageId, not on the page's own content.
      // Plugins that don't declare metaSignature get "".
      // P13 perf-pass — prefer the pre-batched value when present.
      const batched = batchedSigs.get(plugin.slug);
      const metaSig =
        batched?.get(target.pageId) ??
        (await plugins.metaSignature(plugin.slug, target.pageId, runId));
      // The URL style and the origin are part of the key: a plugin linking
      // to pages renders different hrefs per style (#590) and per host — a
      // staging bake must never be reused by a live build (#650). So is the
      // page's language: a German page's dates are not an English page's
      // (#1511), and a page whose language changed must render again.
      const cacheKey = `${plugin.version}:${pageUrlStyle}:${siteBaseUrl}:${lang}:${metaSig}`;
      if (plugin.bakesData) signatures.set(regionKey, bakeSignatureDigest(metaSig));

      const cached = cache.get(bakeKey(plugin.id, target.pageId));

      let html: string;
      let bakedAtIso: string;
      if (cached && cached.cache_key === cacheKey) {
        html = cached.rendered_html;
        bakedAtIso =
          cached.baked_at instanceof Date ? cached.baked_at.toISOString() : String(cached.baked_at);
        skippedCount += 1;
      } else {
        // Taken BEFORE the render: it becomes the delta feed's `since`
        // (§6.1), so an item that lands while the plugin reads its data is
        // fetched by the Web Component rather than lost between the two.
        bakedAtIso = new Date().toISOString();
        // A failing render stops the build (CLAUDE.md §2): the page would
        // otherwise ship an empty placeholder where the plugin belongs.
        try {
          html = await plugins.staticRender(plugin.slug, target.pageId, {
            runId,
            siteBaseUrl,
            pageUrlStyle,
            lang,
          });
        } catch (e) {
          throw new Error(
            `static-generator: plugin "${plugin.slug}" staticRender failed for page ${target.pageId}: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        fresh.push({
          plugin_id: plugin.id,
          page_id: target.pageId,
          baked_at: bakedAtIso,
          cache_key: cacheKey,
          rendered_html: html,
        });
        bakedCount += 1;
      }

      // Splice into the page's HTML at the placeholder. Re-build the
      // wrapper so data-baked-at is fresh + correct, inside the markers.
      const re = placeholderRegex(plugin.slug, target.pageId);
      const region = bakeRegion({
        slug: plugin.slug,
        pageId: target.pageId,
        version: plugin.version,
        bakedAt: bakedAtIso,
        html,
      });
      regions.set(regionKey, region);
      page.html = page.html.replace(re, () => region);
    }
  }

  await args.bakes.add(tx, fresh);
  const placed = new Map<string, PlacedRegions>();
  for (const plugin of activePlugins) {
    for (const pageId of placedPages.get(plugin.slug) ?? []) {
      const p = placed.get(pageId) ?? { pluginIds: [], bakes: {} };
      p.pluginIds.push(plugin.id);
      const signature = signatures.get(bakeKey(plugin.id, pageId));
      if (signature !== undefined) p.bakes[plugin.id] = signature;
      placed.set(pageId, p);
    }
  }
  return { bakedCount, skippedCount, placed };
}
