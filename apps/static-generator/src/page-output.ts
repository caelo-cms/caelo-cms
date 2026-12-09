// SPDX-License-Identifier: MPL-2.0

/**
 * Page output for the content feed, the generator's side (epic #1644, R1,
 * issue #1647; the feed, #1843).
 *
 * Only a full staging build (a Stage) reads page output, and only while
 * some active plugin subscribes to the staged pages. Per chunk the
 * generator hashes each page's final HTML (cheap), asks the plugin host
 * which pages it must read (the staged page store lacks them in that form,
 * or a caught-up plugin has not received them), and extracts the facts of
 * those pages only (htmlparser2, a few milliseconds a page). It adds what
 * the HTML does not say: short title, page type, properties, terms,
 * breadcrumb, the 404 flag, and for every module its kind and on how many
 * published pages it sits.
 *
 * #1843 (wave 2) — beside the output facts, each page read gets its audit
 * facts (`PluginAuditPageFacts`, the feed's `audit` detail): the same
 * extractor the Stage audit's checks use, over the HTML as it ships, with
 * the site's hosts and the sitemap's alternates for the page. The store
 * keeps both, so a full pass and a plugin activated later read them too.
 *
 * S3 (#1876) — one parser pass reads both kinds of facts and cuts them at
 * the composer's part marks (plugin-host `extractStagedPageFacts`): the
 * page's own facts (its body's runs, and everything of the page as a
 * whole) and one part per stretch of its layout's chrome (each layout
 * placement, and the layout's own markup when it shows anything), each
 * part keyed by the hash of its facts. The store keeps a part once however
 * many pages show it, so a menu change writes one part and a reference per
 * page, not every page's facts again.
 *
 * Placement counts are counted once, before the first page: top-level
 * placements and layout chrome over the published pages the build ships.
 * A module reached only through another module's field counts on the pages
 * of its parent; the facts give it its parent's zone.
 */

import {
  type BuildPluginServices,
  type ComposedModuleRef,
  canonicalSitePath,
  type DeliveredChromePart,
  type DeliveredPage,
  extractStagedPageFacts,
  type FeedStageFinish,
  type PageHtmlLink,
  pageHtmlHash,
  pageSitemapAlternates,
  type SiteHosts,
  type SitemapAlternates,
  type StagedChromePartFacts,
  type StagedPageFacts,
  siteHostsOf,
  sitePathOf,
} from "@caelo-cms/plugin-host";
import type { PageOutputFacts, PageOutputLink, PageOutputModule } from "@caelo-cms/plugin-sdk";
import type { TransactionRunner } from "@caelo-cms/query-api";
import { readKey, splitPageParts } from "@caelo-cms/shared";
import { type SQL, sql } from "drizzle-orm";

/** One page of a chunk, as the collector reads it. */
export interface OutputPage {
  readonly pageId: string;
  /** As composed for the feed: its placement stamps and part marks in it. */
  readonly html: string;
  /** The page's public path (`/de/preise/`). */
  readonly path: string;
  readonly title: string;
  readonly breadcrumbTrail: readonly string[] | null;
  readonly composed: readonly ComposedModuleRef[];
  /** Page 2+ of a paginated overview: not offered (page 1 holds the page). */
  readonly followUp: boolean;
}

/** The build's filter of the pages it ships outside dev: the published ones. */
export const PUBLISHED_PAGES_FILTER: SQL = sql.raw(" AND p.status = 'published'");

interface ModuleInfo {
  readonly name: string;
  readonly kind: string | null;
  readonly count: number;
}

function jsonIds(ids: readonly string[]): SQL {
  return sql`(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb)::uuid)`;
}

