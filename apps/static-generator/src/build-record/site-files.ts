// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1872 step C (#1879) — the build's site-wide outputs, assembled from
 * every built page's entries (`entries.ts`).
 *
 * A build that renders every page and a Stage that keeps most of them hand
 * the assembler the same entries: fresh ones for the pages they rendered,
 * the record's for the pages they kept. Everything here is ordered by
 * something the pages are (their path, their address, their id), never by
 * the order they were rendered or read in, so the bytes do not depend on
 * which pages a build rendered.
 */

import type { CrossVariantLink, UnpublishedLinkTarget } from "../generate.js";
import type { RenderFailure } from "../nested-modules-pass.js";
import type { TruncatedListReport } from "../pagination-pass.js";
import { type CspPageFacts, CspScanner } from "../security-headers-pass.js";
import { SITEMAP_IMAGE_NS } from "../sitemap-images.js";
import {
  latestLastmod,
  SITEMAP_PART_URLS,
  type SitemapPartRef,
  sitemapIndexXml,
  sitemapPartOf,
  sitemapSplitFor,
} from "../sitemap-index.js";
import type { ExtraSitemaps } from "../structured-data-pass.js";
import type { PageEntries, PageMediaRef } from "./entries.js";

/** One page of the routing manifest. */
export interface RoutingPage {
  readonly pageId: string;
  readonly slug: string;
  readonly path: string;
  readonly url: string;
  readonly outputPath: string;
  readonly followUpOutputPaths?: readonly string[];
}

const byKey =
  <T>(key: (v: T) => string) =>
  (a: T, b: T): number => {
    const x = key(a);
    const y = key(b);
    return x < y ? -1 : x > y ? 1 : 0;
  };

/** One page's sitemap entries, with its sort key and part. */
interface SitemapEntry {
  readonly slug: string;
  readonly path: string;
  readonly pageId: string;
  readonly xml: readonly string[];
  readonly images: boolean;
}

