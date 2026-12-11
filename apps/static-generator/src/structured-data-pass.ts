// SPDX-License-Identifier: MPL-2.0

/**
 * #1753, #1756, #1761 — what the plugins add to a build's structured data:
 * per page batch, the page records the `structured_data` and
 * `sitemap_entries` composition points are asked with, the plugins'
 * checked answers, and the library images they name, published with the
 * build. The SEO pass builds each page's one JSON-LD graph from them
 * (shared `json-ld.ts`) and the news and video sitemaps.
 *
 * The records come from what the page shows or core owns: its page type
 * and properties, terms with their overview pages, title, meta description,
 * share image, whether it is in the live record, and the pages its lists
 * show. The pages its `page` properties name (authors, a reviewer) and its
 * terms' overview pages are related records, one level deep, published
 * pages only: a draft author is left out, as on the page.
 *
 * Without a contributing plugin nothing is loaded and nobody is asked.
 */

import type {
  BuildPluginServices,
  CollectedSitemapEntries,
  ResolvedVideoEntry,
} from "@caelo-cms/plugin-host";
import {
  SITEMAP_KIND_FILES,
  type StructuredDataArgs,
  type StructuredDataPage,
  type StructuredDataPropertyDef,
  type StructuredDataTerm,
} from "@caelo-cms/plugin-sdk";
import type { TransactionRunner } from "@caelo-cms/query-api";
import {
  type GraphContribution,
  MEDIA_PLACEHOLDER_KEY,
  type NewsSitemapEntry,
  notLiveDate,
  type PageUrlStyle,
  propertyTermRefs,
  readKey,
  renderNewsSitemap,
  renderVideoSitemap,
  type VideoSitemapEntry,
  type VideoSitemapVideo,
} from "@caelo-cms/shared";
import { sql } from "drizzle-orm";
import type { MediaPass } from "./media-pass.js";
import type { RenderFailure } from "./nested-modules-pass.js";
import { sitemapPartOf, sitemapSplitFor } from "./sitemap-index.js";

/** What the SEO pass knows of one page of a batch, resolved as the page renders it. */
export interface StructuredDataBatchPage {
  readonly pageId: string;
  readonly lang: string;
  /** The meta description the page renders. */
  readonly description: string;
  /** The share image the page shows, or null. */
  readonly shareImage: string | null;
  /** In the live record: it carries live dates. */
  readonly live: boolean;
  /** The pages its page queries showed. */
  readonly listed: readonly string[];
}

/** The plugins' parts of one batch, checked. */
export interface BatchStructuredData {
  readonly parts: ReadonlyMap<string, GraphContribution[]>;
  readonly sitemap: CollectedSitemapEntries | null;
  /** pageId → `plugin-value-refused` markers. */
  readonly refused: ReadonlyMap<string, readonly string[]>;
  /** The published URL of every library image the parts and entries name; null = not publishable. */
  readonly mediaUrl: (assetId: string) => string | null;
  /**
   * Review of #1927 — per page, what the plugins were handed of other rows
   * for it: the pages it names (an author, a reviewer) and the page types
   * of it and of them, as read keys.
   */
  readonly readsOf: ReadonlyMap<string, readonly string[]>;
}

/** The structured-data side of the SEO pass. */
export interface StructuredDataPass {
  forBatch(pages: readonly StructuredDataBatchPage[]): Promise<BatchStructuredData>;
}

interface RecordRow {
  id: string;
  page_type_id: string;
  current_path: string;
  title: string;
  short_title: string;
  properties: unknown;
  first_published_at: Date | string | null;
  updated_at: Date | string;
  page_type: string;
  type_properties: unknown;
}

function jsonIds(ids: readonly string[]) {
  return sql`(SELECT jsonb_array_elements_text((${JSON.stringify(ids)}::text)::jsonb)::uuid)`;
}

const parse = (v: unknown): unknown => (typeof v === "string" ? JSON.parse(v) : v);
const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : String(v));
const PAGE_REF_RE = /^caelo:page\/([0-9a-f-]{36})/i;

/** The pages `properties` and `terms` name: page references and overview pages. */
function namedPageIds(
  properties: Record<string, unknown>,
  terms: readonly StructuredDataTerm[],
): string[] {
  const out = new Set<string>();
  const visit = (v: unknown) => {
    if (typeof v === "string") {
      const m = PAGE_REF_RE.exec(v);
      if (m) out.add((m[1] as string).toLowerCase());
    } else if (Array.isArray(v)) for (const e of v) visit(e);
  };
  for (const v of Object.values(properties)) visit(v);
  for (const t of terms) if (t.overviewPageId) out.add(t.overviewPageId);
  return [...out];
}

