// SPDX-License-Identifier: MPL-2.0

/**
 * The operations behind form notifications (#1525, `notify.ts` has the
 * why): the Owner's addresses per form, and the worker that mails new
 * submissions.
 *
 * ## The worker's promise
 *
 * Every message of a form with addresses is mailed to each of them once,
 * or counted into a summary when the hour's budget is spent; none is lost
 * and none is mailed twice to the same address. That takes three pieces
 * of state, all in private storage:
 *   - per form, the inbox position its mail starts after (`baseline`),
 *     set when its first address is: the history is never mailed, also
 *     when another form's mail has been running for months;
 *   - one inbox position the worker has read to (`cursor`), with the ids
 *     at its millisecond, because two messages can share one;
 *   - the addresses a message already went to when a send failed half-way
 *     (`partial`), and the summed-up counts not mailed yet (`pending`): a
 *     retry resumes, it does not rewind.
 */

import {
  type PluginAdminQuery,
  type PluginContextTier1,
  type PluginEmail,
  z,
} from "@caelo-cms/plugin-sdk";
import { FORM_SLUG_RE, type FormFieldDef, MAX_SLUG_LENGTH } from "./contract.js";
import {
  advance,
  confirmationMail,
  INBOX_START,
  type InboxPosition,
  inboxPosition,
  isAfter,
  MAX_MESSAGES_PER_HOUR,
  NOTIFY_READ_LIMIT,
  type NotificationMail,
  newSubmissions,
  notifyRecipients,
  overflowMail,
  type PageLabel,
  submissionMail,
  untrustedSubmission,
} from "./notify.js";

/** Most forms with addresses a site keeps (every run reads them all). */
const MAX_NOTIFY_FORMS = 500;
/** The one row of the worker's progress (`notify_state.name`). */
const CURSOR = "cursor";
const HOUR_MS = 60 * 60 * 1000;

const setNotificationsArgs = z
  .object({
    formSlug: z.string().max(MAX_SLUG_LENGTH).regex(FORM_SLUG_RE, "a form slug"),
    to: notifyRecipients,
  })
  .strict();

/** The worker's state as private storage holds it (parsed: a broken row fails loudly). */
const stateRow = z.object({
  id: z.string(),
  cursor: inboxPosition,
  partial: z
    .object({ id: z.string(), sent: z.array(z.string()).max(20) })
    .strict()
    .nullable(),
  pending: z.record(
    z.string(),
    z.object({ count: z.number().int().min(0), atLeast: z.boolean() }).strict(),
  ),
  hour_start: z.union([z.string(), z.date()]).transform((v) => new Date(v).getTime()),
  hour_count: z.number().int().min(0),
});
type StateRow = z.infer<typeof stateRow>;

interface NotifyRow {
  id: string;
  form_slug: string;
  recipients: string[] | null;
  baseline: InboxPosition | null;
}

