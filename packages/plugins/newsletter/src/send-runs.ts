// SPDX-License-Identifier: MPL-2.0

/**
 * Approved sends of the newsletter (#635, epic #1893).
 *
 * An email that went out cannot be recalled and comes from the site's
 * domain, so a send is exactly what the operator approved:
 *
 *   - `send_campaign` is approval-gated, and its arguments ARE the
 *     approval: the subject, the body and the recipient bound the operator
 *     saw on the card. The operation snapshots exactly that, plus the
 *     confirmed live subscribers as of the approval, into one `send_runs`
 *     row. That single insert is the only write, so an approval either
 *     fully exists or does not.
 *   - The worker sends only from `send_runs`: one row per approval, sent
 *     once, in order, to the snapshot's addresses, deduplicated. It claims
 *     each batch by advancing the run's `cursor` with a compare-and-swap
 *     BEFORE mailing it, so two workers (or a crash and a retry) never
 *     mail an address twice; a crash mid-batch leaves those addresses
 *     unsent, never duplicated. The tables have no draft, so the cursor
 *     write is one audited change, without a snapshot of the run.
 *   - Two approvals of one campaign (a double click, two chats) produce two
 *     runs; only the oldest sends, the other is marked `superseded`.
 *   - Before each batch the worker collects the subscribers still outside
 *     (`collectNow`): a visitor who unsubscribed a minute ago is skipped,
 *     and so is one whose row is gone.
 *   - Each mail is the declared `campaign` mail (mails.ts): the framework
 *     renders the approved subject and body in the site's frame, adds the
 *     recipient's signed unsubscribe link in the footer and the one-click
 *     headers (#1432), makes root-relative links absolute, and keeps the
 *     plugin's daily cap. `sends` records each outcome.
 */

import {
  checkMailHtml,
  describeMailHtmlFindings,
  type PluginAdminQuery,
  type PluginContextTier1,
  type PluginEmail,
  z,
} from "@caelo-cms/plugin-sdk";

/** Most emails one worker tick sends, across all runs. */
export const SENDS_PER_TICK = 10;

/** A recipient the worker may mail: one plain address, no header tricks. */
const RECIPIENT = z.string().max(254).email();

/**
 * One address of an approved run, as snapshotted at approval. Not strict:
 * a run approved before manifest format 2 also carries the subscriber's
 * old unsubscribe token, which the signed link replaced.
 */
const runRecipient = z.object({ subscriberId: z.string().uuid(), email: RECIPIENT });

type RunRecipient = z.infer<typeof runRecipient>;

/** A `send_runs` row as the worker reads it. */
const sendRun = z.object({
  id: z.string().uuid(),
  campaign_id: z.string().uuid(),
  subject: z.string().min(1),
  body_html: z.string().min(1),
  recipients: z.array(runRecipient),
  status: z.enum(["approved", "done", "superseded"]),
  cursor: z.number().int().min(0).nullable(),
});

type SendRun = z.infer<typeof sendRun>;

/** The plugin's tables; the host attaches them to every admin-side call. */
export function tablesOf(ctx: PluginContextTier1, op: string): PluginAdminQuery {
  const q = ctx.adminQuery;
  if (!q) {
    throw new Error(
      `${op}: the newsletter's tables are not attached to this call, so no send can be approved or delivered`,
    );
  }
  return q;
}

/** A subscriber row as the admin holds it after the collect. */
export interface SubscriberRow {
  readonly id: string;
  readonly email: string | null;
  readonly confirmed_at: string | null;
  readonly unsubscribed_at: string | null;
  readonly environment: "live" | "staging";
}

/**
 * The subscribers a send reaches: on the live site, confirmed, not
 * unsubscribed, with a mailable address; one entry per address
 * (case-insensitive). What visitors sent the staging site is test data
 * and never gets a campaign.
 */
export function eligibleRecipients(subscribers: ReadonlyArray<SubscriberRow>): {
  recipients: RunRecipient[];
  invalid: number;
} {
  const seen = new Set<string>();
  const recipients: RunRecipient[] = [];
  let invalid = 0;
  for (const s of subscribers) {
    if (s.environment !== "live" || !s.confirmed_at || s.unsubscribed_at) continue;
    const parsed = runRecipient.safeParse({ subscriberId: s.id, email: s.email });
    if (!parsed.success) {
      invalid += 1;
      continue;
    }
    const key = parsed.data.email.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push(parsed.data);
  }
  return { recipients, invalid };
}

/**
 * Every live subscriber, after collecting the rows still outside: a
 * recipient count or snapshot must see the unsubscribe of a minute ago.
 */
export async function liveSubscribers(q: PluginAdminQuery): Promise<SubscriberRow[]> {
  await q.collectNow("subscribers");
  return q.readAll<"subscribers", SubscriberRow>("subscribers", { environment: "live" });
}

/**
 * Refuses a campaign body the `campaign` mail would refuse for every
 * recipient (the mail HTML rules: inline styles only, no script, no form,
 * https images). Checked when a draft is saved and when a send is
 * approved, so a broken body never reaches the approval card.
 */
export function assertMailableBody(op: string, html: string): void {
  const findings = checkMailHtml(html);
  if (findings.length > 0) {
    throw new Error(
      `${op}: the campaign body breaks the mail HTML rules (${describeMailHtmlFindings(findings)}) — nothing was saved or queued. Fix the HTML and call again.`,
    );
  }
}

