// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 — the language switcher as data. Each page's language
 * versions are rows of `page_variants`, so the switcher is a declared list
 * source over that table (keyed by the page's variant group), and the
 * plugin ships one module template that shows it. No code of this plugin
 * runs when a page renders the switcher: core reads the rows and builds
 * every link with its own page-link rules.
 *
 * What a visitor sees:
 *   - only versions the build publishes — core drops a page link to a page
 *     the build does not ship, so an unpublished version is never linked;
 *   - the versions in the order they joined the group (the source first),
 *     the order hreflang lists them in;
 *   - nothing on a page that exists in one language: the template's CSS
 *     hides a switch with fewer than two entries.
 *
 * `page_variants` has a draft (a chat's change lands on its branch), so
 * the switcher reaches the live site only with Publish live, like the
 * pages themselves: no region, no plugin-data tick.
 */

import type { PluginDeclaredSource, PluginModuleTemplate } from "@caelo-cms/plugin-sdk";

/** The switcher's list source; module HTML iterates `{{#language_links}}`. */
export const LANGUAGE_LINKS_SOURCE = "language_links";

/**
 * The switcher's entries: `href` (the version's link), `label` (its
 * language's display name, kept on the row: ./variant-labels.ts),
 * `locale` (the language code) and `is_current`.
 */
export const languageLinksSource: PluginDeclaredSource = {
  name: LANGUAGE_LINKS_SOURCE,
  label: "Language versions of this page",
  description:
    "Every published language version of the current page, the current one included (is_current), in the order they joined the group. Empty for a page in no language group.",
  from: {
    table: "page_variants",
    key: { group: "group_id", page: "page_id" },
    order: [{ column: "created_at", dir: "asc" }],
    max: 100,
  },
  fields: {
    href: { pageLink: "page_id", label: "Address" },
    label: { column: "label", type: "text", label: "Language name" },
    locale: { column: "locale_code", type: "text", label: "Language code" },
    is_current: { isCurrentPage: "page_id", label: "Is this page" },
  },
};

/** The module template's name; its copy's slug is `international-site-language-switcher`. */
export const LANGUAGE_SWITCHER_TEMPLATE = "language-switcher";

/**
 * The language switch the AI copies into the site and adapts to its
 * design. One placement in the layout covers every page.
 */
export const languageSwitcherTemplate: PluginModuleTemplate = {
  name: LANGUAGE_SWITCHER_TEMPLATE,
  description:
    "Language switch: links to the current page's versions in the site's other languages, the current one marked. Place it once in the layout (target layout) and it covers every page; it hides itself on pages that exist in one language only. Adapt its markup and CSS to the site's design.",
  kind: "chrome",
  html: '<nav class="language-switcher" aria-label="{{nav_label}}"><ul>{{#language_links}}<li><a href="{{href}}" hreflang="{{locale}}"{{#is_current}} aria-current="page"{{/is_current}}>{{label}}</a></li>{{/language_links}}</ul></nav>',
  css: [
    // A page in one language has nothing to switch to.
    ".language-switcher:not(:has(li + li)){display:none}",
    ".language-switcher ul{display:flex;flex-wrap:wrap;gap:.75rem;list-style:none;margin:0;padding:0}",
    ".language-switcher a{color:inherit}",
    '.language-switcher a[aria-current="page"]{font-weight:700;text-decoration:none}',
  ].join("\n"),
  fields: [
    {
      name: "nav_label",
      kind: "text",
      label: "Name read by screen readers",
      default: "Language",
    },
  ],
  sources: [LANGUAGE_LINKS_SOURCE],
};
