// SPDX-License-Identifier: MPL-2.0

/**
 * The operations behind form notifications (#1525, `notify.ts` has the
 * why): the Owner's addresses per form, and the worker that mails new
 * submissions.
 */

import {
  type PluginAdminQuery,
  type PluginContextTier1,
  type PluginEmail,
  z,
} from "@caelo-cms/plugin-sdk";
import { FORM_SLUG_RE, type FormFieldDef, MAX_SLUG_LENGTH } from "./contract.js";
import {
  confirmationMail,
  MAX_MAILS_PER_FORM_PER_RUN,
  NOTIFY_READ_LIMIT,
  type NotificationMail,
  newSubmissions,
  notifyRecipients,
  overflowMail,
  type PageLabel,
  submissionMail,
} from "./notify.js";

/** Most forms with addresses a site keeps (every run reads them all). */
const MAX_NOTIFY_FORMS = 500;
/** The one row of the worker's progress (`notify_state.name`). */
const CURSOR = "cursor";

const setNotificationsArgs = z
  .object({
    formSlug: z.string().max(MAX_SLUG_LENGTH).regex(FORM_SLUG_RE, "a form slug"),
    to: notifyRecipients,
  })
  .strict();

interface NotifyRow {
  id: string;
  form_slug: string;
  recipients: string[] | null;
  updated_at: string;
}

interface StateRow {
  id: string;
  name: string;
  cursor_at: string;
}

function adminQueryOf(ctx: PluginContextTier1): PluginAdminQuery {
  if (!ctx.adminQuery) {
    throw new Error(
      "forms: the cms_admin_schema grant is missing, so notifications cannot be kept",
    );
  }
  return ctx.adminQuery;
}

function emailOf(ctx: PluginContextTier1): PluginEmail {
  if (!ctx.email) {
    throw new Error("forms: the email grant is missing, so no notification can be sent");
  }
  return ctx.email;
}

async function siteName(ctx: PluginContextTier1): Promise<string | null> {
  if (!ctx.cms) return null;
  const r = await ctx.cms.call<
    Record<string, never>,
    { defaults: { siteName: string | null } | null }
  >("site_defaults.get", {});
  return r.defaults?.siteName ?? null;
}

/** The addresses of every form that has some, by slug. */
export async function notificationsBySlug(
  q: PluginAdminQuery,
): Promise<Map<string, readonly string[]>> {
  const rows = await q.list<"notify_settings", NotifyRow>("notify_settings", {
    orderBy: "form_slug",
    limit: MAX_NOTIFY_FORMS,
  });
  return new Map(
    rows
      .filter((r) => Array.isArray(r.recipients) && r.recipients.length > 0)
      .map((r) => [r.form_slug, r.recipients as string[]]),
  );
}

async function sendAll(
  email: PluginEmail,
  to: readonly string[],
  mail: NotificationMail,
): Promise<void> {
  for (const address of to) {
    await email.send({
      to: address,
      subject: mail.subject,
      html: mail.html,
      ...(mail.replyTo ? { replyTo: mail.replyTo } : {}),
    });
  }
}

/**
 * `set_notifications`: the addresses that get every message of one form;
 * an empty list turns its mail off. Each new address gets a confirmation
 * mail first: a missing or broken transport refuses here, before an
 * enquiry depends on it, and nothing is saved then.
 */
export async function setNotifications(ctx: PluginContextTier1, args: unknown) {
  const input = setNotificationsArgs.parse(args);
  const q = adminQueryOf(ctx);
  const [known] = await q.list<"notify_settings", NotifyRow>("notify_settings", {
    form_slug: input.formSlug,
    limit: 1,
  });
  const before = new Set(known?.recipients ?? []);
  const added = input.to.filter((a) => !before.has(a));
  if (added.length > 0) {
    const email = emailOf(ctx);
    const mail = confirmationMail({ siteName: await siteName(ctx), formSlug: input.formSlug });
    try {
      await sendAll(email, added, mail);
    } catch (e) {
      throw new Error(
        `set_form_notifications: the confirmation mail could not be sent, so the addresses were not saved — ${(e as Error).message}`,
      );
    }
  }
  if (input.to.length === 0) {
    if (known) await q.delete("notify_settings", known.id);
  } else {
    await q.upsert(
      "notify_settings",
      { form_slug: input.formSlug },
      { recipients: input.to, updated_at: new Date().toISOString() },
    );
  }
  return {
    formSlug: input.formSlug,
    to: input.to,
    confirmed: added,
    note:
      input.to.length === 0
        ? "No mail is sent for this form any more."
        : "Every new message of this form is mailed to these addresses within minutes (live site only), with the visitor's address as Reply-To.",
  };
}

/**
 * The worker: mail the submissions that arrived since the last run, then
 * move the cursor past them. A send that fails leaves the cursor at the
 * last submission mailed in full and fails the run loudly; the next run
 * starts after it. The first run with an address only sets the cursor, so
 * turning mail on never mails the inbox's history, and a site where no
 * form mails anyone reads no inbox at all.
 */
