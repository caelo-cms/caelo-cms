// SPDX-License-Identifier: MPL-2.0

/**
 * The plugin's skill (epic #1893). It goes live with the plugin and
 * archives with it (CLAUDE.md §2): without it, the `## Skills` index never
 * says that pages can be rated or how the rating gets onto them.
 *
 * Written in the operator's terms (CLAUDE.md §1A): an operator asks for
 * "star ratings on every recipe", never for a template or a field.
 */

import type { PluginSkillSpec } from "@caelo-cms/plugin-sdk";
import { RATING_TEMPLATE } from "./data.js";

export const RATINGS_SKILLS: ReadonlyArray<PluginSkillSpec> = [
  {
    slug: "ratings-setup",
    displayName: "Star ratings on posts and pages",
    description:
      "Let visitors rate pages of a kind (every recipe, every product, every guide) or single pages with 1 to 5 stars, show each page's average in the site's language and look, and read how pages are rated.",
    body: [
      "The operator asks for ratings ('let readers rate the recipes', 'stars under every product', 'which guides do readers like?'). They do not think in modules or fields: decide those yourself and tell them what now shows where.",
      "",
      "## What the plugin does and what you do",
      "The PLUGIN stores the votes, recounts every page's average every five minutes (a visitor who allowed functional cookies replaces their own earlier vote), shows the average and the vote count in the page's HTML, and refreshes them on the live page after a recount without Publish live. YOU put its rating on the right pages, word it in the site's language and adapt its look. Never write rating markup or JS yourself.",
      "",
      "## 1. Which pages",
      "Find what the operator means with list_page_types, list_pages and list_templates. 'Every recipe' is usually every page of one page type, which uses one template. One rating module serves every page it is placed on, each with its own rating: never make one per page.",
      "",
      "## 2. Put the rating on the pages",
      `Copy the plugin's rating ONCE with insert_module_template (plugin 'ratings', template '${RATING_TEMPLATE}'; list_module_templates shows it) and place it in the same call: target 'template' for every page of a template (place the same moduleId on pages you build later with add_module target 'page'), target 'layout' for every page of a layout, target 'page' for one page. To place the existing copy elsewhere use add_module with its moduleId.`,
      "",
      "## 3. Words and look",
      "Its words are fields with English defaults: heading, votes_label (after the count), decimal_separator (',' on a German site), vote_label (the prompt above the stars), sending_text, sent_text and error_text. Set them in the site's language with ONE update_modules_many on the copy.",
      'Adapt the look with the site\'s theme tokens (update_modules_many css). Keep these parts: the {{#rating_summary}} section (count, average_whole, average_tenth, half_stars: 0-10 filled half stars), directly in an element; the element with data-rating-vote, data-page-id="{{page.id}}" and hidden; five buttons data-rating-score="1" to "5"; the status element with its three messages (data-rating-busy, data-rating-sent, data-rating-error). The plugin shows the stars once it can send a vote (on a site with a consent banner: after the visitor allows functional cookies), and the busy message while it proves the visitor is no bot.',
      "",
      "## 4. Older rating elements",
      `Sites set up with an older ratings version carry a <caelo-rating> element; it shows nothing now. The Stage audit names each placed module that holds one (page-rating-outdated, which blocks Publish live) with where it shows. Whenever ratings come up, look for it with grep_content; insert_module_template '${RATING_TEMPLATE}' where the old module sits (same target and block), carry its words and look over, remove the old module with remove_module_from, and tell the operator.`,
      "",
      "## 5. Reading the ratings",
      "list_rating_aggregates shows votes and average per page (average ×100), most-rated first; refresh_rating_aggregates recounts now. Votes sent on the staging site are test data: the panel shows them marked, they never count.",
      "The rating shows on the live site after the module's first Publish live; from then on new votes need no Publish live.",
    ].join("\n"),
    allowlistedTools: [
      "list_page_types",
      "list_pages",
      "list_templates",
      "list_layouts",
      "list_module_templates",
      "insert_module_template",
      "add_module",
      "update_modules_many",
      "grep_content",
      "remove_module_from",
      "list_rating_aggregates",
      "refresh_rating_aggregates",
    ],
    autoEngagementHints: {
      keywords: ["rating", "ratings", "stars", "bewertung", "bewertungen", "sterne", "vote"],
    },
  },
];
