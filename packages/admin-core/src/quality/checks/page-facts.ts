// SPDX-License-Identifier: MPL-2.0

/**
 * The facts of a staged page that plugins check (`PluginAuditPageFacts`).
 * #1843 — the extractor lives in the plugin host (`audit-facts/`), where
 * the generator reads them for the content feed's `audit` detail; the
 * audit's checks read pages with the same code.
 */

export {
  extractPageFacts,
  parseSitemapAlternates,
  type SitemapAlternates,
} from "@caelo-cms/plugin-host";