interface ListItemRow {
  readonly id: string;
  readonly values?: Readonly<Record<string, unknown>>;
  readonly children?: readonly ListItemRow[];
}

/** A page's tags and the terms its `term` properties name, resolved alike. */
interface PageTerms {
  readonly tags: Map<string, StructuredDataTerm[]>;
  readonly props: Map<string, StructuredDataTerm[]>;
  /**
   * The lists each page's terms are read from, found or not (review of
   * #1927: a renamed term changes the JSON-LD — seo's `knowsAbout` — though
   * the page's HTML may not show it, so the page reads the list).
   */
  readonly lists: Map<string, Set<string>>;
}

/**
 * The terms of these pages, as the records carry them: the tags from
 * `page_terms`, and the terms their `term` properties name (#1753; an
 * author's expertise need not be how the page is filed). One list read for
 * both.
 */
async function termsOf(tx: TransactionRunner, rows: readonly RecordRow[]): Promise<PageTerms> {
  const out: PageTerms = { tags: new Map(), props: new Map(), lists: new Map() };
  if (rows.length === 0) return out;
  const tagRows = (await tx.execute(sql`
    SELECT t.page_id::text AS page_id, t.list_id::text AS list_id, t.item_id::text AS item_id
      FROM page_terms t WHERE t.page_id IN ${jsonIds(rows.map((r) => r.id))}
     ORDER BY t.created_at, t.list_id, t.item_id
  `)) as unknown as { page_id: string; list_id: string; item_id: string }[];
  const propRows = rows.flatMap((r) =>
    propertyTermRefs((parse(r.properties) as Record<string, unknown>) ?? {}).map((t) => ({
      page_id: r.id,
      list_id: t.listId,
      item_id: t.itemId,
    })),
  );
  for (const r of [...tagRows, ...propRows]) {
    const lists = out.lists.get(r.page_id) ?? new Set<string>();
    lists.add(r.list_id);
    out.lists.set(r.page_id, lists);
  }
  const listIds = [...new Set([...tagRows, ...propRows].map((r) => r.list_id))];
  if (listIds.length === 0) return out;
  const lists = (await tx.execute(sql`
    SELECT id::text AS id, slug, items FROM lists
     WHERE id IN ${jsonIds(listIds)} AND chat_branch_id IS NULL AND deleted_at IS NULL
  `)) as unknown as { id: string; slug: string; items: unknown }[];
  const items = new Map<string, { slug: string; item: ListItemRow }>();
  const flatten = (listId: string, slug: string, entries: readonly ListItemRow[]) => {
    for (const e of entries) {
      items.set(`${listId}/${e.id}`, { slug, item: e });
      flatten(listId, slug, e.children ?? []);
    }
  };
  for (const l of lists) flatten(l.id, l.slug, (parse(l.items) as ListItemRow[]) ?? []);
  const add = (
    into: Map<string, StructuredDataTerm[]>,
    r: { page_id: string; list_id: string; item_id: string },
  ) => {
    // A term whose list or entry is gone names nothing (the references check reports it).
    const found = items.get(`${r.list_id}/${r.item_id}`);
    if (!found) return;
    const values = found.item.values ?? {};
    const href = (values.landing_page as { href?: unknown } | undefined)?.href;
    const landing = typeof href === "string" ? PAGE_REF_RE.exec(href) : null;
    const list = into.get(r.page_id) ?? [];
    list.push({
      vocabulary: found.slug,
      listId: r.list_id,
      itemId: r.item_id,
      name: typeof values.name === "string" ? values.name : "",
      slug: typeof values.slug === "string" ? values.slug : "",
      overviewPageId: landing ? (landing[1] as string).toLowerCase() : null,
    });
    into.set(r.page_id, list);
  };
  for (const r of tagRows) add(out.tags, r);
  for (const r of propRows) add(out.props, r);
  return out;
}

/** The records of these pages (published only when `publishedOnly`). */
async function recordRows(
  tx: TransactionRunner,
  pageIds: readonly string[],
  publishedOnly: boolean,
): Promise<RecordRow[]> {
  if (pageIds.length === 0) return [];
  return (await tx.execute(sql`
    SELECT p.id::text AS id, pt.id::text AS page_type_id, p.current_path, p.title,
           p.short_title, p.properties,
           p.first_published_at, p.updated_at, pt.slug AS page_type,
           pt.definition->'properties' AS type_properties
      FROM pages p
      JOIN page_types pt ON pt.id = p.page_type_id
     WHERE p.id IN ${jsonIds(pageIds)} AND p.deleted_at IS NULL
       ${publishedOnly ? sql`AND p.status = 'published'` : sql``}
  `)) as unknown as RecordRow[];
}

