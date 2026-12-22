// SPDX-License-Identifier: MPL-2.0

/**
 * #1843 — the audit facts of a staged page as a test seeds them into the
 * staged page store (fixture SQL): every fact present and empty, the way
 * the extractor reads a page without content, with the fields a test names.
 */

import type { PluginAuditPageFacts } from "@caelo-cms/plugin-sdk";

/** A page's audit facts with nothing on it but what `over` names. */
export function emptyAuditFacts(
  pageId: string,
  path: string,
  over: Partial<PluginAuditPageFacts> = {},
): PluginAuditPageFacts {
  return {
    pageId,
    path,
    lang: "en",
    title: path,
    metaDescription: null,
    canonical: null,
    robots: null,
    ogLocale: null,
    ogLocaleAlternates: [],
    alternates: [],
    sitemapAlternates: null,
    links: [],
    texts: [],
    headings: [],
    images: [],
    jsonLd: [],
    socialMeta: [],
    truncated: false,
    truncatedFacts: [],
    ...over,
  };
}
