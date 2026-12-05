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
 * What the mail reads of the plugin's tables (`tables.ts`):
 *
 * - `form_submissions` (collect): `form_slug`, and `data`, a `fields`
 *   column whose answers the form defines; visitors insert both.
 * - `form_notifications` (admin only, without a draft): `form_slug` and
 *   `addresses`. Who gets visitor data is a person's decision: the table
 *   is declared `writes: "approved"`, so the host takes a write only from
 *   an approved call or the plugin's admin page (`notifications.ts`).
 * - `forms.mail_answers`: whether the mail carries the answers. The form's
 *   markup says so (`data-form-mail="answers"`, `contract.ts`) and
 *   `save_forms` stores it, so it is draft state like the form itself.
 *   Without it the mail says that a message arrived, and the answers stay
 *   in Caelo.
 *
 * The Reply-To is the answer the form calls `email`: a form that wants
 * replies names its address field `email` (the forms skill says so).
 */

import type { PluginMails } from "@caelo-cms/plugin-sdk";

/** The forms plugin's declared mails. */
export const formsMails = {
  new_submission: {
    description:
      "Tells the team of a form about each new message, with the answers when the form says so; a reply goes to the visitor.",
    on: { insert: "form_submissions" },
    to: {
      team: {
        table: "form_notifications",
        match: { form_slug: "form_slug" },
        column: "addresses",
      },
    },
    replyTo: { field: "data.email" },
    rowValues: {
      switch: { table: "forms", match: { slug: "form_slug" }, column: "mail_answers" },
    },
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
