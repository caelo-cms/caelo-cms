// SPDX-License-Identifier: MPL-2.0

/**
 * @caelo-cms/plugin-newsletter — Tier-1 plugin: subscriber list + campaign sends.
 *
 * Visitors subscribe with double opt-in; the Owner drafts a campaign (the
 * AI writes it) and approves its send; a worker mails it to every
 * confirmed live subscriber as the declared `campaign` mail.
 *
 * Manifest format 2 (epic #1893, docs/plugin-tables.md):
 *   subscribers — both: the address is collected into the admin; outside
 *                 stay its hash, the confirmation token's hash and expiry,
 *                 confirmed_at and unsubscribed_at
 *   campaigns   — admin only: slug, subject, body_html, status, sent_at
 *   send_runs   — admin only: one approved send each (send-runs.ts)
 *   sends       — admin only: the outcome per recipient of a run
 *   send_progress — admin only: the cursor of runs approved before format 2
 *
 * AI tools (the agent's path to everything the owner panel does):
 *   list_newsletter_campaigns — campaigns + confirmed-subscriber count. Read.
 *   draft_newsletter_campaign — AI-drafted campaign saved as `draft`. Direct:
 *                               nothing leaves the site until a send.
 *   get_newsletter_campaign   — one campaign's subject, body and the number
 *                               of subscribers a send reaches. Read.
 *   send_newsletter_campaign  — sends a draft to its confirmed subscribers.
 *                               APPROVAL-GATED (§11.A): an email that went
 *                               out cannot be recalled. The approval card
 *                               shows the exact subject, body and recipient
 *                               bound, and only that is sent (send-runs.ts).
 */

import {
  attachCaptchaProof,
  HONEYPOT_FIELD_NAME,
  honeypotBodyField,
  honeypotFieldHtml,
  KIT_CSS,
  postPluginJson,
  setStatus,
} from "@caelo-cms/plugin-component-kit";
import {
  type AiWorkItem,
  defineComponent,
  definePlugin,
  isAiDelegated,
  type PluginContextTier1,
  type PluginTables,
  type PublicOperationDef,
  runTablesOf,
  z,
} from "@caelo-cms/plugin-sdk";
import { newsletterMails } from "./mails.js";
import {
  assertMailableBody,
  drainSends,
  eligibleRecipients,
  liveSubscribers,
  type SubscriberRow,
  tablesOf,
} from "./send-runs.js";

/**
 * Longest campaign body an agent may hand in: the `campaign` mail's body
 * slot (mails.ts). Gmail clips a message body past ~102 KB, and every
 * send adds the frame and the unsubscribe footer.
 */
const MAX_BODY_HTML_LENGTH = newsletterMails.campaign.values.body.maxLength;
/** Longest subject: the `campaign` mail's subject slot. */
const MAX_SUBJECT_LENGTH = newsletterMails.campaign.values.subject.maxLength;

const draftCampaignArgs = z
  .object({
    slug: z.string().min(1).max(120),
    subject: z.string().min(1).max(MAX_SUBJECT_LENGTH),
    brief: z.string().min(1).max(8000),
    /** Issue #741 — the campaign HTML a Power-MCP agent wrote itself
     *  from this tool's work item; absent on the install-side path. */
    bodyHtml: z.string().trim().min(1).max(MAX_BODY_HTML_LENGTH).optional(),
  })
  .strict();

const DRAFT_SYSTEM_PROMPT =
  "Write a single newsletter campaign in clean HTML — header, 1-3 sections, CTA. Plain HTML only, no markdown, no extra commentary. " +
  'It is an e-mail: styles only inline (style="…"), no <style>, <script>, <form> or <iframe>, images only over https, links over https or as site paths (/pricing).';

/**
 * The approval of a send. The operator approves exactly these values on
 * the card, so they are what is sent — never the public draft, which only
 * has to still match them when the approval is applied.
 */