/** Whether `run` is the oldest run of its campaign — the one that sends. */
async function isFirstRunOfCampaign(q: PluginAdminQuery, run: SendRun): Promise<boolean> {
  const runs = await q.list<"send_runs", { id: string }>("send_runs", {
    campaign_id: run.campaign_id,
    orderBy: "created_at",
    orderDir: "asc",
    limit: 1,
  });
  return runs[0]?.id === run.id;
}

/**
 * The run's cursor. A run approved before manifest format 2 has none: its
 * progress is the `send_progress` row under the run's own id (format 1
 * chose that id), taken over once by a compare-and-swap from null, so a
 * worker never restarts it at zero and mails a recipient twice.
 */
async function cursorOf(q: PluginAdminQuery, run: SendRun): Promise<number> {
  if (run.cursor !== null) return run.cursor;
  const legacy = (
    await q.list<"send_progress", { cursor: number }>("send_progress", { id: run.id, limit: 1 })
  )[0];
  const cursor = legacy?.cursor ?? 0;
  if (await q.compareAndSwap("send_runs", run.id, { cursor: null }, { cursor })) return cursor;
  // Another worker took it over first: its value counts.
  const taken = (
    await q.list<"send_runs", { cursor: number | null }>("send_runs", { id: run.id, limit: 1 })
  )[0];
  if (taken?.cursor == null) throw new Error(`newsletter: send run ${run.id} lost its cursor`);
  return taken.cursor;
}

/** Mark a fully claimed run done and its campaign sent. */
async function finishRun(q: PluginAdminQuery, run: SendRun): Promise<void> {
  await q.compareAndSwap("send_runs", run.id, { status: "approved" }, { status: "done" });
  await q.update("campaigns", run.campaign_id, {
    status: "sent",
    sent_at: new Date().toISOString(),
  });
}

async function logSend(
  q: PluginAdminQuery,
  run: SendRun,
  r: RunRecipient,
  outcome: { status: "sent" } | { status: "failed"; error: string },
): Promise<void> {
  await q.insert("sends", {
    run_id: run.id,
    campaign_id: run.campaign_id,
    subscriber_id: r.subscriberId,
    status: outcome.status,
    ...(outcome.status === "sent"
      ? { sent_at: new Date().toISOString() }
      : { error: outcome.error }),
  });
}

/** Mail one claimed recipient; true when it went out. */
async function deliver(
  q: PluginAdminQuery,
  email: PluginEmail,
  run: SendRun,
  r: RunRecipient,
  subscribed: ReadonlySet<string>,
): Promise<boolean> {
  if (!subscribed.has(r.subscriberId)) {
    await logSend(q, run, r, { status: "failed", error: "unsubscribed before the send" });
    return false;
  }
  const result = await email.send({
    mail: "campaign",
    to: r.email,
    values: { subject: run.subject, body: run.body_html },
    unsubscribeRecipientId: r.subscriberId,
  });
  if (result.sent === 0) {
    const why =
      [...(result.notes ?? [])].join("; ") || Object.keys(result.skipped).join(", ") || "not sent";
    await logSend(q, run, r, { status: "failed", error: why });
    return false;
  }
  await logSend(q, run, r, { status: "sent" });
  return true;
}

/** Which of a batch's recipients are still subscribed, after collecting the rows outside. */
async function stillSubscribed(
  q: PluginAdminQuery,
  batch: readonly RunRecipient[],
): Promise<Set<string>> {
  await q.collectNow("subscribers");
  const rows = await q.readByKeys<"subscribers", SubscriberRow>(
    "subscribers",
    "id",
    batch.map((r) => r.subscriberId),
  );
  return new Set(rows.filter((s) => !s.unsubscribed_at).map((s) => s.id));
}

/** Worker tick: send up to {@link SENDS_PER_TICK} emails from approved runs, oldest first. */
export async function drainSends(
  ctx: PluginContextTier1,
): Promise<{ sent: number; attempted: number; superseded: number }> {
  const q = tablesOf(ctx, "_drain_sends");
  const email = ctx.email;
  if (!email) throw new Error("newsletter: the email capability is not attached");
  const rows = await q.list("send_runs", {
    status: "approved",
    orderBy: "created_at",
    orderDir: "asc",
    limit: 10,
  });
  let budget = SENDS_PER_TICK;
  let sent = 0;
  let attempted = 0;
  let superseded = 0;
  for (const row of rows) {
    if (budget === 0) break;
    // Our own table, but parsed all the same: a malformed run must stop
    // loudly rather than mail something half-understood.
    const run = sendRun.parse(row);
    if (!(await isFirstRunOfCampaign(q, run))) {
      const swapped = await q.compareAndSwap(
        "send_runs",
        run.id,
        { status: "approved" },
        { status: "superseded" },
      );
      if (swapped) superseded += 1;
      continue;
    }
    const cursor = await cursorOf(q, run);
    const batch = run.recipients.slice(cursor, cursor + budget);
    const next = cursor + batch.length;
    if (batch.length > 0) {
      if (cursor === 0) await q.update("campaigns", run.campaign_id, { status: "sending" });
      // Before the claim: a failed collect leaves the batch unclaimed.
      const subscribed = await stillSubscribed(q, batch);
      // Claim before mailing: whoever advances the cursor owns the batch.
      const claimed = await q.compareAndSwap("send_runs", run.id, { cursor }, { cursor: next });
      if (!claimed) continue;
      for (const r of batch) {
        budget -= 1;
        attempted += 1;
        if (await deliver(q, email, run, r, subscribed)) sent += 1;
      }
    }
    // Also reached by a tick after a crash between the last claim and here.
    if (next >= run.recipients.length) await finishRun(q, run);
  }
  return { sent, attempted, superseded };
}
