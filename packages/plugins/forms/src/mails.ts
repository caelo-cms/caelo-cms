// SPDX-License-Identifier: MPL-2.0

/**
 * The mails of the forms plugin (epic #1893 part C, docs/dev/mail.md).
 *
 * `new_submission` covers the scope of PR #1848 (#1525): every new message
 * of a form goes to the addresses the Owner set for that form, with
 * everything the visitor sent (marked as visitor input, never in the
 * subject) and the visitor's address as Reply-To, so the team answers from
 * its own mailbox. The live gateway sends it inside the visitor's request;
 * past the team budget (30 an hour by default) the team gets one summary
 * an hour instead, so a flood cannot use up the provider's quota. Staging
 * mails only the site's own accounts.
 *
 * What the mail needs from the plugin's `tables` (wired by package D):
 *
 * - `submissions` (collect): `form_slug`, and `data`, a `fields` column
 *   whose answers the form defines; visitors insert both.
 * - `form_notifications` (adminOnly, without a draft): `form_slug` and
 *   `addresses` (`{ list: "email", max: 5 }`). Who gets visitor data is
 *   the Owner's decision: only an approval-gated write sets it.
 *
 * The Reply-To is the answer the form calls `email`: a form that wants
 * replies names its address field `email` (the forms skill says so).
 */

import type { PluginMails } from "@caelo-cms/plugin-sdk";

/** The forms plugin's declared mails. */
export const formsMails = {
  new_submission: {
    description:
      "Tells the team of a form about each new message, with everything the visitor sent; a reply goes to the visitor.",
    on: { insert: "submissions" },
    to: {
      team: {
        table: "form_notifications",
        match: { form_slug: "form_slug" },
        column: "addresses",
      },
    },
    replyTo: { field: "data.email" },
    rowValues: true,
    template: {
      subject: "New message on {{site.name}}",
      text: [
        "A visitor sent a message through a form on {{site.name}}.",
        "{{visitor_input}}",
        "When the visitor gave an e-mail address, a reply to this mail goes to them.",
      ],
    },
  },
} satisfies PluginMails;