const sendCampaignArgs = z
  .object({
    campaignId: z.string().uuid(),
    subject: z.string().min(1).max(MAX_SUBJECT_LENGTH),
    bodyHtml: z.string().min(1).max(MAX_BODY_HTML_LENGTH),
    /** The most subscribers this approval may reach. */
    recipientCount: z.number().int().nonnegative().max(1000),
  })
  .strict();

const getCampaignArgs = z.object({ campaignId: z.string().uuid() }).strict();

/** A visitor's signup (#1332): validated by the host before `subscribe` runs. */
const subscribeInput = z
  .object({
    // 254 is the longest address SMTP delivers.
    email: z
      .string()
      .trim()
      .max(254)
      .regex(/^[^\s@]+@[^\s@]+$/, "an email address"),
    [HONEYPOT_FIELD_NAME]: z.string().max(500).optional(),
  })
  .strict();

/**
 * A confirm or unsubscribe link's token (#1332). An unsubscribe token is
 * longer than a confirm token but fits: 80 characters (#1432).
 */
const tokenInput = z
  .object({
    token: z
      .string()
      .refine((t) => t.trim().length >= 16, "too short")
      .max(128),
  })
  .strict();

const subscriberArgs = z.object({ subscriberId: z.string().uuid() }).strict();
const listSubscribersArgs = z
  .object({
    environment: z.enum(["live", "staging"]).optional(),
    /** The page's cursor: subscribers who signed up before this time. */
    before: z.string().datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict();

/** Visitor sign-ups a day per environment: far above a real site's. */
const DAILY_CAP = 5000;

/**
 * The tables. `subscribers` is exactly what the double opt-in and the
 * unsubscribe blocks need (`PUBLIC_BLOCK_TABLE_CONTRACTS`); the rest is
 * the Owner's and never leaves the admin.
 */
const TABLES = {
  subscribers: {
    description:
      "Newsletter subscribers: the address (only in the admin), and outside only its hash, the hash of the open confirmation link, when it was confirmed and when it unsubscribed.",
    columns: {
      email: "email",
      email_hash: "hash",
      confirm_token_hash: "hash",
      confirm_expires_at: "timestamp_nullable",
      confirmed_at: "timestamp_nullable",
      unsubscribed_at: "timestamp_nullable",
    },
    direction: {
      both: {
        within: "1h",
        checks: {
          email_hash: "row",
          confirm_token_hash: "row",
          confirm_expires_at: "row",
          confirmed_at: "row",
          unsubscribed_at: "row",
        },
      },
    },
    visitors: {
      insert: ["email", "email_hash", "confirm_token_hash", "confirm_expires_at"],
      update: ["confirm_token_hash", "confirm_expires_at", "confirmed_at", "unsubscribed_at"],
    },
    team: { update: ["unsubscribed_at"], delete: true },
    retention: { live: "forever" },
    dailyCap: DAILY_CAP,
    // Outside: the blocks find a row by address or link hash. Admin: the
    // Subscribers panel pages all environments by age.
    indexes: [
      { columns: ["email_hash"], unique: true, outside: true },
      { columns: ["confirm_token_hash"], outside: true },
      ["created_at"],
    ],
  },
  campaigns: {
    description: "Newsletter campaigns: subject, HTML body and whether they went out.",
    columns: {
      slug: "string",
      subject: "string",
      body_html: "text",
      status: "enum:draft,queued,sending,sent",
      sent_at: "timestamp_nullable",
    },
    // Operational: a draft from a chat is in the Owner's list at once.
    direction: { adminOnly: { draft: false } },
    indexes: [["created_at"]],
  },
  /** #635 — approved sends: the worker sends only what a run holds (send-runs.ts). */
  send_runs: {
    description:
      "Approved sends: the exact subject, body and recipients the Owner approved, and how far the send got.",
    columns: {
      campaign_id: "string",
      subject: "string",
      body_html: "text",
      recipients: "jsonb",
      recipient_count: "int",
      status: "enum:approved,done,superseded",
      approved_by: "string",
      cursor: "int",
    },
    direction: { adminOnly: { draft: false } },
    indexes: [["campaign_id", "created_at"], ["status", "created_at"], ["created_at"]],
  },
  /**
   * The cursor of a run approved before manifest format 2, under the run's
   * id; read once when such a run is taken over (send-runs.ts), never
   * written for a new run.
   */
  send_progress: {
    description:
      "How far sends approved before the format-2 update got (read once, never written).",
    columns: { cursor: "int" },
    direction: { adminOnly: { draft: false } },
  },
  /** The outcome log the worker writes per recipient of a run — not a queue. */
  sends: {
    description: "What happened to each recipient of a send: sent, or failed and why.",
    columns: {
      run_id: "string",
      campaign_id: "string",
      subscriber_id: "string",
      // `pending` only in rows from before format 2, which forged it.
      status: "enum:pending,sent,failed",
      error: "text",
      sent_at: "timestamp_nullable",
    },
    direction: { adminOnly: { draft: false } },
  },
} as const satisfies PluginTables;

/** A visitor operation run by a core block; its reads and writes are the block's tables. */
function blockOperation(op: Omit<PublicOperationDef, "reads" | "writes">): PublicOperationDef {
  const used = runTablesOf(op.run, TABLES);
  return { ...op, reads: [...used.reads], writes: [...used.writes] };
}

/** The Subscribers panel's status of a row. */
function subscriberStatus(s: SubscriberRow): "unsubscribed" | "confirmed" | "unconfirmed" {
  if (s.unsubscribed_at) return "unsubscribed";
  return s.confirmed_at ? "confirmed" : "unconfirmed";
}

export default definePlugin<PluginContextTier1>({
  slug: "newsletter",
  version: "2.0.0",
  tier: 1,
  manifestFormat: 2,
  schema: {},
  tables: TABLES,
  requestedCapabilities: ["ai_provider", "email", "background_workers", "chat_runner_tools"],
  /**
   * #1332 (E12) — a newsletter without mail cannot confirm a single
   * subscriber, so activation needs a configured mail transport first.
   */
  requires: ["email"],
  /** Confirmations plus campaigns: a send reaches at most 1000 subscribers. */
  capabilityConstraints: { email: { maxDailySends: 5000 } },
  /** The double opt-in confirmation and the campaign (mails.ts). */
  mails: newsletterMails,
  /**
   * #1432 — the unsubscribe link of a campaign mail. The host signs the
   * token per subscriber and refuses any other, so opening the page changes
   * nothing, its button works, and a mail client's one-click POST (RFC 8058)
   * works without a proof-of-work.
   */
  mailUnsubscribe: {
    operation: "unsubscribe",
    label: "Unsubscribe",
    done: "You are unsubscribed and will get no more of this newsletter.",
  },
  /** Visitor-facing surface (default deny — everything else is
   *  refused a visitor-context dispatch). */
  publicOperations: [
    blockOperation({
      name: "subscribe",
      kind: "write",
      input: subscribeInput,
      rateLimit: { max: 5, windowSeconds: 60 },
      // #1340 — core's double opt-in: one answer for every address, a
      // confirmation link valid for 48 hours (#1337); a repeated sign-up
      // mails a new link; a filled honeypot stores nothing.
      run: {
        action: "block",
        block: "double-opt-in.subscribe",
        options: { table: "subscribers", mail: "confirm_subscription", hours: 48 },
      },
    }),
    blockOperation({
      name: "confirm",
      kind: "write",
      input: tokenInput,
      rateLimit: { max: 10, windowSeconds: 60 },
      run: { action: "block", block: "double-opt-in.confirm", options: { table: "subscribers" } },
    }),
    blockOperation({
      name: "unsubscribe",
      kind: "write",
      input: tokenInput,
      rateLimit: { max: 10, windowSeconds: 60 },
      // #1432 — the host signed the token per recipient and checks it first.
      run: {
        action: "block",
        block: "mail.unsubscribe",
        options: { table: "subscribers", column: "unsubscribed_at" },
      },
    }),
  ],
  operations: {
    /**
     * Campaigns (newest first) + how many subscribers a send reaches, with
     * the progress of each campaign's approved send.
     */
    list_campaigns: async (ctx, _args) => {
      const q = tablesOf(ctx, "list_campaigns");
      const campaigns = await q.list<
        "campaigns",
        {
          id: string;
          slug: string;
          subject: string;
          status: string;
          created_at: string;
          sent_at: string | null;
        }
      >("campaigns", { orderBy: "created_at", orderDir: "desc", limit: 100 });
      const runs = await q.list<
        "send_runs",
        {
          id: string;
          campaign_id: string;
          status: string;
          recipient_count: number;
          cursor: number | null;
        }
      >("send_runs", { orderBy: "created_at", orderDir: "desc", limit: 1000 });
      // The oldest run of a campaign is the one that sends (send-runs.ts):
      // newest first, so an older run overwrites a newer one.
      const runByCampaign = new Map<string, (typeof runs)[number]>();
      for (const run of runs) runByCampaign.set(run.campaign_id, run);
      return {
        campaigns: campaigns.map(({ id, slug, subject, status, created_at, sent_at }) => {
          const run = runByCampaign.get(id);
          return {
            id,
            slug,
            subject,
            status,
            created_at,
            sent_at,
            approvedSend: run
              ? {
                  status: run.status,
                  recipientCount: run.recipient_count,
                  processed: run.cursor ?? 0,
                }
              : null,
          };
        }),
        subscriberCount: eligibleRecipients(await liveSubscribers(q)).recipients.length,
      };
    },

    /** One campaign as the send approval needs it: subject, body, reach. */
    get_campaign: async (ctx, args) => {
      const input = getCampaignArgs.parse(args);
      const q = tablesOf(ctx, "get_campaign");
      const rows = await q.list<
        "campaigns",
        { id: string; slug: string; subject: string; body_html: string; status: string }
      >("campaigns", { id: input.campaignId, limit: 1 });
      const campaign = rows[0];
      if (!campaign) throw new Error("get_campaign: campaign not found");
      return {
        id: campaign.id,
        slug: campaign.slug,
        status: campaign.status,
        subject: campaign.subject,
        bodyHtml: campaign.body_html,
        recipientCount: eligibleRecipients(await liveSubscribers(q)).recipients.length,
      };
    },

    /**
     * The Subscribers panel: every subscriber, newest first, after the
     * rows still outside were collected. The address lives only here.
     */
    list_subscribers: async (ctx, args) => {
      const input = listSubscribersArgs.parse(args);
      const q = tablesOf(ctx, "list_subscribers");
      await q.collectNow("subscribers");
      const limit = input.limit ?? 50;
      const rows = await q.list<"subscribers", SubscriberRow & { created_at: string }>(
        "subscribers",
        {
          ...(input.environment ? { environment: input.environment } : {}),
          ...(input.before ? { before: input.before } : {}),
          orderBy: "created_at",
          orderDir: "desc",
          limit: limit + 1,
        },
      );
      return {
        subscribers: rows.slice(0, limit).map((s) => ({
          id: s.id,
          email: s.email,
          environment: s.environment,
          created_at: s.created_at,
          status: subscriberStatus(s),
        })),
        hasMore: rows.length > limit,
      };
    },

    /** Unsubscribe one subscriber for them (they asked by mail, say); no later campaign reaches them. */
    unsubscribe_subscriber: async (ctx, args) => {
      const { subscriberId } = subscriberArgs.parse(args);
      const q = tablesOf(ctx, "unsubscribe_subscriber");
      const row = (
        await q.list<"subscribers", SubscriberRow>("subscribers", { id: subscriberId, limit: 1 })
      )[0];
      if (!row) throw new Error("unsubscribe_subscriber: no such subscriber — list them again");
      if (!row.unsubscribed_at)
        await q.update("subscribers", row.id, { unsubscribed_at: new Date().toISOString() });
      return { email: row.email ?? row.id };
    },

    /** Delete a subscriber's row, here and outside (a request to erase the address). */
    delete_subscriber: async (ctx, args) => {
      const { subscriberId } = subscriberArgs.parse(args);
      const q = tablesOf(ctx, "delete_subscriber");
      const row = (
        await q.list<"subscribers", SubscriberRow>("subscribers", { id: subscriberId, limit: 1 })
      )[0];
      if (!row) throw new Error("delete_subscriber: no such subscriber — list them again");
      await q.delete("subscribers", row.id);
      return { email: row.email ?? row.id };
    },

    /**
     * Save a campaign as `draft`. Three paths (issue #741):
     *   - `bodyHtml` given: a Power-MCP agent wrote the HTML with its own
     *     model; save it, no `ctx.ai` call. `costInputTokens` is 0 — the
     *     install's AI spent nothing, and the field keeps one result shape.
     *   - delegated call without `bodyHtml`: hand back the exact prompt as
     *     a work item whose `apply` re-calls this tool with the answer.
     *     Nothing written.
     *   - otherwise: the install's AI writes the HTML.
     */
    draft_campaign: async (ctx, args) => {
      const input = draftCampaignArgs.parse(args);
      if (input.bodyHtml !== undefined) {
        assertMailableBody("draft_campaign", input.bodyHtml);
        const r = await tablesOf(ctx, "draft_campaign").insert("campaigns", {
          slug: input.slug,
          subject: input.subject,
          body_html: input.bodyHtml,
          status: "draft",
        });
        return { id: r.id, costInputTokens: 0 };
      }
      if (isAiDelegated(ctx)) {
        const workItem: AiWorkItem = {
          kind: "ai_work_item",
          task: `Write the HTML body of newsletter campaign "${input.subject}"`,
          instructions: { system: DRAFT_SYSTEM_PROMPT, user: input.brief },
          responseFormat: "text",
          apply: {
            tool: "draft_newsletter_campaign",
            args: { slug: input.slug, subject: input.subject, brief: input.brief },
            resultArg: "bodyHtml",
          },
        };
        return { workItem };
      }
      // Only reached on the install-side path: an answered or delegated
      // call never touches ctx.ai, so it must not need the handle either.
      if (!ctx.ai) throw new Error("draft_campaign: ai_provider capability required");
      const completion = await ctx.ai.complete({
        system: DRAFT_SYSTEM_PROMPT,
        messages: [{ role: "user", content: input.brief }],
        maxTokens: 800,
      });
      assertMailableBody("draft_campaign", completion.text);
      const r = await tablesOf(ctx, "draft_campaign").insert("campaigns", {
        slug: input.slug,
        subject: input.subject,
        body_html: completion.text,
        status: "draft",
      });
      return { id: r.id, costInputTokens: completion.inputTokens };
    },

    /**
     * Apply an approved send. The arguments are what the operator approved
     * (send-runs.ts): this records them, with the recipients as of now, as
     * one `send_runs` row — the only write, so the approval exists
     * completely or not at all. The worker sends it.
     */
    send_campaign: async (ctx, args) => {
      const input = sendCampaignArgs.parse(args);
      const q = tablesOf(ctx, "send_campaign");
      const rows = await q.list<
        "campaigns",
        { id: string; status: string; subject: string; body_html: string }
      >("campaigns", { id: input.campaignId, limit: 1 });
      const campaign = rows[0];
      if (!campaign) throw new Error("send_campaign: campaign not found");
      // Only a draft is sendable: re-sending would email every subscriber
      // a second time, and that cannot be recalled.
      if (campaign.status !== "draft") {
        throw new Error(
          `send_campaign: campaign is '${campaign.status}', not 'draft' — it was already sent or queued`,
        );
      }
      if (campaign.subject !== input.subject || campaign.body_html !== input.bodyHtml) {
        throw new Error(
          "send_campaign: the draft changed after it was shown for approval — nothing was queued. Read it again with get_newsletter_campaign and ask the operator to approve the current version.",
        );
      }
      // A draft saved before the mail rules existed must not reach the queue.
      assertMailableBody("send_campaign", input.bodyHtml);
      const earlier = await q.list<"send_runs", { status: string }>("send_runs", {
        campaign_id: input.campaignId,
        limit: 1,
      });
      if (earlier[0]) {
        throw new Error(
          `send_campaign: this campaign already has an approved send ('${earlier[0].status}') — an approval is used once; draft a new campaign to send again`,
        );
      }
      const { recipients, invalid } = eligibleRecipients(await liveSubscribers(q));
      if (recipients.length > input.recipientCount) {
        throw new Error(
          `send_campaign: ${recipients.length} subscribers would receive it, but the approval covers at most ${input.recipientCount} — nothing was queued. Ask the operator to approve the current count.`,
        );
      }
      const run = await q.insert("send_runs", {
        campaign_id: input.campaignId,
        subject: input.subject,
        body_html: input.bodyHtml,
        recipients,
        recipient_count: recipients.length,
        status: "approved",
        approved_by: ctx.invocation.actorId,
        cursor: 0,
      });
      return { queued: recipients.length, skippedInvalidAddresses: invalid, runId: run.id };
    },

    /** Worker: sends approved runs, a batch per tick (send-runs.ts). */
    _drain_sends: async (ctx, _args) => drainSends(ctx),
  },
  workers: [{ name: "drain_sends", cron: "0 * * * * *", operationName: "_drain_sends" }],
  /** Campaigns in the admin (rendered from this declaration). */
  adminPanels: [
    {
      slug: "campaigns",
      title: "Newsletter",
      description: "Draft campaigns and send them to your subscribers.",
      icon: "mail",
      permission: "settings.write",
      sections: [
        {
          kind: "stats",
          id: "audience",
          title: "Audience",
          operation: "list_campaigns",
          items: [{ key: "subscriberCount", label: "Confirmed subscribers", format: "number" }],
        },
        {
          kind: "form",
          id: "draft",
          title: "Draft a new campaign",
          description:
            "The AI writes the body from your brief. You review it before anything is sent.",
          operation: "draft_campaign",
          fields: [
            {
              arg: "slug",
              label: "Slug",
              input: "text",
              required: true,
              placeholder: "spring-launch",
              maxLength: 120,
            },
            {
              arg: "subject",
              label: "Subject",
              input: "text",
              required: true,
              placeholder: "Our spring lineup is here",
              maxLength: MAX_SUBJECT_LENGTH,
            },
            {
              arg: "brief",
              label: "Brief: what should the AI write about?",
              input: "textarea",
              required: true,
              maxLength: 8000,
            },
          ],
          submitLabel: "Draft with AI",
          successMessage: "Draft created. Review it in the campaign list to send it.",
        },
        {
          kind: "table",
          id: "campaigns",
          title: "Campaigns",
          description:
            "Sends go out within minutes of your approval. The AI can list, draft and (with your approval) send campaigns too.",
          operation: "list_campaigns",
          rowsKey: "campaigns",
          rowKey: "id",
          emptyMessage: "No campaigns yet.",
          columns: [
            { key: "subject", label: "Subject", format: "text" },
            { key: "slug", label: "Slug", format: "code" },
            {
              key: "status",
              label: "Status",
              format: "badge",
              badgeVariants: { draft: "secondary" },
            },
            { key: "approvedSend.status", label: "Send", format: "text" },
            { key: "approvedSend.processed", label: "Processed", format: "number" },
            { key: "approvedSend.recipientCount", label: "Recipients", format: "number" },
            { key: "created_at", label: "Created", format: "datetime" },
          ],
          rowActions: [
            {
              id: "send",
              label: "Review and send",
              operation: "send_campaign",
              variant: "default",
              rowArgs: { campaignId: "id" },
              when: [
                { key: "status", in: ["draft"] },
                { key: "approvedSend", in: [null] },
              ],
              // #635 — the Owner approves the content and the recipient
              // bound they saw; send_campaign refuses a draft that changed.
              review: {
                operation: "get_campaign",
                title: "Review before sending",
                description:
                  "Exactly this subject and body go to at most {recipientCount} subscriber(s). Emails that went out cannot be recalled.",
                fields: [
                  { key: "subject", label: "Subject", format: "text" },
                  { key: "bodyHtml", label: "Body (HTML source)", format: "multiline" },
                  { key: "recipientCount", label: "Recipients at most", format: "number" },
                ],
                submitArgs: {
                  campaignId: "id",
                  subject: "subject",
                  bodyHtml: "bodyHtml",
                  recipientCount: "recipientCount",
                },
                submitWhen: [{ key: "status", in: ["draft"] }],
                unavailableMessage: "This campaign is {status}; only drafts can be sent.",
                submitLabel: "Send exactly this",
              },
              confirm: {
                title: "Send this campaign?",
                description: "Emails that went out cannot be recalled.",
                confirmLabel: "Send",
              },
              successMessage: "Approved: {queued} emails go out within a few minutes.",
            },
          ],
        },
      ],
    },
    {
      slug: "subscribers",
      title: "Subscribers",
      description:
        "Who signed up for the newsletter: unsubscribe or delete a subscriber, for example when they ask by mail.",
      icon: "users",
      permission: "settings.write",
      sections: [
        {
          kind: "table",
          id: "subscribers",
          title: "Subscribers",
          description:
            "Newest first. Only confirmed subscribers of the live site get campaigns; sign-ups on the staging site are test data.",
          operation: "list_subscribers",
          rowsKey: "subscribers",
          rowKey: "id",
          environments: { arg: "environment" },
          paging: {
            pageSize: 50,
            limitArg: "limit",
            cursor: { arg: "before", key: "created_at" },
            hasMoreKey: "hasMore",
          },
          columns: [
            { key: "email", label: "E-mail address", format: "text" },
            {
              key: "status",
              label: "Status",
              format: "badge",
              badgeVariants: {
                confirmed: "default",
                unconfirmed: "secondary",
                unsubscribed: "outline",
              },
            },
            { key: "created_at", label: "Signed up", format: "datetime" },
          ],
          rowActions: [
            {
              id: "unsubscribe",
              label: "Unsubscribe",
              operation: "unsubscribe_subscriber",
              rowArgs: { subscriberId: "id" },
              variant: "outline",
              when: [{ key: "status", notIn: ["unsubscribed"] }],
              successMessage: "Unsubscribed {email}: no campaign reaches them any more.",
            },
            {
              id: "delete",
              label: "Delete",
              operation: "delete_subscriber",
              rowArgs: { subscriberId: "id" },
              variant: "destructive",
              confirm: {
                title: "Delete this subscriber?",
                description:
                  "The address is removed from the list. This cannot be undone; they can sign up again.",
                confirmLabel: "Delete",
              },
              successMessage: "Deleted {email}.",
            },
          ],
          emptyMessage: "Nobody has signed up yet.",
        },
      ],
    },
  ],
  tools: [
    {
      name: "list_newsletter_campaigns",
      description:
        "List newsletter campaigns (id, slug, subject, status draft/queued/sending/sent, dates) and how many confirmed subscribers a send would reach. " +
        "Use before sending, to find a draft's id, or when the operator asks what went out.",
      operationName: "list_campaigns",
      requiredPermission: "settings.write",
      inputJsonSchema: { type: "object", additionalProperties: false, properties: {} },
    },
    {
      name: "draft_newsletter_campaign",
      description:
        "Draft a newsletter campaign from a brief: the newsletter's own writer produces the HTML and it is saved as a DRAFT — nothing is sent. " +
        "Pass a unique slug, the subject line, and a brief with the content, tone and call to action. Send it later with send_newsletter_campaign. " +
        "Over the Power-MCP you write the HTML yourself: the call returns a `workItem` (the writer's prompt) and saves nothing — answer it and call this tool again with the same slug, subject and brief plus your HTML as `bodyHtml`. " +
        "Pass `bodyHtml` only when answering such a work item.",
      operationName: "draft_campaign",
      // Spends the install's AI unless answered or delegated (#741).
      usesInstallAi: true,
      requiredPermission: "settings.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["slug", "subject", "brief"],
        properties: {
          slug: { type: "string", minLength: 1, maxLength: 120 },
          subject: { type: "string", minLength: 1, maxLength: MAX_SUBJECT_LENGTH },
          brief: { type: "string", minLength: 1, maxLength: 8000 },
          bodyHtml: {
            type: "string",
            minLength: 1,
            maxLength: MAX_BODY_HTML_LENGTH,
            description:
              "Your answer to this tool's work item: the campaign as plain HTML. Omit to let the site's writer produce it.",
          },
        },
      },
    },
    {
      name: "get_newsletter_campaign",
      description:
        "Read one newsletter campaign: subject, the full body HTML, its status, and `recipientCount` — how many subscribers a send would reach now. " +
        "Call it right before send_newsletter_campaign and pass its subject, bodyHtml and recipientCount to that tool unchanged.",
      operationName: "get_campaign",
      requiredPermission: "settings.write",
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["campaignId"],
        properties: { campaignId: { type: "string", format: "uuid" } },
      },
    },
    {
      name: "send_newsletter_campaign",
      description:
        "Send a DRAFT newsletter campaign to its confirmed subscribers. " +
        "First call get_newsletter_campaign and pass its subject, bodyHtml and recipientCount here UNCHANGED: the operator's approval card shows exactly these, and exactly this content goes to at most that many subscribers. " +
        "APPROVAL-GATED: this PAUSES for the operator's Approve in the chat before anything is queued — emails that went out cannot be recalled. " +
        "Do not claim it was sent until approved. Only drafts can be sent, and each campaign only once.",
      operationName: "send_campaign",
      requiredPermission: "settings.write",
      approvalMode: "user-approval",
      approvalPreviewFullArgs: ["subject", "bodyHtml"],
      inputJsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["campaignId", "subject", "bodyHtml", "recipientCount"],
        properties: {
          campaignId: { type: "string", format: "uuid" },
          subject: { type: "string", minLength: 1, maxLength: MAX_SUBJECT_LENGTH },
          bodyHtml: { type: "string", minLength: 1, maxLength: MAX_BODY_HTML_LENGTH },
          recipientCount: { type: "integer", minimum: 0, maximum: 1000 },
        },
      },
    },
  ],
  /**
   * Web Component `<caelo-newsletter-form>` — visitor signup form.
   *
   * Attributes: none.
   * Posts email to /api/plugin/newsletter/subscribe; user receives a
   * confirmation email (when ctx.email transport is configured).
   */
  component: defineComponent({
    tag: "caelo-newsletter-form",
    shadowMode: "open",
    mounted: async (host) => {
      const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
      const extraCss = `
        form { grid-template-columns: 1fr auto; gap: 0.5rem; max-width: 24rem; }
      `;
      root.innerHTML = `
        <style>${KIT_CSS}${extraCss}</style>
        <form novalidate>
          <input name="email" type="email" placeholder="you@example.com" required />
          <button type="submit">Subscribe</button>
          ${honeypotFieldHtml()}
        </form>
        <p data-status aria-live="polite"></p>
      `;
      const form = root.querySelector("form") as HTMLFormElement;
      const status = root.querySelector("[data-status]") as HTMLParagraphElement;
      form.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        setStatus(status, "clear");
        const fd = new FormData(form);
        try {
          const captcha = await attachCaptchaProof("newsletter", "subscribe").catch(() => null);
          // The honeypot rides along; `subscribe` judges it server-side.
          const json = await postPluginJson("newsletter", "subscribe", {
            email: fd.get("email"),
            ...honeypotBodyField(fd),
            ...(captcha ? { _caelo_captcha: captcha } : {}),
          });
          if (json.ok) {
            setStatus(status, "ok", "Check your inbox to confirm.");
            form.reset();
          } else {
            setStatus(status, "err", json.error?.message ?? "Subscription failed.");
          }
        } catch (e) {
          setStatus(status, "err", `Network error: ${(e as Error).message}`);
        }
      });
    },
  }),
});
