// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 (#1735) — the shipped newsletter on manifest format 2, end to
 * end on real Postgres, with the real loader, the real gateway and fake
 * mail transports on both sides:
 *
 * - An install that held format-1 data upgrades: the subscribers stay in
 *   the public database (rehashed for the format-2 block) and are
 *   collected into the admin; campaigns and the send log move into the
 *   admin; a run approved and half sent before the upgrade goes on from
 *   its cursor and mails nobody twice.
 * - A visitor subscribes on the live gateway, gets the confirmation mail
 *   with a signed link, and the link confirms the subscription.
 * - The Owner drafts and approves a campaign: the chat path needs the
 *   panel's permission; the worker collects the subscribers and sends the
 *   approved campaign as the declared `campaign` mail, once per confirmed
 *   live subscriber, with root-relative links made absolute and the
 *   signed one-click unsubscribe link and headers.
 * - The one-click unsubscribe in that mail works on the gateway; the next
 *   campaign does not reach that subscriber.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runPluginOperation } from "@caelo-cms/plugin-host";
import newsletter from "@caelo-cms/plugin-newsletter";
import { definePlugin, type PluginContextTier1, sha256HexOf } from "@caelo-cms/plugin-sdk";
import { SQL } from "bun";
import {
  dropShippedPlugin,
  prepareShippedPluginSite,
  type SentMail,
  type ShippedPluginSite,
  SITE,
} from "../e2e/shipped-plugin-site.js";

const URLS = {
  admin: process.env.ADMIN_DATABASE_URL ?? "",
  publicAdmin: process.env.PUBLIC_ADMIN_DATABASE_URL ?? "",
  publicGateway: process.env.PUBLIC_DATABASE_URL ?? "",
  stagingAdmin: process.env.PUBLIC_STAGING_ADMIN_DATABASE_URL ?? "",
};
if (Object.values(URLS).some((u) => u === ""))
  throw new Error("ADMIN, PUBLIC_ADMIN, PUBLIC and PUBLIC_STAGING_ADMIN database URLs required");

setDefaultTimeout(120_000);

/**
 * The newsletter's tables as manifest format 1 declared them (version
 * 1.1.0): what an install holds before the update. Only the storage; the
 * update replaces the plugin.
 */
const FORMAT_ONE = definePlugin<PluginContextTier1>({
  slug: "newsletter",
  version: "1.1.0",
  tier: 1,
  requestedCapabilities: ["cms_admin_schema"],
  schema: {
    subscribers: {
      id: "uuid",
      email: "string",
      email_hash: "string",
      confirm_token: "string",
      confirm_expires_at: "timestamp_nullable",
      confirmed_at: "timestamp_nullable",
      unsub_token: "string",
      unsubscribed_at: "timestamp_nullable",
      created_at: "timestamp",
    },
    campaigns: {
      id: "uuid",
      slug: "string",
      subject: "string",
      body_html: "text",
      status: "enum:draft,queued,sending,sent",
      created_at: "timestamp",
      sent_at: "timestamp_nullable",
    },
    sends: {
      id: "uuid",
      run_id: "string",
      campaign_id: "string",
      subscriber_id: "string",
      status: "enum:pending,sent,failed",
      error: "text",
      created_at: "timestamp",
      sent_at: "timestamp_nullable",
    },
  },
  adminSchema: {
    send_runs: {
      campaign_id: "string",
      subject: "string",
      body_html: "text",
      recipients: "jsonb",
      recipient_count: "int",
      status: "enum:approved,done,superseded",
      approved_by: "string",
      created_at: "timestamp",
    },
    send_progress: { id: "uuid", cursor: "int", created_at: "timestamp" },
  },
  indexes: {
    schema: {
      subscribers: [["email_hash"], ["confirm_token"], ["unsub_token"]],
      campaigns: [["created_at"]],
      sends: [["status", "created_at"]],
    },
    adminSchema: {
      send_runs: [["campaign_id", "created_at"], ["status", "created_at"], ["created_at"]],
      send_progress: [["created_at"]],
    },
  },
  tableKinds: { subscribers: "visitor-state", campaigns: "private", sends: "private" },
  operations: {},
});