/** One form's mail: where it goes and where it starts. */
export interface FormNotification {
  readonly to: readonly string[];
  readonly baseline: InboxPosition;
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

/** Every form that mails someone, by slug. */
export async function notificationsBySlug(
  q: PluginAdminQuery,
): Promise<Map<string, FormNotification>> {
  const rows = await q.list<"notify_settings", NotifyRow>("notify_settings", {
    orderBy: "form_slug",
    limit: MAX_NOTIFY_FORMS,
  });
  const out = new Map<string, FormNotification>();
  for (const r of rows) {
    if (!Array.isArray(r.recipients) || r.recipients.length === 0) continue;
    const baseline = inboxPosition.safeParse(r.baseline);
    out.set(r.form_slug, {
      to: r.recipients,
      baseline: baseline.success ? baseline.data : INBOX_START,
    });
  }
  return out;
}

/** Remove the addresses of forms that are deleted (`delete_forms`). */
export async function clearNotifications(
  q: PluginAdminQuery,
  slugs: readonly string[],
): Promise<void> {
  for (const slug of slugs) {
    const rows = await q.list<"notify_settings", NotifyRow>("notify_settings", {
      form_slug: slug,
      limit: 1,
    });
    for (const r of rows) await q.delete("notify_settings", r.id);
  }
}

/** The inbox position right after the newest message there is (of one form, or of all). */
async function newestPosition(ctx: PluginContextTier1, formSlug?: string): Promise<InboxPosition> {
  const rows = await ctx.query.list<"form_submissions", unknown>("form_submissions", {
    ...(formSlug ? { form_slug: formSlug } : {}),
    orderBy: "submitted_at",
    orderDir: "desc",
    limit: 1,
  });
  const latest = untrustedSubmission.safeParse(rows[0]);
  return latest.success ? advance(INBOX_START, latest.data) : INBOX_START;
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
 * `set_notifications`: the addresses that get every message of one
 * registered form; an empty list turns its mail off. Each new address gets
 * a confirmation mail first: a missing or broken transport refuses here,
 * before an enquiry depends on it, and nothing is saved then. Turning mail
 * on starts after the form's newest message, so its history is not mailed.
 */
export async function setNotifications(ctx: PluginContextTier1, args: unknown) {
  const input = setNotificationsArgs.parse(args);
  const q = adminQueryOf(ctx);
  const [known] = await q.list<"notify_settings", NotifyRow>("notify_settings", {
    form_slug: input.formSlug,
    limit: 1,
  });
  if (input.to.length === 0) {
    if (known) await q.delete("notify_settings", known.id);
    return { formSlug: input.formSlug, to: [], note: "No mail is sent for this form any more." };
  }
  const [form] = await q.list<"forms", { slug: string }>("forms", {
    slug: input.formSlug,
    limit: 1,
  });
  if (!form) {
    throw new Error(
      `set_form_notifications: the site has no registered form "${input.formSlug}" — list_forms shows the forms; a new form needs save_forms and a Stage first. Nothing was sent or saved.`,
    );
  }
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
  const running = before.size > 0 ? inboxPosition.safeParse(known?.baseline) : null;
  const baseline = running?.success ? running.data : await newestPosition(ctx, input.formSlug);
  await q.upsert(
    "notify_settings",
    { form_slug: input.formSlug },
    { recipients: input.to, baseline, updated_at: new Date().toISOString() },
  );
  return {
    formSlug: input.formSlug,
    to: input.to,
    confirmed: added,
    note: "Every new message of this form is mailed to these addresses within minutes (live site only), with the visitor's address as Reply-To.",
  };
}

/**
 * The worker: mail what arrived since the last run, in arrival order,
 * within the hour's budget; sum up the rest per form. See the file
 * comment for what it promises and how a failed send resumes.
 */
export async function runNotifications(ctx: PluginContextTier1) {
  const q = adminQueryOf(ctx);
  const settings = await notificationsBySlug(q);
  const [raw] = await q.list<"notify_state", Record<string, unknown>>("notify_state", {
    name: CURSOR,
    limit: 1,
  });
  // No form mails anyone: read no inbox, and drop the state, so the next
  // address starts from its own form's newest message.
  if (settings.size === 0) {
    if (raw) await q.delete("notify_state", String(raw.id));
    return { mailed: 0, idle: true };
  }
  const now = Date.now();
  const save = (s: Omit<StateRow, "id">) =>
    q.upsert(
      "notify_state",
      { name: CURSOR },
      {
        cursor: s.cursor,
        partial: s.partial,
        pending: s.pending,
        hour_start: new Date(s.hour_start).toISOString(),
        hour_count: s.hour_count,
      },
    );
  if (!raw) {
    await save({
      cursor: await newestPosition(ctx),
      partial: null,
      pending: {},
      hour_start: now,
      hour_count: 0,
    });
    return { mailed: 0, started: true };
  }
  const parsed = stateRow.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `forms notifications: the worker's state row is unreadable (${parsed.error.issues[0]?.message}); nothing was mailed`,
    );
  }
  const state: Omit<StateRow, "id"> = { ...parsed.data, pending: { ...parsed.data.pending } };
  if (now - state.hour_start >= HOUR_MS) {
    state.hour_start = now;
    state.hour_count = 0;
  }
  const before = JSON.stringify(state);

