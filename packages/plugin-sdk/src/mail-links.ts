// SPDX-License-Identifier: MPL-2.0

/**
 * The links in a plugin's mails and the shapes a mail carries: the
 * confirmation page a declared mail's `link` opens, and the unsubscribe
 * link of a mail to a list's recipients (`mailUnsubscribe`, #1432).
 *
 * A link opens the gateway's confirmation page
 * (`/api/_caelo/mail-link/<slug>/<operation>?token=…`), which asks the
 * recipient to click (plus the declared `fields`, e.g. a new password)
 * and then calls the public operation with `{ token, …fields }`. A GET
 * never changes anything, so a mail scanner that opens links confirms
 * nothing. The host signs every token (docs/dev/mail.md).
 *
 * A mail to a list's recipients (a newsletter campaign, `to: { recipient:
 * true }`) carries an unsubscribe link of its own: the host signs a token
 * per recipient, puts it in the footer link and in the `List-Unsubscribe`
 * headers, and a recipient leaves with the page's button or with their
 * mail client's one-click POST (RFC 8058).
 *
 * @example
 * ```ts
 * definePlugin({
 *   slug: "newsletter", requires: ["email"], requestedCapabilities: ["email"],
 *   mailUnsubscribe: { operation: "unsubscribe", label: "Unsubscribe", done: "You are unsubscribed." },
 *   // …the campaign mail, declared in `mails` with `to: { recipient: true }`
 * });
 * ```
 */

import { z } from "zod";

/** A mail's name in `mails`. */
export const MAIL_TEMPLATE_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** A token a mail link may carry (its query string). */
export const MAIL_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** One recipient address: no list, no header, no display name. */
export const MAIL_RECIPIENT_RE =
  /^[^\s@<>",;:\\()[\]]+@[^\s@<>",;:\\()[\]]+\.[^\s@<>",;:\\()[\]]+$/;

/** The longest recipient address (RFC 5321 path limit). */
export const MAIL_RECIPIENT_MAX = 254;

const fieldName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);

/** A field the confirmation page asks for before it calls the operation. */
export const mailLinkField = z
  .object({
    /** The operation's input key the value is sent as. */
    name: fieldName,
    label: z.string().min(1).max(80),
    /** Only passwords: anything else would be content the visitor writes. */
    type: z.literal("password"),
  })
  .strict();

/** The link of a mail: what the recipient confirms. */
export const mailTemplateLink = z
  .object({
    /** A public `write` operation of the plugin whose input takes `token`. */
    operation: z.string().regex(/^[a-z_][a-z0-9_]{0,119}$/),
    /** The link text in the mail and the button on the confirmation page. */
    label: z.string().min(1).max(80),
    /** What the confirmation page says once the operation succeeded. */
    done: z.string().min(1).max(200),
    fields: z
      .array(mailLinkField)
      .max(4)
      .refine(
        (fs) => new Set(fs.map((f) => f.name)).size === fs.length,
        "each field name may appear once",
      )
      // The page sends the mail's token as `token`: a field of that name
      // would replace it with what the visitor types.
      .refine((fs) => fs.every((f) => f.name !== "token"), 'a field may not be named "token"')
      .optional(),
  })
  .strict();

/**
 * #1432 — the unsubscribe link of a plugin's mails to a list's recipients.
 * The same page as a mail's link, but never with fields: a mail client's
 * one-click POST sends the token and nothing else.
 */
export const mailUnsubscribeLink = z
  .object({
    /** A public `write` operation of the plugin whose only required input is `token`. */
    operation: z.string().regex(/^[a-z_][a-z0-9_]{0,119}$/),
    /** The button on the page. */
    label: z.string().min(1).max(80),
    /** What the page says once the operation succeeded. */
    done: z.string().min(1).max(200),
  })
  .strict();

/** The unsubscribe link of a plugin's mails to a list's recipients. */
export type PluginMailUnsubscribe = z.infer<typeof mailUnsubscribeLink>;

/** A signed unsubscribe token: the recipient's UUID, `_`, its signature. */
export const MAIL_UNSUBSCRIBE_TOKEN_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/;

/**
 * The recipient id a signed unsubscribe token names, or null when `token`
 * has another shape. Parses only: the host checked the signature before
 * the plugin's operation runs.
 */
export function mailUnsubscribeRecipient(token: string): string | null {
  return MAIL_UNSUBSCRIBE_TOKEN_RE.test(token) ? token.slice(0, 36) : null;
}

/**
 * The manifest checks of the unsubscribe link: the plugin says it needs a
 * transport, and the link targets one of its public write operations that
 * requires the token and nothing else, because a mail client's one-click
 * POST has nothing else to send.
 */
export function checkMailUnsubscribe(
  m: {
    readonly mailUnsubscribe?: PluginMailUnsubscribe;
    readonly requires?: ReadonlyArray<string>;
    readonly requestedCapabilities?: ReadonlyArray<string>;
    readonly publicOperations?: ReadonlyArray<{
      readonly name: string;
      readonly kind: string;
      readonly inputJsonSchema: Record<string, unknown>;
    }>;
  },
  addIssue: (path: (string | number)[], message: string) => void,
): void {
  const link = m.mailUnsubscribe;
  if (!link) return;
  const path = ["mailUnsubscribe"];
  if (!(m.requires ?? []).includes("email")) {
    addIssue(path, 'a plugin with an unsubscribe link must declare requires: ["email"]');
  }
  if (!(m.requestedCapabilities ?? []).includes("email")) {
    addIssue(path, 'a plugin with an unsubscribe link must request the "email" capability');
  }
  const op = (m.publicOperations ?? []).find((o) => o.name === link.operation);
  if (op?.kind !== "write") {
    addIssue(
      [...path, "operation"],
      `the unsubscribe link must target a public write operation; "${link.operation}" is none`,
    );
    return;
  }
  const props = (op.inputJsonSchema.properties ?? {}) as Record<string, unknown>;
  const required = Array.isArray(op.inputJsonSchema.required)
    ? (op.inputJsonSchema.required as string[])
    : [];
  if (required.length !== 1 || required[0] !== "token" || !("token" in props)) {
    addIssue(
      path,
      `public operation "${op.name}" must require "token" and nothing else: a mail client's one-click POST sends only the token`,
    );
  }
}

/**
 * The gateway path of a mail link's confirmation page. The sender puts
 * the environment's host in front of it; the token is the query.
 */
export function mailLinkPath(slug: string, operation: string): string {
  return `/api/_caelo/mail-link/${slug}/${operation}`;
}