/** Loads the module index of the build: names, kinds and placement counts over the published pages. */
export async function loadModuleIndex(
  tx: TransactionRunner,
  statusFilter: SQL,
): Promise<Map<string, ModuleInfo>> {
  const rows = (await tx.execute(sql`
    WITH shipped AS (
      SELECT p.id, t.layout_id FROM pages p JOIN templates t ON t.id = p.template_id
      WHERE p.deleted_at IS NULL AND p.chat_branch_id IS NULL AND t.deleted_at IS NULL ${statusFilter}
    ), placed AS (
      SELECT DISTINCT pm.module_id, pm.page_id FROM page_modules pm JOIN shipped s ON s.id = pm.page_id
      UNION
      SELECT lm.module_id, s.id FROM shipped s JOIN layout_modules lm ON lm.layout_id = s.layout_id
    ), counts AS (SELECT module_id, count(*)::int AS n FROM placed GROUP BY module_id)
    SELECT m.id::text AS id, m.display_name, m.kind, COALESCE(c.n, 0) AS n
    FROM modules m LEFT JOIN counts c ON c.module_id = m.id
    WHERE m.deleted_at IS NULL AND m.chat_branch_id IS NULL
  `)) as unknown as { id: string; display_name: string; kind: string | null; n: number }[];
  return new Map(rows.map((r) => [r.id, { name: r.display_name, kind: r.kind, count: r.n }]));
}

/**
 * On how many shipped pages each content instance shows: one placed per
 * page counts 1, a synced one (the same content everywhere) its pages.
 */
export async function loadInstanceCounts(
  tx: TransactionRunner,
  statusFilter: SQL,
): Promise<Map<string, number>> {
  const rows = (await tx.execute(sql`
    WITH shipped AS (
      SELECT p.id FROM pages p JOIN templates t ON t.id = p.template_id
      WHERE p.deleted_at IS NULL AND p.chat_branch_id IS NULL AND t.deleted_at IS NULL ${statusFilter}
    )
    SELECT pm.content_instance_id::text AS id, count(DISTINCT pm.page_id)::int AS n
    FROM page_modules pm JOIN shipped s ON s.id = pm.page_id
    WHERE pm.content_instance_id IS NOT NULL
    GROUP BY pm.content_instance_id
    HAVING count(DISTINCT pm.page_id) > 1
  `)) as unknown as { id: string; n: number }[];
  return new Map(rows.map((r) => [r.id, r.n]));
}

/** The page data a page's facts carry beside its HTML. */
export interface PageMeta {
  readonly shortTitle: string | null;
  readonly pageType: string | null;
  readonly properties: Record<string, unknown>;
  readonly terms: Record<string, string[]>;
}

/** `value` as JSON with its object keys sorted, so equal data hashes equal. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value ?? null);
}

/**
 * What a subscriber receives of a page, hashed: its HTML and the page data
 * the facts carry beside it (type, short title, properties, terms). A term
 * or type change that leaves the HTML alone still changes what the page
 * means to an index, so it must deliver the page again.
 */
function pageOutputHash(html: string, meta: PageMeta | undefined): string {
  return pageHtmlHash(`${html}\u0000${stableJson(meta ?? null)}`);
}

/**
 * The staged page store's key for a page: what its facts are read from.
 * Its HTML and page data ({@link pageOutputHash}), the site's hosts (they
 * decide which links are the site's own) and the sitemap's alternates for
 * the page. Codex on #1845: keyed by the HTML alone, a Stage that changed
 * only a public domain or the sitemap setting kept every page's old facts.
 * S3 (#1876): and where its parts are cut (`PageParts.marks`, Codex on
 * #1952): an edit that moves markup across a part's boundary without
 * changing the HTML must read the page again, or its facts keep the old
 * partition.
 */
export function stagedPageHash(
  html: string,
  meta: PageMeta | undefined,
  hosts: SiteHosts,
  alternates: ReturnType<typeof pageSitemapAlternates>,
  marks = "",
  /**
   * #1940 — the page each of its links' site paths resolves to now
   * ({@link linkTargetsOf}): the facts name it (`targetPageId`), so a path
   * another page takes delivers the page again although its HTML stayed.
   */
  linkTargets: readonly (readonly [string, string | null])[] = [],
): string {
  const hostsKey = [...hosts].sort().join(",");
  return pageHtmlHash(
    `${pageOutputHash(html, meta)}\u0000${hostsKey}\u0000${stableJson(alternates)}\u0000${marks}\u0000${stableJson(linkTargets)}`,
  );
}