const OLD = { id: crypto.randomUUID(), email: "old@example.com" };
const SECOND = { id: crypto.randomUUID(), email: "second@example.com" };
const PENDING = { id: crypto.randomUUID(), email: "pending@example.com" };
const SENT_CAMPAIGN = crypto.randomUUID();
const HALF_SENT = crypto.randomUUID();
const RUN = crypto.randomUUID();

let site: ShippedPluginSite;

/** The format-1 state: subscribers, two campaigns, a run approved and half sent. */
async function seedFormatOne(): Promise<void> {
  await site.onPublic(async (tx) => {
    await tx`INSERT INTO plugin_newsletter.subscribers
               (id, email, email_hash, confirm_token, confirmed_at, unsub_token)
             VALUES (${OLD.id}::uuid, ${OLD.email}, '00ab00ab00ab00ab', 'c-old', now(), 'u-old'),
                    (${SECOND.id}::uuid, ${SECOND.email}, '00cd00cd00cd00cd', 'c-second', now(), 'u-second'),
                    (${PENDING.id}::uuid, ${PENDING.email}, '00ef00ef00ef00ef', 'c-pending', NULL, 'u-pending')`;
    await tx`INSERT INTO plugin_newsletter.campaigns (id, slug, subject, body_html, status, sent_at)
             VALUES (${SENT_CAMPAIGN}::uuid, 'winter', 'Winter news', '<p>Winter</p>', 'sent', now()),
                    (${HALF_SENT}::uuid, 'spring', 'Spring news', '<p>Spring</p>', 'sending', NULL)`;
    await tx`INSERT INTO plugin_newsletter.sends (run_id, campaign_id, subscriber_id, status, sent_at)
             VALUES (${RUN}, ${HALF_SENT}, ${OLD.id}, 'sent', now())`;
  });
  const recipients = [
    { subscriberId: OLD.id, email: OLD.email, unsubToken: "u-old" },
    { subscriberId: SECOND.id, email: SECOND.email, unsubToken: "u-second" },
  ];
  await site.onAdmin(async (tx) => {
    await tx`INSERT INTO plugin_newsletter.send_runs
               (id, campaign_id, subject, body_html, recipients, recipient_count, status, approved_by)
             VALUES (${RUN}::uuid, ${HALF_SENT}, 'Spring news', '<p>Spring</p>',
                     (${JSON.stringify(recipients)}::text)::jsonb, 2, 'approved', 'owner')`;
    await tx`INSERT INTO plugin_newsletter.send_progress (id, cursor) VALUES (${RUN}::uuid, 1)`;
  });
}

async function tableExists(url: string, table: string): Promise<boolean> {
  const conn = new SQL(url);
  try {
    const rows =
      await conn`SELECT 1 FROM information_schema.tables WHERE table_schema = 'plugin_newsletter' AND table_name = ${table}`;
    return rows.length > 0;
  } finally {
    await conn.end();
  }
}

/** A human with `role`, as the panel and the approval card know them. */
async function human(role: string): Promise<string> {
  const id = crypto.randomUUID();
  const conn = new SQL(URLS.admin);
  try {
    await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      await tx`INSERT INTO actors (id, kind, display_name) VALUES (${id}::uuid, 'human', ${role})`;
      await tx`INSERT INTO users (id, email, password_hash) VALUES (${id}::uuid, ${`${id}@t1893.test`}, 'test-only')`;
      await tx`INSERT INTO user_roles (user_id, role_id) SELECT ${id}::uuid, id FROM roles WHERE name = ${role}`;
    });
  } finally {
    await conn.end();
  }
  return id;
}

/** The link to `operation` in a mail. */
function linkIn(mail: SentMail | undefined, operation: string): string {
  const re = new RegExp(`${SITE}/api/_caelo/mail-link/newsletter/${operation}\\?token=[^"\\s<>]+`);
  const link = re.exec(mail?.text ?? "")?.[0] ?? re.exec(mail?.html ?? "")?.[0];
  if (!link) throw new Error(`no ${operation} link in ${JSON.stringify(mail)}`);
  return link.replaceAll("&amp;", "&");
}

async function drainAll(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    const r = (await site.run("_drain_sends", {}, "worker")) as {
      attempted: number;
      superseded: number;
    };
    if (r.attempted === 0 && r.superseded === 0) return;
  }
}

