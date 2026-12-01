// SPDX-License-Identifier: MPL-2.0

/**
 * Mail about new form submissions (#1525): every message a visitor sends
 * through a form, mailed to the addresses the Owner set for that form,
 * with the visitor's address as Reply-To so the team answers from its
 * own mailbox.
 *
 * ## Who decides who gets mail
 *
 * Visitor data leaves the site with every notification, so the addresses
 * are the Owner's decision: the panel (settings.write) or the AI's
 * `set_form_notifications`, which pauses for the Owner's approval in the
 * chat. A confirmation mail goes to each address when it is set, which
 * also proves the transport works before the first enquiry depends on it.
 * The addresses stay in private storage; nothing of them is published to
 * the gateway.
 *
 * ## The path
 *
 * A submission is a gateway write into the public inbox, which the change
 * journal does not see, so a worker reads it: on every scheduler tick it
 * takes the submissions newer than its cursor (private storage) on the
 * live database, mails each one of a form with addresses, and moves the
 * cursor past what it mailed. Staging submissions are never mailed: they
 * are test data, and staging mails only the team (docs/dev/mail-outbox.md).
 *
 * ## The inbox is attacker-writable
 *
 * cms_public is assumed compromised (docs/dev/public-admin-boundary.md),
 * so a submission row chooses nothing but the text it carries: each row
 * is parsed here (a malformed one is skipped and counted), every value is
 * HTML-escaped into the mail, the subject holds no visitor text, the
 * recipients come from cms_admin, and Reply-To is set only from a value of
 * a field the registered form declares as `email` that is one address. A
 * flood is bounded: at most {@link MAX_MAILS_PER_FORM_PER_RUN} mails per
 * form and run, the rest summed up in one mail that points to the inbox.
 */

import { escapeHtml } from "@caelo-cms/plugin-component-kit";
import { isEmailAddress, z } from "@caelo-cms/plugin-sdk";
import type { FormFieldDef } from "./contract.js";

/** Most addresses one form mails. */
export const MAX_NOTIFY_RECIPIENTS = 5;
/** Most single mails one form sends per run; the rest are summed up in one mail. */
export const MAX_MAILS_PER_FORM_PER_RUN = 20;
/** Most submissions one run reads (newest first). */
export const NOTIFY_READ_LIMIT = 200;
/** Longest value shown in a mail; the inbox keeps all of it. */
const MAX_SHOWN_VALUE = 5_000;

/** One address as the Owner enters it, normalised to lower case. */
export const notifyAddress = z
  .string()
  .trim()
  .max(254)
  .transform((s) => s.toLowerCase())
  .refine(isEmailAddress, "not one email address");

/**
 * The addresses of one form: a list from the AI, or the text of the
 * panel's field (separated by commas, semicolons, spaces or new lines).
 * Empty turns the form's mail off.
 */
export const notifyRecipients = z
  .union([z.array(z.string().max(254)).max(MAX_NOTIFY_RECIPIENTS), z.string().max(2_000)])
  .transform((v) => (typeof v === "string" ? v.split(/[\s,;]+/).filter(Boolean) : v))
  .pipe(z.array(notifyAddress).max(MAX_NOTIFY_RECIPIENTS))
  .transform((list) => [...new Set(list)]);

/** A submission as the inbox holds it: untrusted, parsed before use. */
export const untrustedSubmission = z.object({
  id: z.string().uuid(),
  form_slug: z.string().min(1).max(120),
  page_id: z.string().max(200).nullable().optional(),
  data: z.record(
    z.string().min(1).max(64),
    z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]),
  ),
  status: z.enum(["new", "read", "archived", "spam"]),
  submitted_at: z.union([z.string(), z.date()]).transform((v) => new Date(v)),
});
export type UntrustedSubmission = z.infer<typeof untrustedSubmission>;

/** One mail, ready for `ctx.email.send` (once per recipient). */
export interface NotificationMail {
  readonly subject: string;
  readonly html: string;
  readonly replyTo?: string;
}

/** Where a submission came from, as the mail names it. */
export interface PageLabel {
  readonly title: string;
  readonly path: string;
}

function shown(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "yes" : "no";
  const text = String(value);
  return text.length > MAX_SHOWN_VALUE ? `${text.slice(0, MAX_SHOWN_VALUE)} …` : text;
}

/** Text as HTML: escaped, its line breaks kept. */
function textHtml(value: string): string {
  return escapeHtml(value).replaceAll("\r\n", "\n").replaceAll("\n", "<br>");
}

function siteLabel(siteName: string | null): string {
  return siteName?.trim() ? siteName.trim() : "your website";
}

