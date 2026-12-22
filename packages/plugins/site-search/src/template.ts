// SPDX-License-Identifier: MPL-2.0

/**
 * The results section the site search ships as a module template (epic
 * #1893, docs/plugin-page-data.md §4). The AI copies it onto the results
 * page with `insert_module_template` and restyles it like any module.
 *
 * What the browser script needs is in the markup, never built by it: the
 * results contract (`data-caelo-search-*`), the counting marker the
 * `search_counting` source renders while popular suggestions are on, and
 * the approved popular queries the empty search field offers
 * (`search_popular_queries`, a hidden list the script reads). Every text
 * is a field, so each language version of the results page carries its
 * own. No script: loading, "nothing found" and the error state are CSS on
 * the attributes the runtime sets.
 */

import type { PluginModuleTemplate } from "@caelo-cms/plugin-sdk";
import { COUNTING_SOURCE, POPULAR_SOURCE } from "./tables.js";

/** The template's name, as `list_module_templates` lists it. */
export const RESULTS_TEMPLATE = "search-results";

const html = [
  '<section class="site-search-results" data-caelo-search-results>',
  '<p class="site-search-results__summary" data-caelo-search-summary><span class="site-search-results__none">{{no_results}}</span></p>',
  '<p class="site-search-results__error">{{error_text}}</p>',
  '<ol class="site-search-results__list" data-caelo-search-list></ol>',
  '<template data-caelo-search-hit><li class="site-search-results__hit"><a class="site-search-results__link" data-field="link"><span data-field="title"></span></a><p data-field="snippet"></p><small data-field="url"></small></li></template>',
  '<button type="button" class="site-search-results__more" data-caelo-search-more hidden>{{more_label}}</button>',
  `{{#${COUNTING_SOURCE}}}{{#counting}}<span data-caelo-search-counting hidden></span>{{/counting}}{{/${COUNTING_SOURCE}}}`,
  `<ul data-caelo-search-popular hidden>{{#${POPULAR_SOURCE}}}<li data-lang="{{lang}}">{{text}}</li>{{/${POPULAR_SOURCE}}}</ul>`,
  "</section>",
].join("");

const css = [
  ".site-search-results__list{list-style:none;margin:0;padding:0}",
  ".site-search-results__hit{margin:0 0 1.5rem}",
  ".site-search-results mark{background:none;font-weight:700;color:inherit}",
  ".site-search-results__none,.site-search-results__error{display:none}",
  '[data-total="0"] .site-search-results__none{display:inline}',
  '.site-search-results[data-caelo-search-state="error"] .site-search-results__error{display:block}',
  '.site-search-results[data-caelo-search-state="loading"] .site-search-results__list{opacity:.5}',
].join("");

/** The plugin's module templates. */
export const SITE_SEARCH_TEMPLATES: PluginModuleTemplate[] = [
  {
    name: RESULTS_TEMPLATE,
    description:
      "The search results on the site's results page: the hits with highlighted matches, a 'more' button, the texts for nothing found and for an error, and the approved popular searches the search field offers. Put it on the page named as the results page (results_page).",
    kind: "content",
    html,
    css,
    fields: [
      { name: "no_results", kind: "text", label: "Nothing found", default: "Nothing found." },
      {
        name: "error_text",
        kind: "text",
        label: "Search failed",
        default: "The search is not available right now. Please try again.",
      },
      { name: "more_label", kind: "text", label: "More results", default: "More results" },
    ],
    sources: [POPULAR_SOURCE, COUNTING_SOURCE],
  },
];