beforeAll(async () => {
  await dropShippedPlugin(URLS, "newsletter");
  site = await prepareShippedPluginSite(URLS, newsletter);
  await site.admin(FORMAT_ONE);
  await seedFormatOne();
  // The format-1 site is live: its last Publish live pointed both databases,
  // and its mails wear that release's design and address.
  await site.release();
  // The update: the Owner approves the new release, the loader moves the
  // data; the publisher's drain follows. Nobody stages or publishes.
  await site.approve(newsletter);
  await site.admin();
  await site.drain();
}, 180_000);

afterAll(async () => {
  await site?.restore();
}, 120_000);

describe("an install with format-1 data updates (#1893)", () => {
  it("moves campaigns and the send log into the admin and keeps the subscribers outside", async () => {
    expect(await tableExists(URLS.publicAdmin, "campaigns")).toBe(false);
    expect(await tableExists(URLS.publicAdmin, "sends")).toBe(false);
    const moved = await site.onAdmin(
      (tx) => tx`SELECT id::text AS id, status FROM plugin_newsletter.campaigns ORDER BY slug`,
    );
    expect(moved).toEqual([
      { id: HALF_SENT, status: "sending" },
      { id: SENT_CAMPAIGN, status: "sent" },
    ]);
    const log = await site.onAdmin((tx) => tx`SELECT run_id, status FROM plugin_newsletter.sends`);
    expect(log).toEqual([{ run_id: RUN, status: "sent" }]);
    // The format-2 block looks an address up by its SHA-256.
    const outside = await site.onPublic(
      (tx) => tx`SELECT email_hash FROM plugin_newsletter.subscribers WHERE id = ${OLD.id}::uuid`,
    );
    expect(outside).toEqual([{ email_hash: await sha256HexOf(OLD.email) }]);
  });

  it("collects the subscribers: the address lives in the admin only", async () => {
    const r = (await site.run("list_subscribers", {})) as {
      subscribers: { email: string; status: string; environment: string }[];
    };
    expect(r.subscribers.map((s) => [s.email, s.status, s.environment]).sort()).toEqual([
      [OLD.email, "confirmed", "live"],
      [PENDING.email, "unconfirmed", "live"],
      [SECOND.email, "confirmed", "live"],
    ]);
    const outside = await site.onPublic(
      (tx) => tx`SELECT email FROM plugin_newsletter.subscribers WHERE email IS NOT NULL`,
    );
    expect(outside).toEqual([]);
  });

  it("goes on with the half-sent run from its cursor, mailing nobody twice", async () => {
    site.adminSent.length = 0;
    await drainAll();
    const log = await site.onAdmin(
      (tx) =>
        tx`SELECT subscriber_id, status, error FROM plugin_newsletter.sends ORDER BY created_at`,
    );
    expect({ sent: site.adminSent.map((m) => [m.to, m.subject]), log }).toMatchObject({
      sent: [[SECOND.email, "Spring news"]],
    });
    const run = await site.onAdmin(
      (tx) => tx`SELECT status, cursor FROM plugin_newsletter.send_runs WHERE id = ${RUN}::uuid`,
    );
    expect(run).toEqual([{ status: "done", cursor: 2 }]);
    const campaign = await site.onAdmin(
      (tx) => tx`SELECT status FROM plugin_newsletter.campaigns WHERE id = ${HALF_SENT}::uuid`,
    );
    expect(campaign).toEqual([{ status: "sent" }]);
  });
});

describe("a visitor subscribes on the live gateway (#1893)", () => {
  it("mails a signed confirmation link, and the link confirms (no Stage after the update)", async () => {
    await site.gateway();
    site.gatewaySent.length = 0;
    const subscribed = await site.call("subscribe", { email: "Ann@Example.com" });
    expect(subscribed).toEqual({ status: 200, data: { awaitingConfirm: true } });
    expect(site.gatewaySent.map((m) => [m.to, m.subject])).toEqual([
      ["ann@example.com", "Confirm your newsletter subscription"],
    ]);
    const token = new URL(linkIn(site.gatewaySent[0], "confirm")).searchParams.get("token");
    expect(await site.call("confirm", { token })).toEqual({
      status: 200,
      data: { confirmed: true },
    });
    // The address waits outside only until the collect, never readable to visitors.
    const hash = await sha256HexOf("ann@example.com");
    const outside = await site.onPublic(
      (tx) =>
        tx`SELECT confirmed_at IS NOT NULL AS confirmed FROM plugin_newsletter.subscribers
           WHERE email_hash = ${hash}`,
    );
    expect(outside).toEqual([{ confirmed: true }]);
  });

  it("keeps the outside rows to the plugin's own id (RLS)", async () => {
    const conn = new SQL(URLS.publicAdmin);
    try {
      const rows = await conn.begin(async (tx) => {
        await tx.unsafe("SET LOCAL caelo.actor_kind = 'plugin'");
        await tx`SELECT set_config('caelo.plugin_id', ${crypto.randomUUID()}, true)`;
        return tx`SELECT id FROM plugin_newsletter.subscribers`;
      });
      expect(rows).toEqual([]);
    } finally {
      await conn.end();
    }
  });
});

