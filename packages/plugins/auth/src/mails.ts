// SPDX-License-Identifier: MPL-2.0

/**
 * The mails of the auth plugin (epic #1893 part C, docs/dev/mail.md).
 *
 * All three belong to the visitor-login core blocks: the block of the
 * operation decides whether a mail goes out and names it with the address
 * and the token its link carries (`PUBLIC_BLOCK_TABLE_CONTRACTS`); the
 * gateway's mail hook sends it. So each is declared `on: { send: true }`
 * and `to: { recipient: true }`, under the name the block uses:
 *
 * - `verify_email`: after `signup` with a new or an unconfirmed address,
 *   the confirmation link (the page asks for the password signed up with).
 * - `signup_existing_account`: after `signup` with an address that has a
 *   confirmed account. The sign-up answers the same either way, so the
 *   mail is how the owner of the address learns of it.
 * - `password_reset`: after `request_password_reset` for a known address,
 *   a link that works once, for one hour.
 *
 * What the mails need from the plugin (wired by package D): the public
 * write operations `signup` (block `visitor-auth.signup`) and
 * `request_password_reset` (block `visitor-auth.request-password-reset`),
 * the link targets `verify_email` (input `token`, `password`) and
 * `reset_password` (input `token`, `newPassword`), and `requires:
 * ["email"]` with the `email` capability and its daily cap.
 */

import type { PluginMails } from "@caelo-cms/plugin-sdk";

const BUTTON =
  "display:inline-block;padding:10px 18px;background:#111111;color:#ffffff;text-decoration:none;border-radius:4px";

/** The auth plugin's declared mails. */
export const authMails = {
  verify_email: {
    description: "Asks a new account's owner to confirm the e-mail address before they can log in.",
    on: { send: true },
    to: { recipient: true },
    link: {
      operation: "verify_email",
      label: "Confirm e-mail address",
      done: "Your e-mail address is confirmed. You can log in now.",
      fields: [{ name: "password", label: "The password you signed up with", type: "password" }],
    },
    template: {
      subject: "Confirm your e-mail address",
      text: [
        "Please confirm your e-mail address to finish creating your account on {{site.name}}: {{link.url}}",
        "If you did not sign up, ignore this mail: without the confirmation nobody can use the account.",
      ],
      html: `<p>Please confirm your e-mail address to finish creating your account on {{site.name}}.</p><p><a href="{{link.url}}" style="${BUTTON}">Confirm e-mail address</a></p><p>If you did not sign up, ignore this mail: without the confirmation nobody can use the account.</p>`,
    },
  },
  signup_existing_account: {
    description:
      "Tells the owner of an address that someone tried to sign up with it again, which already has an account.",
    on: { send: true },
    to: { recipient: true },
    template: {
      subject: "You already have an account",
      text: [
        "Someone tried to create an account on {{site.name}} with this e-mail address, which already has one.",
        "If it was you, log in with your password, or reset it if you no longer know it. If not, you can ignore this mail.",
      ],
    },
  },
  password_reset: {
    description:
      "Sends a link to set a new password, valid once for one hour, to an account's address.",
    on: { send: true },
    to: { recipient: true },
    link: {
      operation: "reset_password",
      label: "Set a new password",
      done: "Your password is changed. You can log in with it now.",
      fields: [{ name: "newPassword", label: "New password", type: "password" }],
    },
    template: {
      subject: "Reset your password",
      text: [
        "Someone asked to reset the password of the account on {{site.name}} with this e-mail address. The link works once, for one hour: {{link.url}}",
        "If it was not you, ignore this mail: your password stays as it is.",
      ],
      html: `<p>Someone asked to reset the password of the account on {{site.name}} with this e-mail address. The link works once, for one hour.</p><p><a href="{{link.url}}" style="${BUTTON}">Set a new password</a></p><p>If it was not you, ignore this mail: your password stays as it is.</p>`,
    },
  },
} satisfies PluginMails;