/** The page types of the records, by slug (property definitions only). */
function pageTypesOf(rows: readonly RecordRow[]): StructuredDataArgs["pageTypes"] {
  const out: Record<string, { properties: StructuredDataPropertyDef[] }> = {};
  for (const r of rows) {
    if (out[r.page_type]) continue;
    const defs =
      (parse(r.type_properties) as { name: string; type: string; multiple?: boolean }[]) ?? [];
    out[r.page_type] = {
      properties: defs.map((d) => ({
        name: d.name,
        type: d.type,
        ...(d.multiple !== undefined ? { multiple: d.multiple } : {}),
      })),
    };
  }
  return out;
}

/** Every `$caeloMedia` id a part names. */
/** Every library image a structured-data answer names, by asset id. */
export function mediaIn(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) for (const v of value) mediaIn(v, out);
  else if (typeof value === "object" && value !== null) {
    const id = (value as Record<string, unknown>)[MEDIA_PLACEHOLDER_KEY];
    if (typeof id === "string") out.add(id);
    else for (const v of Object.values(value)) mediaIn(v, out);
  }
}

/**
 * The structured-data side of one build's SEO pass, or null when no running
 * plugin contributes structured data or sitemap entries.
 */
export async function prepareStructuredDataPass(args: {
  readonly tx: TransactionRunner;
  readonly plugins: BuildPluginServices;
  /** #1880 — the address keys of named pages, asked of the plugin host once per build (generate.ts). */
  readonly addressKeysOf: (
    ids: Iterable<string>,
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  readonly media: MediaPass;
  readonly siteBaseUrl: string;
  readonly pageUrlStyle: PageUrlStyle;
  readonly site: StructuredDataArgs["site"];
  /**
   * The build's run start (the live comparison's `publishAt`): a page it
   * records live for the first time has no `first_published_at` yet, and
   * goes live with its last content change, never later than this (#1954,
   * `notLiveDate`), as its graph and sitemap dates do.
   */
  readonly publishAt: string;
}): Promise<StructuredDataPass | null> {
  const [graph, sitemaps] = await Promise.all([
    args.plugins.hasStructuredDataContributors(),
    args.plugins.hasSitemapEntriesContributors(),
  ]);
  if (!graph && !sitemaps) return null;
  const urlContext = { siteBaseUrl: args.siteBaseUrl, pageUrlStyle: args.pageUrlStyle };
  const base = args.siteBaseUrl.replace(/\/$/, "");
  const mediaUrls = new Map<string, string | null>();
  const addressKeysOf = args.addressKeysOf;

  return {
    async forBatch(batch) {
      const ids = batch.map((p) => p.pageId);
      const rows = await recordRows(args.tx, ids, false);
      const terms = await termsOf(args.tx, rows);
      const byId = new Map(batch.map((p) => [p.pageId, p]));
      const toRecord = (
        r: RecordRow,
        own: StructuredDataBatchPage | undefined,
        t: PageTerms,
      ): StructuredDataPage => ({
        pageId: r.id,
        pageType: r.page_type,
        path: r.current_path,
        isHome: r.current_path === "/",
        lang: own?.lang ?? "",
        title: r.title,
        shortTitle: r.short_title,
        // A related page carries no head of its own here (as in the preview).
        description: own ? own.description : "",
        shareImage: own ? own.shareImage : null,
        live: own?.live ?? false,
        publishedAt:
          r.first_published_at !== null
            ? iso(r.first_published_at)
            : own?.live
              ? notLiveDate(r.updated_at, args.publishAt)
              : null,
        properties: (parse(r.properties) as Record<string, unknown>) ?? {},
        terms: t.tags.get(r.id) ?? [],
        propertyTerms: t.props.get(r.id) ?? [],
        listed: own?.listed ?? [],
      });
      const pages = rows.map((r) => toRecord(r, byId.get(r.id), terms));
      const relatedIds = [
        ...new Set(pages.flatMap((p) => namedPageIds(p.properties, p.terms))),
      ].filter((id) => !byId.has(id));
      const relatedRows = await recordRows(args.tx, relatedIds, true);
      const typeOf = new Map([...rows, ...relatedRows].map((r) => [r.id, r.page_type_id]));
      const relatedTerms = await termsOf(args.tx, relatedRows);
      const listsOf = (id: string) => terms.lists.get(id) ?? relatedTerms.lists.get(id) ?? [];
      const readsOf = new Map<string, string[]>();
      // #1880 — a named page's URL comes with its host, which no face holds:
      // what composing its address reads of the URL plugins' rows.
      const addressOf = await addressKeysOf(
        pages.filter((p) => byId.has(p.pageId)).flatMap((p) => namedPageIds(p.properties, p.terms)),
      );
      for (const p of pages) {
        if (!byId.has(p.pageId)) continue;
        const named = namedPageIds(p.properties, p.terms);
        // The page's terms and those of the pages it names are in its graph.
        const lists = new Set([p.pageId, ...named].flatMap((id) => [...listsOf(id)]));
        readsOf.set(p.pageId, [
          ...named.map((id) => readKey.entry(id)),
          ...named.flatMap((id) => addressOf.get(id) ?? []),
          ...[p.pageId, ...named].flatMap((id) => {
            const type = typeOf.get(id);
            return type === undefined ? [] : [readKey.pageType(type)];
          }),
          ...[...lists].map((id) => readKey.list(id)),
        ]);
      }
      const related = relatedRows.map((r) => toRecord(r, undefined, relatedTerms));
      const input: StructuredDataArgs = {
        pages,
        related,
        pageTypes: pageTypesOf([...rows, ...relatedRows]),
        site: args.site,
      };
      // The news and video sitemaps list pages of the live record only (what
      // `sitemap.xml` lists): a noindex page is not asked, so its entry can
      // neither be written nor refused.
      const listed = input.pages.filter((p) => p.live);
      const [collected, sitemap] = await Promise.all([
        graph ? args.plugins.collectStructuredData(input, urlContext) : null,
        sitemaps && listed.length > 0
          ? args.plugins.collectSitemapEntries({ ...input, pages: listed }, urlContext)
          : null,
      ]);
      // Every library image the answers name, published with the build.
      const wanted = new Set<string>();
      for (const parts of collected?.parts.values() ?? []) mediaIn(parts, wanted);
      for (const videos of sitemap?.videos.values() ?? [])
        for (const v of videos) wanted.add(v.thumbnail);
      for (const id of wanted) {
        if (mediaUrls.has(id)) continue;
        const outcome = await args.media.publishOgImage(id);
        mediaUrls.set(id, outcome.kind === "published" ? `${base}/${outcome.path}` : null);
      }
      // #1880 — the pages a plugin's answer names beyond what the page's own
      // record named: their entry and address keys count for the page too.
      const answerNamed = collected?.named ?? new Map<string, string[]>();
      const answerAddress = await addressKeysOf([...answerNamed.values()].flat());
      for (const [pageId, named] of answerNamed) {
        const reads = readsOf.get(pageId);
        if (reads === undefined) continue;
        for (const id of named) reads.push(readKey.entry(id), ...(answerAddress.get(id) ?? []));
      }
      const refused = new Map<string, string[]>();
      for (const source of [collected?.refused, sitemap?.refused]) {
        for (const [pageId, markers] of source ?? []) {
          refused.set(pageId, [...(refused.get(pageId) ?? []), ...markers]);
        }
      }
      return {
        parts: collected?.parts ?? new Map(),
        sitemap,
        refused,
        mediaUrl: (id) => mediaUrls.get(id) ?? null,
        readsOf,
      };
    },
  };
}

/** The page a render failure names. */
interface FailurePage {
  readonly pageId: string;
  readonly slug: string;
  readonly title: string;
  readonly currentPath: string;
}

/** A refused structured-data part (or sitemap entry) as a render failure of its page. */
export function structuredDataRenderFailure(b: FailurePage, marker: string): RenderFailure {
  return {
    pageId: b.pageId,
    pageTitle: b.title,
    pagePath: b.currentPath,
    blockName: null,
    moduleSlug: null,
    field: null,
    reason: marker,
    target: null,
    line: `page "${b.slug}": structured data (${marker})`,
  };
}

/** What one page of the live record lists in the news and video sitemaps. */
export interface ExtraSitemapPage {
  readonly loc: string;
  readonly language: string;
  readonly publishedAt: string;
  readonly news: { readonly title: string } | undefined;
  readonly videos: readonly ResolvedVideoEntry[] | undefined;
  readonly mediaUrl: (assetId: string) => string | null;
}

/** The news and video sitemaps of one build, collected batch by batch. */
/** #1761 — one page's entry of the news sitemap, as the build record keeps it. */
export type NewsEntryFacts = NewsSitemapEntry;
/** #1761 — one page's entry of the video sitemap, as the build record keeps it. */
export type VideoEntryFacts = VideoSitemapEntry;

export class ExtraSitemaps {
  readonly #news: { readonly pageId: string; readonly entry: NewsSitemapEntry }[] = [];
  readonly #videos: { readonly pageId: string; readonly entry: VideoSitemapEntry }[] = [];

  /** @param siteName the publication's name (`sitemap-entries` refuses news without one). */
  constructor(private readonly siteName: string | null) {}

  /**
   * One page's entries (#1879: the build record keeps them, and the files
   * are assembled from every built page's entries with {@link add}).
   */
  entriesOf(
    b: FailurePage,
    page: ExtraSitemapPage,
  ): { news?: NewsEntryFacts; video?: VideoEntryFacts } {
    const out: { news?: NewsEntryFacts; video?: VideoEntryFacts } = {};
    if (page.news && this.siteName !== null) {
      out.news = {
        loc: page.loc,
        title: page.news.title,
        publicationName: this.siteName,
        language: page.language,
        publicationDate: page.publishedAt,
      };
    }
    const videos: VideoSitemapVideo[] = [];
    for (const v of page.videos ?? []) {
      const thumbnailLoc = page.mediaUrl(v.thumbnail);
      // The host let only library images through (`sitemap-entries`): one
      // the media pass cannot publish has no file, which no edit repairs.
      if (thumbnailLoc === null) {
        throw new Error(
          `static-generator: page "${b.slug}": the video thumbnail ${v.thumbnail} is a library image without a stored file`,
        );
      }
      videos.push({
        thumbnailLoc,
        title: v.title,
        description: v.description,
        ...(v.contentUrl ? { contentLoc: v.contentUrl } : {}),
        ...(v.playerUrl ? { playerLoc: v.playerUrl } : {}),
        ...(v.durationSeconds !== undefined ? { durationSeconds: v.durationSeconds } : {}),
        publicationDate: page.publishedAt,
      });
    }
    if (videos.length > 0) out.video = { loc: page.loc, videos };
    return out;
  }

  /** Add one page's entries ({@link entriesOf}). */
  add(
    pageId: string,
    entries: { readonly news?: NewsEntryFacts; readonly video?: VideoEntryFacts },
  ): void {
    if (entries.news) this.#news.push({ pageId, entry: entries.news });
    if (entries.video) this.#videos.push({ pageId, entry: entries.video });
  }

  /**
   * Write the sitemaps that have entries, each in parts by page-id bucket as
   * `sitemap.xml`'s pages are (#1879: a part the last Stage shipped with the
   * same bytes is kept, so a one-page change writes its part only). Returns
   * the files and their hashes (the record's site files).
   */
  async write(
    put: (relPath: string, content: string) => Promise<void>,
    opts: { readonly partUrls: number; readonly hash: (content: string) => string },
  ): Promise<{ readonly files: string[]; readonly hashes: Record<string, string> }> {
    const files: string[] = [];
    const hashes: Record<string, string> = {};
    const kind = async <E extends { readonly loc: string }>(
      file: string,
      list: readonly { readonly pageId: string; readonly entry: E }[],
      render: (entries: readonly E[]) => string,
    ): Promise<void> => {
      if (list.length === 0) return;
      const stem = file.replace(/\.xml$/, "");
      const split = sitemapSplitFor(list.length, opts.partUrls);
      const parts = new Map<string, E[]>();
      for (const e of list) {
        const part = sitemapPartOf(e.pageId, split, stem);
        parts.set(part, [...(parts.get(part) ?? []), e.entry]);
      }
      for (const [part, entries] of [...parts].sort(([a], [b]) => (a < b ? -1 : 1))) {
        // By address: the build record hands kept pages' entries in another
        // order than a build of every page renders them (#1879).
        const xml = render(entries.sort((a, b) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0)));
        hashes[part] = opts.hash(xml);
        await put(part, xml);
        files.push(part);
      }
    };
    await kind(SITEMAP_KIND_FILES.news, this.#news, renderNewsSitemap);
    await kind(SITEMAP_KIND_FILES.video, this.#videos, renderVideoSitemap);
    return { files, hashes };
  }
}
