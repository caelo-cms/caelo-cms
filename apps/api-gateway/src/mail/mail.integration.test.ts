// SPDX-License-Identifier: MPL-2.0

/**
 * Epic #1893 part C — the gateway sends the mails a visitor's write
 * triggers, against the real cms_public as the gateway's own login: the
 * published settings and design, the ledger's caps, the team flood budget
 * with its summary (#1848), the staging team rule, a missing key, the
 * 5-second bound and the mails a core block names (`blockMails`), with
 * their links signed for the environment. The transport is a fake;
 * everything else is the gateway's own code.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  type EmailTransport,
  type LoadedPlugin,
  mailRecipientHash,
  type VisitorWriteEvent,
  verifyMailLinkToken,
} from "@caelo-cms/plugin-host/gateway";
import { type PluginMailDecl, pluginMailDecl, pluginTables } from "@caelo-cms/plugin-sdk";
import { DatabaseAdapter } from "@caelo-cms/query-api";
import { SQL } from "bun";
import { GATEWAY_DATABASE_ROLES } from "../database-env.js";
import type { GatewayMailKey } from "./key.js";
import { createGatewayMailHook } from "./sender.js";

const PUBLIC_URL = process.env.PUBLIC_DATABASE_URL;
const PUBLIC_ADMIN_URL = process.env.PUBLIC_ADMIN_DATABASE_URL;
if (!PUBLIC_URL || !PUBLIC_ADMIN_URL) {
  throw new Error("PUBLIC_DATABASE_URL and PUBLIC_ADMIN_DATABASE_URL are required");
}

const LINK_KEY = "ab".repeat(32);
const PLUGIN_ID = crypto.randomUUID();
const SLUG = "t1896-forms";
const TEAM = ["team-a@acme.test", "team-b@acme.test"];

const tables = pluginTables.parse({
  submissions: {
    description: "Messages visitors sent.",
    columns: { contact: "email", message: "text" },
    direction: { collect: { within: "24h" } },
    visitors: { insert: ["contact", "message"] },
    retention: { live: "365d" },
    dailyCap: 100,
  },
});
const mail = (d: unknown) => pluginMailDecl.parse(d) as PluginMailDecl;
const mails = {
  notify_team: mail({
    description: "Tells the team about a message.",
    on: { insert: "submissions" },
    to: { team: "notify" },
    replyTo: { field: "contact" },
    rowValues: true,
    template: { subject: "New message on {{site.name}}", text: ["{{visitor_input}}"] },
  }),
  receipt: mail({
    description: "Thanks the visitor.",
    on: { insert: "submissions" },
    to: { field: "contact" },
    template: { subject: "Thanks", text: ["We got your message on {{site.name}}."] },
  }),
  confirm: mail({
    description: "Asks a visitor to confirm the sign-up.",
    on: { send: true },
    to: { recipient: true },
    link: "confirm",
    template: { subject: "Confirm", text: ["Confirm here: {{link.url}}"] },
  }),
};
const plugin = {
  pluginId: PLUGIN_ID,
  slug: SLUG,
  definition: { mails, tables },
} as unknown as LoadedPlugin;

interface Sent {
  to: string;
  subject: string;
  text: string;
  replyTo?: string;
}
let sent: Sent[] = [];
let adapter: DatabaseAdapter;

const fakeTransport: EmailTransport = {
  send: async (m) => {
    sent.push({
      to: m.to,
      subject: m.subject,
      text: m.text ?? "",
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    });
    return { messageId: `fake-${sent.length}` };
  },
};
const KEY: GatewayMailKey = { transport: "resend", apiKey: "re_test_0123456789" };

function gatewayHook(
  over: Partial<Parameters<typeof createGatewayMailHook>[0]> = {},
): ReturnType<typeof createGatewayMailHook> {
  return createGatewayMailHook({
    adapter,
    environment: "live",
    pluginOf: (slug) => (slug === SLUG ? plugin : undefined),
    readKey: async () => ({ ok: true, key: KEY }),
    transportFor: () => fakeTransport,
    ...over,
  });
}

async function publisher<T>(fn: (tx: SQL) => Promise<T>): Promise<T> {
  const conn = new SQL(PUBLIC_ADMIN_URL as string);
  try {
    return (await conn.begin(async (tx) => {
      await tx.unsafe("SET LOCAL caelo.actor_kind = 'system'");
      return fn(tx as unknown as SQL);
    })) as T;
  } finally {
    await conn.end();
  }
}

async function publishSettings(caps: { perDay: number; site: number; team: number }) {
  await publisher(
    (tx) => tx`
      INSERT INTO published_gateway_settings (id, cookie_secret, max_body_bytes, captcha_provider,
        captcha_pow_target_prefix, mail_link_key, mail_from, mail_per_recipient_per_day,
        mail_site_per_hour, mail_team_per_hour, mail_site_url)
      VALUES (1, ${"c".repeat(64)}, 65536, 'pow', '000fff', ${LINK_KEY}, '"Acme" <noreply@acme.test>',
        ${caps.perDay}, ${caps.site}, ${caps.team}, 'https://acme.test')
      ON CONFLICT (id) DO UPDATE SET mail_link_key = EXCLUDED.mail_link_key,
        mail_from = EXCLUDED.mail_from,
        mail_per_recipient_per_day = EXCLUDED.mail_per_recipient_per_day,
        mail_site_per_hour = EXCLUDED.mail_site_per_hour,
        mail_team_per_hour = EXCLUDED.mail_team_per_hour,
        mail_site_url = EXCLUDED.mail_site_url`,
  );
}

async function ledger(): Promise<
  { mail: string; kind: string; outcome: string; error: string | null }[]
> {
  return publisher(
    (tx) => tx`SELECT mail, kind, outcome, error FROM gateway_mail_deliveries
               WHERE plugin_id = ${PLUGIN_ID}::uuid ORDER BY id`,
  );
}

function insertEvent(contact: string, message = "Hello there"): VisitorWriteEvent {
  return {
    pluginId: PLUGIN_ID,
    pluginSlug: SLUG,
    operation: "send_message",
    inserted: { table: "submissions", id: crypto.randomUUID(), values: { contact, message } },
    blockMails: [],
    args: { contact, message },
    answer: { ok: true },
    ctx: {} as VisitorWriteEvent["ctx"],
  };
}

beforeAll(async () => {
  adapter = new DatabaseAdapter({
    adminDatabaseUrl: null,
    publicDatabaseUrl: PUBLIC_URL,
    expectedRoles: GATEWAY_DATABASE_ROLES,
  });
  await adapter.verifyRoles();
  await publisher(async (tx) => {
    await tx`DELETE FROM published_mail_frame`;
    await tx`INSERT INTO published_mail_frame (id, frame, site_name, logo_path)
             VALUES (1, NULL, 'Acme', '/_caelo/media/logo')`;
    await tx`DELETE FROM published_plugin_rows WHERE plugin_id = ${PLUGIN_ID}::uuid`;
    await tx`INSERT INTO published_plugin_rows (plugin_id, table_name, row_id, row) VALUES
      (${PLUGIN_ID}::uuid, 'caelo_mail_team', ${crypto.randomUUID()}::uuid,
       ${JSON.stringify({ kind: "team", mail: "notify_team", key: "[]", addresses: TEAM })}::text::jsonb),
      (${PLUGIN_ID}::uuid, 'caelo_mail_templates', ${crypto.randomUUID()}::uuid,
       ${JSON.stringify({ mail: "receipt", template: { subject: "Thank you from {{site.name}}", text: ["Got it."] } })}::text::jsonb)`;
    await tx`DELETE FROM published_staging_mail_team`;
    await tx`INSERT INTO published_staging_mail_team (recipient_hash) VALUES (${mailRecipientHash(TEAM[0] as string)})`;
  });
});

beforeEach(() => {
  sent = [];
});

afterAll(async () => {
  await adapter.close();
});

describe("the gateway's mails (#1896)", () => {
  it("sends the team notice with the visitor as Reply-To and the receipt with the site's template", async () => {
    await publishSettings({ perDay: 2, site: 1000, team: 100 });
    await gatewayHook()(insertEvent("Eve@Example.test", "Please call me"));
    const team = sent.filter((s) => s.subject.startsWith("New message"));
    expect(team.map((s) => s.to)).toEqual(TEAM);
    expect(team[0]?.replyTo).toBe("eve@example.test");
    expect(team[0]?.subject).toBe("New message on Acme");
    expect(team[0]?.text).toContain("Please call me");
    const receipt = sent.filter((s) => s.to === "eve@example.test");
    expect(receipt.map((s) => s.subject)).toEqual(["Thank you from Acme"]);
    expect(await ledger()).toEqual([
      { mail: "notify_team", kind: "team", outcome: "sent", error: null },
      { mail: "receipt", kind: "field", outcome: "sent", error: null },
    ]);
  });

  it("caps the mails to one visitor address a day, by hash", async () => {
    await publishSettings({ perDay: 2, site: 1000, team: 100 });
    const s = gatewayHook();
    // The first test sent one receipt to this address already.
    await s(insertEvent("eve@example.test"));
    await s(insertEvent("eve@example.test"));
    expect(sent.filter((m) => m.to === "eve@example.test")).toHaveLength(1);
    const rows = (await ledger()).filter((r) => r.mail === "receipt");
    expect(rows.map((r) => r.outcome)).toEqual(["sent", "sent", "capped"]);
  });

  it("holds team notices past the hourly budget and sends one summary instead (#1848)", async () => {
    const spent = (await ledger()).filter((r) => r.kind === "team" && r.outcome === "sent").length;
    await publishSettings({ perDay: 100, site: 1000, team: spent + 2 });
    const s = gatewayHook();
    for (let i = 0; i < 5; i++) await s(insertEvent(`v${i}@example.test`));
    const team = sent.filter((m) => TEAM.includes(m.to));
    const subjects = [...new Set(team.map((m) => m.subject))];
    expect(subjects).toEqual([
      "New message on Acme",
      "More messages than the hourly mail limit on Acme",
    ]);
    // Two notices and one summary, each to both addresses.
    expect(team).toHaveLength(6);
    expect(team.find((m) => m.subject.startsWith("More"))?.text).toContain("At least 1");
    const outcomes = (await ledger()).filter((r) => r.mail === "notify_team").map((r) => r.outcome);
    expect(outcomes.filter((o) => o === "held")).toHaveLength(2);
    expect(outcomes.filter((o) => o === "summarised")).toHaveLength(1);
    // The visitors' receipts are not held by the team budget.
    expect(sent.filter((m) => m.to.startsWith("v"))).toHaveLength(5);
  });

  it("on staging mails only the site's team and marks the mail", async () => {
    await publishSettings({ perDay: 100, site: 1000, team: 1000 });
    await gatewayHook({ environment: "staging" })(insertEvent("stranger@example.test"));
    expect(sent.map((m) => m.to)).toEqual([TEAM[0]]);
    expect(sent[0]?.subject).toBe("[Staging] New message on Acme");
  });

  it("records the mails it cannot send without a key", async () => {
    await publishSettings({ perDay: 100, site: 1000, team: 1000 });
    const before = (await ledger()).length;
    await gatewayHook({
      readKey: async () => ({ ok: false, problem: "no mail key is stored" }),
    })(insertEvent("nokey@example.test"));
    expect(sent).toEqual([]);
    const rows = (await ledger()).slice(before);
    expect(rows.map((r) => [r.mail, r.outcome])).toEqual([
      ["notify_team", "not-set-up"],
      ["receipt", "not-set-up"],
    ]);
  });

  it("cuts a slow provider off at the bound and records the send as failed", async () => {
    await publishSettings({ perDay: 100, site: 1000, team: 1000 });
    const before = (await ledger()).length;
    const slow: EmailTransport = {
      send: (m) =>
        new Promise((_, reject) => {
          m.signal?.addEventListener("abort", () => reject(new Error("aborted by the bound")));
        }),
    };
    const started = Date.now();
    await gatewayHook({ transportFor: () => slow, boundMs: 300 })(insertEvent("slow@example.test"));
    expect(Date.now() - started).toBeLessThan(5000);
    const rows = (await ledger()).slice(before);
    expect(rows.map((r) => r.outcome)).toEqual(["failed", "failed"]);
    // The team notice was in flight at the bound; the receipt after it never started.
    expect(rows[0]?.error).toContain("aborted by the bound");
    expect(rows[1]?.error).toContain("cut off at the request's time limit");
  });

  it("sends the mail a block named, with a link signed for this environment, capped per address", async () => {
    await publishSettings({ perDay: 1, site: 1000, team: 1000 });
    const before = (await ledger()).length;
    const blockEvent = (to: string): VisitorWriteEvent => ({
      pluginId: PLUGIN_ID,
      pluginSlug: SLUG,
      operation: "subscribe",
      inserted: null,
      blockMails: [{ mail: "confirm", to, token: "abcdefghijklmnop1234" }],
      args: { email: to },
      answer: { awaitingConfirm: true },
      ctx: {} as VisitorWriteEvent["ctx"],
    });
    await gatewayHook()(blockEvent("Fan@Example.test"));
    expect(sent.map((m) => m.to)).toEqual(["fan@example.test"]);
    const url = sent[0]?.text.match(/https:\/\/acme\.test\/api\/_caelo\/mail-link\/\S+/)?.[0];
    expect(url).toBeDefined();
    const token = decodeURIComponent(new URL(url as string).searchParams.get("token") ?? "");
    const scope = { slug: SLUG, operation: "confirm", environment: "live" as const };
    expect(verifyMailLinkToken(LINK_KEY, scope, token)).toBe("abcdefghijklmnop1234");
    expect(verifyMailLinkToken(LINK_KEY, { ...scope, environment: "staging" }, token)).toBeNull();
    expect(verifyMailLinkToken(LINK_KEY, { ...scope, operation: "other" }, token)).toBeNull();
    // A visitor typed the address: the per-address cap holds for a block's mail too.
    await gatewayHook()(blockEvent("fan@example.test"));
    expect(sent).toHaveLength(1);
    expect((await ledger()).slice(before).map((r) => [r.mail, r.kind, r.outcome])).toEqual([
      ["confirm", "request", "sent"],
      ["confirm", "request", "capped"],
    ]);
  });

  it("sends nothing when a block names a mail the plugin does not declare as a block's", async () => {
    await publishSettings({ perDay: 100, site: 1000, team: 1000 });
    const before = (await ledger()).length;
    const named = (mailName: string): VisitorWriteEvent => ({
      ...insertEvent("both@example.test"),
      blockMails: [{ mail: mailName, to: "x@example.test" }],
    });
    // Declared for an insert: a block never sends it.
    await expect(gatewayHook()(named("receipt"))).rejects.toThrow("declared for another trigger");
    await expect(gatewayHook()(named("missing"))).rejects.toThrow("does not declare");
    // Planned before anything is sent: the insert's own mails did not leave either.
    expect(sent).toEqual([]);
    expect((await ledger()).length).toBe(before);
  });
});
