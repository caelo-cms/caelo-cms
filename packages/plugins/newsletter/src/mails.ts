// SPDX-License-Identifier: MPL-2.0

/**
 * The mails of the newsletter plugin (epic #1893 part C, docs/dev/mail.md).
 *
 * - `confirm_subscription`: the double opt-in. The `subscribe` operation
 *   runs the double-opt-in block, which sends it with the confirmation
 *   token (also when the address signed up before and its link is still
 *   valid); the gateway's hook leaves a block's mails to the block.
 * - `campaign`: one approved campaign, sent by the admin once per
 *   subscriber (`ctx.email.send({ mail: "campaign", to, values,
 *   unsubscribeRecipientId })`), with the subscriber's signed unsubscribe
 *   link and the one-click headers (RFC 8058). The body is the approved
 *   HTML slot; the text part is made from it.
 *
 * What the mails need from the plugin (wired by package D): the public
 * write operations `subscribe` (input `email`) and `confirm` (input
 * `token`), `mailUnsubscribe: { operation: "unsubscribe" }`, and
 * `requires: ["email"]` with the `email` capability.
 */

import type { PluginMails } from "@caelo-cms/plugin-sdk";

/** The newsletter plugin's declared mails. */
export const newsletterMails = {
  confirm_subscription: {
    description:
      "Asks the visitor who signed up to confirm the address (double opt-in); without it they get no newsletter.",
    on: { operation: "subscribe" },
    to: { request: "email" },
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