  const rows = await ctx.query.list<"form_submissions", unknown>("form_submissions", {
    orderBy: "submitted_at",
    orderDir: "desc",
    limit: NOTIFY_READ_LIMIT,
  });
  const { ordered, malformed, cut } = newSubmissions(rows, state.cursor, NOTIFY_READ_LIMIT);

  const relevant = ordered.filter((s) => settings.has(s.form_slug));
  const forms = new Map<string, readonly FormFieldDef[] | undefined>();
  const pages = new Map<string, PageLabel>();
  let site: string | null = null;
  if (relevant.length > 0 || Object.keys(state.pending).length > 0) {
    for (const f of await q.list<
      "forms",
      { slug: string; schema_json: { fields: FormFieldDef[] } | null }
    >("forms", { orderBy: "slug", limit: MAX_NOTIFY_FORMS })) {
      forms.set(f.slug, f.schema_json?.fields);
    }
    const pageIds = [
      ...new Set(relevant.map((s) => s.page_id ?? "").filter((id) => /^[0-9a-f-]{36}$/i.test(id))),
    ];
    if (pageIds.length > 0 && ctx.cms) {
      const r = await ctx.cms.call<
        { pageIds: string[] },
        { pages: { id: string; title: string; currentPath: string }[] }
      >("pages.list", { pageIds });
      for (const p of r.pages) pages.set(p.id, { title: p.title, path: p.currentPath });
    }
    site = await siteName(ctx);
  }

  let mailed = 0;
  for (const s of ordered) {
    const conf = settings.get(s.form_slug);
    if (!conf || s.status === "spam" || !isAfter(s, conf.baseline)) {
      state.cursor = advance(state.cursor, s);
      continue;
    }
    if (state.hour_count >= MAX_MESSAGES_PER_HOUR) {
      const p = state.pending[s.form_slug];
      state.pending[s.form_slug] = { count: (p?.count ?? 0) + 1, atLeast: !!p?.atLeast };
      state.cursor = advance(state.cursor, s);
      continue;
    }
    const mail = submissionMail({
      siteName: site,
      submission: s,
      fields: forms.get(s.form_slug),
      page: pages.get(s.page_id ?? ""),
    });
    const done = state.partial?.id === s.id ? [...state.partial.sent] : [];
    for (const address of conf.to) {
      if (done.includes(address)) continue;
      try {
        await sendAll(emailOf(ctx), [address], mail);
      } catch (e) {
        // Resume here next run: this message, the addresses it reached.
        await save({ ...state, partial: { id: s.id, sent: done } });
        throw new Error(
          `forms notifications: a mail about a message of form "${s.form_slug}" could not be sent; the next run resumes with it — ${(e as Error).message}`,
        );
      }
      done.push(address);
    }
    state.partial = null;
    state.hour_count += 1;
    state.cursor = advance(state.cursor, s);
    mailed += 1;
  }
  // More arrived than one run reads: older messages may have been passed
  // over. Every summary says its count is a floor.
  if (cut) {
    for (const p of Object.values(state.pending)) if (p.count > 0) p.atLeast = true;
  }

  let summed = 0;
  for (const [slug, p] of Object.entries(state.pending)) {
    const conf = settings.get(slug);
    if (!conf || p.count === 0) {
      delete state.pending[slug];
      continue;
    }
    try {
      await sendAll(
        emailOf(ctx),
        conf.to,
        overflowMail({ siteName: site, formSlug: slug, count: p.count, atLeast: p.atLeast }),
      );
    } catch (e) {
      // The single mails went out and the cursor stays past them; only the
      // summary waits for the next run.
      await save(state);
      throw new Error(
        `forms notifications: the summary mail of form "${slug}" could not be sent; the next run sends it — ${(e as Error).message}`,
      );
    }
    summed += p.count;
    delete state.pending[slug];
  }
  if (JSON.stringify(state) !== before) await save(state);
  return { mailed, summed, malformed, ...(cut ? { cut } : {}) };
}
