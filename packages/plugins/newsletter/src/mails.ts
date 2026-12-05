// SPDX-License-Identifier: MPL-2.0

/**
 * The mails of the newsletter plugin (epic #1893 part C, docs/dev/mail.md).
 *
 * - `confirm_subscription`: the double opt-in. The `subscribe` operation
 *   runs the double-opt-in block with `options.mail:
 *   "confirm_subscription"`; the block names the mail with the address and
 *   the new confirmation token (also when the address signed up before
 *   and is not confirmed yet), and the gateway's mail hook sends it. A
 *   block's mail is declared `on: { send: true }` and `to: { recipient:
 *   true }`.
 * - `campaign`: one approved campaign, sent by the admin once per
 *   subscriber (`ctx.email.send({ mail: "campaign", to, values,
 *   unsubscribeRecipientId })`), with the subscriber's signed unsubscribe
 *   link and the one-click headers (RFC 8058). The body is the approved
 *   HTML slot; the text part is made from it.
 *
 * What the mails need from the plugin (wired by package D): the public
 * write operations `subscribe` (input `email`, block
 * `double-opt-in.subscribe`) and `confirm` (input `token`, block
 * `double-opt-in.confirm`), `mailUnsubscribe: { operation: "unsubscribe" }`,
 * and `requires: ["email"]` with the `email` capability and its daily cap.
 */

import type { PluginMails } from "@caelo-cms/plugin-sdk";

/** The newsletter plugin's declared mails. */
export const newsletterMails = {
  confirm_subscription: {
    description:
      "Asks the visitor who signed up to confirm the address (double opt-in); without it they get no newsletter.",
    on: { send: true },
    to: { recipient: true },
    link: {
      operation: "confirm",
      label: "Confirm subscription",
      done: "Thank you, your subscription is confirmed.",
    },
    template: {
      subject: "Confirm your newsletter subscription",
      text: [
        "Please confirm that you want to receive the newsletter of {{site.name}}: {{link.url}}",
        "If you did not sign up, ignore this mail: without your confirmation you will not get any newsletter.",
      ],
      html: '<p>Please confirm that you want to receive the newsletter of {{site.name}}.</p><p><a href="{{link.url}}" style="display:inline-block;padding:10px 18px;background:#111111;color:#ffffff;text-decoration:none;border-radius:4px">Confirm subscription</a></p><p>If you did not sign up, ignore this mail: without your confirmation you will not get any newsletter.</p>',
    },
  },
  campaign: {
    description:
      "One newsletter campaign the Owner approved, sent to each confirmed subscriber with their unsubscribe link.",
    on: { send: true },
    to: { recipient: true },
    values: {
      subject: { label: "Subject", maxLength: 200 },
      body: { label: "Body", maxLength: 100_000, html: true },
    },
    template: {
      subject: "{{values.subject}}",
      text: [
        "{{values.body}}",
        "You get this mail because you subscribed to the newsletter of {{site.name}}. Unsubscribe: {{mail.unsubscribe_url}}",
      ],
      html: '{{values.body}}<p style="font-size:12px;color:#666666">You get this mail because you subscribed to the newsletter of {{site.name}}. <a href="{{mail.unsubscribe_url}}" style="color:#666666">Unsubscribe</a></p>',
    },
  },
} satisfies PluginMails;