export async function runNotifications(ctx: PluginContextTier1) {
  const q = adminQueryOf(ctx);
  const recipients = await notificationsBySlug(q);
  const [state] = await q.list<"notify_state", StateRow>("notify_state", {
    name: CURSOR,
    limit: 1,
  });
  // No form mails anyone: read no inbox, and drop the cursor so the run
  // after the next address is set starts from then, not from the history.
  if (recipients.size === 0) {
    if (state) await q.delete("notify_state", state.id);
    return { mailed: 0, idle: true };
  }
  const moveCursor = (at: Date) =>
    q.upsert("notify_state", { name: CURSOR }, { cursor_at: at.toISOString() });
  if (!state) {
    // Start after the newest message there is, by the database's clock
    // (the one submissions are stamped with), never the admin's.
    const [latest] = await ctx.query.list<"form_submissions", { submitted_at: string }>(
      "form_submissions",
      { orderBy: "submitted_at", orderDir: "desc", limit: 1 },
    );
    await moveCursor(latest ? new Date(latest.submitted_at) : new Date(0));
    return { mailed: 0, started: true };
  }
  const cursor = new Date(state.cursor_at);
  const rows = await ctx.query.list<"form_submissions", unknown>("form_submissions", {
    orderBy: "submitted_at",
    orderDir: "desc",
    limit: NOTIFY_READ_LIMIT,
  });
  const { ordered, newest, malformed } = newSubmissions(rows, cursor);
  if (!newest) return { mailed: 0, malformed };

  const wanted = ordered.filter((s) => recipients.has(s.form_slug));
  if (wanted.length === 0) {
    await moveCursor(newest);
    return { mailed: 0, malformed };
  }

  const email = emailOf(ctx);
  const forms = new Map(
    (
      await q.list<"forms", { slug: string; schema_json: { fields: FormFieldDef[] } | null }>(
        "forms",
        { orderBy: "slug", limit: MAX_NOTIFY_FORMS },
      )
    ).map((f) => [f.slug, f.schema_json?.fields]),
  );
  const pageIds = [
    ...new Set(wanted.map((s) => s.page_id ?? "").filter((id) => /^[0-9a-f-]{36}$/i.test(id))),
  ];
  const pages = new Map<string, PageLabel>();
  if (pageIds.length > 0 && ctx.cms) {
    const r = await ctx.cms.call<
      { pageIds: string[] },
      { pages: { id: string; title: string; currentPath: string }[] }
    >("pages.list", { pageIds });
    for (const p of r.pages) pages.set(p.id, { title: p.title, path: p.currentPath });
  }
  const site = await siteName(ctx);

  // In the order they arrived, so a failed send can stop the cursor right
  // before the first message not handled in full: everything older was.
  let mailed = 0;
  const sent = new Map<string, number>();
  const overflow = new Map<string, { count: number; first: Date }>();
  for (const s of wanted) {
    const to = recipients.get(s.form_slug) ?? [];
    const count = sent.get(s.form_slug) ?? 0;
    if (count >= MAX_MAILS_PER_FORM_PER_RUN) {
      const o = overflow.get(s.form_slug);
      overflow.set(s.form_slug, { count: (o?.count ?? 0) + 1, first: o?.first ?? s.submitted_at });
      continue;
    }
    const mail = submissionMail({
      siteName: site,
      submission: s,
      fields: forms.get(s.form_slug),
      page: pages.get(s.page_id ?? ""),
    });
    try {
      await sendAll(email, to, mail);
    } catch (e) {
      const firstSummed = Math.min(...[...overflow.values()].map((o) => o.first.getTime()));
      const stop = Math.min(s.submitted_at.getTime(), firstSummed) - 1;
      if (stop > cursor.getTime()) await moveCursor(new Date(stop));
      throw new Error(
        `forms notifications: the mail about a message of form "${s.form_slug}" could not be sent; it is retried on the next run — ${(e as Error).message}`,
      );
    }
    sent.set(s.form_slug, count + 1);
    mailed += 1;
  }
  let summed = 0;
  for (const [slug, o] of overflow) {
    try {
      await sendAll(
        email,
        recipients.get(slug) ?? [],
        overflowMail({ siteName: site, formSlug: slug, count: o.count }),
      );
    } catch (e) {
      // The single mails went out; only the summed-up messages are retried.
      const firstSummed = Math.min(...[...overflow.values()].map((x) => x.first.getTime()));
      await moveCursor(new Date(firstSummed - 1));
      throw new Error(
        `forms notifications: the summary mail of form "${slug}" could not be sent; it is retried on the next run — ${(e as Error).message}`,
      );
    }
    summed += o.count;
  }
  await moveCursor(newest);
  return { mailed, summed, malformed };
}
