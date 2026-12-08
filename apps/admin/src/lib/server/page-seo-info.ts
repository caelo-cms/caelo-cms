// SPDX-License-Identifier: MPL-2.0

/**
 * #1156 — what the editor's SEO info shows for the page in the preview:
 * the values a search result and a social share take from the page, as
 * this chat's draft has them, and which of them are pending (changed in
 * the draft, live only after a Stage and a Publish live). None of these
 * is visible in the rendered preview, so the editor shows them on demand.
 *
 * #1752 — each value as a build renders it (`pages_seo.get`'s `resolved`:
 * the page's own text, its page type's or the site's template, or shared
 * from another field) with where it comes from.
 */

import type { QueryError } from "@caelo-cms/query-api";
import type { Result, SeoValueOrigin, ShareImageSource } from "@caelo-cms/shared";

/** A head value and where it comes from (`resolvePageSeoHead`). */
export interface SeoInfoValue {
  readonly value: string;
  readonly origin: SeoValueOrigin;
  /** The template it was filled from (`page_type` / `site` titles). */
  readonly template?: string | null;
  /** The field it is shared from (`inherited` values). */
  readonly inheritsFrom?: string | null;
}

/** One page's SEO as the editor shows it. */
export interface PageSeoInfo {
  readonly title: SeoInfoValue;
  readonly metaDescription: SeoInfoValue;
  readonly ogTitle: SeoInfoValue;
  readonly ogDescription: SeoInfoValue;
  readonly ogType: SeoInfoValue;
  /** The `<meta name="robots">` content. */
  readonly robots: string;
  /** The page type the templates come from. */
  readonly pageType: string;
  /** The image the page really gets (#1452); null with a source = deleted asset. */
  readonly ogImageUrl: string | null;
  /** Where that image comes from: the page, its language, the site, or nowhere. */
  readonly ogImageSource: ShareImageSource;
  readonly canonicalUrl: string | null;
  readonly noindex: boolean;
  /** Pending fields: `title` plus the SEO fields the draft changed. */
  readonly pending: readonly string[];
  /** The page itself was created in the draft: nothing of it is live yet. */
  readonly newPage: boolean;
}

interface SeoRow {
  canonicalUrl: string | null;
  noindex: boolean;
  pendingFields: string[];
}

interface ResolvedHead {
  title: SeoInfoValue;
  metaDescription: SeoInfoValue;
  ogTitle: SeoInfoValue;
  ogDescription: SeoInfoValue;
  ogType: SeoInfoValue;
  robots: string;
  pageType: string;
}

/**
 * The shown page's SEO in the chat's view, from the reads
 * `editor.read_parts` made (#1853): `pages_seo.get` and
 * `pages_seo.share_images` of the page.
 *
 * @param mainTitle main's title of the page; null when the draft created it.
 */
export function pageSeoInfoFrom(
  seoR: Result<unknown, QueryError>,
  images: Result<unknown, QueryError>,
  draft: { readonly id: string; readonly title: string },
  mainTitle: string | null,
): PageSeoInfo | { readonly error: string } {
  if (!seoR.ok) {
    console.error("[edit] page SEO read failed", { pageId: draft.id, error: seoR.error });
    return { error: "This page's SEO could not be read — reload the editor to try again." };
  }
  const { seo, resolved } = seoR.value as { seo: SeoRow | null; resolved: ResolvedHead | null };
  if (resolved === null) {
    console.error("[edit] page SEO has no resolved head", { pageId: draft.id });
    return { error: "This page's SEO could not be read — reload the editor to try again." };
  }
  if (!images.ok) {
    console.error("[edit] page share image read failed", {
      pageId: draft.id,
      error: images.error,
    });
    return { error: "This page's SEO could not be read — reload the editor to try again." };
  }
  const image = (images.value as { images: { source: ShareImageSource; url: string | null }[] })
    .images[0];
  const newPage = mainTitle === null;
  const pending = [
    ...(newPage || mainTitle !== draft.title ? ["title"] : []),
    ...(seo?.pendingFields ?? []),
  ];
  return {
    title: resolved.title,
    metaDescription: resolved.metaDescription,
    ogTitle: resolved.ogTitle,
    ogDescription: resolved.ogDescription,
    ogType: resolved.ogType,
    robots: resolved.robots,
    pageType: resolved.pageType,
    ogImageUrl: image?.url ?? null,
    ogImageSource: image?.source ?? "none",
    canonicalUrl: seo?.canonicalUrl ?? null,
    noindex: seo?.noindex ?? false,
    pending,
    newPage,
  };
}