/** Every `href` of an anchor in `html`, quoted or not. */
const ANCHOR_HREF = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

/**
 * #1940 — the site paths the page's anchors name, each with the page it
 * resolves to (by `pageIdByPath`, as the facts resolve `targetPageId`),
 * sorted: what of the site beyond its own HTML a page's facts carry. A scan
 * of the anchors' `href`s, so it names at least every link the facts name.
 */
export function linkTargetsOf(
  html: string,
  pageUrl: string,
  siteOrigins: ReadonlySet<string>,
  pageIdByPath: ReadonlyMap<string, string>,
): [string, string | null][] {
  const paths = new Set<string>();
  for (const m of html.matchAll(ANCHOR_HREF)) {
    const href = decodeHtmlAttribute(m[1] ?? m[2] ?? m[3] ?? "");
    const path = sitePathOf(href, pageUrl, siteOrigins);
    if (path !== null) paths.add(path);
  }
  return [...paths].sort().map((path) => [path, pageIdByPath.get(path) ?? null]);
}

/** An attribute value as the HTML parser reads it: the entities `&amp;` and kin decoded. */
function decodeHtmlAttribute(value: string): string {
  return value.includes("&")
    ? value
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&")
    : value;
}

/**
 * The meta the feed is told of these pages, and the lists each page's terms
 * come from: the meta names a term's vocabulary by its slug, so a page
 * reads those lists (review of #1927) — renaming one offers the page again.
 */
async function loadPageMeta(
  tx: TransactionRunner,
  pageIds: readonly string[],
): Promise<{ meta: Map<string, PageMeta>; lists: Map<string, Set<string>> }> {
  if (pageIds.length === 0) return { meta: new Map(), lists: new Map() };
  const pages = (await tx.execute(sql`
    SELECT p.id::text AS id, p.short_title, p.properties, pt.slug AS page_type
    FROM pages p LEFT JOIN page_types pt ON pt.id = p.page_type_id
    WHERE p.id IN ${jsonIds(pageIds)}
  `)) as unknown as {
    id: string;
    short_title: string | null;
    properties: unknown;
    page_type: string | null;
  }[];
  const terms = (await tx.execute(sql`
    SELECT t.page_id::text AS page_id, t.list_id::text AS list_id, l.slug AS list_slug,
           t.item_id::text AS item_id
    FROM page_terms t JOIN lists l ON l.id = t.list_id
    WHERE t.page_id IN ${jsonIds(pageIds)}
  `)) as unknown as { page_id: string; list_id: string; list_slug: string; item_id: string }[];
  const termsByPage = new Map<string, Record<string, string[]>>();
  const listsByPage = new Map<string, Set<string>>();
  for (const t of terms) {
    const lists = listsByPage.get(t.page_id) ?? new Set<string>();
    lists.add(t.list_id);
    listsByPage.set(t.page_id, lists);
  }
  for (const t of terms) {
    const m = termsByPage.get(t.page_id) ?? termsByPage.set(t.page_id, {}).get(t.page_id);
    if (!m) continue;
    const list = m[t.list_slug] ?? [];
    list.push(t.item_id);
    m[t.list_slug] = list;
  }
  // A stable order: the meta is part of the page's output hash.
  for (const m of termsByPage.values()) for (const list of Object.values(m)) list.sort();
  const parse = (v: unknown): Record<string, unknown> =>
    typeof v === "string"
      ? (JSON.parse(v) as Record<string, unknown>)
      : ((v ?? {}) as Record<string, unknown>);
  const meta = new Map(
    pages.map((p) => [
      p.id,
      {
        shortTitle: p.short_title,
        pageType: p.page_type,
        properties: parse(p.properties),
        terms: termsByPage.get(p.id) ?? {},
      },
    ]),
  );
  return { meta, lists: listsByPage };
}

/**
 * #1881 — what the feed was offered of a page: the hash it is read by and
 * its modules with their placement counts. The build record keeps it, so a
 * Stage that keeps the page offers it again without building it.
 */
