// SPDX-License-Identifier: MPL-2.0

/**
 * #1880 — what each of this plugin's render points reads
 * (`renderOwnRows`, docs/content-feed.md "Own rows with a render chunk").
 *
 * A Stage keeps a page only while nothing it showed changed. Declared here,
 * Caelo reads these rows with each call and refuses every other read; a
 * page records the keys it read, and a changed row builds only the pages
 * that read it:
 *
 * - A page's language and its group's other versions come from its own
 *   `page_variants` row and the rows of its group (`byItem` with `group`):
 *   a translation's edit reaches the versions of that page, a page joining
 *   or leaving a group reaches that group.
 * - The languages (`locales`) are read whole: a language's change (its
 *   name, its address) reaches every page.
 * - The settings are read by key: the default-language prefix everywhere,
 *   a language's share image where share images are asked.
 * - The chrome variants are read by the page's language: translating the
 *   header into German reaches the German pages.
 * - List resolve finds its rows itself (`byKey`), from the lists, contents
 *   and pages core names in its scope: the translations by list address,
 *   the versions of the pages the entries link to.
 *
 * Only these columns of `page_variants` decide an answer of these points;
 * a translation's status or fingerprint does not (`columns`). Caelo hands
 * every point those columns only (and refuses a read by another), so a
 * change of the others reaches no page.
 */

import type { RenderOwnRowsManifest } from "@caelo-cms/plugin-sdk";

/** The `page_variants` columns the render points read: a version's place, not its status. */
const VARIANT_COLUMNS = ["page_id", "group_id", "locale_code", "created_at"];

/** The default-language prefix: every point reads it with the languages. */
const PREFIX_SETTING = { table: "settings", column: "key", equals: ["prefix_default_locale"] };

/** The variant row of each page, and of every other page of its group. */
const VERSIONS = { table: "page_variants", key: "page_id", group: "group_id" };

export const RENDER_OWN_ROWS: RenderOwnRowsManifest = {
  // A page's address: its language, and whether it is the root of its
  // language (its group holds the home).
  urlAnnotations: {
    byItem: [VERSIONS],
    tables: ["locales"],
    byValue: [PREFIX_SETTING],
    columns: { page_variants: VARIANT_COLUMNS },
    core: [{ operation: "site_defaults.get" }],
  },
  // hreflang and the sitemap's alternates: the published, indexable
  // versions of the page's group, and the page's document language.
  contributions: {
    byItem: [VERSIONS],
    tables: ["locales"],
    byValue: [PREFIX_SETTING],
    columns: { page_variants: VARIANT_COLUMNS },
    core: [
      { operation: "pages.list_statuses", pages: "group" },
      { operation: "site_defaults.get" },
    ],
  },
  // A page's default share image: its language's.
  shareImages: {
    byItem: [{ table: "page_variants", key: "page_id" }],
    tables: ["locales"],
    byValue: [PREFIX_SETTING, { table: "settings", column: "key", prefix: "locale_share_image:" }],
    columns: { page_variants: VARIANT_COLUMNS },
  },
  // Which chrome a page shows: its language's version of every shared
  // placement.
  contentVariants: {
    byItem: [{ table: "page_variants", key: "page_id" }],
    byLanguage: [{ table: "chrome_variants", column: "locale_code" }],
    tables: ["locales"],
    byValue: [PREFIX_SETTING],
    columns: { page_variants: VARIANT_COLUMNS },
    core: [{ operation: "list_types.list", pages: "site" }],
  },
  // Every page's language and group (core resolves links with it).
  linkResolve: {
    byItem: [{ table: "page_variants", key: "page_id" }],
    tables: ["locales"],
    byValue: [PREFIX_SETTING],
    columns: { page_variants: VARIANT_COLUMNS },
  },
  // The translations of the lists, contents and plugin sources a page
  // batch shows, by list address, and the versions of the pages their
  // entries link to.
  listResolve: {
    byKey: [
      { table: "page_variants", column: "page_id" },
      { table: "page_variants", column: "group_id" },
      { table: "list_value_translations", column: "address", as: "address" },
      { table: "list_item_visibility", column: "address", as: "address" },
      { table: "term_translations", column: "list_id" },
    ],
    tables: ["locales"],
    byValue: [PREFIX_SETTING],
    columns: { page_variants: VARIANT_COLUMNS },
    // #1970 — a plugin source's entries carry texts only (no links, no
    // terms): their overlay is their translations by address, not the
    // pages and placements the batch names (list-translation.ts
    // `collectSources`). Caelo asks them in a call of their own, held to
    // this: the language registry (the languages and the prefix setting)
    // and the list types every list_resolve call reads (chromeDepsOf).
    units: { source: { tables: ["locales", "settings"], core: ["list_types.list"] } },
    core: [
      { operation: "list_types.list", pages: "site" },
      { operation: "lists.list", pages: "scope" },
      { operation: "modules.list", pages: "scope" },
      { operation: "content_instances.list", pages: "scope" },
      { operation: "pages.list", pages: "scope" },
      { operation: "pages.list_shared_content", pages: "scope" },
    ],
  },
};