describe("a campaign goes out as the approved declared mail (#1735)", () => {
  let campaignId = "";
  let approval: Record<string, unknown> = {};

  it("drafts and shows the approval: every confirmed live subscriber", async () => {
    await site.admin();
    const draft = (await site.run("draft_campaign", {
      slug: "summer",
      subject: "Summer news",
      brief: "Announce the summer prices.",
      bodyHtml: '<p>Summer is here.</p><p><a href="/pricing">See the prices</a></p>',
    })) as { id: string };
    campaignId = draft.id;
    const c = (await site.run("get_campaign", { campaignId })) as {
      subject: string;
      bodyHtml: string;
      recipientCount: number;
    };
    expect(c.recipientCount).toBe(3);
    approval = {
      campaignId,
      subject: c.subject,
      bodyHtml: c.bodyHtml,
      recipientCount: c.recipientCount,
    };
  });

  it("refuses the send from a chat for an editor, queues it for an Owner's approval", async () => {
    const editor = await human("editor");
    const chat = await runPluginOperation({
      pluginSlug: "newsletter",
      operationName: "send_campaign",
      args: approval,
      invocation: {
        origin: "chat",
        actorId: "00000000-0000-0000-0000-00000000aaaa",
        operatorActorId: editor,
        chatBranchId: crypto.randomUUID(),
      },
    });
    expect(chat.ok ? "" : chat.error.message).toContain("settings.write");
    const owner = await human("owner");
    const approved = await runPluginOperation({
      pluginSlug: "newsletter",
      operationName: "send_campaign",
      args: approval,
      invocation: { origin: "approved", actorId: owner },
    });
    expect(approved.ok ? approved.value : approved.error).toMatchObject({ queued: 3 });
  });

  it("mails each subscriber once, in the site's frame, with absolute links and the one-click unsubscribe", async () => {
    site.adminSent.length = 0;
    await drainAll();
    expect(site.adminSent.map((m) => m.to).sort()).toEqual(
      ["ann@example.com", OLD.email, SECOND.email].sort(),
    );
    for (const mail of site.adminSent) {
      expect(mail.subject).toBe("Summer news");
      expect(mail.html).toContain("Summer is here.");
      expect(mail.html).toContain(`href="${SITE}/pricing"`);
      const link = linkIn(mail, "unsubscribe");
      expect(mail.headers).toEqual({
        "List-Unsubscribe": `<${link}>`,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      });
    }
    const sends = await site.onAdmin(
      (tx) =>
        tx`SELECT count(*)::int AS n FROM plugin_newsletter.sends
           WHERE campaign_id = ${campaignId} AND status = 'sent'`,
    );
    expect(sends).toEqual([{ n: 3 }]);
  });

  it("unsubscribes with the mail's one-click link; the next campaign skips that subscriber", async () => {
    const annMail = site.adminSent.find((m) => m.to === "ann@example.com");
    const link = linkIn(annMail, "unsubscribe");
    await site.drain();
    await site.gateway();
    expect(await site.oneClick(link)).toBe(200);
    await site.admin();
    await site.collect();
    const r = (await site.run("list_subscribers", {})) as {
      subscribers: { email: string; status: string }[];
    };
    expect(r.subscribers.find((s) => s.email === "ann@example.com")?.status).toBe("unsubscribed");
    const next = (await site.run("draft_campaign", {
      slug: "autumn",
      subject: "Autumn news",
      brief: "Autumn.",
      bodyHtml: "<p>Autumn.</p>",
    })) as { id: string };
    const c = (await site.run("get_campaign", { campaignId: next.id })) as {
      recipientCount: number;
    };
    expect(c.recipientCount).toBe(2);
  });
});