export interface ObservedOffer {
  readonly hash: string;
  readonly modules: readonly (readonly [key: string, count: number])[];
}

/** Collects one Stage's page output for the content feed. */
export class PageOutputCollector {
  private readonly built: string[] = [];
  private readonly offers = new Map<string, ObservedOffer>();
  private readonly termLists = new Map<string, ReadonlySet<string>>();
  /** The sitemap's alternates, read once on the first page that needs them. */
  private sitemap: SitemapAlternates | null = null;

  private constructor(
    private readonly plugins: BuildPluginServices,
    private readonly tx: TransactionRunner,
    private readonly runId: string,
    private readonly siteBaseUrl: string,
    private readonly siteOrigins: ReadonlySet<string>,
    private readonly notFoundPageId: string | null,
    private readonly modules: Map<string, ModuleInfo>,
    private readonly instances: Map<string, number>,
    private readonly publishedPageCount: number,
    private readonly pageIdByPath: ReadonlyMap<string, string>,
    private readonly hosts: SiteHosts,
    private readonly sitemapOf: (hosts: SiteHosts) => SitemapAlternates,
  ) {}

  /** A collector when some plugin subscribes to the staged pages, else null. */
  static async open(args: {
    readonly plugins: BuildPluginServices;
    readonly tx: TransactionRunner;
    readonly runId: string;
    readonly siteBaseUrl: string;
    readonly siteOrigins: readonly string[];
    readonly notFoundPageId: string | null;
    readonly statusFilter: SQL;
    /** Every page the build ships, by id and public path. */
    readonly pages: readonly { readonly pageId: string; readonly path: string }[];
    /**
     * The sitemap's alternates per page (the seo pass's): called once, on
     * the first page read, after the seo pass exists.
     */
    readonly sitemapAlternates: (hosts: SiteHosts) => SitemapAlternates;
  }): Promise<PageOutputCollector | null> {
    if (!(await args.plugins.hasFeedSubscribers())) return null;
    // The site's own hosts, as the audit's checks count them: its origins
    // and every public domain (a link to the bare domain is a page link).
    const domains = (await args.tx.execute(sql`SELECT hostname, kind FROM domains`)) as unknown as {
      hostname: string;
      kind: string;
    }[];
    const hosts = siteHostsOf([
      ...args.siteOrigins,
      args.siteBaseUrl,
      ...domains.filter((d) => d.kind === "public").map((d) => d.hostname),
    ]);
    const modules = await loadModuleIndex(args.tx, args.statusFilter);
    const instances = await loadInstanceCounts(args.tx, args.statusFilter);
    const byPath = new Map(args.pages.map((p) => [canonicalSitePath(p.path), p.pageId] as const));
    return new PageOutputCollector(
      args.plugins,
      args.tx,
      args.runId,
      args.siteBaseUrl,
      new Set(args.siteOrigins),
      args.notFoundPageId,
      modules,
      instances,
      args.pages.length,
      byPath,
      hosts,
      args.sitemapAlternates,
    );
  }

  /**
   * Epic #1872 (#1878) — the placement counts the feed is told (a module's
   * over the published pages, a shared instance's): the build record keeps
   * them, so a page that shows a module whose count moved is offered again
   * even when nothing of the page itself changed.
   */
  counts(): { modules: Map<string, number>; instances: Map<string, number> } {
    return {
      modules: new Map(
        [...this.modules].filter(([, m]) => m.count > 0).map(([id, m]) => [id, m.count]),
      ),
      instances: new Map(this.instances),
    };
  }

  /**
   * Review of #1927 — the site's hosts the feed reads every page's facts
   * with: part of every page's hash ({@link stagedPageHash}), so the site
   * key carries them and a change builds every page (a kept page's recorded
   * offer was hashed with the hosts of its build).
   */
  hostsKey(): string {
    return [...this.hosts].sort().join(",");
  }