/**
 * The visitor's address for Reply-To: the value of the first field the
 * registered form declares as `email`, when it is one address. `undefined`
 * when the form has none or the visitor left it empty.
 */
export function replyToOf(
  data: Readonly<Record<string, unknown>>,
  fields: readonly FormFieldDef[] | undefined,
): string | undefined {
  for (const f of fields ?? []) {
    if (f.type !== "email") continue;
    const v = data[f.name];
    if (typeof v === "string" && isEmailAddress(v.trim())) return v.trim();
  }
  return undefined;
}

/**
 * The mail about one submission: every field the visitor sent, in the
 * form's order (fields the form no longer declares after them), the page
 * it came from and when.
 */
export function submissionMail(args: {
  siteName: string | null;
  submission: UntrustedSubmission;
  fields: readonly FormFieldDef[] | undefined;
  page: PageLabel | undefined;
}): NotificationMail {
  const { submission, fields, page } = args;
  const site = siteLabel(args.siteName);
  const order = [
    ...(fields ?? []).map((f) => f.name).filter((n) => n in submission.data),
    ...Object.keys(submission.data).filter((n) => !(fields ?? []).some((f) => f.name === n)),
  ];
  const rows = order
    .map(
      (name) =>
        `<tr><th align="left" valign="top" style="padding:4px 12px 4px 0">${escapeHtml(name)}</th>` +
        `<td style="padding:4px 0">${textHtml(shown(submission.data[name]))}</td></tr>`,
    )
    .join("");
  const where = page
    ? `${escapeHtml(page.title)} (${escapeHtml(page.path)})`
    : "a page that is no longer on the site";
  const replyTo = replyToOf(submission.data, fields);
  const html =
    `<p>A visitor sent the form <strong>${escapeHtml(submission.form_slug)}</strong> on ${escapeHtml(site)}.</p>` +
    `<table cellspacing="0" cellpadding="0">${rows}</table>` +
    `<p style="color:#555">Page: ${where}<br>Sent: ${escapeHtml(submission.submitted_at.toISOString())}</p>` +
    `<p style="color:#555">${replyTo ? "Reply to this mail to answer the visitor. " : ""}The message is also in Caelo under Plugins → Form submissions.</p>`;
  return {
    subject: `New message from the form "${submission.form_slug}" on ${site}`,
    html,
    ...(replyTo ? { replyTo } : {}),
  };
}

/** The one mail that stands for the submissions past {@link MAX_MAILS_PER_FORM_PER_RUN}. */
export function overflowMail(args: {
  siteName: string | null;
  formSlug: string;
  count: number;
}): NotificationMail {
  const site = siteLabel(args.siteName);
  return {
    subject: `${args.count} more messages from the form "${args.formSlug}" on ${site}`,
    html:
      `<p>${args.count} more visitors sent the form <strong>${escapeHtml(args.formSlug)}</strong> on ${escapeHtml(site)} since the last mail. ` +
      `They are not mailed one by one, so a flood of messages cannot fill your mailbox.</p>` +
      "<p>Read them in Caelo under Plugins → Form submissions.</p>",
  };
}

/** The mail each address gets when the Owner sets it. */
export function confirmationMail(args: {
  siteName: string | null;
  formSlug: string;
}): NotificationMail {
  const site = siteLabel(args.siteName);
  return {
    subject: `You will receive the messages of the form "${args.formSlug}" on ${site}`,
    html:
      `<p>This address now receives every message visitors send through the form <strong>${escapeHtml(args.formSlug)}</strong> on ${escapeHtml(site)}, within minutes of sending.</p>` +
      "<p>The site's Owner can change or remove the addresses in Caelo under Plugins → Form submissions.</p>",
  };
}

/** The submissions after `cursor`, in the order they arrived (spam left out). */
export function newSubmissions(
  rows: readonly unknown[],
  cursor: Date,
): { ordered: UntrustedSubmission[]; newest: Date | null; malformed: number } {
  let newest: Date | null = null;
  let malformed = 0;
  const parsed: UntrustedSubmission[] = [];
  for (const raw of rows) {
    const r = untrustedSubmission.safeParse(raw);
    if (!r.success || Number.isNaN(r.data.submitted_at.getTime())) {
      malformed += 1;
      continue;
    }
    if (r.data.submitted_at.getTime() <= cursor.getTime()) continue;
    if (!newest || r.data.submitted_at > newest) newest = r.data.submitted_at;
    if (r.data.status === "spam") continue;
    parsed.push(r.data);
  }
  parsed.sort((a, b) => a.submitted_at.getTime() - b.submitted_at.getTime());
  return { ordered: parsed, newest, malformed };
}
