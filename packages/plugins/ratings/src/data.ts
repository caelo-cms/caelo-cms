// SPDX-License-Identifier: MPL-2.0

/**
 * The ratings plugin's data (manifest format 2, epic #1893,
 * docs/plugin-tables.md, docs/plugin-page-data.md).
 *
 * - `ratings` is a collect table under its format-1 name, so the loader's
 *   legacy step takes over the votes an install holds outside (the old
 *   inbox). A visitor adds a vote; nobody outside reads one back.
 * - `rating_aggregates` keeps its format-1 name too: the legacy step copies
 *   the old public averages into it once and drops the public table. It
 *   lives only in the admin, without a draft: the plugin recounts it from
 *   the collected live votes and the imported totals (`_refresh`), and
 *   writes a page's row only when its numbers changed, so an unchanged
 *   page is never re-rendered.
 * - `rating_summary` is the page-keyed source the copied module shows; the
 *   plugin-data tick refreshes it on the live pages after a recount.
 *
 * Stored for the display, because a template shows values, it does not
 * compute: `average_whole` and `average_tenth` (4.3 → 4 and 3, joined by
 * the module's own decimal separator), `half_stars` (0–10, the filled part
 * of five stars in half stars) and `average` (×100, the panel's number).
 */

import type {
  PluginDeclaredSource,
  PluginModuleTemplate,
  PluginTables,
} from "@caelo-cms/plugin-sdk";
import { RATINGS_CONTRACT as C } from "./runtime.js";

/** The most votes the live site takes from visitors per day. */
export const RATINGS_DAILY_CAP = 5000;

export const RATINGS_TABLES = {
  ratings: {
    description:
      "Votes visitors gave pages, 1 to 5 stars. visitor_id is the anonymous id of a visitor who allowed functional cookies (empty otherwise): their newest vote per page counts, the recount deletes the older ones.",
    columns: { page_id: "uuid", visitor_id: "string", score: "int" },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["page_id", "visitor_id", "score"] },
    team: { delete: true },
    retention: { live: "forever" },
    dailyCap: RATINGS_DAILY_CAP,
    // The panel lists the newest votes of both environments.
    indexes: [["created_at"]],
  },
  rating_aggregates: {
    description:
      "Each rated page's live votes plus its imported totals: count, star sum and average, recounted by the plugin. Votes from the staging site never count.",
    columns: {
      page_id: "uuid",
      count: "int",
      sum: "int",
      average: "int",
      average_whole: "int",
      average_tenth: "int",
      half_stars: "int",
      updated_at: "timestamp_nullable",
    },
    direction: { adminOnly: { draft: false } },
    indexes: [["page_id"], ["count"]],
  },
} as const satisfies PluginTables;

/** The page's rating: one entry while the page has votes, none before. */
export const RATING_SUMMARY_SOURCE: PluginDeclaredSource = {
  name: "rating_summary",
  label: "Rating of this page",
  description:
    "This page's rating as one entry (votes, average, half stars); empty while the page has no vote.",
  from: {
    table: "rating_aggregates",
    key: { page: "page_id" },
    order: [{ column: "count", dir: "desc" }],
    max: 1,
  },
  fields: {
    count: { column: "count", type: "number", label: "Votes" },
    average_whole: { column: "average_whole", type: "number", label: "Average, whole stars" },
    average_tenth: { column: "average_tenth", type: "number", label: "Average, tenths" },
    half_stars: { column: "half_stars", type: "number", label: "Filled half stars (0-10)" },
  },
};

/** The name of the ratings module template. */
export const RATING_TEMPLATE = "page-rating";

const star = (score: number) =>
  `<button type="button" ${C.score}="${score}"><span aria-hidden="true">★</span><span class="rating-sr">${score}</span></button>`;

const html = [
  `<section class="rating" ${C.section} aria-labelledby="rating-heading">`,
  `<h2 id="rating-heading">{{heading}}</h2>`,
  `<div class="rating-summary">{{#rating_summary}}<p><span class="rating-stars" data-half-stars="{{half_stars}}" aria-hidden="true">★★★★★</span> <span class="rating-average">{{average_whole}}{{decimal_separator}}{{average_tenth}}</span> / 5 <span class="rating-count">({{count}} {{votes_label}})</span></p>{{/rating_summary}}</div>`,
  `<div class="rating-vote" ${C.vote} data-page-id="{{page.id}}" hidden>`,
  `<p id="rating-vote-label">{{vote_label}}</p>`,
  `<div class="rating-buttons" role="group" aria-labelledby="rating-vote-label">${[1, 2, 3, 4, 5].map(star).join("")}</div>`,
  `<p ${C.status} role="status" aria-live="polite"><span ${C.busy} hidden>{{sending_text}}</span><span ${C.sent} hidden>{{sent_text}}</span><span ${C.error} hidden>{{error_text}}</span></p>`,
  `</div></section>`,
].join("");

const halfStarRules = Array.from(
  { length: 11 },
  (_, n) => `.rating-stars[data-half-stars="${n}"]{--rating-fill:${n * 10}%}`,
).join("");

const css = [
  ".rating{display:grid;gap:.75em}",
  ".rating-stars{display:inline-block;letter-spacing:.1em;background:linear-gradient(90deg,currentColor var(--rating-fill,0%),transparent var(--rating-fill,0%));-webkit-background-clip:text;background-clip:text;color:transparent;-webkit-text-stroke:1px currentColor}",
  halfStarRules,
  ".rating-buttons{display:flex;gap:.25em}",
  ".rating-buttons button{font:inherit;font-size:1.5em;line-height:1;padding:.1em;background:none;border:0;cursor:pointer;color:inherit}",
  '.rating-buttons button[aria-pressed="true"]{font-weight:700}',
  '.rating-vote[aria-busy="true"] button{cursor:progress}',
  ".rating-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}",
].join("");

/**
 * A page's star rating: the average with its vote count, and five buttons
 * visitors rate the page with. The words are fields with English defaults.
 */
export const PAGE_RATING: PluginModuleTemplate = {
  name: RATING_TEMPLATE,
  description:
    "A page's star rating: the average of its votes with their count, and five star buttons visitors rate the page with. Place one copy on every page that should be rated (a template or layout placement covers many); each page shows its own rating.",
  kind: "content",
  html,
  css,
  fields: [
    { name: "heading", kind: "text", label: "Heading", default: "Rating" },
    { name: "votes_label", kind: "text", label: "Word after the vote count", default: "votes" },
    {
      name: "decimal_separator",
      kind: "text",
      label: "Decimal separator of the average",
      default: ".",
    },
    {
      name: "vote_label",
      kind: "text",
      label: "Prompt above the stars",
      default: "Rate this page",
    },
    { name: "sending_text", kind: "text", label: "While sending", default: "Sending your rating…" },
    {
      name: "sent_text",
      kind: "text",
      label: "After sending",
      default: "Thank you for your rating.",
    },
    {
      name: "error_text",
      kind: "text",
      label: "When sending failed",
      default: "Your rating could not be sent. Please try again.",
    },
  ],
  sources: [RATING_SUMMARY_SOURCE.name],
};