  /** #1881 — pages a Stage keeps: still built, so no subscriber forgets them. */
  keep(pageIds: readonly string[]): void {
    this.built.push(...pageIds);
  }

  /**
   * The read keys of what the feed was told of a page beyond its own row:
   * the lists its terms come from (the meta names them by slug).
   */
  readsOf(pageId: string): string[] {
    return [...(this.termLists.get(pageId) ?? [])].map((id) => readKey.list(id));
  }

  /** #1881 — what the feed was offered of a page this build built. */
  offerOf(pageId: string): ObservedOffer | undefined {
    return this.offers.get(pageId);
  }

  /**
   * #1881 — the kept pages the feed needs although their output did not
   * change: the staged page store lacks them in that form, or a subscriber
   * whose rules or settings changed, that failed, or that never received
   * them needs them. A Stage builds those pages too, so the feed reads them.
   */
  async keptNeeds(
    offers: readonly (readonly [pageId: string, offer: ObservedOffer])[],
  ): Promise<string[]> {
    if (offers.length === 0) return [];
    return this.plugins.feedStageNeeds(
      this.runId,
      offers.map(([pageId, o]) => ({ pageId, htmlHash: o.hash, modules: o.modules })),
      this.publishedPageCount,
    );
  }

  /** Offers one chunk's pages and hands over the facts the feed needs. */
  async chunk(pages: readonly OutputPage[]): Promise<void> {
    const firsts = pages.filter((p) => !p.followUp);
    for (const p of firsts) this.built.push(p.pageId);
    if (firsts.length === 0) return;
    const { meta, lists } = await loadPageMeta(
      this.tx,
      firsts.map((p) => p.pageId),
    );
    for (const [pageId, ids] of lists) this.termLists.set(pageId, ids);
    // Keyed by what a page's facts are read from (stagedPageHash).
    this.sitemap ??= this.sitemapOf(this.hosts);
    const sitemap = this.sitemap;
    const hashes = new Map(
      firsts.map((p) => {
        const url = new URL(p.path, this.siteBaseUrl).toString();
        const alternates = pageSitemapAlternates({ path: p.path, url }, this.hosts, sitemap);
        // As it ships, but for the placement stamps: the part marks hold a
        // token of this process, which no hash may depend on; their kinds
        // and offsets (where the parts are cut) count.
        const split = splitPageParts(p.html);
        const targets = linkTargetsOf(split.html, url, this.siteOrigins, this.pageIdByPath);
        return [
          p.pageId,
          stagedPageHash(
            split.html,
            meta.get(p.pageId),
            this.hosts,
            alternates,
            split.marks,
            targets,
          ),
        ] as const;
      }),
    );
    // Keyed by what repeats: the content instance, or the module without one.
    const placementsOf = (p: OutputPage): [string, number][] => [
      ...new Map(
        p.composed.map((m) => {
          const key = m.contentInstanceId ? `${m.moduleId}/${m.contentInstanceId}` : m.moduleId;
          return [key, this.contentCount(m.moduleId, m.contentInstanceId)] as const;
        }),
      ),
    ];
    const offered = firsts.map((p) => ({
      pageId: p.pageId,
      htmlHash: hashes.get(p.pageId) as string,
      modules: placementsOf(p),
    }));
    for (const o of offered) this.offers.set(o.pageId, { hash: o.htmlHash, modules: o.modules });
    const needed = new Set(
      await this.plugins.feedStageNeeds(this.runId, offered, this.publishedPageCount),
    );
    const wanted = firsts.filter((p) => needed.has(p.pageId));
    if (wanted.length === 0) return;
    const parts = new Map<string, DeliveredChromePart>();
    const delivered: DeliveredPage[] = wanted.map((p) => {
      const url = new URL(p.path, this.siteBaseUrl).toString();
      // One parse for both kinds of facts, cut at the composer's part marks.
      const read = extractStagedPageFacts({
        pageId: p.pageId,
        path: p.path,
        url,
        html: p.html,
        composed: p.composed,
        siteOrigins: this.siteOrigins,
        hosts: this.hosts,
        sitemap,
      });
      const refsOf = (list: readonly StagedChromePartFacts[]): string[] =>
        list.map((raw) => {
          const part = this.partOf(raw);
          parts.set(part.hash, part);
          return part.hash;
        });
      const chrome = { before: refsOf(read.chrome.before), after: refsOf(read.chrome.after) };
      return {
        htmlHash: hashes.get(p.pageId) as string,
        facts: this.factsOf(p, meta.get(p.pageId), read.output),
        audit: read.audit,
        auditHash: pageHtmlHash(JSON.stringify(read.audit)),
        chrome,
        placements: placementsOf(p),
      };
    });
    for (let i = 0; i < delivered.length; i += 200) {
      const slice = delivered.slice(i, i + 200);
      // Each part once per delivery, with the pages that name it.
      const named = new Set(slice.flatMap((d) => [...d.chrome.before, ...d.chrome.after]));
      await this.plugins.feedStageDeliver(
        this.runId,
        slice,
        [...named].map((hash) => parts.get(hash) as DeliveredChromePart),
      );
    }
  }

