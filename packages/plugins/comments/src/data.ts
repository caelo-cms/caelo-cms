// SPDX-License-Identifier: MPL-2.0

/**
 * The comments plugin's data (manifest format 2, epic #1893,
 * docs/plugin-tables.md, docs/plugin-page-data.md): one table, the page
 * data the build shows from it, and the module the AI copies to show it.
 *
 * - `comments` is a collect table under its format-1 name, so the loader's
 *   legacy step takes over the comments an install still holds outside
 *   (the old moderation inbox). Visitors insert page, name and text; the
 *   rest is the team's or the host's.
 * - `status` is the team's decision. A collected comment has none (NULL):
 *   it waits for moderation. A visitor never writes it, so a compromised
 *   gateway cannot approve its own comment.
 * - `submitted_at` is when the site received the comment (its default
 *   fires when the admin collects the row, within the collect window); an
 *   imported comment keeps its original date there. The page shows it.
 * - `parent_id` only comes with imported comments that answered another
 *   one. Visitors cannot name a parent (#1529): threads stay flat.
 * - `approved_comments` is the page-keyed source the copied module shows:
 *   the build renders it into the page, the plugin-data tick refreshes it
 *   between releases when the team approves or removes a comment. Only
 *   live comments show: the host reads the live environment of a collect
 *   table, so comments sent on the staging site never reach a page.
 */

import type {
  PluginDeclaredSource,
  PluginModuleTemplate,
  PluginTables,
} from "@caelo-cms/plugin-sdk";
import { COMMENTS_CONTRACT as C, MAX_AUTHOR_LENGTH, MAX_CONTENT_LENGTH } from "./runtime.js";

/** The most approved comments one page shows (newest first). */
export const APPROVED_COMMENTS_MAX = 200;

/** The most comments the live site takes from visitors per day. */
export const COMMENTS_DAILY_CAP = 2000;

export const COMMENTS_TABLES = {
  comments: {
    description:
      "Comments visitors wrote under pages, and comments imported from another site. status is the team's decision: empty while a comment waits for moderation, then approved (shown under its page), rejected or spam. Visitors never set it.",
    columns: {
      page_id: "uuid",
      author_name: "string",
      content: "text",
      status: "enum:approved,rejected,spam",
      submitted_at: "timestamp",
      parent_id: "uuid",
    },
    direction: { collect: { within: "1h" } },
    visitors: { insert: ["page_id", "author_name", "content"] },
    team: { update: ["status"], delete: true },
    retention: { live: "forever" },
    dailyCap: COMMENTS_DAILY_CAP,
    // The moderation queue reads the comments without a status, newest first.
    indexes: [["status", "created_at"]],
  },
} as const satisfies PluginTables;

/** The approved comments of the page, newest first. */
export const APPROVED_COMMENTS_SOURCE: PluginDeclaredSource = {
  name: "approved_comments",
  label: "Approved comments",
  description: `The approved comments of this page, newest first (at most ${APPROVED_COMMENTS_MAX}); empty until the team approves one.`,
  from: {
    table: "comments",
    key: { page: "page_id" },
    where: { status: "approved" },
    order: [{ column: "submitted_at", dir: "desc" }],
    max: APPROVED_COMMENTS_MAX,
  },
  fields: {
    author_name: { column: "author_name", type: "text", label: "Author" },
    content: { column: "content", type: "text", label: "Comment" },
    submitted_at: { column: "submitted_at", type: "date", label: "Written" },
  },
};

/** The name of the comments module template. */
export const COMMENT_SECTION_TEMPLATE = "comment-section";

const html = [
  `<section class="comments" ${C.section} aria-labelledby="comments-heading">`,
  `<h2 id="comments-heading">{{heading}}</h2>`,
  `<div class="comment-list">{{#approved_comments}}<article class="comment"><header><span class="comment-author">{{author_name}}</span> <time datetime="{{submitted_at}}">{{submitted_at.formatted}}</time></header><div class="comment-body">{{content}}</div></article>{{/approved_comments}}</div>`,
  `<form class="comment-form" ${C.form} data-page-id="{{page.id}}" hidden>`,
  `<label>{{name_label}} <input name="${C.authorField}" required maxlength="${MAX_AUTHOR_LENGTH}" autocomplete="name"></label>`,
  `<label>{{text_label}} <textarea name="${C.contentField}" required maxlength="${MAX_CONTENT_LENGTH}" rows="4"></textarea></label>`,
  `<button type="submit">{{submit_label}}</button>`,
  `<p ${C.status} role="status" aria-live="polite"><span ${C.busy} hidden>{{sending_text}}</span><span ${C.sent} hidden>{{sent_text}}</span><span ${C.error} hidden>{{error_text}}</span></p>`,
  `</form></section>`,
].join("");

const css = [
  ".comments{display:grid;gap:1.5em}",
  ".comment-list{display:grid;gap:1em}",
  ".comment{border-top:1px solid;padding-top:.75em}",
  ".comment header{display:flex;flex-wrap:wrap;gap:.5em;font-size:.875em}",
  ".comment-author{font-weight:700}",
  ".comment-body{white-space:pre-wrap;margin-top:.25em}",
  ".comment-form{display:grid;gap:.75em;max-width:40em}",
  ".comment-form label{display:grid;gap:.25em}",
  ".comment-form input,.comment-form textarea{font:inherit;padding:.5em}",
  ".comment-form button{justify-self:start;font:inherit;padding:.5em 1em;cursor:pointer}",
  '.comment-form[aria-busy="true"] button{cursor:progress}',
].join("");

/**
 * The comments under a page: the approved comments and the form. The
 * words are fields with English defaults; the AI words them in the site's
 * language (and the language versions translate them like any module).
 */
export const COMMENT_SECTION: PluginModuleTemplate = {
  name: COMMENT_SECTION_TEMPLATE,
  description:
    "Comments under a page: the approved comments, newest first, and a form visitors comment with. Place one copy on every page that should have comments (a template or layout placement covers many); it shows each page's own comments.",
  kind: "content",
  html,
  css,
  fields: [
    { name: "heading", kind: "text", label: "Heading", default: "Comments" },
    { name: "name_label", kind: "text", label: "Name field label", default: "Your name" },
    { name: "text_label", kind: "text", label: "Comment field label", default: "Your comment" },
    { name: "submit_label", kind: "text", label: "Send button", default: "Send comment" },
    {
      name: "sending_text",
      kind: "text",
      label: "While sending",
      default: "Sending your comment…",
    },
    {
      name: "sent_text",
      kind: "text",
      label: "After sending",
      default: "Thank you. Your comment appears here once it has been approved.",
    },
    {
      name: "error_text",
      kind: "text",
      label: "When sending failed",
      default: "Your comment could not be sent. Please try again.",
    },
  ],
  sources: [APPROVED_COMMENTS_SOURCE.name],
};