/** Folds every built page's entries into the build's site files and reports. */
export class SiteFiles {
  readonly #sitemap: SitemapEntry[] = [];
  readonly #llms: {
    path: string;
    url: string;
    title: string;
    metaDescription: string;
    pageId: string;
  }[] = [];
  readonly #routing: RoutingPage[] = [];
  readonly #csp: { path: string; facts: CspPageFacts }[] = [];
  readonly #failures: { path: string; failure: RenderFailure }[] = [];
  readonly #unpublished: { path: string; link: UnpublishedLinkTarget }[] = [];
  readonly #crossVariant: { path: string; link: CrossVariantLink }[] = [];
  readonly #truncated: { path: string; list: TruncatedListReport }[] = [];
  /** Media and scripts of pages the build kept (the rendered ones are in the build already). */
  readonly keptMedia = new Map<string, PageMediaRef>();
  readonly keptOgImages = new Set<string>();
  readonly keptScripts = new Set<string>();
  /** Every page file and follow-up file of the build. */
  readonly pageFiles: string[] = [];

  /**
   * @param extra the build's news and video sitemaps, which take each
   *   page's entries.
   */
  constructor(private readonly extra: ExtraSitemaps) {}

  /**
   * Take one built page's entries. `kept`: the build keeps the page's files
   * (its media, share image and scripts must stay in the build).
   */
  add(pageId: string, e: PageEntries, kept: boolean): void {
    if (e.sitemap && e.sitemap.length > 0) {
      // The page id breaks a tie, so the order never depends on which pages a Stage built.
      this.#sitemap.push({
        slug: e.slug,
        path: `${e.path}\u0000${pageId}`,
        pageId,
        xml: e.sitemap,
        images: e.sitemapImages === true,
      });
    }
    if (e.news || e.video) {
      this.extra.add(pageId, {
        ...(e.news ? { news: e.news } : {}),
        ...(e.video ? { video: e.video } : {}),
      });
    }
    if (e.llms) this.#llms.push({ path: e.path, pageId, ...e.llms });
    this.#routing.push({
      pageId,
      slug: e.slug,
      path: e.path,
      url: e.url,
      outputPath: e.outputPath,
      ...(e.followUps && e.followUps.length > 0 ? { followUpOutputPaths: e.followUps } : {}),
    });
    this.pageFiles.push(e.outputPath, ...(e.followUps ?? []));
    for (const c of e.csp) this.#csp.push(c);
    for (const f of e.failures ?? []) this.#failures.push({ path: e.path, failure: f });
    for (const l of e.unpublishedLinks ?? []) this.#unpublished.push({ path: e.path, link: l });
    for (const l of e.crossVariantLinks ?? []) this.#crossVariant.push({ path: e.path, link: l });
    for (const t of e.truncatedLists ?? []) this.#truncated.push({ path: e.path, list: t });
    if (kept) {
      for (const m of e.media)
        this.keptMedia.set(`${m.isSlug ? "s" : "i"}:${m.ref}:${m.variant}`, m);
      if (e.ogImage) this.keptOgImages.add(e.ogImage);
      // #1881 — the images its JSON-LD and video entries name, published
      // like the share image.
      for (const a of e.assets ?? []) this.keptOgImages.add(a);
      for (const s of e.scripts) this.keptScripts.add(s);
    }
  }

  /**
   * #1879 — the sitemap: an index (`sitemap.xml`) and its parts by page-id
   * bucket (sitemap-index.ts), each a `<urlset>` over its indexable pages
   * and their indexable follow-up pages, by slug. The number of parts
   * follows the URL count (`partUrls` a part, about).
   */
  sitemapFiles(
    siteBaseUrl: string,
    partUrls = SITEMAP_PART_URLS,
  ): { index: string; parts: Map<string, string> } {
    // Each entry is one `<url>` block, or its lines one by one.
    const urls = this.#sitemap.reduce(
      (n, e) => n + e.xml.reduce((m, block) => m + (block.match(/<url>/g)?.length ?? 0), 0),
      0,
    );
    const split = sitemapSplitFor(urls, partUrls);
    const byPart = new Map<string, SitemapEntry[]>();
    for (const e of this.#sitemap) {
      const part = sitemapPartOf(e.pageId, split);
      const list = byPart.get(part);
      if (list) list.push(e);
      else byPart.set(part, [e]);
    }
    const parts = new Map<string, string>();
    const refs: SitemapPartRef[] = [];
    for (const [file, list] of [...byPart].sort(byKey(([file]) => file))) {
      const part = sitemapPartXml(
        list.map((e) => ({ key: `${e.slug}\u0000${e.path}`, xml: e.xml, images: e.images })),
      );
      parts.set(file, part.xml);
      refs.push({ file, lastmod: part.lastmod });
    }
    return { index: sitemapIndexXml(siteBaseUrl, refs), parts };
  }

  /** #1763 — llms.txt's pages: indexable and self-canonical, by path. */
  llmsPages(): { pageId: string; url: string; title: string; metaDescription: string }[] {
    return [...this.#llms]
      .sort(byKey((p) => `${p.path}\u0000${p.pageId}`))
      .map(({ pageId, url, title, metaDescription }) => ({ pageId, url, title, metaDescription }));
  }

  /** The routing manifest's pages, by slug and path. */
  routingPages(): RoutingPage[] {
    return [...this.#routing].sort(byKey((p) => `${p.slug}\u0000${p.path}\u0000${p.pageId}`));
  }

  /**
   * The CSP facts of every page file, merged in path order into `scanner`
   * (which already holds the plugins' sources).
   */
  mergeCsp(scanner: CspScanner): void {
    for (const c of [...this.#csp].sort(byKey((c) => c.path))) scanner.mergePage(c.facts, c.path);
  }

  /** The Stage's reports over every built page, in path order. */
  reports(): {
    failures: RenderFailure[];
    unpublishedLinkTargets: UnpublishedLinkTarget[];
    crossVariantLinks: CrossVariantLink[];
    truncatedLists: TruncatedListReport[];
  } {
    const ordered = <T>(xs: { path: string }[], pick: (x: never) => T): T[] =>
      [...xs].sort(byKey((x) => x.path)).map((x) => pick(x as never));
    return {
      failures: ordered(this.#failures, (x: { failure: RenderFailure }) => x.failure),
      unpublishedLinkTargets: ordered(
        this.#unpublished,
        (x: { link: UnpublishedLinkTarget }) => x.link,
      ),
      crossVariantLinks: ordered(this.#crossVariant, (x: { link: CrossVariantLink }) => x.link),
      truncatedLists: ordered(this.#truncated, (x: { list: TruncatedListReport }) => x.list),
    };
  }
}

/**
 * One sitemap part (`<urlset>`) over its pages' entries, in the pages'
 * order of a build (by `key`: slug, path and page id), and the latest
 * `<lastmod>` the index lists for it.
 */
export function sitemapPartXml(
  pages: readonly {
    readonly key: string;
    readonly xml: readonly string[];
    readonly images: boolean;
  }[],
): { readonly xml: string; readonly lastmod: string | null } {
  const entries = [...pages].sort(byKey((e) => e.key));
  const lines = entries.flatMap((e) => e.xml);
  return {
    xml: [
      '<?xml version="1.0" encoding="UTF-8"?>',
      // #1762 — the image namespace only where an entry lists an image.
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml"${entries.some((e) => e.images) ? ` xmlns:image="${SITEMAP_IMAGE_NS}"` : ""}>`,
      ...lines,
      "</urlset>",
      "",
    ].join("\n"),
    lastmod: latestLastmod(lines),
  };
}

/** A scanner for one page file's CSP facts (the build record keeps them per file). */
export function pageCspFacts(siteBaseUrl: string, html: string, path: string): CspPageFacts {
  const scanner = new CspScanner(siteBaseUrl);
  scanner.scanPage(html, path);
  return scanner.pageFacts();
}