  /** On how many pages a placement shows the same content (its instance's, else its module's). */
  private contentCount(moduleId: string, instanceId: string | null): number {
    if (instanceId) return this.instances.get(instanceId) ?? 1;
    return this.modules.get(moduleId)?.count ?? 0;
  }

  /** A link with the page this build ships at its path. */
  private targeted(l: PageHtmlLink): PageOutputLink {
    return { ...l, targetPageId: l.path === null ? null : (this.pageIdByPath.get(l.path) ?? null) };
  }

  /** One chrome part as the feed keeps it: its links targeted, keyed by the hash of its facts. */
  private partOf(raw: StagedChromePartFacts): DeliveredChromePart {
    const facts = {
      output: { texts: raw.output.texts, links: raw.output.links.map((l) => this.targeted(l)) },
      audit: raw.audit,
    };
    return { hash: pageHtmlHash(JSON.stringify(facts)), ...facts };
  }

  /** The page's own output facts: its body's texts and links, everything page-wide. */
  private factsOf(
    page: OutputPage,
    meta: PageMeta | undefined,
    html: StagedPageFacts["output"],
  ): PageOutputFacts {
    const url = new URL(page.path, this.siteBaseUrl).toString();
    const modules: PageOutputModule[] = html.modules.map((m) => {
      const info = this.modules.get(m.moduleId);
      return {
        moduleId: m.moduleId,
        name: info?.name ?? m.moduleId,
        kind: info?.kind ?? null,
        zone: m.zone,
        contentInstanceId: m.contentInstanceId,
        placementCount: info?.count ?? 0,
        contentPlacementCount: this.contentCount(m.moduleId, m.contentInstanceId),
      };
    });
    // The digest covers everything a subscriber reads, so a changed short
    // title or placement count re-delivers the page.
    const body = {
      pageId: page.pageId,
      url,
      path: page.path,
      lang: html.lang ?? "",
      title: html.title ?? page.title,
      shortTitle: meta?.shortTitle ?? null,
      metaDescription: html.metaDescription,
      pageType: meta?.pageType ?? null,
      properties: meta?.properties ?? {},
      terms: meta?.terms ?? {},
      breadcrumb: [...(page.breadcrumbTrail ?? [])],
      noindex: (html.robots ?? "").includes("noindex"),
      notFoundPage: page.pageId === this.notFoundPageId,
      hasDeferredContent: html.hasDeferredContent,
      truncated: html.truncated,
      modules,
      texts: html.texts,
      links: html.links.map((l) => this.targeted(l)),
    };
    return { ...body, outputHash: pageHtmlHash(JSON.stringify(body)) };
  }

  /** The end of the build: what the subscribers learn about the whole site. */
  async finish(): Promise<FeedStageFinish> {
    const counts = [...this.modules.entries()]
      .filter(([, m]) => m.count > 0)
      .map(([id, m]) => [id, m.count] as [string, number]);
    return this.plugins.feedStageFinish(this.runId, this.built, counts);
  }
}
